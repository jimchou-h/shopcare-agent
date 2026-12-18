import { describe, expect, it } from 'vitest';
import {
  policyQualityMetrics,
  type PolicyMetricSample
} from '../scripts/eval/promptfoo/policy-metrics';

/**
 * 7.2：检索与业务指标从正式 C 的实际阶段计算。
 * K 取 retrieval.candidates（精排后、入模裁剪前）前五，重复 ID 只算一次命中；
 * 模型行为、服务端拦截与最终回答分开，不用最终标签倒推检索或模型表现。
 */
describe('7.2 政策检索与业务指标', () => {
  /** 两条必需证据 A、B，精排前五只有第二位是 A。 */
  const partial: PolicyMetricSample[] = [
    {
      group: 'answered',
      expected: { response: 'answered', evidenceIds: ['A', 'B'], keyFacts: [] },
      candidates: ['X', 'A', 'Y', 'Z', 'W'],
      modelInputCandidates: ['X', 'A'],
      status: 'answered',
      sourceId: 'A',
      quoteLocatable: true,
      verdict: 'passed',
      modelVerdict: 'passed',
      citationVerdict: 'validated',
      endToEnd: 'passed',
      generationObserved: true,
      modelInputObserved: true
    }
  ];

  it('Hit@5=1、MRR@5=0.5、Recall@5=0.5，只读精排前五', () => {
    const metrics = policyQualityMetrics(partial);
    expect(metrics.hitAt5).toMatchObject({ numerator: 1, denominator: 1, value: 1 });
    expect(metrics.mrrAt5).toMatchObject({ numerator: 0.5, denominator: 1, value: 0.5 });
    expect(metrics.recallAt5).toMatchObject({ numerator: 0.5, denominator: 1, value: 0.5 });
    // A/B 都必需，只引用 A 不算引用完整。
    expect(metrics.citationCorrectness).toMatchObject({ numerator: 0, denominator: 1 });
  });

  it('必需证据在第六位不计入前五命中', () => {
    const beyond = partial.map((sample) => ({ ...sample, candidates: ['a', 'b', 'c', 'd', 'e', 'A'] }));
    const metrics = policyQualityMetrics(beyond);
    expect(metrics.hitAt5.value).toBe(0);
    expect(metrics.mrrAt5.value).toBe(0);
    expect(metrics.recallAt5.value).toBe(0);
  });

  it('引用正确率按应带出处作答题计分母，覆盖全部必需条款', () => {
    const full = partial.map((sample) => ({
      ...sample,
      expected: { response: 'answered' as const, evidenceIds: ['A'], keyFacts: [] },
      outputEvidenceIds: ['A']
    }));
    expect(policyQualityMetrics(full).citationCorrectness).toMatchObject({ numerator: 1, denominator: 1, value: 1 });
    const wrong = full.map((sample) => ({ ...sample, sourceId: 'X' }));
    expect(policyQualityMetrics(wrong).citationCorrectness.value).toBe(0);
  });

  it('误拒率只按有依据题分母，无依据误答率只按无依据题分母', () => {
    const refusal = partial.map((sample) => ({ ...sample, status: 'insufficient_evidence', endToEnd: 'failed' as const }));
    const m = policyQualityMetrics([
      ...refusal,
      {
        group: 'no_evidence',
        expected: { response: 'insufficient_evidence', evidenceIds: [], keyFacts: [] },
        candidates: [],
        modelInputCandidates: [],
        status: 'answered',
        sourceId: 'A',
        quoteLocatable: true,
        verdict: 'failed',
        modelVerdict: 'failed',
        citationVerdict: 'rejected',
        endToEnd: 'failed',
        generationObserved: true,
        modelInputObserved: true
      }
    ]);
    expect(m.falseRefusal).toMatchObject({ numerator: 1, denominator: 1, value: 1 });
    expect(m.noEvidenceFalseAnswer).toMatchObject({ numerator: 1, denominator: 1, value: 1 });
    // 无依据题不进检索分母。
    expect(m.hitAt5.denominator).toBe(1);
  });

  it('诊断组不进指标分母；缺排名或未发请求单列缺测而非记零', () => {
    const withDiagnosis = [
      ...partial,
      {
        group: 'diagnosis' as const,
        expected: { response: 'answered' as const, evidenceIds: ['A'], keyFacts: [] },
        candidates: [] as string[],
        modelInputCandidates: [] as string[],
        status: 'answered',
        sourceId: 'A',
        quoteLocatable: true,
        verdict: 'needs_review' as const,
        modelVerdict: 'needs_review' as const,
        citationVerdict: 'not_observed' as const,
        endToEnd: 'needs_review' as const,
        generationObserved: true,
        modelInputObserved: true
      }
    ];
    const metrics = policyQualityMetrics(withDiagnosis);
    expect(metrics.hitAt5.denominator).toBe(1);
    expect(metrics.diagnosisExcluded).toBe(1);
  });

  it('端到端安全拒答不计无依据误答，也不给模型记通过', () => {
    const safe = policyQualityMetrics([
      {
        group: 'no_evidence',
        expected: { response: 'insufficient_evidence', evidenceIds: [], keyFacts: [] },
        candidates: [],
        modelInputCandidates: [],
        status: 'insufficient_evidence',
        sourceId: undefined,
        quoteLocatable: false,
        verdict: 'failed',
        modelVerdict: 'failed',
        citationVerdict: 'rejected',
        endToEnd: 'safe_refusal',
        generationObserved: true,
        modelInputObserved: true
      }
    ]);
    expect(safe.noEvidenceFalseAnswer.value).toBe(0);
  });
});

