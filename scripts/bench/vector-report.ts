import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { fingerprintQueries, generateVectorQueries, isVectorRowId } from './vector-data.js';
import { buildProtocol, matchesFrozenProtocol, tuningIndexes, type BenchProtocol } from './vector-plan.js';
import { loadBenchRecovery as readRecoveryWithMeasurement, verifyRecoveredQueries, type SourceSnapshot } from './vector-recovery.js';
import {
  BENCH_TOP_K, OBSERVATION_STATUSES, HNSW_MIN_RECALL, fingerprintBenchIndex, median, selectTuningCandidate, summarizeRound,
  type BenchObservation, type BenchRoundSummary, type ExactTopK, type TuningPoint, type TuningSelection
} from './vector-score.js';

const pathId = z.string().regex(/^[A-Za-z0-9_-]+$/u);
const number = z.number().nonnegative();
const positiveInteger = z.number().int().positive();
const indexSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('memory') }),
  z.object({ kind: z.literal('flat') }),
  z.object({ kind: z.literal('hnsw'), m: positiveInteger, efConstruction: positiveInteger, ef: positiveInteger })
]);
type BenchIndex = z.infer<typeof indexSchema>;
type HnswIndex = Extract<BenchIndex, { kind: 'hnsw' }>;
const itemStatus = z.enum(['planned', 'complete', 'incomplete']);
const scoringGroup = z.enum(['tuning', 'holdout']);
const queryGroup = z.enum(['readiness', 'first', 'warmup', 'tuning', 'holdout']);
const actualSchema = z.object({
  backend: z.enum(['memory', 'milvus']),
  index: indexSchema,
  metric: z.literal('COSINE'),
  dimension: positiveInteger,
  count: positiveInteger,
  fingerprint: z.string(),
  physicalName: z.string(),
  indexedRows: number.optional(),
  totalRows: number.optional(),
  indexState: z.string().optional()
});
const hitSchema = z.object({ id: z.string(), score: z.number() });
const hitsSchema = z.array(hitSchema);
const truthRecordSchema = z.object({
  ranked: hitsSchema.length(BENCH_TOP_K),
  requiredIds: z.array(z.string()),
  boundaryIds: z.array(z.string()),
  expectedCount: z.literal(BENCH_TOP_K)
});
const rawObservationSchema = z.object({
  queryId: z.string(),
  status: z.enum(OBSERVATION_STATUSES),
  hits: z.unknown(),
  durationMs: number.nullable(),
  failureCode: z.string().optional(),
  actual: z.unknown().optional()
});
const phaseSchema = z.object({ planned: z.number().int().nonnegative(), wallMs: number, observations: z.array(rawObservationSchema) });
const roundSchema = z.object({
  roundId: pathId,
  group: scoringGroup,
  size: positiveInteger,
  index: indexSchema,
  repeat: z.number().int().nonnegative(),
  concurrency: positiveInteger,
  physicalName: z.string().optional()
});
const roundEntrySchema = roundSchema.extend({ status: itemStatus, path: z.string() });
const rawRoundSchema = roundSchema.extend({
  status: itemStatus,
  planQueryIds: z.array(z.string()),
  observations: z.array(rawObservationSchema),
  wallMs: number.nullable(),
  timeoutMs: positiveInteger,
  roundReadiness: phaseSchema.optional(),
  roundWarmup: phaseSchema.optional(),
  roundReloadMs: number.optional(),
  sampleWaitMs: number.optional()
});
const querySetSchema = z.object({
  group: queryGroup,
  count: z.number().int().nonnegative(),
  fingerprint: z.string(),
  queryIds: z.array(z.string()),
  truthPath: z.string().optional(),
  generatedAt: z.string().optional(),
  generationMs: number.optional(),
  truthWriteMs: number.optional()
});
const datasetSchema = z.object({
  size: positiveInteger,
  dimensions: positiveInteger,
  seed: z.number().int().nonnegative(),
  fingerprint: z.string(),
  corpusPath: z.string().optional(),
  corpusBytes: number.optional(),
  corpusWriteMs: number.optional(),
  querySets: z.array(querySetSchema),
  generationMs: number,
  referenceMs: number
});
const appSampleSchema = z.object({ sampledAt: z.string(), bytes: number, method: z.string(), processPeakBytes: number.optional() });
const queryWindowSchema = z.object({ roundId: pathId, start: z.string(), end: z.string() });
const appResourcesSchema = z.object({
  storage: z.object({ beforeBytes: number, afterBytes: number, method: z.string() }),
  samples: z.array(appSampleSchema),
  baseline: appSampleSchema.optional(),
  afterPrepare: appSampleSchema.optional(),
  queryWindows: z.array(queryWindowSchema)
});
const databaseResourcesSchema = z.looseObject({
  status: z.enum(['measured', 'missing', 'not_applicable']),
  errors: z.array(z.string()).optional(),
  queryWindows: z.array(queryWindowSchema).optional()
});
const groupSchema = z.object({
  size: positiveInteger,
  index: indexSchema,
  group: scoringGroup,
  actual: actualSchema.optional(),
  phases: z.record(z.string(), number).optional(),
  resources: z.object({ app: appResourcesSchema, database: databaseResourcesSchema }).optional(),
  readiness: phaseSchema.optional(),
  first: phaseSchema.optional(),
  warmup: phaseSchema.optional(),
  status: itemStatus,
  failureCode: z.string().optional()
});
const planFileSchema = z.looseObject({ source: z.unknown().optional(), environment: z.unknown().optional(), recovery: z.unknown().optional() });
const sha256 = z.string().regex(/^[0-9a-f]{64}$/u);
const sourcesSchema = z.object({ head: z.string(), aggregateSha256: sha256, files: z.array(z.object({ path: z.string(), sha256 })) });
const recoverySchema = z.object({
  sourceRunId: z.string().regex(/^[0-9a-f]{16}$/u),
  sourceAggregateSha256: sha256,
  sourceLockSha256: sha256,
  measurementSourceSha256: sha256,
  replayMeasurementSourceSha256: sha256.optional(),
  workerRepairFiles: z.array(z.object({ path: z.string(), sourceSha256: sha256, replaySha256: sha256 })).optional()
});
const lockSchema = z.object({
  index: z.object({ m: positiveInteger, efConstruction: positiveInteger, ef: positiveInteger }),
  qualified: z.boolean(),
  recall: number,
  medianP95Ms: number.nullable(),
  indexFingerprint: z.string(),
  lockedAt: z.string(),
  tuningPhysicalName: z.string().optional()
});
const manifestSchema = z.looseObject({
  runId: pathId,
  profile: z.enum(['smoke', 'standard', 'million']),
  status: z.enum(['running', 'complete', 'incomplete']),
  startedAt: z.string(),
  plan: z.unknown(),
  datasets: z.array(datasetSchema),
  rounds: z.array(roundEntrySchema),
  groups: z.array(groupSchema),
  errors: z.array(z.string()),
  optionalMillion: z.enum(['not_run', 'run']),
  candidateLock: lockSchema.optional(),
  recovery: recoverySchema.optional()
});

