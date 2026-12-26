import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { buildProtocol } from './vector-plan.js';
import { fingerprintBenchIndex } from './vector-score.js';

const digestSchema = z.string().regex(/^[0-9a-f]{64}$/);
const sourceFileSchema = z.object({ path: z.string(), sha256: digestSchema });
const sourceSchema = z.object({ head: z.string(), aggregateSha256: digestSchema, files: z.array(sourceFileSchema) });
export type SourceSnapshot = z.infer<typeof sourceSchema>;

const indexParams = z.object({ m: z.number().int(), efConstruction: z.number().int(), ef: z.number().int() });
const indexSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('memory') }),
  z.object({ kind: z.literal('flat') }),
  indexParams.extend({ kind: z.literal('hnsw') })
]);
const lockSchema = z.object({
  index: indexParams,
  qualified: z.boolean(),
  recall: z.number().min(0).max(1),
  medianP95Ms: z.number().nonnegative().nullable(),
  indexFingerprint: digestSchema,
  lockedAt: z.string(),
  tuningPhysicalName: z.string()
});
const querySetSchema = z.object({
  group: z.enum(['holdout', 'readiness', 'first', 'warmup', 'tuning']),
  count: z.number().int().positive(),
  fingerprint: digestSchema,
  queryIds: z.array(z.string()),
  truthPath: z.string().optional()
});
const sourceDatasetSchema = z.object({
  size: z.number(), dimensions: z.number(), seed: z.number(), fingerprint: digestSchema, querySets: z.array(querySetSchema)
});
const stateSchema = z.object({
  runId: z.string(),
  profile: z.literal('standard'),
  status: z.literal('incomplete'),
  plan: z.unknown(),
  cleanup: z.object({ status: z.literal('cleaned') }),
  source: z.object({ head: z.string(), aggregateSha256: digestSchema, fileCount: z.number() }),
  candidateLock: lockSchema,
  datasets: z.array(sourceDatasetSchema)
});
const reportSchema = z.object({
  scales: z.array(z.object({ size: z.number(), complete: z.boolean(), exactBaseline: z.string() })),
  rounds: z.array(z.object({
    size: z.number(),
    group: z.string(),
    status: z.string(),
    index: indexSchema,
    repeat: z.number(),
    concurrency: z.number(),
    summary: z.object({ complete: z.boolean(), planned: z.number(), succeeded: z.number(), denominator: z.number() }).nullable(),
    problems: z.array(z.string())
  }))
});

export interface BenchRecovery {
  provenance: {
    sourceRunId: string;
    sourceAggregateSha256: string;
    sourceLockSha256: string;
    measurementSourceSha256: string;
    replayMeasurementSourceSha256?: string;
    workerRepairFiles?: WorkerRepairFile[];
  };
  candidateLock: z.infer<typeof lockSchema>;
  lockBytes: Buffer;
  dataset: z.infer<typeof sourceDatasetSchema>;
  truthSha256: string;
}

interface WorkerRepairFile {
  path: string;
  sourceSha256: string;
  replaySha256: string;
}

