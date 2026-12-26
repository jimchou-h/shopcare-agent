import { createHash } from 'node:crypto';
import type { VectorData, VectorRow } from './vector-data.js';

export const BENCH_TOP_K = 5;
export const BENCH_TIE_TOLERANCE = 1e-6;
export const HNSW_MIN_RECALL = 0.95;

export interface BenchHit {
  readonly id: string;
  readonly score: number;
}

export interface ExactTopK {
  readonly ranked: readonly BenchHit[];
  readonly requiredIds: readonly string[];
  readonly boundaryIds: readonly string[];
  readonly expectedCount: number;
}

export const OBSERVATION_STATUSES = [
  'ok', 'timeout', 'error', 'cancelled', 'not_executed', 'fallback',
  'configuration_mismatch', 'empty', 'protocol_failure'
] as const;

export type ObservationStatus = (typeof OBSERVATION_STATUSES)[number];

export interface BenchObservation {
  readonly queryId: string;
  readonly status: ObservationStatus;
  readonly hits: readonly BenchHit[];
  readonly durationMs: number | null;
  readonly failureCode?: string;
  readonly actual?: unknown;
}

type ScoreStatus = ObservationStatus | 'incomplete';

export interface QueryScore {
  readonly queryId: string;
  readonly status: ScoreStatus;
  readonly numerator: number;
  readonly denominator: number;
  readonly durationMs: number | null;
}

export interface LatencyPercentiles {
  readonly p50: number;
  readonly p95: number;
  readonly p99: number;
}

export interface BenchRoundSummary {
  readonly planned: number;
  readonly executed: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly missingTiming: number;
  readonly complete: boolean;
  readonly numerator: number;
  readonly denominator: number;
  readonly recall: number;
  readonly statusCounts: Readonly<Record<ScoreStatus, number>>;
  readonly latencyMs: LatencyPercentiles | null;
  readonly successfulLatencyMs: LatencyPercentiles | null;
  readonly qps: number | null;
  readonly attemptedQps: number | null;
  readonly queryScores: readonly QueryScore[];
  readonly unexpectedQueryIds: readonly string[];
}

export interface RoundScoringInput {
  readonly planQueryIds: readonly string[];
  readonly observations: readonly BenchObservation[];
  readonly reference: ReadonlyMap<string, ExactTopK>;
  readonly isKnownId: (id: string) => boolean;
  readonly wallMs: number | null;
  readonly timeoutMs: number;
}

function vectorNorm(values: Float32Array, offset: number, length: number): number {
  let squared = 0;
  for (let position = offset; position < offset + length; position += 1) {
    const value = values[position]!;
    squared += value * value;
  }
  if (!Number.isFinite(squared) || squared === 0) {
    throw new Error('vector_reference_norm: expected finite positive norm');
  }
  return Math.sqrt(squared);
}

function dotProduct(rows: Float32Array, offset: number, query: Float32Array): number {
  // 双精度独立累加。展开四分量减少内层循环依赖，百万档仍逐行计算所有点积。
  let first = 0;
  let second = 0;
  let third = 0;
  let fourth = 0;
  let position = 0;
  for (; position + 3 < query.length; position += 4) {
    first += rows[offset + position]! * query[position]!;
    second += rows[offset + position + 1]! * query[position + 1]!;
    third += rows[offset + position + 2]! * query[position + 2]!;
    fourth += rows[offset + position + 3]! * query[position + 3]!;
  }
  for (; position < query.length; position += 1) {
    first += rows[offset + position]! * query[position]!;
  }
  return (first + second) + (third + fourth);
}

function comesBefore(score: number, row: number, other: number, scores: Float64Array, rowId: (index: number) => string): boolean {
  const otherScore = scores[other]!;
  return score > otherScore || (score === otherScore && rowId(row) < rowId(other));
}

function exactScorer(values: Float32Array, dimension: number, size: number, rowId: (index: number) => string) {
  if (size < 1 || dimension < 1 || values.length !== size * dimension) {
    throw new Error('vector_reference_shape: corpus shape is invalid');
  }
  const norms = Float64Array.from({ length: size }, (_value, row) => vectorNorm(values, row * dimension, dimension));
  const scores = new Float64Array(size);
  return (query: Float32Array): ExactTopK => {
    if (query.length !== dimension) throw new Error('vector_reference_shape: query dimension differs');
    const queryNorm = vectorNorm(query, 0, dimension);
    const expectedCount = Math.min(BENCH_TOP_K, size);
    const best: number[] = [];
    for (let row = 0; row < size; row += 1) {
      const score = dotProduct(values, row * dimension, query) / (queryNorm * norms[row]!);
      scores[row] = score;
      let position = best.length;
      while (position > 0 && comesBefore(score, row, best[position - 1]!, scores, rowId)) position -= 1;
      if (position < expectedCount) {
        best.splice(position, 0, row);
        if (best.length > expectedCount) best.pop();
      }
    }
    const cutoff = scores[best[expectedCount - 1]!]!;
    const boundaryIds = [];
    for (let row = 0; row < size; row += 1) {
      if (Math.abs(scores[row]! - cutoff) <= BENCH_TIE_TOLERANCE) boundaryIds.push(rowId(row));
    }
    return {
      ranked: best.map((row) => ({ id: rowId(row), score: scores[row]! })),
      requiredIds: best.filter((row) => scores[row]! > cutoff + BENCH_TIE_TOLERANCE).map(rowId),
      boundaryIds: boundaryIds.sort(),
      expectedCount
    };
  };
}

