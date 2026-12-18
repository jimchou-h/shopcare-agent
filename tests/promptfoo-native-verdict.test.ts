import { describe, expect, it } from 'vitest';
import {
  intentVerdictFromNative,
  policyVerdictFromNative,
  reconcilePolicyFields,
  type NativeIntentEvidence,
  type NativePolicyEvidence
} from '../scripts/eval/promptfoo/native-verdict';

/**
 * 9.1：通过与否只取 Promptfoo 原生断言结果。项目只做完整性检查
 * （比如零调用不得通过）与业务指标，不再用另一套判分把原生失败翻成通过。
 */
describe('9.1 原生判定优先于项目判分', () => {
  describe('意图', () => {
    it('原生通过且有真实调用才判通过', () => {
      expect(intentVerdictFromNative({ nativeSuccess: true, calls: 1 })).toMatchObject({
        verdict: 'passed'
      });
    });

    it('7.1 零调用即使原生通过也不得通过', () => {
      const evidence: NativeIntentEvidence = { nativeSuccess: true, calls: 0 };
      expect(intentVerdictFromNative(evidence)).toMatchObject({
        verdict: 'execution_error',
        failureKind: 'not_called'
      });
      // 输出是正确标签也不能翻盘。
      expect(intentVerdictFromNative({ ...evidence, output: 'policy' }).verdict).toBe('execution_error');
    });

    it('原生失败一律不判通过，原因按 provider 元数据说明', () => {
      expect(intentVerdictFromNative({ nativeSuccess: false, calls: 1, failureKind: 'wrong_label' })).toMatchObject({
        verdict: 'failed', failureKind: 'wrong_label'
      });
      expect(intentVerdictFromNative({ nativeSuccess: false, calls: 0, failureKind: 'budget_exhausted' })).toMatchObject({
        verdict: 'execution_error', failureKind: 'budget_exhausted'
      });
    });
  });

  describe('政策', () => {
    const base: NativePolicyEvidence = {
      nativeSuccess: true,
      projectPass: true,
      projectVerdict: 'passed',
      failureKind: undefined
    };

    it('7.4 原生断言失败时，项目判通过也不得翻盘', () => {
      const result = policyVerdictFromNative({ ...base, nativeSuccess: false });
      expect(result.verdict).not.toBe('passed');
      expect(result.verdict).toBe('failed');
      expect(result.source).toBe('native');
    });

    it('原生失败且项目记录执行异常时按执行错误归类', () => {
      const result = policyVerdictFromNative({
        ...base, nativeSuccess: false, projectVerdict: 'execution_error', failureKind: 'generation_timeout'
      });
      expect(result).toMatchObject({ verdict: 'execution_error', failureKind: 'generation_timeout' });
    });

    it('待复核原生失败时保留待复核，不进通过分母', () => {
      const result = policyVerdictFromNative({
        ...base, nativeSuccess: false, projectVerdict: 'needs_review'
      });
      expect(result.verdict).toBe('needs_review');
    });

    it('原生通过才允许通过，且原因来源标记为原生', () => {
      expect(policyVerdictFromNative(base)).toMatchObject({ verdict: 'passed', source: 'native' });
    });

    it('原生通过但项目判失败时以原生为准，避免双重判分冲突', () => {
      const result = policyVerdictFromNative({ ...base, projectPass: false, projectVerdict: 'failed' });
      expect(result.verdict).toBe('passed');
      expect(result.source).toBe('native');
    });
  });

  it('10.2 原生未通过且缺输出事件时，三层字段不显示全通过', () => {
    const fields = { modelVerdict: 'passed', factVerdict: 'matched', endToEnd: 'passed' };
    const fixed = reconcilePolicyFields(fields, 'failed', false);
    expect(fixed.modelVerdict).toBe('not_observed');
    expect(fixed.endToEnd).toBe('not_observed');
    // 有输出事件时保留原三层判定；原生通过时也不动。
    expect(reconcilePolicyFields(fields, 'failed', true)).toEqual(fields);
    expect(reconcilePolicyFields(fields, 'passed', false)).toEqual(fields);
  });
});
