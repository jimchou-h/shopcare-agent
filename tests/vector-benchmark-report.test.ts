import { mkdtemp, readFile, writeFile, mkdir, unlink, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { buildProtocol, matchesFrozenProtocol } from '../scripts/bench/vector-plan.js';
import { createVectorData, fingerprintQueries } from '../scripts/bench/vector-data.js';
import { createExactReference, selectTuningCandidate, summarizeRound } from '../scripts/bench/vector-score.js';
import { renderBenchmarkReport } from '../scripts/bench/vector-report.js';

it('调参锁只采用完整合格点，并按并发一的 P95 中位数、ef 与 M 排序', () => {
  const data = createVectorData({ size: 6, dimension: 3, seed: 42 });
  const [query] = data.queries('tuning', 1);
  const reference = createExactReference(data, [query!]);
  const hits = reference.get(query!.id)!.ranked;
  const round = (durationMs: number) => summarizeRound({
    planQueryIds: [query!.id],
    reference,
    isKnownId: data.hasRowId,
    timeoutMs: 2000,
    wallMs: 2010,
    observations: [{ queryId: query!.id, status: 'ok', hits, durationMs }]
  });
  const point = (m: number, ef: number, times: readonly number[]) => ({
    index: { m, ef, efConstruction: 200 },
    rounds: [...times.map((duration) => ({ concurrency: 1, summary: round(duration) })),
      ...times.map((duration) => ({ concurrency: 8, summary: round(duration + 10) }))]
  });
  const incomplete = point(16, 32, [1, 1, 1]);
  incomplete.rounds[0] = { concurrency: 1, summary: { ...round(1), complete: false } };
  const points = [incomplete, point(32, 128, [2, 3, 66]), point(16, 64, [3, 3, 50]), point(32, 64, [1, 3, 99])];
  expect(selectTuningCandidate(points)).toMatchObject({ qualified: true, index: { m: 16, ef: 64 }, medianP95Ms: 3 });
  expect(selectTuningCandidate([incomplete])).toMatchObject({ qualified: false });
});

it('复算从冻结清单结算遗漏、回退或伪成功，并输出部分证据和曲线文件', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'shopcare-vector-report-'));
  const plan = buildProtocol('smoke');
  const data = createVectorData({ size: 1000, dimension: plan.dimension, seed: plan.seed });
  const queries = data.queries('holdout', plan.queryCounts.holdout);
  const truth = createExactReference(data, queries);
  const queryIds = queries.map((query) => query.id);
  const index = { kind: 'memory' };
  const actual = {
    backend: 'memory',
    index,
    metric: 'COSINE',
    dimension: data.dimension,
    count: data.size,
    fingerprint: data.fingerprint,
    physicalName: 'memory'
  };
  const truthPath = 'inputs/1000/holdout-truth.json';
  const path = 'rounds/round-memory.json';
  const observed = queries.slice(0, 3).map(({ id }, i) => ({
    queryId: id,
    status: i === 1 ? 'fallback' : 'ok',
    durationMs: 2,
    hits: truth.get(id)!.ranked,
    actual: i === 2 ? { ...actual, physicalName: 'wrong' } : actual
  }));
  const round = {
    roundId: 'round-memory',
    group: 'holdout',
    size: data.size,
    index,
    repeat: 1,
    concurrency: 1,
    path,
    planQueryIds: queryIds,
    observations: observed,
    wallMs: 30,
    timeoutMs: 2000,
    physicalName: 'memory',
    status: 'complete'
  };
  const sample = (second: number, milvus: number, etcd: number, minio: number) => ({
    sampledAt: `2026-12-26T00:00:0${second}.000Z`, method: 'fixture', components: { milvus, etcd, minio }
  });
  const first = sample(1, 320, 50, 20);
  const second = sample(2, 250, 100, 35);
  const outside = sample(5, 2000, 3000, 4000);
  const resources = {
    app: { storage: { beforeBytes: 11, afterBytes: 22, method: 'fixture' }, samples: [], queryWindows: [] },
    database: {
      status: 'measured',
      baseline: first,
      buildSamples: [first],
      querySamples: [first, second, outside],
      queryWindows: [{ roundId: round.roundId, start: first.sampledAt, end: second.sampledAt }],
      diskBefore: first,
      diskAfter: second
    }
  };
  const manifest = {
    runId: 'aaaaaaaaaaaaaaaa',
    profile: plan.profile,
    status: 'complete',
    startedAt: '2026-12-26T00:00:00.000Z',
    plan,
    datasets: [{
      size: data.size,
      dimensions: data.dimension,
      seed: data.seed,
      fingerprint: data.fingerprint,
      querySets: [{ group: 'holdout', count: queries.length, fingerprint: fingerprintQueries(queries), queryIds, truthPath }],
      generationMs: 1,
      referenceMs: 2
    }],
    rounds: [round],
    groups: [{ size: data.size, index: { kind: 'flat' }, group: 'holdout', resources, status: 'incomplete' }],
    errors: [],
    optionalMillion: 'not_run'
  };
  try {
    await mkdir(join(directory, 'rounds'));
    await mkdir(join(directory, 'inputs', '1000'), { recursive: true });
    await writeFile(join(directory, truthPath), JSON.stringify([...truth]));
    await writeFile(join(directory, path), JSON.stringify(round));
    await writeFile(join(directory, 'run.json'), JSON.stringify(manifest));
    await writeFile(join(directory, 'plan.json'), JSON.stringify(plan));
    const report = await renderBenchmarkReport(directory);
    expect(report.rounds[0]?.summary).toMatchObject({
      numerator: 5,
      denominator: 320,
      succeeded: 1,
      missingTiming: 61,
      complete: false,
      statusCounts: { ok: 1, fallback: 1, configuration_mismatch: 1, not_executed: 61 }
    });
    expect(report.complete).toBe(false);
    expect(report.resources[0]).toMatchObject({ database: {
      memory: { queryWindows: [{ peak: { totalBytes: 390, perComponent: { milvus: 320, etcd: 100, minio: 35 } } }] },
      disk: { deltaByComponent: { milvus: -70, etcd: 50, minio: 15 }, totalDeltaBytes: -5 }
    } });
    expect(await readFile(join(directory, 'summary.md'), 'utf8')).toMatch(/证据不完整/u);
    expect(await readFile(join(directory, 'tuning.svg'), 'utf8')).toMatch(/<svg/u);
    const recovered = await renderBenchmarkReport(directory, {
      ...manifest,
      profile: 'standard',
      plan: { ...buildProtocol('standard'), sizes: [10_000] },
      datasets: [],
      rounds: [],
      groups: [],
      recovery: {
        sourceRunId: 'bbbbbbbbbbbbbbbb',
        sourceAggregateSha256: '0'.repeat(64),
        sourceLockSha256: '0'.repeat(64),
        measurementSourceSha256: '0'.repeat(64)
      }
    });
    expect(recovered.complete).toBe(false);
    expect(recovered.problems).toContain('bench_report_recovery_unverified');
  } finally {
    for (const name of ['run.json', 'plan.json', truthPath, path, 'summary.md', 'tuning.svg', 'recomputed.json']) {
      await unlink(join(directory, name)).catch(() => undefined);
    }
    for (const name of ['rounds', 'inputs/1000', 'inputs']) {
      await rmdir(join(directory, name)).catch(() => undefined);
    }
    await rmdir(directory);
  }
});

