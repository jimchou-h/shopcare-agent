/**
 * 7.4 CI 门禁：只读原生结果与运行前冻结清单，不重跑请求、不另存逐题判分。
 *
 * 必测题缺题、重复、失败、执行错误、未执行、待复核或模式混用 → 非零退出；
 * 历史诊断组待复核与可选语义分缺测只记说明，允许通过。
 * 未知样本 ID 只记数量，不回显原始标记，避免敏感内容进入命令行或日志。
 */
export type GateVerdict = 'passed' | 'failed' | 'execution_error' | 'needs_review' | 'not_executed';
export type GateMode = 'fixture' | 'real';

export interface NativeGateResultRow {
  sampleId: string;
  verdict: GateVerdict;
  group?: string;
  mode?: GateMode;
}

export interface NativeGateReport {
  suite: string;
  mode: GateMode;
  planned: number;
  results: NativeGateResultRow[];
  expectedIds: readonly string[];
  /** 历史诊断样本 ID，其 needs_review 不阻断。 */
  diagnosisIds: readonly string[];
  /** 运行前冻结的样本分组，用于核对报告行没有把必测偷偷改成诊断。 */
  expectedGroups?: Readonly<Record<string, string>>;
  semanticMissing?: number;
}

export interface NativeGateOutcome {
  ok: boolean;
  exitCode: 0 | 1;
  reasons: string[];
  notes: string[];
}

const BLOCKING_VERDICT_REASON: Partial<Record<GateVerdict, string>> = {
  failed: 'mandatory_failed',
  execution_error: 'mandatory_execution_error',
  not_executed: 'mandatory_not_executed',
  needs_review: 'mandatory_needs_review'
};

export function evaluateNativeGate(report: NativeGateReport): NativeGateOutcome {
  const reasons: string[] = [];
  const notes: string[] = [];
  const expected = new Set(report.expectedIds);
  const diagnosis = new Set(report.diagnosisIds);
  const expectedGroups = report.expectedGroups;
  const seen = new Set<string>();
  // 政策题由 Provider 写入观测模式；未执行行允许缺测，其余行缺模式就是身份不完整。
  const modeRequired = report.suite === 'policy';

  if (report.results.length !== report.planned || report.results.length !== expected.size) {
    reasons.push('planned_mismatch');
  }

  let duplicates = 0;
  let unknown = 0;
  for (const row of report.results) {
    if (seen.has(row.sampleId)) duplicates += 1;
    seen.add(row.sampleId);
    if (!expected.has(row.sampleId)) unknown += 1;
    if (row.mode && row.mode !== report.mode) reasons.push('isolation_mixed_mode');
    if (modeRequired && row.verdict !== 'not_executed' && row.mode === undefined) {
      reasons.push('isolation_mode_missing');
    }
    // 政策报告逐行带分组，必须与冻结清单核对，不能用报告自己提供的组别自证。
    // 意图报告不带该字段，保持既有门禁语义。
    if (expectedGroups && (modeRequired || row.group !== undefined)) {
      const plannedGroup = expectedGroups[row.sampleId];
      if (plannedGroup === undefined || row.group === undefined || row.group !== plannedGroup) {
        reasons.push('group_mismatch');
      }
    }

    const isDiagnosis = diagnosis.has(row.sampleId);
    const blocking = BLOCKING_VERDICT_REASON[row.verdict];
    if (blocking) {
      if (isDiagnosis && row.verdict === 'needs_review') {
        notes.push('diagnosis_needs_review_allowed');
      } else {
        reasons.push(blocking);
      }
    }
  }
  if (duplicates > 0) reasons.push('duplicate_sample');
  if (unknown > 0) reasons.push('unknown_sample');
  if ((report.semanticMissing ?? 0) > 0) notes.push('semantic_missing_allowed');

  const uniqueReasons = [...new Set(reasons)];
  return {
    ok: uniqueReasons.length === 0,
    exitCode: uniqueReasons.length === 0 ? 0 : 1,
    reasons: uniqueReasons,
    notes: [...new Set(notes)]
  };
}
