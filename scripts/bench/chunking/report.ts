import { z } from 'zod';
import { identifier, KINDS, snapshotDigest } from '../../knowledge/contract.js';
import type { QuestionSet } from './questions.js';
import { scoreRetrieval } from './scoring.js';
import { measureIndex } from './retrieval.js';
import { compareStrategies, summarizeStrategy } from './metrics.js';

const offset = z.number().int().nonnegative();
const span = z.strictObject({ start: offset, end: offset });
const chunk = z.strictObject({
  id: z.string().min(1),
  docId: identifier,
  revision: identifier,
  kind: z.enum(KINDS),
  headingPath: z.array(z.string()),
  spans: z.array(span).nonempty(),
  text: z.string().min(1),
  reason: z.string().min(1),
  parentId: z.string().optional(),
  rowKey: z.string().optional(),
  tokenCount: offset.optional(),
  cosine: z.number().optional()
});
const indexMeasurement = z.strictObject({
  scope: z.literal('demo'),
  on: z.string(),
  durationMs: z.number().nonnegative(),
  chunkCount: offset,
  indexBytes: offset,
  repeatedCodePoints: offset
});
export const buildsSchema = z.array(z.strictObject({
  strategy: z.string().min(1),
  chunks: z.array(chunk),
  parents: z.array(chunk),
  metadata: z.record(z.string(), z.unknown()).optional(),
  buildMs: z.number().nonnegative().nullable(),
  indexMeasurements: z.array(indexMeasurement),
  skippedReason: z.string().nullable()
}));
const retrieval = z.strictObject({
  hits: z.array(z.strictObject({ chunkId: z.string(), score: z.number().positive() })).max(5),
  context: z.array(z.strictObject({ chunkId: z.string(), spans: z.array(span), text: z.string() })).max(5),
  contextCodePoints: offset.max(2048),
  contextTokenCount: offset.nullable()
});
export const rowSchema = z.strictObject({
  strategy: z.string().min(1),
  queryId: identifier,
  round: z.number().int().positive(),
  status: z.enum(['ok', 'timeout', 'error', 'skipped']),
  durationMs: z.number().nonnegative().nullable(),
  result: retrieval.nullable(),
  reason: z.string().nullable()
}).refine((row) => {
  if (row.status === 'ok') return row.result !== null && row.durationMs !== null && row.reason === null;
  if (row.result !== null || row.reason === null) return false;
  return (row.status === 'skipped') === (row.durationMs === null);
}, 'invalid_execution_row');

export const reportPlanSchema = z.object({
  schema: z.literal('chunking-plan-v1'),
  snapshotDigest,
  questionDigest: snapshotDigest,
  scorerVersion: z.string(),
  scorerDigest: snapshotDigest,
  tokenizer: z.object({ available: z.boolean() }),
  sourceDigest: snapshotDigest,
  rounds: z.literal(3),
  timeoutMs: z.literal(2000),
  questionCount: z.literal(70),
  scoredCount: z.literal(56),
  strategies: z.array(z.string()).nonempty(),
  semantic: z.object({ kind: z.enum(['fixture', 'embedding']), realStatus: z.enum(['missing', 'provided']) })
});

export type Build = z.infer<typeof buildsSchema>[number];
export type ExecutionRow = z.infer<typeof rowSchema>;
type ReportPlan = z.infer<typeof reportPlanSchema>;

function validateMatrix(plan: ReportPlan, data: QuestionSet, builds: readonly Build[], rows: readonly ExecutionRow[]) {
  const names = [...plan.strategies];
  if (plan.semantic.kind === 'fixture') names.push('semantic-fixture');
  const strategyNames = new Set(names);
  const queryIds = new Set(data.questions.map(({ queryId }) => queryId));
  if (builds.length !== names.length || strategyNames.size !== names.length
    || builds.some((build, index) => build.strategy !== names[index])) {
    throw new Error('invalid_build_matrix');
  }
  const keys = new Set<string>();
  for (const row of rows) {
    if (!strategyNames.has(row.strategy) || !queryIds.has(row.queryId) || row.round > plan.rounds) {
      throw new Error('unexpected_execution_row');
    }
    const key = JSON.stringify([row.strategy, row.round, row.queryId]);
    if (keys.has(key)) throw new Error('duplicate_execution_row');
    keys.add(key);
    if ((row.durationMs ?? 0) >= plan.timeoutMs && row.status === 'ok') throw new Error('invalid_timeout');
    if (row.status === 'timeout' && (row.durationMs ?? 0) < plan.timeoutMs) throw new Error('invalid_timeout');
  }
  if (keys.size !== names.length * queryIds.size * plan.rounds) throw new Error('missing_execution_row');
}

function failedScore(row: ExecutionRow, evidenceCount: number) {
  if (evidenceCount === 0 || row.status === 'skipped') return null;
  return { recall: 0, precision: 0, mrr: 0, ndcg: 0, covered: false, ranks: [], contextEvidenceIds: [] };
}