type RecordedManifest = z.infer<typeof manifestSchema>;
type Manifest = RecordedManifest & { plan: BenchProtocol };
type Dataset = z.infer<typeof datasetSchema>;
type RoundEntry = z.infer<typeof roundEntrySchema>;
type GroupEvidence = z.infer<typeof groupSchema>;
type Phase = z.infer<typeof phaseSchema>;

interface RecomputedRound extends RoundEntry {
  readonly summary: BenchRoundSummary | null;
  readonly problems: readonly string[];
  readonly reloadMs?: number;
  readonly reloadReadiness?: Phase;
  readonly repeatWarmup?: Phase;
  readonly sampleWaitMs?: number;
}

interface CurvePoint {
  readonly index: HnswIndex;
  readonly concurrency: number;
  readonly recall: number;
  readonly p95: number | null;
  readonly qps: number | null;
  readonly complete: boolean;
}

export interface ScaleResult {
  readonly size: number;
  readonly complete: boolean;
  readonly exactBaseline: 'consistent' | 'inconsistent' | 'missing';
  readonly hnswRecall: number | null;
  readonly qualifies: boolean;
}

interface RecoveryEvidence {
  readonly originalScale: ScaleResult;
  readonly originalRunStatus: 'complete' | 'incomplete';
  readonly candidateQualifies: boolean;
}

export interface ReportMeasurement {
  readonly complete: boolean;
  readonly rounds: readonly RecomputedRound[];
  readonly scales: readonly ScaleResult[];
  readonly tuning: readonly CurvePoint[];
  readonly resources: ReturnType<typeof groupResources>[];
  readonly selectedTuning?: TuningSelection;
  readonly recovery?: z.infer<typeof recoverySchema> & { readonly evidence?: RecoveryEvidence };
  readonly problems: readonly string[];
}

function sameIds(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((id, position) => id === right[position]);
}

function indexLabel(index: BenchIndex): string {
  if (index.kind === 'memory') return 'Memory';
  if (index.kind === 'flat') return 'Milvus FLAT';
  return `Milvus HNSW M=${index.m} · efConstruction=${index.efConstruction} · ef=${index.ef}`;
}

function sameIndex(left: BenchIndex, right: BenchIndex): boolean {
  if (left.kind !== right.kind) return false;
  if (left.kind !== 'hnsw') return true;
  return right.kind === 'hnsw' && left.m === right.m && left.ef === right.ef && left.efConstruction === right.efConstruction;
}

function matchesActual(raw: unknown, expected: Pick<RoundEntry, 'index' | 'physicalName'>, data: Dataset): boolean {
  const parsed = actualSchema.safeParse(raw);
  if (!parsed.success || !expected.physicalName) return false;
  const actual = parsed.data;
  const fullyIndexed = expected.index.kind === 'memory' ||
    (['Finished', '3'].includes(actual.indexState ?? '') && actual.indexedRows === data.size && actual.totalRows === data.size);
  return actual.backend === (expected.index.kind === 'memory' ? 'memory' : 'milvus') &&
    sameIndex(actual.index, expected.index) && actual.physicalName === expected.physicalName &&
    actual.fingerprint === data.fingerprint && actual.count === data.size && actual.dimension === data.dimensions && fullyIndexed;
}

async function readJson(directory: string, path: string): Promise<unknown> {
  return JSON.parse(await readFile(join(directory, path), 'utf8')) as unknown;
}

async function readReportManifest(directory: string, input?: unknown) {
  const stored = manifestSchema.parse(await readJson(directory, 'run.json'));
  const raw = input === undefined ? stored : manifestSchema.parse(input);
  const plan = buildProtocol(raw.profile, raw.recovery !== undefined);
  const matches = (value: unknown) => matchesFrozenProtocol(value, plan, raw.runId);
  const problems: string[] = [];
  try {
    const { source: _source, environment: _environment, recovery, ...document } =
      planFileSchema.parse(await readJson(directory, 'plan.json'));
    if (!matches(document) || !isDeepStrictEqual(recovery, raw.recovery)) {
      problems.push('bench_report_frozen_plan_mismatch');
    }
  } catch {
    problems.push('bench_report_frozen_plan_unavailable');
  }
  if (!matches(raw.plan) || !matches(stored.plan) || stored.runId !== raw.runId ||
    stored.profile !== raw.profile || !isDeepStrictEqual(stored.recovery, raw.recovery)) {
    if (!problems.includes('bench_report_frozen_plan_mismatch')) problems.push('bench_report_frozen_plan_mismatch');
  }
  return { manifest: { ...raw, plan }, stored, problems };
}

async function matchesLockFile(directory: string, manifest: Manifest, stored: RecordedManifest): Promise<boolean> {
  if (!manifest.candidateLock || !isDeepStrictEqual(manifest.candidateLock, stored.candidateLock)) return false;
  try {
    const lock = lockSchema.parse(await readJson(directory, 'candidate-lock.json'));
    return isDeepStrictEqual(lock, manifest.candidateLock);
  } catch {
    return false;
  }
}

async function readTruth(directory: string, dataset: Dataset, group: 'tuning' | 'holdout', queryIds: readonly string[]) {
  const path = `inputs/${dataset.size}/${group}-truth.json`;
  const set = dataset.querySets.find((item) => item.group === group);
  if (set?.truthPath !== path) throw new Error('bench_report_truth_missing');
  const raw = z.array(z.tuple([z.string(), truthRecordSchema])).parse(await readJson(directory, path));
  if (!sameIds(raw.map(([id]) => id), queryIds)) throw new Error('bench_report_truth_ids');
  for (const [, truth] of raw) {
    const IDs = [...truth.requiredIds, ...truth.boundaryIds];
    if (new Set(IDs).size !== IDs.length || IDs.some((id) => !isVectorRowId(id, dataset.size)) ||
      new Set(truth.ranked.map(({ id }) => id)).size !== BENCH_TOP_K ||
      truth.ranked.some(({ id }) => !IDs.includes(id)) || truth.requiredIds.length >= BENCH_TOP_K) {
      throw new Error('bench_report_truth_membership');
    }
  }
  return new Map<string, ExactTopK>(raw);
}

