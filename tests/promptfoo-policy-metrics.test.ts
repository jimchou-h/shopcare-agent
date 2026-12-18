import { describe, expect, it } from 'vitest';
import {
  policyQualityMetrics,
  type PolicyMetricSample
} from '../scripts/eval/promptfoo/policy-metrics';

/**
 * 7.2/10.2：指标层只做计数与分母核对。业务判定（引用覆盖、拒答、编造等）
 * 由唯一的 gradePolicyObservation 负责，在 policyAssertion 测试中覆盖；
 * 这里给的布尔值就是那次判定的产出，只验证按冻结分母正确汇总。
 */
function answered(overrides: Partial<PolicyMetricSample> = {}): PolicyMetricSample {
  return {
    group: 'answered',
    expected: { response: 'answered', evidenceIds: ['A'], keyFacts: [] },
    candidates: ['A', 'B', 'X'],
    modelInputCandidates: ['A', 'B'],
    degraded: false,
    generationObserved: true,
    modelInputObserved: true,
    citationCorrect: true,
    modelCorrectRefusal: false,
    falseRefusal: false,
    noEvidenceFalseAnswer: false,
    ...overrides
  };
}

function noEvidence(overrides: Partial<PolicyMetricSample> = {}): PolicyMetricSample {
  return {
    group: 'no_evidence',
    expected: { response: 'insufficient_evidence', evidenceIds: [], keyFacts: [] },
    candidates: [],
    modelInputCandidates: [],
    degraded: false,
    generationObserved: true,
    modelInputObserved: true,
    citationCorrect: false,
    modelCorrectRefusal: true,
    falseRefusal: false,
    noEvidenceFalseAnswer: false,
    ...overrides
  };
}

describe('7.2 政策检索与业务指标计数', () => {
  it('Hit@5、MRR@5、Recall@5 只读精排前五，重复 ID 只算一次', () => {
    // 两条必需 A、B，前五只有第二位是 A。
    const sample = answered({
      expected: { response: 'answered', evidenceIds: ['A', 'B'], keyFacts: [] },
      candidates: ['X', 'A', 'A', 'Y', 'Z']
    });
    const metrics = policyQualityMetrics([sample]);
    expect(metrics.hitAt5).toMatchObject({ numerator: 1, denominator: 1, value: 1 });
    expect(metrics.mrrAt5).toMatchObject({ numerator: 0.5, denominator: 1, value: 0.5 });
    expect(metrics.recallAt5).toMatchObject({ numerator: 0.5, denominator: 1, value: 0.5 });
  });

  it('必需证据在第六位不计入前五命中', () => {
    const beyond = answered({
      expected: { response: 'answered', evidenceIds: ['A'], keyFacts: [] },
      candidates: ['a', 'b', 'c', 'd', 'e', 'A']
    });
    const metrics = policyQualityMetrics([beyond]);
    expect(metrics.hitAt5.value).toBe(0);
    expect(metrics.mrrAt5.value).toBe(0);
    expect(metrics.recallAt5.value).toBe(0);
  });

  it('精排降级或未发请求时检索指标贡献 0 并单列缺测', () => {
    const degraded = policyQualityMetrics([answered({ degraded: true })]);
    expect(degraded.hitAt5.numerator).toBe(0);
    expect(degraded.mrrAt5.numerator).toBe(0);
    expect(degraded.recallAt5.numerator).toBe(0);
    expect(degraded.missingRanking).toBe(1);
    const notRun = policyQualityMetrics([answered({ generationObserved: false })]);
    expect(notRun.missingRanking).toBe(1);
  });

  it('引用/误拒/误答/模型正确拒答按一次判定的布尔直接计数', () => {
    const metrics = policyQualityMetrics([
      answered({ citationCorrect: true }),
      answered({ citationCorrect: false, falseRefusal: true }),
      noEvidence({ noEvidenceFalseAnswer: true, modelCorrectRefusal: false }),
      noEvidence({ modelCorrectRefusal: true })
    ]);
    expect(metrics.citationCorrectness).toMatchObject({ numerator: 1, denominator: 2, value: 0.5 });
    expect(metrics.falseRefusal).toMatchObject({ numerator: 1, denominator: 2 });
    expect(metrics.noEvidenceFalseAnswer).toMatchObject({ numerator: 1, denominator: 2 });
    expect(metrics.modelCorrectRefusal).toMatchObject({ numerator: 1, denominator: 2 });
  });

  it('诊断组不进任何日常分母，只读排除数', () => {
    const metrics = policyQualityMetrics([
      answered(),
      {
        group: 'diagnosis',
        expected: { response: 'answered', evidenceIds: [], keyFacts: [] },
        candidates: [],
        modelInputCandidates: [],
        degraded: true,
        generationObserved: false,
        modelInputObserved: false,
        citationCorrect: false,
        modelCorrectRefusal: false,
        falseRefusal: false,
        noEvidenceFalseAnswer: false
      }
    ]);
    expect(metrics.hitAt5.denominator).toBe(1);
    expect(metrics.citationCorrectness.denominator).toBe(1);
    expect(metrics.diagnosisExcluded).toBe(1);
  });

  it('零分母记 N/A（null）而不是 0', () => {
    const empty = policyQualityMetrics([]);
    expect(empty.hitAt5.value).toBeNull();
    expect(empty.mrrAt5.value).toBeNull();
    expect(empty.recallAt5.value).toBeNull();
    expect(empty.citationCorrectness.value).toBeNull();
    expect(empty.hitAt5.denominator).toBe(0);
  });
});
