import { describe, expect, it } from 'vitest';
import {
  intentVerdictFromNative,
  type NativeIntentEvidence
} from '../scripts/eval/promptfoo/native-verdict';
import {
  readShopcareMetadata,
  shopcareMetadataOf,
  type ShopcareMetadata
} from '../scripts/eval/promptfoo/policy-verdict';
import type { PolicyScore } from '../scripts/eval/promptfoo/scoring';

/**
 * 9.1/10.2：逐题通过只取原生断言。意图保留零调用完整性检查；
 * 政策不再有二次判定或展示补丁，改为校验从原生 componentResults 回读唯一元数据。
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
});

function score(overrides: Partial<PolicyScore> = {}): PolicyScore {
  return {
    verdict: 'passed',
    pass: true,
    score: 1,
    modelVerdict: 'passed',
    citationVerdict: 'validated',
    factVerdict: 'matched',
    endToEnd: 'passed',
    reason: 'ok',
    citationCorrect: true,
    modelCorrectRefusal: false,
    falseRefusal: false,
    noEvidenceFalseAnswer: false,
    ...overrides
  };
}

/** 模拟原生 GradingResult：业务组件带 shopcare，可选语义分组件不带。 */
function resultOf(components: unknown[], pass = true): { gradingResult: Record<string, unknown> } {
  return { gradingResult: { pass, componentResults: components } };
}

describe('10.2 从原生结果回读唯一业务结论', () => {
  const id = 'policy-window-01';
  const meta: ShopcareMetadata = shopcareMetadataOf(id, 'fixture', score());

  it('按 sampleId 精确定位业务组件，语义分组件不干扰', () => {
    const result = resultOf([
      { metadata: { shopcare: { ...meta, sampleId: 'other-id' } } },
      { metadata: { other: true } },
      { metadata: { shopcare: meta } }
    ]);
    expect(readShopcareMetadata(result as never, id)).toMatchObject({
      sampleId: id,
      verdict: 'passed',
      citationCorrect: true
    });
  });

  it('元数据缺失、重复或非法都不回读，避免损坏结论被当通过', () => {
    expect(readShopcareMetadata(resultOf([]) as never, id)).toBeUndefined();
    expect(readShopcareMetadata(resultOf([{ metadata: { shopcare: meta } }, { metadata: { shopcare: meta } }]) as never, id)).toBeUndefined();
    expect(readShopcareMetadata(resultOf([{ metadata: { shopcare: { ...meta, verdict: 'bogus' } } }]) as never, id)).toBeUndefined();
  });

  it('原生断言失败与业务 verdict 矛盾时不回读，原生失败不翻盘', () => {
    // 原生整体 pass=false 但元数据写 passed：矛盾，判损坏。
    expect(readShopcareMetadata(resultOf([{ metadata: { shopcare: meta } }], false) as never, id)).toBeUndefined();
    // 原生失败且元数据一致写失败：正常回读失败结论。
    const failed = shopcareMetadataOf(id, 'fixture', score({ verdict: 'failed', pass: false, citationCorrect: false }));
    expect(readShopcareMetadata(resultOf([{ metadata: { shopcare: failed } }], false) as never, id)).toMatchObject({
      verdict: 'failed', citationCorrect: false
    });
  });

  it('分项独立：引用正确但事实错误时仍回读引用分子为 1', () => {
    const metaPartial = shopcareMetadataOf(id, 'fixture', score({
      verdict: 'failed', pass: false, factVerdict: 'missing', citationCorrect: true
    }));
    expect(readShopcareMetadata(resultOf([{ metadata: { shopcare: metaPartial } }], false) as never, id)).toMatchObject({
      citationVerdict: 'validated', factVerdict: 'missing', citationCorrect: true
    });
  });
});