async function recomputeRounds(directory: string, manifest: Manifest): Promise<RecomputedRound[]> {
  const plans = new Map<string, { ids: readonly string[]; truth: ReadonlyMap<string, ExactTopK>; problems: string[] }>();
  const seenRoundIds = new Set<string>();
  const rows: RecomputedRound[] = [];
  for (const round of manifest.rounds) {
    const problems = [];
    if (seenRoundIds.has(round.roundId)) problems.push('bench_report_duplicate_round');
    seenRoundIds.add(round.roundId);
    const dataset = manifest.datasets.find((data) => data.size === round.size);
    if (!dataset || dataset.dimensions !== manifest.plan.dimension || dataset.seed !== manifest.plan.seed) {
      rows.push({ ...round, summary: null, problems: [...problems, 'bench_report_dataset_missing'] });
      continue;
    }
    const key = `${round.size}/${round.group}`;
    let cohort = plans.get(key);
    if (!cohort) {
      const queries = generateVectorQueries({ size: dataset.size, dimension: dataset.dimensions, seed: dataset.seed },
        round.group, manifest.plan.queryCounts[round.group]);
      const ids = queries.map(({ id }) => id);
      const set = dataset.querySets.find((item) => item.group === round.group);
      const cohortProblems: string[] = [];
      if (!set || set.count !== ids.length || !sameIds(set.queryIds, ids) || set.fingerprint !== fingerprintQueries(queries)) {
        cohortProblems.push('bench_report_query_plan_mismatch');
      }
      if (round.group === 'holdout' && manifest.profile === 'standard') {
        const generatedAt = Date.parse(set?.generatedAt ?? '');
        const lockedAt = Date.parse(manifest.candidateLock?.lockedAt ?? '');
        if (!Number.isFinite(generatedAt) || !Number.isFinite(lockedAt) || generatedAt < lockedAt) {
          cohortProblems.push('bench_report_holdout_before_candidate_lock');
        }
      }
      let truth: ReadonlyMap<string, ExactTopK> = new Map();
      try {
        truth = await readTruth(directory, dataset, round.group, ids);
      } catch {
        cohortProblems.push('bench_report_truth_unavailable');
      }
      cohort = { ids, truth, problems: cohortProblems };
      plans.set(key, cohort);
    }
    problems.push(...cohort.problems);
    let wallMs: number | null = null;
    let observations: BenchObservation[] = [];
    let repeatPhases: Pick<RecomputedRound, 'reloadMs' | 'reloadReadiness' | 'repeatWarmup' | 'sampleWaitMs'> = {};
    try {
      const path = `rounds/${round.roundId}.json`;
      if (round.path !== path) throw new Error('bench_report_path');
      const raw = rawRoundSchema.parse(await readJson(directory, path));
      const expected = { index: round.index, physicalName: round.physicalName ?? raw.physicalName };
      if (raw.roundId !== round.roundId || raw.group !== round.group || raw.size !== round.size ||
        raw.repeat !== round.repeat || raw.concurrency !== round.concurrency || !sameIndex(raw.index, round.index) ||
        (round.physicalName !== undefined && raw.physicalName !== undefined && round.physicalName !== raw.physicalName) ||
        raw.timeoutMs !== manifest.plan.timeoutMs || !sameIds(raw.planQueryIds, cohort.ids)) {
        throw new Error('bench_report_round_plan_mismatch');
      }
      if (raw.status !== round.status) problems.push('bench_report_round_status_mismatch');
      observations = raw.observations.map((item): BenchObservation => {
        const hits = hitsSchema.safeParse(item.hits);
        let status = item.status;
        if (status === 'ok' && !hits.success) status = 'protocol_failure';
        if (status === 'ok' && !matchesActual(item.actual, expected, dataset)) status = 'configuration_mismatch';
        return { ...item, hits: hits.data ?? [], status };
      });
      wallMs = raw.wallMs;
      repeatPhases = {
        reloadMs: raw.roundReloadMs,
        reloadReadiness: raw.roundReadiness,
        repeatWarmup: raw.roundWarmup,
        sampleWaitMs: raw.sampleWaitMs
      };
      if (manifest.profile === 'standard' && observations.length > 0 &&
        (!completePhase(raw.roundWarmup, 'warmup', manifest.plan, expected, dataset) ||
          (raw.roundReloadMs !== undefined && !completePhase(raw.roundReadiness, 'readiness', manifest.plan, expected, dataset)))) {
        problems.push('bench_report_round_warmup_unverified');
      }
    } catch {
      problems.push('bench_report_round_unavailable');
    }
    const summary = summarizeRound({
      planQueryIds: cohort.ids,
      observations,
      reference: cohort.truth,
      wallMs,
      timeoutMs: manifest.plan.timeoutMs,
      isKnownId: (id) => isVectorRowId(id, dataset.size)
    });
    rows.push({ ...round, ...repeatPhases, summary, problems });
  }
  return rows;
}

function isComplete(round: RecomputedRound): boolean {
  return round.status === 'complete' && round.problems.length === 0 && round.summary?.complete === true;
}

function roundCoverage(plan: BenchProtocol, rounds: readonly RecomputedRound[]): boolean {
  const expected = plan.concurrency.flatMap((concurrency) => Array.from({ length: plan.repeats },
    (_unused, repeat) => `${concurrency}/${repeat + 1}`));
  return sameIds([...rounds.map((round) => `${round.concurrency}/${round.repeat}`)].sort(), expected.sort());
}