// 原运行、原锁和经复验的每个计量源码版本均须按内容摘要吻合。
const repairedRun = {
  runId: '57a0da0120261226',
  sourceSha256: '0fcb2645f0c86ae206fe503133ac33fb7f050295c313b2cfb073ebab12148afe',
  lockSha256: '061b04e2012b6675a52dfc08f0a6f91b32ee6acad0f39aff638934417c1f79b8',
  revisions: [
    [
      {
        path: 'scripts/bench/vector-backend.ts',
        sourceSha256: '1940fd8eb2d25577d56fcb3beeda60ec32a8ff77560e703f7f4994962e653ef4',
        replaySha256: 'b7f96b1831469252449826da13499fc7274d42719717515aa4e52a5aee566277'
      },
      {
        path: 'scripts/bench/vector-process.ts',
        sourceSha256: '34fa0d45030a2024eb0920f958f6a0096329ca5c88fa614c5199aa4297a5a705',
        replaySha256: '9c5b5b88119557992d7c7859ae48a7eb430f54a23fe26fae1a5c93e2f2f46507'
      }
    ],
    [
      {
        path: 'scripts/bench/vector-backend.ts',
        sourceSha256: '1940fd8eb2d25577d56fcb3beeda60ec32a8ff77560e703f7f4994962e653ef4',
        replaySha256: '1a591333c0ddc40ec4ebd7efee6c66af0767619497c341e3207ef4d0878a07f6'
      },
      {
        path: 'scripts/bench/vector-data.ts',
        sourceSha256: '20a86a1c10cd46088f011357cf6416d33fe773efb00a46d6dc6e804ba74c7614',
        replaySha256: '8f2d3d6fa40dc1c4e8c133fd668cb384a38c75341e598105be7800d811c65dd0'
      },
      {
        path: 'scripts/bench/vector-instance.ts',
        sourceSha256: 'b31e8643bb5ea6b58cc2a4feb686ce26e073b8d0573afeb2d6dbf6ec46b4574d',
        replaySha256: '9f1adf34317c6182601f3e387b4c5d120f3b0fedff29dd8e3497152185fd0016'
      },
      {
        path: 'scripts/bench/vector-process.ts',
        sourceSha256: '34fa0d45030a2024eb0920f958f6a0096329ca5c88fa614c5199aa4297a5a705',
        replaySha256: '9c5b5b88119557992d7c7859ae48a7eb430f54a23fe26fae1a5c93e2f2f46507'
      },
      {
        path: 'scripts/bench/vector-round.ts',
        sourceSha256: '115deac9a9d5e8dfa899cd51f8ed31278feb4fb9adb0e65dc12b6a4adda9046d',
        replaySha256: '2108b83edd516a2484652e7d12dd1fb83a4d8a4ba281a0c61055dbf49b994dc9'
      },
      {
        path: 'scripts/bench/vector-score.ts',
        sourceSha256: '1afad428cd5315901a47ab64cc31ca6e3d88f376aa4dc67b50e168d571b845ed',
        replaySha256: '5b4bebf3a81d7795049a9e3e2e6e698a9d3a070b4803d8c150ce0d71ad038d3c'
      },
      {
        path: 'scripts/bench/vector-worker.ts',
        sourceSha256: '851d64b363e5cdd03735e06b0b173a4fc353f4b128b7d83567ce3a06367bb274',
        replaySha256: '009662d70cc525216efdd69b9b77c8213ccfad25a52acb56709f38767da30fbe'
      }
    ]
  ] satisfies WorkerRepairFile[][]
};

function digest(content: Buffer | string): string {
  return createHash('sha256').update(content).digest('hex');
}

function parseEvidence<T>(bytes: Buffer, schema: z.ZodType<T>): T {
  try {
    return schema.parse(JSON.parse(bytes.toString('utf8')) as unknown);
  } catch {
    throw new Error('bench_recovery_evidence_invalid');
  }
}

async function readJson<T>(directory: string, file: string, schema: z.ZodType<T>): Promise<T> {
  try {
    return parseEvidence(await readFile(join(directory, file)), schema);
  } catch {
    throw new Error('bench_recovery_evidence_invalid');
  }
}

// CLI、报告和持久化可修复。适配器、SDK 锁定、数据、计分、负载进程和隔离配置须逐字节一致。
const orchestratorFiles = new Set([
  'scripts/bench/vector-plan.ts', 'scripts/bench/vector-recovery.ts', 'scripts/bench/vector-report.ts',
  'scripts/bench/vector-run.ts', 'scripts/bench/vector-store.ts'
]);

function measuredFiles(snapshot: SourceSnapshot) {
  return snapshot.files.filter(({ path }) => path.startsWith('src/') || path === 'pnpm-lock.yaml' ||
    path === 'package.json' || (path.startsWith('scripts/bench/') && !orchestratorFiles.has(path)));
}

export function verifyMeasurementSources(
  source: SourceSnapshot, current: SourceSnapshot, sourceRunId: string, lockSha256: string
) {
  const previous = measuredFiles(source);
  const candidate = measuredFiles(current);
  if (previous.length === 0 || previous.length !== candidate.length ||
    previous.some(({ path }, position) => candidate[position]?.path !== path)) {
    throw new Error('bench_recovery_measurement_source_mismatch');
  }
  const updated = previous.flatMap(({ path, sha256 }, position) => {
    const replaySha256 = candidate[position]!.sha256;
    return sha256 === replaySha256 ? [] : [{ path, sourceSha256: sha256, replaySha256 }];
  });
  if (updated.length && (sourceRunId !== repairedRun.runId || source.aggregateSha256 !== repairedRun.sourceSha256 ||
    lockSha256 !== repairedRun.lockSha256 || !repairedRun.revisions.some((files) => isDeepStrictEqual(updated, files)))) {
    throw new Error('bench_recovery_measurement_source_mismatch');
  }
  return {
    measurementSourceSha256: digest(JSON.stringify(previous)),
    ...(updated.length && { replayMeasurementSourceSha256: digest(JSON.stringify(candidate)), workerRepairFiles: updated })
  };
}