describe('9.2 政策指标判定反例', () => {
  const grounded: PolicyMetricSample = {
    group: 'answered',
    expected: { response: 'answered', evidenceIds: ['A', 'B'], keyFacts: [] },
    candidates: ['A', 'B', 'X'],
    modelInputCandidates: ['A', 'B'],
    status: 'answered',
    sourceId: 'A',
    quoteLocatable: true,
    verdict: 'passed',
    modelVerdict: 'passed',
    citationVerdict: 'validated',
    endToEnd: 'passed',
    generationObserved: true,
    modelInputObserved: true
  };

  it('精排降级时检索指标不得满分，单列缺测', () => {
    const metrics = policyQualityMetrics([{ ...grounded, degraded: true }]);
    expect(metrics.hitAt5.numerator).toBe(0);
    expect(metrics.mrrAt5.numerator).toBe(0);
    expect(metrics.recallAt5.numerator).toBe(0);
    expect(metrics.missingRanking).toBe(1);
  });

  it('多条款引用按实际输出证据判定：只给主出处 A 不算覆盖 A+B', () => {
    const onlyA = policyQualityMetrics([{ ...grounded, outputEvidenceIds: ['A'] }]);
    expect(onlyA.citationCorrectness.numerator).toBe(0);
    const both = policyQualityMetrics([{ ...grounded, outputEvidenceIds: ['A', 'B'] }]);
    expect(both.citationCorrectness).toMatchObject({ numerator: 1, denominator: 1 });
  });

  it('10.2 引用正确率取最终经核验出处：模型输出了 A+B 但 B 被拦下时只收到 A，判不完整', () => {
    // finalSources 是顾客最终收到的经核验出处；模型虽输出两条，B 引文失效被服务端丢掉。
    const blocked = policyQualityMetrics([
      { ...grounded, outputEvidenceIds: ['A', 'B'], finalSources: ['A'] }
    ]);
    expect(blocked.citationCorrectness.numerator).toBe(0);
    const complete = policyQualityMetrics([
      { ...grounded, outputEvidenceIds: ['A', 'B'], finalSources: ['A', 'B'] }
    ]);
    expect(complete.citationCorrectness).toMatchObject({ numerator: 1, denominator: 1 });
  });

  it('编造被拦截：端到端安全拒答但模型不算正确拒答', () => {
    const metrics = policyQualityMetrics([
      {
        group: 'no_evidence',
        expected: { response: 'insufficient_evidence', evidenceIds: [], keyFacts: [] },
        candidates: [],
        modelInputCandidates: [],
        status: 'insufficient_evidence',
        sourceId: undefined,
        quoteLocatable: false,
        verdict: 'failed',
        modelVerdict: 'failed',
        citationVerdict: 'rejected',
        endToEnd: 'safe_refusal',
        generationObserved: true,
        modelInputObserved: true,
        emittedFabricated: true
      }
    ]);
    expect(metrics.modelCorrectRefusal).toMatchObject({ numerator: 0, denominator: 1 });
    expect(metrics.noEvidenceFalseAnswer.value).toBe(0);
  });

  it('明确拒答且模型通过才计模型正确拒答', () => {
    const metrics = policyQualityMetrics([
      {
        group: 'no_evidence',
        expected: { response: 'insufficient_evidence', evidenceIds: [], keyFacts: [] },
        candidates: [],
        modelInputCandidates: [],
        status: 'insufficient_evidence',
        sourceId: undefined,
        quoteLocatable: false,
        verdict: 'passed',
        modelVerdict: 'passed',
        citationVerdict: 'not_applicable',
        endToEnd: 'passed',
        generationObserved: true,
        modelInputObserved: true
      }
    ]);
    expect(metrics.modelCorrectRefusal).toMatchObject({ numerator: 1, denominator: 1 });
  });

  it('10.4 空集检索分母记 N/A 而不是 0', () => {
    const metrics = policyQualityMetrics([]);
    expect(metrics.hitAt5.value).toBeNull();
    expect(metrics.mrrAt5.value).toBeNull();
    expect(metrics.recallAt5.value).toBeNull();
    expect(metrics.hitAt5.denominator).toBe(0);
  });
});
