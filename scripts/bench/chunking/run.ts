import { mkdirSync, writeFileSync } from 'node:fs';
import { cpus, platform, arch, release } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { readSpan, openSnapshot, appliesOn, type Snapshot } from '../../knowledge/snapshot.js';
import { json, jsonLines, openRun, readRows, sealRun } from './archive.js';
import { buildChunks } from './cuts.js';
import { countTokens } from './token.js';
import { readScorerDigest, scorerVersion, type Experiment } from './plan.js';
import { loadQuestions, type Question } from './questions.js';
import { prepareRetriever } from './retrieval.js';
import { buildReport, buildsSchema, reportPlanSchema, rowSchema, type Build, type ExecutionRow } from './report.js';

const fixtureStrategy = 'semantic-fixture';

function prepareStrategies(experiment: Experiment) {
  const { snapshot, plan, vectors, questions } = experiment;
  const strategyNames = plan.semantic.kind === 'fixture' ? [...plan.strategies, fixtureStrategy] : plan.strategies;
  const scopes = new Map<string, Pick<Question, 'scope' | 'on'>>();
  for (const { scope, on } of questions.questions) scopes.set(`${scope}:${on}`, { scope, on });
  return strategyNames.map((strategy) => {
    const retrievers = new Map<string, ReturnType<typeof prepareRetriever>>();
    const build: Build = {
      strategy, chunks: [], parents: [], buildMs: null, indexMeasurements: [], skippedReason: null
    };
    if (strategy === 'semantic' && plan.semantic.kind === 'fixture') {
      build.skippedReason = 'real_semantic_embeddings_missing';
      return { build, retrievers };
    }
    if (strategy.startsWith('token-') && !plan.tokenizer.available) {
      build.skippedReason = 'tokenizer_unavailable';
      return { build, retrievers };
    }
    const actual = strategy === fixtureStrategy ? 'semantic' : strategy;
    const start = performance.now();
    const pieces = buildChunks(snapshot.documents, actual, actual === 'semantic' ? vectors : undefined);
    Object.assign(build, pieces, { buildMs: performance.now() - start });
    for (const [key, filter] of scopes) {
      const indexStart = performance.now();
      const prepared = prepareRetriever(snapshot.documents, pieces, filter, actual === 'parent-fill');
      build.indexMeasurements.push({ ...filter, durationMs: performance.now() - indexStart, ...prepared.stats });
      retrievers.set(key, prepared);
    }
    return { build, retrievers };
  });
}

function executeQuestion(
  prepared: ReturnType<typeof prepareStrategies>[number],
  query: Pick<Question, 'queryId' | 'query' | 'scope' | 'on'>, round: number, timeoutMs: number
): ExecutionRow {
  const key = { strategy: prepared.build.strategy, queryId: query.queryId, round };
  if (prepared.build.skippedReason) {
    return { ...key, durationMs: null, status: 'skipped', result: null, reason: prepared.build.skippedReason };
  }
  const index = prepared.retrievers.get(`${query.scope}:${query.on}`);
  if (!index) throw new Error('missing_prepared_index');
  const start = performance.now();
  try {
    const result = index.retrieve(query.query);
    const durationMs = performance.now() - start;
    if (durationMs >= timeoutMs) {
      return { ...key, durationMs, status: 'timeout', result: null, reason: 'question_time_limit' };
    }
    return { ...key, durationMs, status: 'ok', result, reason: null };
  } catch {
    const durationMs = performance.now() - start;
    return {
      ...key,
durationMs,
status: durationMs >= timeoutMs ? 'timeout' : 'error',
      result: null,
reason: 'query_execution_failed'
    };
  }
}

