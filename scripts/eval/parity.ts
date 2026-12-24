import { createHash } from 'node:crypto';

/**
 * 评测迁移的逐计划键等价核对。
 *
 * 旧入口与候选入口各自以一次冻结计划为分母，每个计划键必须恰有一个结果；
 * 通过、判定失败、执行错误、待复核、未执行五类之和等于计划数。总分相同不能
 * 掩盖换题、缺题、重复、错组或归因变化，因此这里按计划键对齐后逐字段比较。
 *
 * 报告只保留键、字段名和稳定原因码，不写入问句、答案、引文或原始敏感标记。
 */
export const PARITY_VERDICTS = [
  'passed',
  'failed',
  'execution_error',
  'needs_review',
  'not_executed'
] as const;

export type ParityVerdict = (typeof PARITY_VERDICTS)[number];

export interface ParityPlanKey {
  key: string;
  group?: string;
  /** 必测键待复核阻断；诊断键或可选评分缺测只在门禁说明。 */
  required?: boolean;
}

export interface ParityResultRow {
  key: string;
  verdict: ParityVerdict;
  group?: string;
  /** 该键的允许观测；只比较规范化后的摘要，不回显内容。 */
  detail?: unknown;
}

export interface ParitySnapshot {
  plan: readonly ParityPlanKey[];
  rows: readonly ParityResultRow[];
  exitCode?: number;
}

export interface VerdictCounts {
  planned: number;
  passed: number;
  failed: number;
  executionErrors: number;
  needsReview: number;
  notExecuted: number;
}

export type ParityIssueKind =
  | 'empty_plan_key'
  | 'duplicate_plan_key'
  | 'duplicate_result_key'
  | 'unknown_result_key'
  | 'missing_result_key'
  | 'group_mismatch'
  | 'conservation_mismatch'
  | 'planned_mismatch'
  | 'verdict_mismatch'
  | 'detail_mismatch'
  | 'exit_code_mismatch';

export interface ParityIssue {
  kind: ParityIssueKind;
  side: 'baseline' | 'candidate' | 'both';
  key?: string;
  field?: 'verdict' | 'detail';
}

export interface VerdictDiff {
  key: string;
  field: 'verdict' | 'detail';
}

export interface ParityComparison {
  equivalent: boolean;
  baseline: VerdictCounts;
  candidate: VerdictCounts;
  issues: ParityIssue[];
  differences: VerdictDiff[];
}

function countsOf(rows: readonly ParityResultRow[]): VerdictCounts {
  const counts: VerdictCounts = {
    planned: rows.length,
    passed: 0,
    failed: 0,
    executionErrors: 0,
    needsReview: 0,
    notExecuted: 0
  };
  for (const row of rows) {
    if (row.verdict === 'passed') counts.passed += 1;
    else if (row.verdict === 'failed') counts.failed += 1;
    else if (row.verdict === 'execution_error') counts.executionErrors += 1;
    else if (row.verdict === 'needs_review') counts.needsReview += 1;
    else if (row.verdict === 'not_executed') counts.notExecuted += 1;
    else {
      // 未登记的判定值不能归入任何一类，交给守恒核对报出。
      counts.notExecuted += 1;
    }
  }
  return counts;
}

export function countVerdicts(rows: readonly ParityResultRow[]): VerdictCounts {
  return countsOf(rows);
}

/** 五类判定之和应等于计划数；未登记判定值不会改变总和，但会由结果契约单独核对。 */
export function conserved(counts: VerdictCounts): boolean {
  return (
    counts.passed + counts.failed + counts.executionErrors + counts.needsReview + counts.notExecuted ===
    counts.planned
  );
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`)
    .join(',')}}`;
}

/** 观测摘要仅用于等值核对；报告不保存原文。 */
export function parityDetailDigest(detail: unknown): string {
  return createHash('sha256').update(canonical(detail)).digest('hex').slice(0, 16);
}

function snapshotIssues(
  snapshot: ParitySnapshot,
  side: 'baseline' | 'candidate'
): { issues: ParityIssue[]; rowsByKey: Map<string, ParityResultRow>; planByKey: Map<string, ParityPlanKey> } {
  const issues: ParityIssue[] = [];
  const planByKey = new Map<string, ParityPlanKey>();
  for (const plan of snapshot.plan) {
    if (!plan.key) issues.push({ kind: 'empty_plan_key', side });
    if (planByKey.has(plan.key)) issues.push({ kind: 'duplicate_plan_key', side, key: plan.key });
    else planByKey.set(plan.key, plan);
  }
  const rowsByKey = new Map<string, ParityResultRow>();
  for (const row of snapshot.rows) {
    if (rowsByKey.has(row.key)) issues.push({ kind: 'duplicate_result_key', side, key: row.key });
    else rowsByKey.set(row.key, row);
    if (!planByKey.has(row.key)) issues.push({ kind: 'unknown_result_key', side, key: row.key });
    if (!(PARITY_VERDICTS as readonly string[]).includes(row.verdict)) {
      issues.push({ kind: 'conservation_mismatch', side, key: row.key });
    }
  }
  for (const plan of snapshot.plan) {
    const row = rowsByKey.get(plan.key);
    if (!row) {
      issues.push({ kind: 'missing_result_key', side, key: plan.key });
      continue;
    }
    if (plan.group !== undefined && row.group !== plan.group) {
      issues.push({ kind: 'group_mismatch', side, key: plan.key });
    }
  }
  const counts = countsOf(snapshot.rows);
  if (counts.planned !== snapshot.plan.length || !conserved(counts)) {
    issues.push({ kind: 'conservation_mismatch', side });
  }
  return { issues, rowsByKey, planByKey };
}

/**
 * 比较两侧的逐键结果与守恒状态。
 *
 * 即使某侧存在缺键或重复，也继续比对双方共有的键，便于一次看全差异；
 * 任何内部问题都会让 equivalent 为 false，不能用总分相同放行。
 */
export function compareParity(baseline: ParitySnapshot, candidate: ParitySnapshot): ParityComparison {
  const left = snapshotIssues(baseline, 'baseline');
  const right = snapshotIssues(candidate, 'candidate');
  const issues: ParityIssue[] = [...left.issues, ...right.issues];

  const samePlan =
    left.planByKey.size === right.planByKey.size &&
    [...left.planByKey.keys()].every((key) => right.planByKey.has(key));
  if (
    !samePlan ||
    [...left.planByKey.entries()].some(
      ([key, plan]) => right.planByKey.get(key)?.group !== plan.group
    )
  ) {
    issues.push({ kind: 'planned_mismatch', side: 'both' });
  }

  const differences: VerdictDiff[] = [];
  for (const key of [...new Set([...left.rowsByKey.keys(), ...right.rowsByKey.keys()])].sort()) {
    const a = left.rowsByKey.get(key);
    const b = right.rowsByKey.get(key);
    if (!a || !b) continue;
    if (a.verdict !== b.verdict) differences.push({ key, field: 'verdict' });
    if (canonical(a.detail) !== canonical(b.detail)) differences.push({ key, field: 'detail' });
  }
  if (
    baseline.exitCode !== undefined &&
    candidate.exitCode !== undefined &&
    baseline.exitCode !== candidate.exitCode
  ) {
    issues.push({ kind: 'exit_code_mismatch', side: 'both' });
  }

  const baselineCounts = countsOf(baseline.rows);
  const candidateCounts = countsOf(candidate.rows);
  return {
    equivalent: issues.length === 0 && differences.length === 0,
    baseline: baselineCounts,
    candidate: candidateCounts,
    issues,
    differences
  };
}