it('冻结协议逐字段拒绝漂移且只兼容实测旧冒烟缺少 IPC 预算说明', () => {
  const plan = buildProtocol('standard');
  const amendments = [
    { topK: 6 }, { tieTolerance: 0 }, { timeoutMs: 10_000 }, { prepareTimeoutMs: 10_000 },
    { concurrency: [1] }, { repeats: 4 }, { queryCounts: { ...plan.queryCounts, holdout: 999 } },
    { fixedHnsw: { ...plan.fixedHnsw, ef: 32 } }, { tuning: { ...plan.tuning, efValues: [32, 64] } },
    { selection: { ...plan.selection, minRecall: 1 } }, { selection: { ...plan.selection, tieBreaks: ['ef'] } }
  ];
  expect(matchesFrozenProtocol(plan, buildProtocol('standard'), '0123456789abcdef')).toBe(true);
  for (const change of amendments) {
    expect(matchesFrozenProtocol({ ...plan, ...change }, plan, '0123456789abcdef'), JSON.stringify(change)).toBe(false);
  }
  const smoke = buildProtocol('smoke');
  const { workerRoundBudget: _description, ...oldSmoke } = smoke;
  expect(matchesFrozenProtocol(oldSmoke, smoke, '5a0ce001dec26002')).toBe(true);
  expect(matchesFrozenProtocol(oldSmoke, smoke, '0123456789abcdef')).toBe(false);
  expect(matchesFrozenProtocol({ ...oldSmoke, workerRoundBudget: 'drifted' }, smoke, '5a0ce001dec26002')).toBe(false);
});