function verifySources(snapshot: Snapshot, builds: readonly Build[], rows: readonly ExecutionRow[], questions: readonly Question[]) {
  const byDoc = new Map(snapshot.documents.map((document) => [document.docId, document]));
  const byQuery = new Map(questions.map((question) => [question.queryId, question]));
  for (const build of builds) {
    const raw = new Map(build.chunks.map((chunk) => [chunk.id, chunk]));
    const parents = new Map(build.parents.map((chunk) => [chunk.id, chunk]));
    if (raw.size !== build.chunks.length || parents.size !== build.parents.length) throw new Error('duplicate_chunk');
    for (const chunk of [...build.chunks, ...build.parents]) {
      const document = byDoc.get(chunk.docId);
      if (document?.revision !== chunk.revision || document.kind !== chunk.kind
        || chunk.text !== chunk.spans.map((span) => readSpan(snapshot, chunk.docId, span.start, span.end)).join('\n')) {
        throw new Error('invalid_chunk_source');
      }
    }

    for (const row of rows) {
      if (row.strategy !== build.strategy || !row.result) continue;
      const query = byQuery.get(row.queryId);
      if (!query) throw new Error('unknown_result_question');
      const hitIds = row.result.hits.map(({ chunkId }) => chunkId);
      if (new Set(hitIds).size !== hitIds.length) throw new Error('duplicate_hit');
      const expectedContext: string[] = [];
      for (const id of hitIds) {
        const chunk = raw.get(id);
        const document = chunk && byDoc.get(chunk.docId);
        if (!chunk || !document || document.scope !== query.scope || !appliesOn(document, query.on)) {
          throw new Error('out_of_scope_hit');
        }
        const contextId = build.strategy === 'parent-fill' ? chunk.parentId : id;
        if (!contextId) throw new Error('missing_parent');
        if (!expectedContext.includes(contextId)) expectedContext.push(contextId);
      }
      for (const [index, visible] of row.result.context.entries()) {
        const chunk = (build.strategy === 'parent-fill' ? parents : raw).get(visible.chunkId);
        if (!chunk || expectedContext[index] !== visible.chunkId) throw new Error('unexpected_context_source');
        if (visible.spans.some((span, position) => {
          const source = chunk.spans[position];
          return !source || span.start !== source.start || span.end <= span.start || span.end > source.end
            || (position < visible.spans.length - 1 && span.end !== source.end);
        })) throw new Error('invalid_visible_span');
        const actualText = visible.spans.map((span) => readSpan(snapshot, chunk.docId, span.start, span.end)).join('\n');
        if (actualText !== visible.text) throw new Error('context_text_mismatch');
      }
      const visibleText = row.result.context.map(({ text }) => text).join('\n');
      if ([...visibleText].length !== row.result.contextCodePoints) throw new Error('invalid_context_size');
    }
  }
}

export function runExperiment(experiment: Experiment, output: string) {
  const directory = resolve(output);
  // 独占末级目录，失败后留下已写入的状态，后续运行使用新目录。
  mkdirSync(resolve(directory, '..'), { recursive: true });
  mkdirSync(directory);
  const { plan, questions, snapshot } = experiment;
  const environment = {
    node: process.version,
platform: platform(),
release: release(),
arch: arch(),
    cpu: cpus()[0]?.model ?? 'unknown',
logicalCpus: cpus().length,
    timer: 'node:perf_hooks performance.now',
concurrency: 1
  };
  writeFileSync(join(directory, 'plan.json'), json({ ...plan, environment }), { flag: 'wx' });
  const prepared = prepareStrategies(experiment);
  const builds = buildsSchema.parse(prepared.map(({ build }) => build));
  writeFileSync(join(directory, 'builds.json'), json(builds), { flag: 'wx' });

  for (const strategy of prepared) {
    for (const query of questions.questions) executeQuestion(strategy, query, 0, plan.timeoutMs);
  }
  const rows: ExecutionRow[] = [];
  const tokenCounts = new Map<string, number>();
  const roundSize = questions.questions.length * prepared.length;
  for (let round = 1; round <= plan.rounds; round += 1) {
    for (const [index, query] of questions.questions.entries()) {
      for (const [offset] of prepared.entries()) {
        const strategy = prepared[(index + round - 1 + offset) % prepared.length]!;
        rows.push(executeQuestion(strategy, query, round, plan.timeoutMs));
      }
    }
    const roundRows = rows.slice(-roundSize);
    if (plan.tokenizer.available) {
      // 实验用 Token 统计不参与码点预算。按实际文本缓存计数，避免将离线记账计入检索延迟。
      for (const { result } of roundRows) {
        if (!result) continue;
        const text = result.context.map((entry) => entry.text).join('\n');
        const tokenCount = tokenCounts.get(text) ?? countTokens(text);
        tokenCounts.set(text, tokenCount);
        result.contextTokenCount = tokenCount;
      }
    }
    // 每轮追加原始行，系统中断时可区分已经执行和缺测。
    writeFileSync(join(directory, 'rounds.jsonl'), jsonLines(roundRows), {
      flag: round === 1 ? 'wx' : 'a'
    });
  }
  verifySources(snapshot, builds, rows, questions.questions);
  const { quality, report } = buildReport(reportPlanSchema.parse(plan), questions, builds, rows);
  writeFileSync(join(directory, 'quality.jsonl'), jsonLines(quality), { flag: 'wx' });
  writeFileSync(join(directory, 'report.json'), json(report), { flag: 'wx' });
  sealRun(directory);
  return { directory, ...report };
}

