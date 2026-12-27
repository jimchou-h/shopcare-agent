import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BenchActual, BenchIndex } from '../scripts/bench/vector-backend';
import type { VectorDataOptions, VectorQueryGroup, VectorRow } from '../scripts/bench/vector-data';
import { buildProtocol } from '../scripts/bench/vector-plan';
import { verifyRecoveredQueries, type SourceSnapshot } from '../scripts/bench/vector-recovery';
import { loadBenchRecovery, renderBenchmarkReport } from '../scripts/bench/vector-report';
import { runBenchmark, type BenchRunManifest } from '../scripts/bench/vector-run';
import type { AppSample, WorkerRequest } from '../scripts/bench/vector-worker';
import { removeTempDir } from './support/temp';

const fixture = vi.hoisted(() => ({
  abort: new AbortController(),
  interrupt10k: false,
  badPhase: false,
  failNextTuningQuery: false,
  readEvidence: undefined as ((path: string, content: string) => string) | undefined,
  missingApp: undefined as (16 | 32 | undefined),
  recall: 'first' as 'first' | 'second' | 'none',
  consumed: new Set<string>()
}));
const fingerprint = 'a'.repeat(64);
const runId = '0123456789abcdef';
const replayId = 'fedcba9876543210';
const rowId = (row: number) => `vec-${String(row).padStart(7, '0')}`;
const hits = Array.from({ length: 5 }, (_, row) => ({ id: rowId(row), score: 1 - row / 10 }));
const worse = hits.map((hit, row) => ({ ...hit, id: rowId(5 + row) }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...real,
    readFile: async (...args: Parameters<typeof real.readFile>) => {
      const content = await real.readFile(...args);
      const [path] = args;
      return typeof path === 'string' && typeof content === 'string' && fixture.readEvidence
        ? fixture.readEvidence(path, content)
        : content;
    }
  };
});

function fixtureQueries(_options: VectorDataOptions, group: VectorQueryGroup, count: number): VectorRow[] {
  return Array.from({ length: count }, (_, query) => ({ id: `${group}-${query}`, vector: Float32Array.of(1, 0, 0) }));
}

function actualFor(index: BenchIndex, size: number, dimension: number, physicalName: string): BenchActual {
  return {
    backend: index.kind === 'memory' ? 'memory' : 'milvus',
    index,
    fingerprint,
    metric: 'COSINE',
    count: size,
    dimension,
    physicalName,
    ...(index.kind !== 'memory' && { indexedRows: size, totalRows: size, indexState: 'Finished' })
  };
}

vi.mock('../scripts/bench/vector-data.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../scripts/bench/vector-data.js')>();
  return {
    ...real,
    createVectorData: (options: VectorDataOptions) => ({
      ...options,
      fingerprint,
      rowId,
      hasRowId: (id: string) => real.isVectorRowId(id, options.size),
      queries: (group: VectorQueryGroup, count: number) => fixtureQueries(options, group, count)
    }),
    generateVectorQueries: fixtureQueries,
    writeVectorData: async () => undefined
  };
});

vi.mock('../scripts/bench/vector-score.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../scripts/bench/vector-score.js')>();
  return {
    ...real,
    createExactReference: (_data: unknown, queries: readonly VectorRow[]) => new Map(queries.map(({ id }) => [id, {
      ranked: hits, requiredIds: hits.slice(0, 4).map((hit) => hit.id), boundaryIds: [hits[4]!.id], expectedCount: hits.length
    }]))
  };
});

vi.mock('../scripts/bench/vector-instance.js', () => {
  const sample = async () => ({
    sampledAt: new Date().toISOString(), method: 'fixture', components: { milvus: 1, etcd: 1, minio: 1 }, totalBytes: 3
  });
  return {
    startBenchInstance: async ({ runId: id }: { runId: string }) => ({
      identity: { runId: id },
      loadCollection: async () => undefined,
      releaseCollection: async () => undefined,
      deleteCollection: async () => undefined,
      sampleMemory: sample,
      sampleDisk: sample
    }),
    cleanupBenchInstance: async () => ({ status: 'cleaned' })
  };
});

vi.mock('../scripts/bench/vector-backend.js', () => ({
  buildBenchCollection: async (instance: { identity: { runId: string } }, name: string, data: VectorDataOptions, index: BenchIndex) => {
    const physicalName = `bench_${instance.identity.runId}_${name}`;
    return {
      target: { physicalName, address: '127.0.0.1:19530' },
      actual: actualFor(index, data.size, data.dimension, physicalName),
      phases: { totalMs: 1 }
    };
  }
}));