/** 供小型契约夹具核对原始短表；标准基准用下面的紧凑语料入口。 */
export function exactTopK(rows: readonly VectorRow[], query: Float32Array): ExactTopK {
  const values = new Float32Array(rows.length * query.length);
  const ids = new Set<string>();
  for (const [position, row] of rows.entries()) {
    if (row.vector.length !== query.length || row.id.length === 0 || ids.has(row.id)) {
      throw new Error('vector_reference_shape: duplicate ID or different row dimension');
    }
    ids.add(row.id);
    values.set(row.vector, position * query.length);
  }
  return exactScorer(values, query.length, rows.length, (position) => rows[position]!.id)(query);
}

/** 对共同 Float32 输入扫全量语料，独立于 Memory 和 Milvus 的评分与排序。 */
export function createExactReference(data: VectorData, queries: readonly VectorRow[]): Map<string, ExactTopK> {
  const score = exactScorer(data.values, data.dimension, data.size, data.rowId);
  const reference = new Map<string, ExactTopK>();
  for (const { id, vector } of queries) {
    if (reference.has(id)) throw new Error('vector_reference_query: duplicate query ID');
    reference.set(id, score(vector));
  }
  return reference;
}

function validTiming(durationMs: number | null): durationMs is number {
  return durationMs !== null && Number.isFinite(durationMs) && durationMs >= 0;
}

/** 坏协议整条计零，合法非空短结果保留实际命中与不完整状态。 */
export function scoreObservation(
  reference: ExactTopK,
  observation: BenchObservation,
  isKnownId: (id: string) => boolean
): QueryScore {
  const result = {
    queryId: observation.queryId,
    numerator: 0,
    denominator: reference.expectedCount,
    durationMs: validTiming(observation.durationMs) ? observation.durationMs : null
  };
  if (observation.status !== 'ok') return { ...result, status: observation.status };
  if (!Array.isArray(observation.hits) || observation.hits.length > BENCH_TOP_K || result.durationMs === null) {
    return { ...result, status: 'protocol_failure' };
  }
  if (observation.hits.length === 0) return { ...result, status: 'empty' };

  const ids = new Set<string>();
  for (const hit of observation.hits) {
    if (!hit || typeof hit.id !== 'string' || !isKnownId(hit.id) || ids.has(hit.id) ||
      !Number.isFinite(hit.score) || Math.abs(hit.score) > 1 + BENCH_TIE_TOLERANCE) {
      return { ...result, status: 'protocol_failure' };
    }
    ids.add(hit.id);
  }
  const requiredHits = reference.requiredIds.filter((id) => ids.has(id)).length;
  const boundaryHits = reference.boundaryIds.filter((id) => ids.has(id)).length;
  return {
    ...result,
    status: ids.size === reference.expectedCount ? 'ok' : 'incomplete',
    numerator: requiredHits + Math.min(reference.expectedCount - reference.requiredIds.length, boundaryHits)
  };
}

function percentiles(durations: readonly number[]): LatencyPercentiles | null {
  if (durations.length === 0) return null;
  const sorted = [...durations].sort((left, right) => left - right);
  const nearestRank = (quantile: number) => sorted[Math.ceil(sorted.length * quantile) - 1]!;
  return { p50: nearestRank(0.5), p95: nearestRank(0.95), p99: nearestRank(0.99) };
}

function emptyStatusCounts(): Record<ScoreStatus, number> {
  return {
    ok: 0,
    timeout: 0,
    error: 0,
    cancelled: 0,
    not_executed: 0,
    fallback: 0,
    configuration_mismatch: 0,
    empty: 0,
    protocol_failure: 0,
    incomplete: 0
  };
}

