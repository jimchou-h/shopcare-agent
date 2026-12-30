import type { Evidence, Scores } from './scoring.js';

type Status = 'ok' | 'error' | 'timeout' | 'skipped';

interface PlannedQuestion {
  queryId: string;
  group: string;
  requiredEvidence: readonly Evidence[];
}

interface QualityRow {
  queryId: string;
  status: Status;
  hitCount: number;
  score: Scores | null;
  contextCodePoints: number | null;
  contextTokenCount: number | null;
}

interface TimingRow {
  queryId: string;
  round: number;
  status: Status;
  durationMs: number | null;
}

interface Checks {
  stable: boolean;
  outOfBounds: number;
  comparable: boolean;
  rounds?: number;
}

interface ScoredQuestion {
  withEvidence: boolean;
  quality: QualityRow | undefined;
}

interface GroupSummary {
  withEvidence: number;
  noEvidence: number;
  recall: number | null;
  precision: number | null;
  mrr: number | null;
  ndcg: number | null;
  covered: number;
  coverage: number | null;
  emptyNoEvidence: number;
  distractorNoEvidence: number;
  unmeasuredNoEvidence: number;
}

export interface StrategySummary {
  complete: boolean;
  comparable: boolean;
  stable: boolean;
  planned: number;
  plannedTimings: number;
  measuredTimings: number;
  p95Ms: number | null;
  outOfBounds: number;
  overall: GroupSummary;
  groups: Record<string, GroupSummary>;
}

const TIMEOUT_MS = 2000;
const MIN_COVERAGE_GAIN = 2;
const MAX_GROUP_LOSS = 1;
const MAX_P95_RATIO = 1.25;

function uniqueRows<T>(rows: readonly T[], key: (row: T) => string) {
  const keyed = new Map<string, T | undefined>();
  for (const row of rows) {
    const id = key(row);
    keyed.set(id, keyed.has(id) ? undefined : row);
  }
  return keyed;
}

function summarizeGroup(rows: readonly ScoredQuestion[]): GroupSummary {
  let withEvidence = 0;
  let covered = 0;
  let emptyNoEvidence = 0;
  let distractorNoEvidence = 0;
  let unmeasuredNoEvidence = 0;
  const qualitySum = { recall: 0, precision: 0, mrr: 0, ndcg: 0 };
  for (const row of rows) {
    const observation = row.quality?.status === 'ok' ? row.quality : undefined;
    const score = observation?.score;
    if (row.withEvidence) {
      withEvidence += 1;
      qualitySum.recall += score?.recall ?? 0;
      qualitySum.precision += score?.precision ?? 0;
      qualitySum.mrr += score?.mrr ?? 0;
      qualitySum.ndcg += score?.ndcg ?? 0;
      if (score?.covered) covered += 1;
    } else if (!score) {
      unmeasuredNoEvidence += 1;
    } else if (observation.hitCount === 0) {
      emptyNoEvidence += 1;
    } else {
      distractorNoEvidence += 1;
    }
  }
  return {
    withEvidence,
    noEvidence: rows.length - withEvidence,
    recall: withEvidence ? qualitySum.recall / withEvidence : null,
    precision: withEvidence ? qualitySum.precision / withEvidence : null,
    mrr: withEvidence ? qualitySum.mrr / withEvidence : null,
    ndcg: withEvidence ? qualitySum.ndcg / withEvidence : null,
    covered,
    coverage: withEvidence ? covered / withEvidence : null,
    emptyNoEvidence,
    distractorNoEvidence,
    unmeasuredNoEvidence
  };
}

function timingKey(row: Pick<TimingRow, 'round' | 'queryId'>): string {
  return JSON.stringify([row.round, row.queryId]);
}

function observedDuration(row: TimingRow | undefined): number | null {
  if (!row || row.status === 'skipped') return null;
  const { durationMs } = row;
  const measured = durationMs !== null && Number.isFinite(durationMs) && durationMs >= 0;
  if (row.status === 'timeout') return measured ? Math.max(TIMEOUT_MS, durationMs) : TIMEOUT_MS;
  return measured ? durationMs : null;
}