export function buildReport(plan: ReportPlan, data: QuestionSet, builds: readonly Build[], rows: readonly ExecutionRow[]) {
  validateMatrix(plan, data, builds, rows);
  const catalog = new Map(data.evidence.map((evidence) => [evidence.evidenceId, evidence]));
  const queries = data.questions.map((question) => ({
    ...question,
    requiredEvidence: question.requiredEvidenceIds.map((id) => catalog.get(id)!)
  }));
  const sections = builds.map((build) => {
    const timings = rows.filter((row) => row.strategy === build.strategy);
    const first = new Map(timings.filter((row) => row.round === 1).map((row) => [row.queryId, row]));
    const stable = timings.every((row) => {
      const initial = first.get(row.queryId);
      return row.status === initial?.status && row.reason === initial.reason
        && JSON.stringify(initial.result) === JSON.stringify(row.result);
    });
    const quality = queries.map((query) => {
      const row = first.get(query.queryId)!;
      const { result } = row;
      return {
        strategy: build.strategy,
        queryId: query.queryId,
        group: query.group,
        tags: query.tags,
        status: row.status,
        reason: row.reason,
        requiredEvidence: query.requiredEvidence,
        hitCount: result?.hits.length ?? 0,
        contextCodePoints: result?.contextCodePoints ?? null,
        contextTokenCount: result?.contextTokenCount ?? null,
        score: result ? scoreRetrieval(build, result, query.requiredEvidence) : failedScore(row, query.requiredEvidence.length)
      };
    });
    const summary = summarizeStrategy(queries, quality, timings, {
      stable,
      outOfBounds: 0,
      comparable: build.skippedReason === null && build.strategy !== 'semantic-fixture',
      rounds: plan.rounds
    });
    return {
      quality,
      summary,
      stable,
      strategy: build.strategy,
      skippedReason: build.skippedReason,
      costs: {
        ...measureIndex(build.chunks),
        parentCount: build.parents.length,
        buildMs: build.buildMs,
        indexes: build.indexMeasurements,
        contexts: quality.reduce((cost, row) => ({
          measured: cost.measured + Number(row.contextCodePoints !== null),
          codePoints: cost.codePoints + (row.contextCodePoints ?? 0),
          tokenMeasured: cost.tokenMeasured + Number(row.contextTokenCount !== null),
          tokens: cost.tokens + (row.contextTokenCount ?? 0)
        }), { measured: 0, codePoints: 0, tokenMeasured: 0, tokens: 0 })
      },
      metadata: build.metadata,
      executions: timings.reduce<Record<ExecutionRow['status'], number>>((counts, row) => {
        counts[row.status] += 1;
        return counts;
      }, { ok: 0, timeout: 0, error: 0, skipped: 0 })
    };
  });
  const baseline = sections.find((section) => section.strategy === 'structure');
  if (!baseline) throw new Error('missing_structure_baseline');
  const unmeasuredGroup = (group: typeof baseline.summary.overall) => ({
    ...group, recall: null, precision: null, mrr: null, ndcg: null, covered: null, coverage: null
  });
  const projection = ({ quality, ...section }: typeof sections[number]) => ({
    ...section,
    summary: section.skippedReason ? {
      ...section.summary,
      overall: unmeasuredGroup(section.summary.overall),
      groups: Object.fromEntries(Object.entries(section.summary.groups)
        .map(([name, group]) => [name, unmeasuredGroup(group)]))
    } : section.summary,
    regressions: quality.filter((row, index) => baseline.quality[index]?.score?.covered
      && row.status === 'ok' && !row.score?.covered).map((row) => row.queryId),
    gains: quality.filter((row, index) => row.score?.covered
      && baseline.quality[index]?.status === 'ok' && !baseline.quality[index]?.score?.covered).map((row) => row.queryId)
  });
  const fixture = sections.find((section) => section.strategy === 'semantic-fixture');
  const official = sections.filter((section) => section.strategy !== 'semantic-fixture');
  return {
    quality: sections.flatMap((section) => section.quality),
    report: {
      schema: 'chunking-report-v1',
      snapshotDigest: plan.snapshotDigest,
      questionDigest: plan.questionDigest,
      scorerVersion: plan.scorerVersion,
      matrixComplete: official.every((section) => section.summary.complete),
      denominator: { planned: queries.length, scored: plan.scoredCount, unsupported: queries.length - plan.scoredCount },
      strategies: official.map((section) => {
        const result = projection(section);
        if (section.strategy === 'structure') return { ...result, comparison: null };
        const comparison = section.skippedReason
          ? { candidate: false, reasons: [section.skippedReason], coverageDelta: null, regressedGroups: [], p95Ratio: null }
          : compareStrategies(baseline.summary, section.summary);
        return { ...result, comparison };
      }),
      semanticFixture: fixture ? projection(fixture) : null,
      unmeasured: [
        ...(fixture ? ['real_semantic_embeddings'] : []),
        ...(!plan.tokenizer.available ? ['tokenizer_unavailable'] : []),
        'live_answer_quality', 'faithfulness', 'provider_cost', 'live_latency', 'holdout'
      ]
    }
  };
}