/** 固定用计划分母重算；未知或重复观测不得冒充完成，超时按配置时长结算。 */
export function summarizeRound(input: RoundScoringInput): BenchRoundSummary {
  const { planQueryIds, observations, reference, isKnownId, wallMs, timeoutMs } = input;
  const ids = new Set(planQueryIds);
  if (ids.size === 0 || ids.size !== planQueryIds.length || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error('vector_round_plan: expected unique queries and a positive timeout');
  }
  const observedById = new Map<string, BenchObservation>();
  const unexpectedQueryIds = new Set<string>();
  const duplicate = new Set<string>();
  for (const observation of observations) {
    if (!ids.has(observation.queryId)) {
      unexpectedQueryIds.add(observation.queryId);
      continue;
    }
    if (observedById.has(observation.queryId)) duplicate.add(observation.queryId);
    else observedById.set(observation.queryId, observation);
  }
  const statusCounts = emptyStatusCounts();
  const durations: number[] = [];
  const successes: number[] = [];
  let numerator = 0;
  let denominator = 0;
  let executed = 0;
  const queryScores = planQueryIds.map((queryId): QueryScore => {
    const exact = reference.get(queryId);
    const raw = observedById.get(queryId);
    let score: QueryScore;
    if (!raw || duplicate.has(queryId) || !exact) {
      score = { queryId, status: raw ? 'protocol_failure' : 'not_executed', numerator: 0, denominator: exact?.expectedCount ?? BENCH_TOP_K, durationMs: null };
    } else {
      score = scoreObservation(exact, raw, isKnownId);
    }
    if (score.status === 'timeout') score = { ...score, durationMs: timeoutMs };
    if (score.status === 'cancelled' || score.status === 'not_executed') {
      score = { ...score, durationMs: null };
    } else {
      executed += 1;
    }
    if (score.durationMs !== null) {
      durations.push(score.durationMs);
      if (score.status === 'ok') successes.push(score.durationMs);
    }
    statusCounts[score.status] += 1;
    numerator += score.numerator;
    denominator += score.denominator;
    return score;
  });
  const planned = ids.size;
  const succeeded = statusCounts.ok;
  const wallSeconds = validTiming(wallMs) && wallMs > 0 ? wallMs / 1000 : null;
  const complete = succeeded === planned && unexpectedQueryIds.size === 0 && wallSeconds !== null;
  return {
    planned,
    executed,
    succeeded,
    failed: planned - succeeded,
    complete,
    missingTiming: planned - durations.length,
    numerator,
    denominator,
    recall: numerator / denominator,
    statusCounts,
    queryScores,
    unexpectedQueryIds: [...unexpectedQueryIds].sort(),
    latencyMs: percentiles(durations),
    successfulLatencyMs: percentiles(successes),
    qps: wallSeconds === null ? null : succeeded / wallSeconds,
    attemptedQps: wallSeconds === null ? null : executed / wallSeconds
  };
}

export interface TuningIndex {
  readonly m: number;
  readonly efConstruction: number;
  readonly ef: number;
}

export interface TuningPoint {
  readonly index: TuningIndex;
  readonly rounds: readonly { readonly concurrency: number; readonly summary: BenchRoundSummary }[];
}

export interface TuningSelection {
  readonly index: TuningIndex;
  readonly qualified: boolean;
  readonly recall: number;
  readonly medianP95Ms: number | null;
}

export function fingerprintBenchIndex(data: { readonly fingerprint: string; readonly size: number; readonly dimension: number }, index: string): string {
  return createHash('sha256').update(JSON.stringify({
    metric: 'COSINE', fingerprint: data.fingerprint, size: data.size, dimension: data.dimension, index
  })).digest('hex');
}

export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

/** 冻结的调参排序只接收调参轮数据；失败和缺证不能成为合格候选。 */
export function selectTuningCandidate(points: readonly TuningPoint[]): TuningSelection | undefined {
  const ranked = points.map(({ index, rounds }) => {
    const numerator = rounds.reduce((sum, { summary }) => sum + summary.numerator, 0);
    const denominator = rounds.reduce((sum, { summary }) => sum + summary.denominator, 0);
    const recall = denominator ? numerator / denominator : 0;
    const p95 = rounds.filter(({ concurrency }) => concurrency === 1)
      .flatMap(({ summary }) => (summary.latencyMs === null ? [] : [summary.latencyMs.p95]));
    const qualified = p95.length > 0 && rounds.every(({ summary }) => summary.complete) && recall >= HNSW_MIN_RECALL;
    return { index, recall, qualified, medianP95Ms: median(p95) };
  });
  return ranked.sort((left, right) => {
    if (left.qualified !== right.qualified) return left.qualified ? -1 : 1;
    if (!left.qualified && left.recall !== right.recall) return right.recall - left.recall;
    const leftP95 = left.medianP95Ms ?? Infinity;
    const rightP95 = right.medianP95Ms ?? Infinity;
    if (leftP95 !== rightP95) return leftP95 - rightP95;
    return left.index.ef - right.index.ef || left.index.m - right.index.m;
  })[0];
}
