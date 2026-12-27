import { isDeepStrictEqual } from 'node:util';
import { BENCH_TIE_TOLERANCE, BENCH_TOP_K, HNSW_MIN_RECALL } from './vector-score.js';

export type BenchProfile = 'smoke' | 'standard' | 'million';

export type BenchCommand =
  | { kind: 'help' }
  | { kind: 'cleanup'; runId: string }
  | { kind: 'run'; profile: BenchProfile; runId?: string; project?: string; endpoint?: string; recover10k?: string };

export function parseBenchCommand(args: readonly string[]): BenchCommand {
  if (args.length === 1 && args[0] === '--help') return { kind: 'help' };
  const values = new Map<string, string>();
  for (const arg of args) {
    const match = /^--(profile|run-id|project|endpoint|cleanup|recover-10k)=(\S+)$/.exec(arg);
    if (!match || values.has(match[1]!)) throw new Error('bench_invalid_argument');
    values.set(match[1]!, match[2]!);
  }
  const cleanup = values.get('cleanup');
  const runId = values.get('run-id');
  const recover10k = values.get('recover-10k');
  if ([cleanup, runId, recover10k].some((value) => value !== undefined && !/^[0-9a-f]{16}$/.test(value))) {
    throw new Error('bench_invalid_run_id');
  }
  if (cleanup !== undefined) {
    if (values.size !== 1) throw new Error('bench_invalid_argument');
    return { kind: 'cleanup', runId: cleanup };
  }
  if (recover10k && values.has('profile')) throw new Error('bench_invalid_argument');
  if (recover10k && recover10k === runId) throw new Error('bench_recovery_requires_new_run');
  const profile = values.get('profile') ?? 'standard';
  if (profile !== 'smoke' && profile !== 'standard' && profile !== 'million') {
    throw new Error('bench_invalid_profile');
  }
  const project = values.get('project');
  if (project !== undefined && (!runId || project !== `shopcare-bench-${runId}`)) {
    throw new Error('bench_invalid_project');
  }
  const endpoint = values.get('endpoint');
  if (endpoint !== undefined && (!/^127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(endpoint) ||
    Number(endpoint.slice(endpoint.indexOf(':') + 1)) > 65_535)) {
    throw new Error('bench_invalid_endpoint');
  }
  return {
    kind: 'run',
    profile,
    ...(runId && { runId }),
    ...(project && { project }),
    ...(endpoint && { endpoint }),
    ...(recover10k && { recover10k })
  };
}

/** v1 固定数据种子、轮转、并发和时间口径，改动后须重新冻结报告。 */
export function buildProtocol(profile: BenchProfile, recover10k = false) {
  const smoke = profile === 'smoke';
  return {
    version: 'vector-store-benchmark-v1',
    profile,
    sizes: recover10k ? [10_000] : { smoke: [1_000], standard: [10_000, 100_000], million: [1_000_000] }[profile],
    dimension: 1_024,
    seed: 20_261_226,
    metric: 'COSINE',
    topK: BENCH_TOP_K,
    tieTolerance: BENCH_TIE_TOLERANCE,
    timeoutMs: 2_000,
    prepareTimeoutMs: 1_200_000,
    workerRoundBudget: 'Number of planned requests multiplied by timeoutMs plus 30000 ms for scheduling and IPC.',
    appHeapLimitMiB: profile === 'million' ? 14_336 : 4_096,
    sampleIntervalMs: 1_000,
    queryCounts: { readiness: 1, first: 1, warmup: smoke ? 16 : 100, tuning: 1_000, holdout: smoke ? 64 : 1_000 },
    concurrency: smoke ? [1] : [1, 8],
    repeats: smoke ? 1 : 3,
    tuning: { size: 100_000, efValues: [32, 64, 128, 256], mValues: [16, 32], efConstruction: 200 },
    fixedHnsw: { kind: 'hnsw' as const, m: 16, efConstruction: 200, ef: 64 },
    selection: { minRecall: HNSW_MIN_RECALL, tieBreaks: ['median-r1-p95', 'ef', 'm'] },
    rotation: 'For each repeat and concurrency, rotate by repeat index. Measure one backend at a time.',
    rotationWarmup: 'Repeat the readiness probe after a database reload. Reuse the same distinct warmup queries before every round. Both stages are outside steady timing.',
    databaseMemoryScope: 'Only the currently measured collection is loaded. Disk costs use each build’s measured volume delta.',
    stages: ['publication_readiness', 'first_benchmark_query', 'warmup', 'steady'],
    percentiles: 'Use nearest rank. Use timeoutMs for timed-out queries and report entries missing timing separately.',
    throughput: 'successes and attempts separately divided by wall clock from first dispatch to last settlement',
    requests: 'Submit one query per call with the client result cache disabled.',
    deployment: 'local isolated database and one Node worker per measured backend',
    memoryRepresentation: 'Exact Float32 input values held in the existing Memory adapter as JavaScript number arrays.',
    optInMillion: profile === 'million'
  } as const;
}

export type BenchProtocol = ReturnType<typeof buildProtocol>;

/** 旧冒烟报告早于 IPC 预算说明入档。缺省说明只兼容该次已核实运行。 */
export function matchesFrozenProtocol(recorded: unknown, frozen: BenchProtocol, runId: string): boolean {
  if (frozen.profile === 'smoke' && runId === '5a0ce001dec26002' &&
    recorded !== null && typeof recorded === 'object' && !Object.hasOwn(recorded, 'workerRoundBudget')) {
    return isDeepStrictEqual({ ...recorded, workerRoundBudget: frozen.workerRoundBudget }, frozen);
  }
  return isDeepStrictEqual(recorded, frozen);
}

export function tuningIndexes(plan: BenchProtocol, m: number) {
  return plan.tuning.efValues.map((ef) => ({ kind: 'hnsw' as const, m, efConstruction: plan.tuning.efConstruction, ef }));
}

export function rotate<T>(items: readonly T[], offset: number): T[] {
  const pivot = offset % items.length;
  return [...items.slice(pivot), ...items.slice(0, pivot)];
}