export function recomputeReport(directory: string, snapshotRoot: string) {
  const artifacts = openRun(directory);
  const plan = reportPlanSchema.parse(JSON.parse(artifacts['plan.json']));
  if (plan.scorerVersion !== scorerVersion || plan.scorerDigest !== readScorerDigest()) {
    throw new Error('scorer_version_mismatch');
  }
  const snapshot = openSnapshot(snapshotRoot, plan.snapshotDigest);
  const { data, digest } = loadQuestions(snapshot);
  if (digest !== plan.questionDigest) throw new Error('question_version_mismatch');
  const builds = buildsSchema.parse(JSON.parse(artifacts['builds.json']));
  const rows = readRows(artifacts['rounds.jsonl']).map((row) => rowSchema.parse(row));
  verifySources(snapshot, builds, rows, data.questions);
  const { quality, report } = buildReport(plan, data, builds, rows);
  if (jsonLines(quality) !== artifacts['quality.jsonl'] || json(report) !== artifacts['report.json']) {
    throw new Error('recomputed_report_mismatch');
  }
  return report;
}

export function inspectRun(
  directory: string, strategy: string, filter: { docId?: string; queryId?: string }, snapshotRoot: string
) {
  const artifacts = openRun(directory);
  const plan = reportPlanSchema.parse(JSON.parse(artifacts['plan.json']));
  const build = buildsSchema.parse(JSON.parse(artifacts['builds.json'])).find((entry) => entry.strategy === strategy);
  if (!build) throw new Error('unknown_strategy');
  const identity = { strategy, snapshotDigest: plan.snapshotDigest, metadata: build.metadata, skippedReason: build.skippedReason };
  if (filter.docId) {
    const snapshot = openSnapshot(snapshotRoot, plan.snapshotDigest);
    const document = snapshot.documents.find(({ docId }) => docId === filter.docId);
    if (!document) throw new Error('unknown_document');
    return {
      ...identity,
      document: { docId: document.docId, revision: document.revision, path: document.path, text: document.text },
      chunks: build.chunks.filter(({ docId }) => docId === filter.docId),
      parents: build.parents.filter(({ docId }) => docId === filter.docId)
    };
  }
  const rows = readRows(artifacts['rounds.jsonl']).map((row) => rowSchema.parse(row))
    .filter((row) => row.strategy === strategy && row.queryId === filter.queryId);
  if (rows.length === 0) throw new Error('unknown_query');
  const execution = rows.find((row) => row.round === 1);
  const quality = readRows(artifacts['quality.jsonl']).find((value) => {
    const row = value as { strategy: string; queryId: string };
    return row.strategy === strategy && row.queryId === filter.queryId;
  });
  const ids = new Set([
    ...(execution?.result?.hits.map(({ chunkId }) => chunkId) ?? []),
    ...(execution?.result?.context.map(({ chunkId }) => chunkId) ?? [])
  ]);
  return { ...identity, quality, execution, sources: [...build.chunks, ...build.parents].filter(({ id }) => ids.has(id)) };
}
