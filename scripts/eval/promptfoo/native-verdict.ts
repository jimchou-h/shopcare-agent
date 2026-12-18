import type { IntentFailureKind, Verdict } from './contracts.js';

/**
 * 9.1：逐题通过与否的唯一来源是 Promptfoo 原生断言结果（result.success）。
 * 项目不再用第二套判分把原生失败翻成通过；只保留完整性检查：
 * 分类器零调用时即便原生 equals 命中正确标签，也判执行异常。
 * 三层业务字段（模型/引用/端到端）仍由各自指标提供，不参与通过判定。
 */
export interface NativeIntentEvidence {
  nativeSuccess: boolean;
  calls: number;
  failureKind?: IntentFailureKind;
  output?: string;
}

export interface IntentNativeVerdict {
  verdict: Verdict;
  failureKind?: IntentFailureKind;
}

export function intentVerdictFromNative(evidence: NativeIntentEvidence): IntentNativeVerdict {
  // 完整性检查优先于原生通过：没有真实调用就没有分类结果。
  if (evidence.calls < 1) {
    return {
      verdict: 'execution_error',
      failureKind: evidence.failureKind ?? 'not_called'
    };
  }
  if (evidence.nativeSuccess) return { verdict: 'passed' };
  if (evidence.failureKind && evidence.failureKind !== 'wrong_label') {
    return { verdict: 'execution_error', failureKind: evidence.failureKind };
  }
  return { verdict: 'failed', ...(evidence.failureKind ? { failureKind: evidence.failureKind } : {}) };
}

export interface NativePolicyEvidence<F = string> {
  nativeSuccess: boolean;
  projectPass: boolean;
  projectVerdict: Verdict;
  failureKind?: F;
}

export interface PolicyNativeVerdict<F = string> {
  verdict: Verdict;
  failureKind?: F;
  /** 判定来源恒为原生，便于报告核对没有第二份逐题判分。 */
  source: 'native';
}

/**
 * 政策 verdict 直接取原生断言：原生失败时项目判通过一律不采纳；
 * 项目侧 verdict 只在原生失败时用于归类（执行错误/待复核），不决定通过。
 */
export function policyVerdictFromNative<F = string>(evidence: NativePolicyEvidence<F>): PolicyNativeVerdict<F> {
  if (evidence.nativeSuccess) return { verdict: 'passed', source: 'native' };
  const verdict: Verdict =
    evidence.projectVerdict === 'execution_error'
      ? 'execution_error'
      : evidence.projectVerdict === 'needs_review'
        ? 'needs_review'
        : 'failed';
  return {
    verdict,
    ...(evidence.failureKind ? { failureKind: evidence.failureKind } : {}),
    source: 'native'
  };
}

/**
 * 10.2：原生断言未通过时，项目三层业务字段不能同时显示全通过，否则报告自相矛盾
 * ——例如输出结构缺字段，原生已判失败，模型/事实/端到端却仍写 passed。
 * 这里只修展示一致性：不代替判分，也不改变 verdict。
 */
export interface PolicyFieldConsistency {
  modelVerdict: string;
  factVerdict: string;
  endToEnd: string;
}

export function reconcilePolicyFields(
  fields: PolicyFieldConsistency,
  nativeVerdict: Verdict,
  hasOutputEvents: boolean
): PolicyFieldConsistency {
  if (nativeVerdict === 'passed' || hasOutputEvents) return fields;
  const downgrade = <T extends string>(value: T): T | 'not_observed' =>
    value === 'passed' ? 'not_observed' : value;
  return {
    modelVerdict: downgrade(fields.modelVerdict),
    factVerdict: downgrade(fields.factVerdict),
    endToEnd: downgrade(fields.endToEnd)
  };
}