function collectTuning(manifest: Manifest, rounds: readonly RecomputedRound[]) {
  const points = new Map<string, { index: HnswIndex; rounds: RecomputedRound[] }>();
  const tuningRounds = rounds.filter(({ group }) => group === 'tuning');
  const tuningGroups = manifest.groups.filter(({ group }) => group === 'tuning');
  const plan = manifest.plan;
  for (const round of tuningRounds) {
    if (round.index.kind !== 'hnsw' || round.size !== plan.tuning.size) continue;
    const name = indexLabel(round.index);
    const existing = points.get(name);
    if (existing) existing.rounds.push(round);
    else points.set(name, { index: round.index, rounds: [round] });
  }
  const curve: CurvePoint[] = [];
  const selection = new Map<string, TuningPoint>();
  for (const { index, rounds: observed } of points.values()) {
    const compared = tuningGroups.filter((item) => item.size === plan.tuning.size && sameIndex(item.index, index));
    const complete = roundCoverage(plan, observed) && observed.every(isComplete) &&
      compared.length === 1 && hasGroupEvidence(manifest, compared[0]!, observed);
    const eligible = observed.flatMap((round) => (round.summary
      ? [{ concurrency: round.concurrency, summary: { ...round.summary, complete } }]
      : []));
    selection.set(indexLabel(index), { index: { m: index.m, efConstruction: index.efConstruction, ef: index.ef }, rounds: eligible });
    for (const concurrency of manifest.plan.concurrency) {
      const summaries = eligible.filter((round) => round.concurrency === concurrency).map(({ summary }) => summary);
      if (summaries.length === 0) continue;
      curve.push({
        index,
        concurrency,
        complete,
        recall: summaries.reduce((sum, summary) => sum + summary.recall, 0) / summaries.length,
        p95: median(summaries.flatMap(({ latencyMs }) => (latencyMs === null ? [] : [latencyMs.p95]))),
        qps: median(summaries.flatMap(({ qps }) => (qps === null ? [] : [qps])))
      });
    }
  }
  const problems: string[] = [];
  const [firstM, secondM] = plan.tuning.mValues;
  const first = tuningIndexes(plan, firstM);
  const second = tuningIndexes(plan, secondM);
  const all = [...first, ...second];
  if ([...tuningRounds, ...tuningGroups].some(({ size, index }) =>
    size !== plan.tuning.size || !all.some((expected) => sameIndex(expected, index)))) {
    problems.push('bench_report_tuning_unexpected_combination');
  }
  const verifyBatch = (indexes: readonly HnswIndex[]) => {
    const measured = indexes.flatMap((index) => {
      const point = selection.get(indexLabel(index));
      if (!point || !point.rounds.every(({ summary }) => summary.complete) ||
        point.rounds.length !== plan.repeats * plan.concurrency.length) {
        problems.push(`bench_report_tuning_coverage:${indexLabel(index)}`);
        return [];
      }
      return [point];
    });
    return measured.length === indexes.length ? measured : undefined;
  };
  const initial = verifyBatch(first);
  if (!initial) return { curve, problems };
  const initialSelection = selectTuningCandidate(initial);
  const hasSecond = [...tuningRounds, ...tuningGroups].some(({ index }) =>
    index.kind === 'hnsw' && index.m === secondM);
  if (initialSelection?.qualified && hasSecond) problems.push('bench_report_tuning_unexpected_expansion');
  if (problems.length > 0 || !initialSelection) return { curve, problems };
  if (initialSelection.qualified) return { curve, problems, selected: initialSelection };
  if (!hasSecond) return { curve, problems, extend: true };
  const expanded = verifyBatch(second);
  const selected = expanded && selectTuningCandidate([...initial, ...expanded]);
  return { curve, problems, selected };
}

function completePhase(
  phase: Phase | undefined, group: 'readiness' | 'first' | 'warmup', plan: BenchProtocol,
  expected: Pick<RoundEntry, 'index' | 'physicalName'>, data: Dataset
): boolean {
  const set = data.querySets.find((entry) => entry.group === group);
  const planned = plan.queryCounts[group];
  if (!phase || phase.planned !== planned || set?.count !== planned || new Set(set.queryIds).size !== planned ||
    !sameIds(phase.observations.map(({ queryId }) => queryId), set.queryIds)) return false;
  return phase.observations.every((item) => {
    const hits = hitsSchema.safeParse(item.hits).data;
    return item.status === 'ok' && item.durationMs !== null && matchesActual(item.actual, expected, data) && hits?.length === BENCH_TOP_K &&
      hits.every(({ id }) => isVectorRowId(id, data.size)) && new Set(hits.map(({ id }) => id)).size === BENCH_TOP_K;
  });
}

function appResourceSummary(app: z.infer<typeof appResourcesSchema>) {
  const peak = (samples: readonly { bytes: number }[]) => (samples.length ? Math.max(...samples.map(({ bytes }) => bytes)) : null);
  const afterPrepare = Date.parse(app.afterPrepare?.sampledAt ?? '');
  const baseline = Date.parse(app.baseline?.sampledAt ?? '');
  const build = [app.baseline, app.afterPrepare, ...app.samples.filter(({ sampledAt }) =>
    Date.parse(sampledAt) >= baseline && Date.parse(sampledAt) <= afterPrepare)].filter((sample) => sample !== undefined);
  function windowSamples(start: string, end: string) {
    return app.samples.filter(({ sampledAt }) => Date.parse(sampledAt) >= Date.parse(start) && Date.parse(sampledAt) <= Date.parse(end));
  }
  return {
    baselineBytes: app.baseline?.bytes ?? null,
    buildPeakBytes: peak(build),
    lifetimePeakAtBuildEndBytes: app.afterPrepare?.processPeakBytes ?? null,
    queryPeakBytes: peak(app.queryWindows.flatMap(({ start, end }) => windowSamples(start, end))),
    queryWindows: app.queryWindows.map((window) => ({ ...window, peakBytes: peak(windowSamples(window.start, window.end)) })),
    storage: { ...app.storage, deltaBytes: app.storage.afterBytes - app.storage.beforeBytes },
    sampleCount: app.samples.length
  };
}

function hasGroupEvidence(manifest: Manifest, group: GroupEvidence, rounds: readonly RecomputedRound[]): boolean {
  const data = manifest.datasets.find((dataset) => dataset.size === group.size);
  const expected = { index: group.index, physicalName: group.actual?.physicalName };
  const app = group.resources?.app;
  if (group.status !== 'complete' || group.phases?.timeToReadyMs === undefined || !data || !group.actual || !app ||
    !matchesActual(group.actual, expected, data) || rounds.some(({ physicalName }) => physicalName !== expected.physicalName)) return false;
  if (!completePhase(group.readiness, 'readiness', manifest.plan, expected, data) ||
    !completePhase(group.first, 'first', manifest.plan, expected, data) ||
    !completePhase(group.warmup, 'warmup', manifest.plan, expected, data)) return false;
  const sampled = appResourceSummary(app);
  if (sampled.baselineBytes === null || sampled.buildPeakBytes === null || sampled.queryPeakBytes === null ||
    !rounds.every(({ roundId }) => sampled.queryWindows.some((window) => window.roundId === roundId && window.peakBytes !== null))) return false;
  const database = group.resources?.database;
  if (!database) return false;
  if (group.index.kind === 'memory') return database.status === 'not_applicable';
  const summary = databaseResourceSummary(database);
  return summary.status === 'measured' && summary.memory?.build !== null && summary.disk !== null &&
    rounds.every(({ roundId }) => summary.memory?.queryWindows.some((window) => window.roundId === roundId && window.peak !== null));
}

function candidateMatchesTuning(manifest: Manifest, tuning: ReturnType<typeof collectTuning>): boolean {
  const { candidateLock: lock } = manifest;
  if (!lock || !tuning.selected) return false;
  const data = manifest.datasets.find(({ size }) => size === manifest.plan.tuning.size);
  const index = { ...lock.index, kind: 'hnsw' as const };
  const group = manifest.groups.find((item) => item.group === 'tuning' && item.size === data?.size && sameIndex(item.index, index));
  const indexKey = `hnsw_m${index.m}_ec${index.efConstruction}_ef${index.ef}`;
  return data !== undefined && lock.indexFingerprint === fingerprintBenchIndex({
    fingerprint: data.fingerprint, size: data.size, dimension: data.dimensions
  }, indexKey) && lock.tuningPhysicalName === group?.actual?.physicalName &&
    sameIndex(index, { ...tuning.selected.index, kind: 'hnsw' }) &&
    lock.qualified === tuning.selected.qualified && Math.abs(lock.recall - tuning.selected.recall) < 1e-12 &&
    lock.medianP95Ms === tuning.selected.medianP95Ms && Number.isFinite(Date.parse(lock.lockedAt));
}

