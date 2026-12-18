import type { IntentFailureKind, Verdict } from './contracts.js';

/**
 * 9.1/10.2：逐题通过与否取 Promptfoo 原生断言结果。
 * 项目只做完整性检查：分类器零调用时即便原生 equals 命中正确标签，也判执行异常。
 * 政策侧不再有二次判定或展示补丁——原生 metadata.shopcare 是唯一结论来源，
 * 由 policy-verdict.ts 回读，见 design.md「本轮重构与删除清单」。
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