vi.mock('../scripts/bench/vector-process.js', () => ({
  startBenchWorker: () => {
    const samples: AppSample[] = [];
    let actual: BenchActual;
    const sample = (): AppSample => ({
      sampledAt: new Date().toISOString(), bytes: 1, method: 'node.process.memoryUsage.rss', processPeakBytes: 1
    });
    return {
      samples,
      prepare: async (request: Extract<WorkerRequest, { kind: 'prepare' }>) => {
        actual = actualFor(request.index, request.size, request.dimension, request.target?.physicalName ?? 'memory');
        return { data: {
          actual,
          phases: { prepareMs: 1 },
          corpusBytes: request.size * request.dimension * 4,
          baseline: sample(),
          afterPrepare: sample()
        } };
      },
      query: async ({ queries, concurrency }: Extract<WorkerRequest, { kind: 'queries' }>) => {
        const group = queries[0]!.id.split('-')[0]!;
        const { index } = actual;
        const scanIndex = index.kind === 'hnsw' && actual.physicalName.includes('_tuning_') ? index : undefined;
        if (group === 'holdout' || group === 'tuning') {
          fixture.consumed.add(`${group}:${actual.count}:${scanIndex?.m ?? index.kind}`);
        }
        if (group === 'holdout' && actual.count === 10_000 && fixture.interrupt10k) {
          fixture.abort.abort();
        }
        if (fixture.missingApp === undefined || scanIndex?.m !== fixture.missingApp || scanIndex.ef !== 256) samples.push(sample());
        const wrongPhaseIdentity = fixture.badPhase && scanIndex?.ef === 256 && group === 'warmup';
        const lowRecall = group === 'tuning' && (fixture.recall === 'none' || (fixture.recall === 'second' && scanIndex?.m === 16));
        const failQuery = fixture.failNextTuningQuery && group === 'tuning' && scanIndex?.m === 16 && scanIndex.ef === 256 && concurrency === 8;
        if (failQuery) fixture.failNextTuningQuery = false;
        const observedHits = lowRecall ? worse : hits;
        const observations = queries.map(({ id }, position) => {
          const failed = failQuery && position === 0;
          return {
            queryId: id,
            durationMs: scanIndex?.ef ?? 5,
            status: failed ? 'error' as const : 'ok' as const,
            hits: failed ? [] : observedHits,
            actual: wrongPhaseIdentity ? { ...actual, physicalName: 'wrong' } : actual
          };
        });
        return { data: { wallMs: 1_000, observations } };
      },
      close: async () => undefined
    };
  }
}));

beforeEach(() => {
  fixture.abort = new AbortController();
  fixture.interrupt10k = false;
  fixture.badPhase = false;
  fixture.failNextTuningQuery = false;
  fixture.readEvidence = undefined;
  fixture.missingApp = undefined;
  fixture.recall = 'first';
  fixture.consumed.clear();
});

const standard = { kind: 'run', profile: 'standard' } as const;
const read = async <T>(directory: string, name: string): Promise<T> =>
  JSON.parse(await readFile(join(directory, name), 'utf8')) as T;
const write = async (directory: string, name: string, value: unknown) =>
  writeFile(join(directory, name), JSON.stringify(value));

const nonWinner = 'n100000_tuning_hnsw_m16_ec200_ef256_r1_c8';
const coverageFaults = {
  missing: undefined,
  duplicate: { repeat: 2 },
  wrongCombination: { concurrency: 4 }
};

function changeTuningEvidence(directory: string, fault: keyof typeof coverageFaults) {
  const manifestPath = join(directory, 'run.json');
  const roundPath = join(directory, 'rounds', `${nonWinner}.json`);
  const adjustment = coverageFaults[fault];
  // 替换组合时让清单和该轮原始记录一致，验证固定轮次本身的覆盖判断。
  return vi.fn((path: string, content: string): string => {
    if (path === manifestPath) {
      const manifest = JSON.parse(content) as BenchRunManifest;
      const rounds = manifest.rounds.flatMap((round) => {
        if (round.roundId !== nonWinner) return [round];
        return adjustment ? [{ ...round, ...adjustment }] : [];
      });
      return JSON.stringify({ ...manifest, rounds });
    }
    if (path === roundPath && adjustment) {
      const round = JSON.parse(content) as Record<string, unknown>;
      return JSON.stringify({ ...round, ...adjustment });
    }
    return content;
  });
}