function measure(
  manifest: Manifest, rounds: readonly RecomputedRound[], planProblems: readonly string[],
  lockVerified: boolean, recovered?: RecoveryEvidence
): ReportMeasurement {
  const tuning = collectTuning(manifest, rounds);
  const problems = [...manifest.errors, ...planProblems];
  const { plan, candidateLock: lock } = manifest;
  const candidateMatches = lockVerified && planProblems.length === 0 && (manifest.recovery
    ? recovered !== undefined && manifest.profile === 'standard' &&
      rounds.every((round) => round.group === 'holdout' && plan.sizes.includes(round.size))
    : candidateMatchesTuning(manifest, tuning));
  if (manifest.recovery && !candidateMatches) problems.push('bench_report_recovery_unverified');
  if (manifest.profile === 'standard' && !manifest.recovery) {
    problems.push(...tuning.problems);
    if (!candidateMatches) problems.push('bench_report_tuning_lock_unverified');
  } else if (rounds.some(({ group }) => group === 'tuning') || manifest.groups.some(({ group }) => group === 'tuning')) {
    problems.push('bench_report_tuning_unexpected_combination');
  }

  const scales = plan.sizes.map((size): ScaleResult => {
    const hnsw = lock ? { ...lock.index, kind: 'hnsw' as const } : plan.fixedHnsw;
    const expected: BenchIndex[] = [{ kind: 'memory' }, { kind: 'flat' }, hnsw];
    const scale = rounds.filter((round) => round.group === 'holdout' && round.size === size);
    const byIndex = (index: BenchIndex) => scale.filter((round) => sameIndex(round.index, index));
    const queriesCovered = (index: BenchIndex) => roundCoverage(plan, byIndex(index)) && byIndex(index).every(isComplete);
    const covered = (index: BenchIndex) => {
      const groups = manifest.groups.filter((item) => item.size === size && item.group === 'holdout' && sameIndex(item.index, index));
      const queries = queriesCovered(index);
      const evidence = groups.length === 1 && hasGroupEvidence(manifest, groups[0]!, byIndex(index));
      if (!queries) problems.push(`bench_report_holdout_query_coverage:${size}:${indexLabel(index)}`);
      if (!evidence) problems.push(`bench_report_holdout_phase_or_resource_evidence:${size}:${indexLabel(index)}`);
      return queries && evidence;
    };
    const exact = scale.filter((round) => round.index.kind !== 'hnsw');
    const exactMismatch = exact.some(({ summary }) => summary?.queryScores.some((item) => item.status === 'ok' && item.numerator !== item.denominator));
    let exactBaseline: ScaleResult['exactBaseline'] = 'missing';
    if (exactMismatch) exactBaseline = 'inconsistent';
    else if (expected.slice(0, 2).every(queriesCovered)) exactBaseline = 'consistent';
    const approximation = scale.filter((round) => round.index.kind === 'hnsw').flatMap(({ summary }) => (summary ? [summary] : []));
    const hnswRecall = approximation.length ? approximation.reduce((sum, summary) => sum + summary.recall, 0) / approximation.length : null;
    const coverage = expected.map(covered);
    const complete = coverage.every(Boolean) && scale.length === expected.length * plan.repeats * plan.concurrency.length;
    return {
      size,
      complete,
      exactBaseline,
      hnswRecall,
      qualifies: complete && exactBaseline === 'consistent' && planProblems.length === 0 &&
        (manifest.profile !== 'standard' || (candidateMatches && lock?.qualified === true)) &&
        hnswRecall !== null && hnswRecall >= plan.selection.minRecall
    };
  });
  if (rounds.some(({ group, size }) => group === 'holdout' && !plan.sizes.includes(size))) {
    problems.push('bench_report_holdout_unexpected_scale');
  }
  const complete = manifest.status === 'complete' && problems.length === 0 && scales.every((scale) => scale.complete) &&
    rounds.every(isComplete) && scales.every((scale) => scale.exactBaseline === 'consistent');
  return {
    complete,
    rounds,
    scales,
    tuning: tuning.curve,
    resources: manifest.groups.map(groupResources),
    selectedTuning: planProblems.length === 0 ? tuning.selected : undefined,
    recovery: manifest.recovery ? { ...manifest.recovery, evidence: recovered } : undefined,
    problems
  };
}

/** 候选锁建立前回读实际持久化的调参观测，锁前与复算使用同一组证据。 */
export async function readTuningEvidence(directory: string) {
  const { manifest, problems } = await readReportManifest(directory);
  if (problems.length > 0) return { problems, selected: undefined, extend: false };
  const rounds = await recomputeRounds(directory, { ...manifest, rounds: manifest.rounds.filter(({ group }) => group === 'tuning') });
  return collectTuning(manifest, rounds);
}

/** 恢复准入只核对原运行的调参和完整 100k 独立组，不读取或更新缓存报告。 */
async function readRecoverySourceMeasurement(directory: string, runId: string, expectedLock: unknown): Promise<ScaleResult> {
  const { manifest, stored, problems } = await readReportManifest(directory);
  if (problems.length > 0 || manifest.runId !== runId || manifest.rounds.some(({ size }) => !manifest.plan.sizes.includes(size))) {
    throw new Error('bench_recovery_original_identity_mismatch');
  }
  const matchesLock = isDeepStrictEqual(manifest.candidateLock, expectedLock) && await matchesLockFile(directory, manifest, stored);
  if (!matchesLock) throw new Error('bench_recovery_original_lock_mismatch');
  const size = manifest.plan.tuning.size;
  const rounds = await recomputeRounds(directory, {
    ...manifest,
    rounds: manifest.rounds.filter((round) => round.group === 'tuning' || round.size === size)
  });
  const report = measure(manifest, rounds, problems, matchesLock);
  if (report.problems.some((problem) => problem.startsWith('bench_report_tuning_'))) {
    throw new Error('bench_recovery_original_tuning_incomplete');
  }
  const scale = report.scales.find((item) => item.size === size);
  if (!scale?.complete || scale.exactBaseline !== 'consistent') throw new Error('bench_recovery_original_100k_incomplete');
  return scale;
}

/** 执行和报告都按本地持久化的原始证据核准补跑来源。 */
export function loadBenchRecovery(directory: string, sourceRunId: string, current: SourceSnapshot) {
  return readRecoveryWithMeasurement(directory, sourceRunId, current, readRecoverySourceMeasurement);
}