function verify100kCoverage(
  report: z.infer<typeof reportSchema>, lock: z.infer<typeof lockSchema>, plan: ReturnType<typeof buildProtocol>
): void {
  const scale = report.scales.find(({ size }) => size === plan.tuning.size);
  const rounds = report.rounds.filter(({ size, group }) => size === plan.tuning.size && group === 'holdout');
  const keys = new Set<string>();
  for (const { index, repeat, concurrency, status, summary, problems } of rounds) {
    const key = `${index.kind}:${repeat}:${concurrency}`;
    if (repeat < 1 || repeat > plan.repeats || !Number.isInteger(repeat) || !plan.concurrency.includes(concurrency) ||
      keys.has(key) || status !== 'complete' || !summary?.complete || problems.length > 0 ||
      summary.planned !== plan.queryCounts.holdout || summary.succeeded !== summary.planned ||
      summary.denominator !== plan.topK * summary.planned ||
      (index.kind === 'hnsw' && !isDeepStrictEqual(index, { kind: 'hnsw', ...lock.index }))) {
      throw new Error('bench_recovery_original_100k_incomplete');
    }
    keys.add(key);
  }
  if (!scale?.complete || scale.exactBaseline !== 'consistent' || keys.size !== 3 * plan.repeats * plan.concurrency.length) {
    throw new Error('bench_recovery_original_100k_incomplete');
  }
}

/** 补跑只读取既有证据。历史目录及其参数锁始终保留，100,000 条查询不在补跑计划内。 */
export async function loadBenchRecovery(
  directory: string, sourceRunId: string, current: SourceSnapshot
): Promise<BenchRecovery> {
  const state = await readJson(directory, 'run.json', stateSchema);
  const source = await readJson(directory, 'sources.json', sourceSchema);
  const report = await readJson(directory, 'recomputed.json', reportSchema);
  const originalPlan = buildProtocol('standard');
  if (state.runId !== sourceRunId || !isDeepStrictEqual(state.plan, originalPlan) || source.head !== current.head ||
    state.source.head !== source.head || state.source.aggregateSha256 !== source.aggregateSha256 ||
    state.source.fileCount !== source.files.length || digest(JSON.stringify(source.files)) !== source.aggregateSha256) {
    throw new Error('bench_recovery_original_identity_mismatch');
  }
  const lockBytes = await readFile(join(directory, 'candidate-lock.json'));
  const sourceLockSha256 = digest(lockBytes);
  const measurementSources = verifyMeasurementSources(source, current, sourceRunId, sourceLockSha256);
  const candidateLock = parseEvidence(lockBytes, lockSchema);
  const original = state.datasets.find(({ size }) => size === originalPlan.tuning.size);
  const { m, efConstruction, ef } = candidateLock.index;
  if (!original || !isDeepStrictEqual(candidateLock, state.candidateLock) || !originalPlan.tuning.mValues.some((value) => value === m) ||
    !originalPlan.tuning.efValues.some((value) => value === ef) || efConstruction !== originalPlan.tuning.efConstruction ||
    candidateLock.tuningPhysicalName !== `bench_${sourceRunId}_n100000_tuning_hnsw_m${m}` ||
    !Number.isFinite(Date.parse(candidateLock.lockedAt)) ||
    candidateLock.indexFingerprint !== fingerprintBenchIndex({
      size: original.size,
      dimension: original.dimensions,
      fingerprint: original.fingerprint
    }, `hnsw_m${m}_ec${efConstruction}_ef${ef}`)) {
    throw new Error('bench_recovery_original_lock_mismatch');
  }
  verify100kCoverage(report, candidateLock, originalPlan);
  const dataset = state.datasets.find(({ size }) => size === 10_000);
  if (!dataset || dataset.dimensions !== originalPlan.dimension || dataset.seed !== originalPlan.seed ||
    dataset.querySets.find(({ group }) => group === 'holdout')?.truthPath !== 'inputs/10000/holdout-truth.json') {
    throw new Error('bench_recovery_original_10k_missing');
  }
  return {
    provenance: {
      sourceRunId,
      sourceAggregateSha256: source.aggregateSha256,
      sourceLockSha256,
      ...measurementSources
    },
    candidateLock,
    lockBytes,
    dataset,
    truthSha256: digest(await readFile(join(directory, 'inputs', '10000', 'holdout-truth.json')))
  };
}

export function verifyRecoveredQueries(
  recovery: BenchRecovery, observed: Pick<z.infer<typeof querySetSchema>, 'group' | 'count' | 'queryIds' | 'fingerprint'>,
  truth: Buffer | undefined
): void {
  const planned = recovery.dataset.querySets.find(({ group }) => group === observed.group);
  if (!planned || observed.count !== planned.count || observed.fingerprint !== planned.fingerprint ||
    !isDeepStrictEqual(observed.queryIds, planned.queryIds) ||
    (observed.group === 'holdout' && (!truth || digest(truth) !== recovery.truthSha256))) {
    throw new Error('bench_recovery_query_plan_mismatch');
  }
}