describe('标准基准证据门禁', () => {
  it.each(['missing', 'duplicate', 'wrongCombination', 'queryError'] as const)('执行锁前拒绝非胜选 ef=256 轮次异常 %s', async (fault) => {
    const root = await mkdtemp(join(tmpdir(), 'shopcare-gates-'));
    try {
      const directory = join(root, runId);
      const view = fault === 'queryError' ? undefined : changeTuningEvidence(directory, fault);
      fixture.readEvidence = view;
      fixture.failNextTuningQuery = fault === 'queryError';

      const run = await runBenchmark(directory, runId, standard, fixture.abort.signal);
      expect(run.status).toBe('incomplete');
      expect(run.errors).toContain('bench_tuning_evidence_incomplete');
      expect(run.errors.some((problem) => problem.startsWith('bench_report_tuning_coverage:') && problem.includes('ef=256'))).toBe(true);
      expect(run.candidateLock).toBeUndefined();
      expect(fixture.consumed).toEqual(new Set(['tuning:100000:16']));
      await expect(readFile(join(directory, 'candidate-lock.json'))).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(readFile(join(directory, 'inputs/100000/holdout-truth.json'))).rejects.toMatchObject({ code: 'ENOENT' });
      if (view) {
        expect(view.mock.calls.filter(([path]) => path === join(directory, 'run.json'))).toHaveLength(1);
      }

      const report = await renderBenchmarkReport(directory);
      expect(report.complete).toBe(false);
      expect(report.selectedTuning).toBeUndefined();
      expect(report.rounds).toHaveLength(fault === 'missing' ? 23 : 24);
      expect(report.rounds.every(({ summary }) => summary?.denominator === 5_000)).toBe(true);
      expect(report.rounds.find(({ roundId }) => roundId === 'n100000_tuning_hnsw_m16_ec200_ef32_r1_c8')?.summary)
        .toMatchObject({ complete: true, numerator: 5_000, denominator: 5_000 });

      const affected = report.rounds.find(({ roundId }) => roundId === nonWinner);
      if (fault === 'missing') {
        expect(affected).toBeUndefined();
      } else if (fault === 'duplicate') {
        expect(affected).toMatchObject({ repeat: 2, concurrency: 8, summary: { complete: true } });
        expect(report.rounds.find(({ roundId }) => roundId === 'n100000_tuning_hnsw_m16_ec200_ef256_r2_c8'))
          .toMatchObject({ repeat: 2, concurrency: 8, summary: { complete: true } });
      } else if (fault === 'wrongCombination') {
        expect(affected).toMatchObject({ repeat: 1, concurrency: 4, summary: { complete: true } });
      } else {
        expect(fixture.failNextTuningQuery).toBe(false);
        expect(affected?.summary).toMatchObject({
          complete: false,
          planned: 1_000,
          failed: 1,
          numerator: 4_995,
          denominator: 5_000,
          statusCounts: { error: 1 }
        });
      }
    } finally {
      removeTempDir(root);
    }
  }, 60_000);

  it.each(['badPhase', 'missingApp', 'missingAppSecond'] as const)('非获胜点缺证 %s 时执行不锁定也不消费独立集', async (failure) => {
    const root = await mkdtemp(join(tmpdir(), 'shopcare-gates-'));
    try {
      fixture.badPhase = failure === 'badPhase';
      if (failure !== 'badPhase') fixture.missingApp = failure === 'missingApp' ? 16 : 32;
      if (failure === 'missingAppSecond') fixture.recall = 'second';
      const directory = join(root, runId);
      const run = await runBenchmark(directory, runId, standard, fixture.abort.signal);
      expect(run.status).toBe('incomplete');
      expect(run.errors).toContain('bench_tuning_evidence_incomplete');
      expect(run.rounds.filter(({ group }) => group === 'tuning')).toHaveLength(failure === 'missingAppSecond' ? 48 : 24);
      expect(run.candidateLock).toBeUndefined();
      const expected = failure === 'missingAppSecond' ? ['tuning:100000:16', 'tuning:100000:32'] : ['tuning:100000:16'];
      expect(fixture.consumed).toEqual(new Set(expected));
      await expect(readFile(join(directory, 'candidate-lock.json'))).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(readFile(join(directory, 'inputs/100000/holdout-truth.json'))).rejects.toMatchObject({ code: 'ENOENT' });
      const report = await renderBenchmarkReport(directory);
      expect(report.complete).toBe(false);
      expect(report.selectedTuning).toBeUndefined();
    } finally {
      removeTempDir(root);
    }
  }, 90_000);

  it.each(['second', 'none'] as const)('首批无合格点扩展到 M32，继续记录 %s 对照', async (recall) => {
    const root = await mkdtemp(join(tmpdir(), 'shopcare-gates-'));
    try {
      fixture.recall = recall;
      fixture.interrupt10k = recall === 'second';
      const directory = join(root, runId);
      const run = await runBenchmark(directory, runId, standard, fixture.abort.signal);
      expect(run.rounds.filter(({ group }) => group === 'tuning')).toHaveLength(48);
      expect(run.candidateLock).toMatchObject({ qualified: recall === 'second', index: { m: recall === 'second' ? 32 : 16, ef: 32 } });
      expect(await read(directory, 'candidate-lock.json')).toEqual(run.candidateLock);
      expect(fixture.consumed.has('holdout:100000:hnsw')).toBe(true);
      const report = await renderBenchmarkReport(directory);
      expect(report.selectedTuning?.qualified).toBe(recall === 'second');
      expect(report.scales.find(({ size }) => size === 100_000)).toMatchObject({ complete: true, qualifies: recall === 'second' });
      if (recall === 'none') {
        expect(report.complete).toBe(true);
        expect(report.scales.every(({ complete, qualifies }) => complete && !qualifies)).toBe(true);
        await write(directory, 'run.json', {
          ...run,
          status: 'incomplete',
          rounds: run.rounds.filter(({ size, repeat }) => size === 100_000 || repeat < 3)
        });
      }
      const sources = await read<SourceSnapshot>(directory, 'sources.json');
      await expect(loadBenchRecovery(directory, runId, sources)).resolves.toMatchObject({
        candidateLock: { qualified: recall === 'second' }
      });
    } finally {
      removeTempDir(root);
    }
  }, 90_000);

  it('原始证据可恢复而伪造的缓存、漏轮、重复补位和错组合无法补跑', async () => {
    const root = await mkdtemp(join(tmpdir(), 'shopcare-gates-'));
    try {
      fixture.interrupt10k = true;
      const directory = join(root, runId);
      const source = await runBenchmark(directory, runId, standard, fixture.abort.signal);
      expect(source.status).toBe('incomplete');
      expect(source.candidateLock).toMatchObject({ qualified: true, index: { m: 16, ef: 32 } });
      expect(fixture.consumed.has('tuning:100000:32')).toBe(false);
      const storedManifest = await read<BenchRunManifest>(directory, 'run.json');
      const sources = await read<SourceSnapshot>(directory, 'sources.json');
      await expect(readFile(join(directory, 'recomputed.json'))).rejects.toMatchObject({ code: 'ENOENT' });
      const selected = await loadBenchRecovery(directory, runId, sources);
      expect(selected.originalScale).toMatchObject({ size: 100_000, complete: true, exactBaseline: 'consistent' });
      const holdout = selected.dataset.querySets.find(({ group }) => group === 'holdout')!;
      const truth = await readFile(join(directory, holdout.truthPath!));
      expect(() => verifyRecoveredQueries(selected, holdout, truth)).not.toThrow();
      expect(() => verifyRecoveredQueries(selected, { ...holdout, queryIds: [...holdout.queryIds].reverse() }, truth))
        .toThrow('bench_recovery_query_plan_mismatch');

      await expect(loadBenchRecovery(directory, runId, { ...sources, head: 'other' }))
        .rejects.toThrow('bench_recovery_original_identity_mismatch');
      const changedSources = {
        ...sources,
        files: sources.files.map((file) => (
          file.path === 'scripts/bench/vector-score.ts' ? { ...file, sha256: 'b'.repeat(64) } : file))
      };
      await expect(loadBenchRecovery(directory, runId, changedSources)).rejects.toThrow('bench_recovery_measurement_source_mismatch');

      const omitted = storedManifest.rounds.find(({ group, index, repeat, concurrency }) =>
        group === 'tuning' && index.kind === 'hnsw' && index.ef === 256 && repeat === 1 && concurrency === 8)!;
      const other = storedManifest.rounds.find(({ group, index, repeat, concurrency }) =>
        group === 'tuning' && index.kind === 'hnsw' && index.ef === 256 && repeat === 2 && concurrency === 8)!;
      const different = { ...omitted, concurrency: 4 };
      const kept = storedManifest.rounds.filter((round) => round !== omitted);
      for (const rounds of [kept, [...kept, other], [...kept, different]]) {
        await write(directory, 'run.json', { ...storedManifest, rounds });
        const report = await renderBenchmarkReport(directory);
        expect(report.problems).toContain('bench_report_tuning_lock_unverified');
        expect(report.selectedTuning).toBeUndefined();
        await write(directory, 'recomputed.json', { complete: true, rounds: storedManifest.rounds });
        await expect(loadBenchRecovery(directory, runId, sources)).rejects.toThrow('bench_recovery_original_tuning_incomplete');
      }

      await write(directory, 'run.json', storedManifest);
      const originalRound = await readFile(join(directory, omitted.path));
      const failedRound = JSON.parse(originalRound.toString('utf8')) as Record<string, unknown>;
      await write(directory, omitted.path, { ...failedRound, status: 'incomplete' });
      await expect(loadBenchRecovery(directory, runId, sources)).rejects.toThrow('bench_recovery_original_tuning_incomplete');
      await writeFile(join(directory, omitted.path), originalRound);

      const firstGroup = storedManifest.groups.find(({ group }) => group === 'tuning')!;
      await write(directory, 'run.json', {
        ...storedManifest, groups: [...storedManifest.groups, { ...firstGroup, index: { ...firstGroup.index, m: 32 } }]
      });
      expect((await renderBenchmarkReport(directory)).problems).toContain('bench_report_tuning_unexpected_expansion');
      await write(directory, 'run.json', storedManifest);

      const planFile = await read<Record<string, unknown>>(directory, 'plan.json');
      await write(directory, 'plan.json', { ...planFile, selection: { ...buildProtocol('standard').selection, minRecall: 1 } });
      expect((await renderBenchmarkReport(directory, storedManifest)).problems).toContain('bench_report_frozen_plan_mismatch');
      await expect(loadBenchRecovery(directory, runId, sources)).rejects.toThrow('bench_recovery_original_identity_mismatch');
      await write(directory, 'plan.json', planFile);

      await write(directory, 'run.json', { ...storedManifest, rounds: kept });
      const replayDirectory = join(root, replayId);
      fixture.consumed.clear();
      await expect(runBenchmark(replayDirectory, replayId, { ...standard, recover10k: runId }, new AbortController().signal))
        .rejects.toThrow('bench_recovery_original_tuning_incomplete');
      await expect(readFile(join(replayDirectory, 'run.json'))).rejects.toMatchObject({ code: 'ENOENT' });
      expect(fixture.consumed.size).toBe(0);
      await write(directory, 'run.json', storedManifest);
      await writeFile(join(directory, 'recomputed.json'), 'invalid stale cache');

      await write(directory, 'candidate-lock.json', { ...source.candidateLock, lockedAt: '2026-12-26T12:00:00.000Z' });
      expect((await renderBenchmarkReport(directory, storedManifest)).problems).toContain('bench_report_tuning_lock_unverified');
      await expect(loadBenchRecovery(directory, runId, sources)).rejects.toThrow('bench_recovery_original_lock_mismatch');
      await writeFile(join(directory, 'candidate-lock.json'), selected.lockBytes);

      fixture.abort = new AbortController();
      fixture.interrupt10k = false;
      fixture.consumed.clear();
      const replay = await runBenchmark(replayDirectory, replayId, { ...standard, recover10k: runId }, fixture.abort.signal);
      expect(replay.status).toBe('complete');
      expect(replay.plan.sizes).toEqual([10_000]);
      expect(replay.candidateLock).toEqual(storedManifest.candidateLock);
      expect(fixture.consumed).toEqual(new Set(['holdout:10000:memory', 'holdout:10000:flat', 'holdout:10000:hnsw']));
      const report = await renderBenchmarkReport(replayDirectory);
      expect(report.complete).toBe(true);
      expect(report.recovery?.evidence?.originalScale).toEqual(selected.originalScale);
      expect(await read(directory, 'run.json')).toEqual(storedManifest);
      const reportPlan = await read<BenchRunManifest>(replayDirectory, 'run.json');
      const drift = { ...reportPlan, plan: { ...reportPlan.plan, selection: { ...reportPlan.plan.selection, minRecall: 1 } } };
      await write(replayDirectory, 'run.json', drift);
      const rejected = await renderBenchmarkReport(replayDirectory);
      expect(rejected.problems).toContain('bench_report_frozen_plan_mismatch');
      expect(rejected.scales[0]).toMatchObject({ hnswRecall: 1, qualifies: false });
    } finally {
      removeTempDir(root);
    }
  }, 120_000);
});