/** 补跑报告沿用 CLI 的来源准入，再核对本次保留的输入与来源证明。 */
async function loadRecoveryEvidence(directory: string, current: Manifest): Promise<RecoveryEvidence | undefined> {
  const recovery = current.recovery;
  if (!recovery || !current.candidateLock || recovery.sourceRunId === current.runId) return undefined;
  const originalDirectory = join(dirname(resolve(directory)), recovery.sourceRunId);
  try {
    const currentSources = sourcesSchema.parse(await readJson(directory, 'sources.json'));
    const manifestSource = z.object({ head: z.string(), aggregateSha256: sha256, fileCount: positiveInteger }).parse(current.source);
    if (manifestSource.head !== currentSources.head || manifestSource.aggregateSha256 !== currentSources.aggregateSha256 ||
      manifestSource.fileCount !== currentSources.files.length ||
      createHash('sha256').update(JSON.stringify(currentSources.files)).digest('hex') !== currentSources.aggregateSha256) return undefined;

    const proof = await loadBenchRecovery(originalDirectory, recovery.sourceRunId, currentSources);
    if (!isDeepStrictEqual(proof.provenance, recovery) || !isDeepStrictEqual(proof.candidateLock, current.candidateLock)) return undefined;
    const data = current.datasets.find((dataset) => dataset.size === proof.dataset.size);
    if (!data || data.fingerprint !== proof.dataset.fingerprint ||
      data.dimensions !== proof.dataset.dimensions || data.seed !== proof.dataset.seed) return undefined;
    const queries = data.querySets.find((set) => set.group === 'holdout');
    if (queries?.truthPath !== `inputs/${data.size}/holdout-truth.json`) return undefined;
    verifyRecoveredQueries(proof, queries, await readFile(join(directory, queries.truthPath)));
    return { originalScale: proof.originalScale, originalRunStatus: 'incomplete', candidateQualifies: proof.candidateLock.qualified };
  } catch {
    return undefined;
  }
}

function fmt(value: number | null | undefined, digits = 2): string {
  return value === null || value === undefined ? '缺测' : value.toFixed(digits);
}

function percent(value: number | null): string {
  return value === null ? '缺测' : `${(value * 100).toFixed(2)}%`;
}

function metricRow(round: RecomputedRound): string {
  const s = round.summary;
  const labels = [round.size, round.group, indexLabel(round.index), round.repeat, round.concurrency];
  if (!s) return `| ${[...labels, '缺测', '缺测', '缺测', '缺测', '缺测', '缺测', '缺测'].join(' | ')} |`;
  const all = s.latencyMs;
  const successful = s.successfulLatencyMs;
  const failure = Object.entries(s.statusCounts).filter(([key, count]) => key !== 'ok' && count > 0)
    .map(([key, count]) => `${key}=${count}`).join('，');
  const measurements = [
    `${s.numerator}/${s.denominator} (${percent(s.recall)})`, `${s.succeeded}/${s.planned}`,
    `${fmt(all?.p50)} / ${fmt(all?.p95)} / ${fmt(all?.p99)}`,
    `${fmt(successful?.p50)} / ${fmt(successful?.p95)} / ${fmt(successful?.p99)}`,
    `${fmt(s.qps)} / ${fmt(s.attemptedQps)}`, s.missingTiming, failure || '—'
  ];
  return `| ${[...labels, ...measurements].join(' | ')} |`;
}

function phaseRow(name: string, phase: Phase | undefined): string {
  if (!phase) return `| ${name} | 缺测 | 缺测 | 缺测 |`;
  const elapsed = phase.observations.map(({ durationMs }) => fmt(durationMs));
  return `| ${name} | ${phase.observations.length}/${phase.planned} | ${fmt(phase.wallMs)} | ${elapsed.join('，') || '缺测'} |`;
}

function comparisonRows(result: ReportMeasurement): string[] {
  return result.scales.flatMap(({ size, complete, exactBaseline }) => {
    if (!complete || exactBaseline !== 'consistent') return [];
    const rows = result.rounds.filter((round) => round.size === size && round.group === 'holdout');
    const concurrencyLevels = [...new Set(rows.map((round) => round.concurrency))].sort((left, right) => left - right);
    return concurrencyLevels.map((concurrency) => {
      const columns = (['memory', 'flat', 'hnsw'] as const).map((kind) => {
        const summaries = rows.filter((item) => item.concurrency === concurrency && item.index.kind === kind)
          .flatMap(({ summary }) => (summary ? [summary] : []));
        const p95 = median(summaries.flatMap(({ latencyMs }) => (latencyMs ? [latencyMs.p95] : [])));
        const throughput = median(summaries.flatMap(({ qps }) => (qps === null ? [] : [qps])));
        return `${fmt(p95)} / ${fmt(throughput)}`;
      });
      return `| ${size} | ${concurrency} | ${columns.join(' | ')} |`;
    });
  });
}

function rotationRows(rounds: readonly RecomputedRound[]): string[] {
  return rounds.flatMap((round) => {
    if (!round.reloadReadiness && !round.repeatWarmup && round.reloadMs === undefined && round.sampleWaitMs === undefined) return [];
    const readiness = round.reloadReadiness;
    const warmup = round.repeatWarmup;
    return [`| ${round.roundId} | ${fmt(round.reloadMs)} | ${readiness ? `${readiness.observations.length}/${readiness.planned} · ${fmt(readiness.wallMs)}` : '不适用'} | ${warmup ? `${warmup.observations.length}/${warmup.planned} · ${fmt(warmup.wallMs)}` : '缺测'} | ${fmt(round.sampleWaitMs)} |`];
  });
}

function metadata(value: unknown): string {
  return `\`\`\`json\n${JSON.stringify(value ?? null, null, 2)}\n\`\`\``;
}

function groupResources(group: GroupEvidence) {
  const app = group.resources?.app;
  const database = group.resources?.database;
  return {
    size: group.size,
    group: group.group,
    index: group.index,
    phases: group.phases,
    app: app ? appResourceSummary(app) : null,
    database: database ? databaseResourceSummary(database) : null
  };
}

function summarizeGroup(group: GroupEvidence): string {
  const resources = groupResources(group);
  return [
    `### ${group.size.toLocaleString('en-US')} · ${group.group} · ${indexLabel(group.index)}`, '',
    `状态 ${group.status}${group.failureCode ? `，${group.failureCode}` : ''}。`, '',
    '| 阶段 | 已观测/计划 | 墙钟毫秒 | 逐次毫秒 |', '| --- | ---: | ---: | --- |',
    phaseRow('发布就绪试搜', group.readiness), phaseRow('试搜后的首个基准查询', group.first),
    phaseRow('预热', group.warmup), '',
    '实际后端与同步构建阶段（毫秒）', '', metadata({ actual: group.actual, phases: group.phases }), '',
    '应用 RSS 和持久存储（字节）', '', metadata(resources.app ?? { status: '缺测' }), '',
    '专用 Milvus 与依赖资源（字节）', '',
    metadata(resources.database ?? { status: '缺测' }), ''
  ].join('\n');
}

