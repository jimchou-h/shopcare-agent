import type { IntentFailureKind, IntentLabel, Verdict } from './contracts.js';

/**
 * 判分口径：错标签是业务未通过；未调用、非法结构、超时与替身未匹配是执行错误；
 * 待复核保留在分母但不计通过。任何一侧缺题都记未执行，不从成功交集重取分母。
 *
 * 反例（在 tests/promptfoo-dataset.test.ts 中固定）：
 * - 期望 policy、实际 exchange → failed / wrong_label，不能记为通过。
 * - 替身未命中或分类器未发起调用 → execution_error，不能记作分类错误或改为正确标签。
 * - 上游超时或返回非法 JSON → execution_error，不按澄清题通过。
 * - 诊断组只展示，不并入有答案与无答案的正确率。
 */
export interface IntentObservation {
  called: boolean;
  label?: IntentLabel;
  failureKind?: IntentFailureKind;
}

export interface IntentScore {
  verdict: Verdict;
  reason: string;
  failureKind?: IntentFailureKind;
}

const FAILURE_REASON: Record<IntentFailureKind, string> = {
  wrong_label: '实际分类标签与期望不一致',
  not_called: '分类器未发起调用',
  invalid_structure: '上游响应结构非法',
  timeout: '分类请求超时',
  upstream_error: '上游请求失败',
  unmatched_fixture: '固定响应与请求不匹配',
  budget_exhausted: '真实模式调用预算耗尽',
  model_mismatch: '真实模式模型与声明不一致',
  blocked_destination: '真实模式拒绝非官方端点',
  aborted: '上游请求被主动中止',
  http_auth: '上游返回鉴权失败（401/403）',
  http_rate_limited: '上游返回限流（402/429）',
  http_5xx: '上游返回 HTTP 5xx'
} as const;

export function scoreIntent(observation: IntentObservation, expected: IntentLabel): IntentScore {
  if (!observation.called) {
    // 零调用但已有明确预算/守卫失败时保留该原因，不能被通用的 not_called 覆盖。
    const kind = observation.failureKind ?? 'not_called';
    return { verdict: 'execution_error', failureKind: kind, reason: FAILURE_REASON[kind] };
  }
  if (observation.failureKind && observation.failureKind !== 'wrong_label') {
    const kind = observation.failureKind;
    return { verdict: 'execution_error', failureKind: kind, reason: FAILURE_REASON[kind] };
  }
  if (observation.label !== expected) {
    return { verdict: 'failed', failureKind: 'wrong_label', reason: FAILURE_REASON.wrong_label };
  }
  return { verdict: 'passed', reason: '实际分类标签与期望一致' };
}

export interface GroupScoreSummary {
  planned: number;
  passed: number;
  failed: number;
  executionErrors: number;
  needsReview: number;
  notExecuted: number;
}

/** 计分组守恒：预定数 = 通过 + 判定失败 + 执行错误 + 待复核 + 未执行。 */
export function summarizeVerdicts(verdicts: readonly Verdict[]): GroupScoreSummary {
  const summary: GroupScoreSummary = {
    planned: verdicts.length,
    passed: 0,
    failed: 0,
    executionErrors: 0,
    needsReview: 0,
    notExecuted: 0
  };
  for (const verdict of verdicts) {
    if (verdict === 'passed') summary.passed += 1;
    else if (verdict === 'failed') summary.failed += 1;
    else if (verdict === 'execution_error') summary.executionErrors += 1;
    else if (verdict === 'needs_review') summary.needsReview += 1;
    else summary.notExecuted += 1;
  }
  return summary;
}