/** 按锁定题单聚合，评分只取首轮，任何轮次缺测或失败都阻止胜出。 */
export function summarizeStrategy(
  queries: readonly PlannedQuestion[],
  quality: readonly QualityRow[],
  timings: readonly TimingRow[],
  checks: Checks
): StrategySummary {
  const rounds = checks.rounds ?? 3;
  if (!Number.isSafeInteger(rounds) || rounds < 1 || !queries.length
    || new Set(queries.map(({ queryId }) => queryId)).size !== queries.length) {
    throw new Error('invalid_metric_plan');
  }
  const byQuery = uniqueRows(quality, (row) => row.queryId);
  const byTiming = uniqueRows(timings, timingKey);
  const expectedTimings = queries.length * rounds;
  const durations: number[] = [];
  const groupRows = new Map<string, ScoredQuestion[]>();
  let complete = checks.stable && quality.length === queries.length
    && timings.length === expectedTimings;
  const scored = queries.map(({ queryId, group, requiredEvidence }) => {
    const row = byQuery.get(queryId);
    if (row?.status !== 'ok' || row.score === null || row.contextCodePoints === null) complete = false;
    for (let round = 1; round <= rounds; round += 1) {
      const timing = byTiming.get(timingKey({ round, queryId }));
      const duration = observedDuration(timing);
      if (duration !== null) durations.push(duration);
      if (timing?.status !== 'ok' || duration === null) complete = false;
    }
    const item = { withEvidence: requiredEvidence.length > 0, quality: row };
    const inGroup = groupRows.get(group) ?? [];
    inGroup.push(item);
    groupRows.set(group, inGroup);
    return item;
  });
  durations.sort((left, right) => left - right);
  return {
    complete,
    comparable: checks.comparable,
    stable: checks.stable,
    planned: queries.length,
    plannedTimings: expectedTimings,
    measuredTimings: durations.length,
    p95Ms: durations[Math.ceil(durations.length * 0.95) - 1] ?? null,
    outOfBounds: checks.outOfBounds,
    overall: summarizeGroup(scored),
    groups: Object.fromEntries([...groupRows].map(([group, rows]) => [group, summarizeGroup(rows)]))
  };
}

/** 只在同口径、完整的成对结果上给出复评资格，并保留每项未过门槛。 */
export function compareStrategies(baseline: StrategySummary, candidate: StrategySummary) {
  const reasons: string[] = [];
  if (!baseline.complete) reasons.push('baseline_incomplete');
  if (!candidate.complete) reasons.push('candidate_incomplete');
  if (!baseline.comparable || !candidate.comparable) reasons.push('incomparable_runs');
  const names = Object.keys(baseline.groups);
  const sameCounts = baseline.planned === candidate.planned
    && baseline.plannedTimings === candidate.plannedTimings
    && names.length === Object.keys(candidate.groups).length
    && names.every((name) => {
      const baseGroup = baseline.groups[name]!;
      const candidateGroup = candidate.groups[name];
      return candidateGroup?.withEvidence === baseGroup.withEvidence
        && candidateGroup.noEvidence === baseGroup.noEvidence;
    });
  if (!sameCounts) reasons.push('different_denominators');
  const coverageDelta = candidate.overall.covered - baseline.overall.covered;
  if (coverageDelta < MIN_COVERAGE_GAIN) reasons.push('coverage_gain_below_minimum');
  const regressedGroups = names.filter((name) => {
    const candidateGroup = candidate.groups[name];
    const original = baseline.groups[name]!;
    return candidateGroup && original.covered - candidateGroup.covered > MAX_GROUP_LOSS;
  });
  if (regressedGroups.length) reasons.push('group_regression');
  if (baseline.outOfBounds !== 0 || candidate.outOfBounds !== 0) reasons.push('out_of_bounds');
  let p95Ratio: number | null = null;
  if (baseline.p95Ms === null || candidate.p95Ms === null) {
    reasons.push('p95_missing');
  } else {
    if (baseline.p95Ms > 0) p95Ratio = candidate.p95Ms / baseline.p95Ms;
    if (candidate.p95Ms > baseline.p95Ms * MAX_P95_RATIO) reasons.push('p95_over_budget');
  }
  return { candidate: reasons.length === 0, reasons, coverageDelta, regressedGroups, p95Ratio };
}