const componentNames = ['milvus', 'etcd', 'minio'] as const;
const databaseSampleSchema = z.object({
  sampledAt: z.string(),
  method: z.string(),
  components: z.object({ milvus: number, etcd: number, minio: number })
});
type DatabaseSample = z.infer<typeof databaseSampleSchema>;

function databasePeaks(samples: readonly DatabaseSample[]) {
  if (samples.length === 0) return null;
  const perComponent = Object.fromEntries(componentNames.map((component) =>
    [component, Math.max(...samples.map(({ components }) => components[component]))]));
  const totalBytes = Math.max(...samples.map(({ components }) => components.milvus + components.etcd + components.minio));
  return { perComponent, totalBytes, sampleCount: samples.length, methods: [...new Set(samples.map(({ method }) => method))] };
}

function databaseDiskDelta(before: DatabaseSample | undefined, after: DatabaseSample | undefined) {
  if (!before || !after || before.method !== after.method) return null;
  const bytes = componentNames.map((component) => [component, after.components[component] - before.components[component]] as const);
  return { before, after, deltaByComponent: Object.fromEntries(bytes), totalDeltaBytes: bytes.reduce((sum, [, value]) => sum + value, 0) };
}

function databaseResourceSummary(resources: z.infer<typeof databaseResourcesSchema>) {
  if (resources.status === 'not_applicable') return { status: resources.status, memory: null, disk: null, errors: resources.errors };
  const baseline = databaseSampleSchema.safeParse(resources.baseline).data;
  const diskBefore = databaseSampleSchema.safeParse(resources.diskBefore).data;
  const diskAfter = databaseSampleSchema.safeParse(resources.diskAfter).data;
  const builds = z.array(databaseSampleSchema).safeParse(resources.buildSamples).data ?? [];
  const queries = z.array(databaseSampleSchema).safeParse(resources.querySamples).data ?? [];
  const validSamples = (samples: readonly DatabaseSample[]) => samples.filter(({ sampledAt }) => Number.isFinite(Date.parse(sampledAt)));
  const within = ({ sampledAt }: DatabaseSample, window: z.infer<typeof queryWindowSchema>) =>
    Date.parse(sampledAt) >= Date.parse(window.start) && Date.parse(sampledAt) <= Date.parse(window.end);
  const windows = resources.queryWindows ?? [];
  const observedQueries = validSamples(queries).filter((sample) => windows.some((window) => within(sample, window)));
  const queryWindows = windows.map((window) => {
    const peak = databasePeaks(observedQueries.filter((sample) => within(sample, window)));
    return { ...window, peak };
  });
  const build = databasePeaks(validSamples(builds));
  const disk = databaseDiskDelta(diskBefore, diskAfter);
  const complete = baseline !== undefined && build !== null && disk !== null && queryWindows.length > 0 &&
    queryWindows.every(({ peak }) => peak !== null);
  const status = resources.status === 'measured' && complete ? 'measured' : 'missing';
  return {
    status,
    memory: { baseline: baseline ?? null, build, query: databasePeaks(observedQueries), queryWindows },
    disk,
    errors: resources.errors
  };
}

function markdown(manifest: Manifest, result: ReportMeasurement): string {
  const comparisons = comparisonRows(result);
  const recovery = result.recovery;
  const provenance = recovery ? [
    '## 补跑来源', '',
    recovery.evidence ? '本次复算覆盖 10,000 条的完整补跑。原运行的 100,000 条独立对照与冻结调参经回读复核。' : '原运行的锁定候选、输入摘要或完整 100,000 条证据缺少可信回读。',
    '原运行状态与失败记录保留在独立报告中。', '',
    `[原标准报告](../${recovery.sourceRunId}/summary.md) · [原始调参曲线](../${recovery.sourceRunId}/tuning.svg) · [原候选锁](../${recovery.sourceRunId}/candidate-lock.json)`, '',
    metadata(recovery), ''
  ] : [];
  return [
    '# 向量库本地基准', '',
    `运行 \`${manifest.runId}\`，档位 ${manifest.profile}，${result.complete ? '证据完整' : '证据不完整'}。`, '',
    '合成向量数据库测量。业务问答、引用、真实 Embedding 和独立语义效果列为未验证。',
    `百万档执行状态 ${manifest.optionalMillion === 'run' ? '本次选择执行，完成范围见下表' : '本次未选' }。`, '',
    ...provenance,
    '## 结论', '',
    '| 规模 | 对照证据 | 精确基线 | 独立 HNSW Recall@5 | 候选召回门槛 |',
    '| ---: | --- | --- | ---: | --- |',
    ...result.scales.map((scale) => `| ${scale.size} | ${scale.complete ? '完整' : '缺证'} | ${scale.exactBaseline} | ${percent(scale.hnswRecall)} | ${scale.qualifies ? '合格' : '缺证或未达标'} |`), '',
    'P50、P95、P99 使用最近秩，超时计配置时长，缺失耗时另列。QPS 使用该轮墙钟，分列成功吞吐和尝试吞吐。',
    '发布就绪试搜、试搜后的首个基准查询和预热均排除在稳态数据之外。首个基准查询包含之前试搜留下的实际缓存状态。',
    '运行默认采用决策单独核对端到端收益和运维代价。缺证规模的吞吐和资源仅作观测记录。', '',
    ...(comparisons.length ? ['各值取重复轮中位数。每格依次列 P95 毫秒与成功 QPS。', '',
      '| 规模 | 并发 | Memory | Milvus FLAT | Milvus HNSW |', '| ---: | ---: | ---: | ---: | ---: |', ...comparisons, ''] : []),
    '## 稳态逐轮', '',
    '| 规模 | 查询组 | 后端与实际请求参数 | 重复 | 并发 | Recall@5 | 成功/计划 | 延迟 P50/P95/P99（毫秒） | 成功请求延迟（毫秒） | 成功/尝试 QPS | 缺失耗时 | 失败状态 |',
    '| ---: | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |',
    ...result.rounds.map(metricRow), '',
    '### 轮转装载和再次预热', '',
    '轮转阶段单独保留，每次数据库测量只有对应的实验集合驻留。数据库磁盘按单次构建前后的增量呈现。', '',
    '| 运行轮 | 重装载（毫秒） | 重载就绪试搜（次数 · 毫秒） | 再次预热（次数 · 毫秒） | 采样等待（毫秒） |',
    '| --- | ---: | ---: | ---: | ---: |', ...rotationRows(result.rounds), '',
    '## HNSW 调参', '',
    result.tuning.length ? '![固定调参查询的 Recall@5 与 P95、QPS](tuning.svg)' : '本次无调参曲线观测。', '',
    metadata({ locked: manifest.candidateLock, recomputed: result.selectedTuning }), '',
    '各参数的构建、应用和专用数据库成本列于下一节。曲线的空心标记代表有观测且证据不完整的点。', '',
    '## 准备、首个查询、预热及资源', '',
    'RSS 采样峰值取实际采样值。并发和时间窗见原始文件，采样间隔内的瞬时峰值未测量。', '',
    ...manifest.groups.map(summarizeGroup),
    '## 输入、环境及原始证据', '',
    metadata({
      plan: manifest.plan,
      source: manifest.source,
      environment: manifest.environment,
      setup: manifest.instance,
      datasets: manifest.datasets.map(({ querySets, ...data }) => ({ ...data, querySets: querySets.map(({ queryIds: _ids, ...set }) => set) })),
      cleanup: manifest.cleanup,
      problems: result.problems,
      missing: result.rounds.flatMap(({ roundId, problems }) => (problems.length === 0 ? [] : [{ roundId, problems }]))
    }), '',
    '[运行计划和采样原始记录](run.json) · [复算结果](recomputed.json) · [逐轮请求记录](rounds/)', ''
  ].join('\n');
}

function tuningFigure(points: readonly CurvePoint[]): string {
  const colors = ['#1565a7', '#a34c0a', '#30804e', '#7c539b'];
  const group = [...new Set(points.map(({ index, concurrency }) => `${index.m}/${concurrency}`))].sort();
  const minimumRecall = Math.max(0, Math.min(0.9, ...points.map(({ recall }) => recall)) - 0.03);
  const height = 420;
  const width = 980;
  const plotWidth = 372;
  const plotHeight = 248;
  const top = 72;
  const chart = (metric: 'p95' | 'qps', left: number) => {
    const observed = points.flatMap((point) => (point[metric] === null ? [] : [{ ...point, measurement: point[metric] }]));
    const ceiling = Math.max(1, ...observed.map(({ measurement }) => measurement)) * 1.06;
    const y = (recall: number) => top + (1 - recall) / (1 - minimumRecall) * plotHeight;
    const x = (measurement: number) => left + measurement / ceiling * plotWidth;
    const axis = metric === 'p95' ? 'P95 (ms)' : 'Successful QPS';
    const guide = Array.from({ length: 5 }, (_item, index) => {
      const recall = 1 - (1 - minimumRecall) * index / 4;
      const yPos = y(recall);
      const axisValue = ceiling * index / 4;
      return `<path d="M${left} ${yPos}h${plotWidth}" stroke="#dce1e8"/><text x="${left - 8}" y="${yPos + 4}" text-anchor="end">${(recall * 100).toFixed(1)}%</text><text x="${x(axisValue)}" y="${top + plotHeight + 20}" text-anchor="middle">${axisValue.toFixed(1)}</text>`;
    }).join('');
    const curves = group.map((key, index) => {
      const [m, concurrency] = key.split('/').map(Number);
      const color = colors[index % colors.length]!;
      const series = observed.filter((point) => point.index.m === m && point.concurrency === concurrency)
        .sort((a, b) => a.index.ef - b.index.ef);
      const vertices = series.map((point) => `${x(point.measurement)},${y(point.recall)}`).join(' ');
      const markers = series.map((point) => `<circle cx="${x(point.measurement)}" cy="${y(point.recall)}" r="4" fill="${point.complete ? color : 'white'}" stroke="${color}"><title>M=${point.index.m}, concurrency=${concurrency}, ef=${point.index.ef}, ${percent(point.recall)}, ${point.measurement.toFixed(2)}${point.complete ? '' : ', incomplete'}</title></circle>`).join('');
      return `<polyline points="${vertices}" fill="none" stroke="${color}" stroke-width="2"/>${markers}`;
    }).join('');
    return `<text x="${left}" y="${top - 19}" font-weight="bold">Recall@5 by ${axis}</text>${guide}<path d="M${left} ${top}v${plotHeight}h${plotWidth}" fill="none" stroke="#4b5664"/><path d="M${left} ${y(HNSW_MIN_RECALL)}h${plotWidth}" stroke="#6f7985" stroke-dasharray="4 4"/>${curves}<text x="${left + plotWidth / 2}" y="${top + plotHeight + 44}" text-anchor="middle">${axis}</text>`;
  };
  const legends = group.map((key, index) => {
    const [m, concurrency] = key.split('/');
    const start = 68 + index * 200;
    return `<path d="M${start} 390h16" stroke="${colors[index % colors.length]}" stroke-width="3"/><text x="${start + 23}" y="394">M=${m}, concurrency=${concurrency}</text>`;
  }).join('');
  const plot = points.length ? chart('p95', 68) + chart('qps', 558) + legends : '<text x="68" y="80">No tuning observations for this run.</text>';
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="Vector benchmark HNSW tuning curves"><rect width="100%" height="100%" fill="white"/><g font-family="system-ui, sans-serif" font-size="12" fill="#202934">${plot}</g></svg>\n`;
}

/** 只读计划、真值与原始观测，重算后在同一运行目录生成可复核报告。 */
export async function renderBenchmarkReport(directory: string, manifestInput?: unknown): Promise<ReportMeasurement> {
  const started = performance.now();
  const { manifest, stored, problems } = await readReportManifest(directory, manifestInput);
  const rounds = await recomputeRounds(directory, manifest);
  const lockVerified = await matchesLockFile(directory, manifest, stored);
  const recovered = lockVerified && problems.length === 0 ? await loadRecoveryEvidence(directory, manifest) : undefined;
  const result = measure(manifest, rounds, problems, lockVerified, recovered);
  const summary = markdown(manifest, result);
  const chart = tuningFigure(result.tuning);
  await writeFile(join(directory, 'summary.md'), summary);
  await writeFile(join(directory, 'tuning.svg'), chart);
  await writeFile(join(directory, 'recomputed.json'), `${JSON.stringify({ ...result, renderMs: performance.now() - started }, null, 2)}\n`);
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const directory = process.argv[2];
  if (!directory || process.argv.length !== 3) {
    process.stderr.write('Usage: pnpm exec tsx scripts/bench/vector-report.ts <run-directory>\n');
    process.exitCode = 2;
  } else {
    renderBenchmarkReport(resolve(directory)).then((result) => {
      process.stdout.write(`${JSON.stringify({ complete: result.complete, problems: result.problems })}\n`);
      if (!result.complete) process.exitCode = 1;
    }).catch(() => {
      process.stderr.write('bench_report_recompute_failed\n');
      process.exitCode = 1;
    });
  }
}
