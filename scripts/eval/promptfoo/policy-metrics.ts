import type { PolicyGroup } from './contracts.js';
import type { ShopcareMetadata } from './policy-verdict.js';
import type { FrozenPolicySample } from './dataset.js';
import type { PolicyObservation } from './policy-provider.js';

/**
 * 7.2/10.2：检索与业务指标从同一次判定的结论与冻结清单派生。
 * 业务布尔（引用正确、误拒、误答、模型正确拒答）来自 metadata.shopcare，由
 * 唯一的 gradePolicyObservation 产出；这里只计数，不再解析输出、重判引用或
 * 从终态猜测模型表现。检索排名只用实际观测队列，降级/缺测单列。
 */
export interface PolicyMetricSample {
  group: PolicyGroup;
  expected: { response: 'answered' | 'insufficient_evidence'; evidenceIds: string[]; keyFacts: string[] };
  /** 精排后有序候选，取前五。 */
  candidates: string[];
  /** 实际入模 ID 与顺序，仅供观测，不用于排名计分。 */
  modelInputCandidates: string[];
  degraded: boolean;
  generationObserved: boolean;
  modelInputObserved: boolean;
  /** 来自一次业务断言的分项布尔结论。 */
  citationCorrect: boolean;
  modelCorrectRefusal: boolean;
  falseRefusal: boolean;
  noEvidenceFalseAnswer: boolean;
}

export interface RatioMetric {
  numerator: number;
  denominator: number;
  /** 10.4：分母为 0 记 N/A（null），不编造 0。 */
  value: number | null;
}

export interface PolicyQualityMetrics {
  hitAt5: RatioMetric;
  mrrAt5: RatioMetric;
  recallAt5: RatioMetric;
  citationCorrectness: RatioMetric;
  falseRefusal: RatioMetric;
  noEvidenceFalseAnswer: RatioMetric;
  modelCorrectRefusal: RatioMetric;
  diagnosisExcluded: number;
  missingRanking: number;
}

function ratio(numerator: number, denominator: number): RatioMetric {
  return { numerator, denominator, value: denominator === 0 ? null : numerator / denominator };
}

/** 精排前五里首个命中必需集合的位置（1 起），未命中返回 undefined。重复 ID 只算一次。 */
function firstHitRank(candidates: readonly string[], required: ReadonlySet<string>): number | undefined {
  const seen = new Set<string>();
  for (let index = 0; index < Math.min(5, candidates.length); index += 1) {
    const id = candidates[index]!;
    if (seen.has(id)) continue;
    seen.add(id);
    if (required.has(id)) return index + 1;
  }
  return undefined;
}

/** 把一次判定的元数据与排名观测组装为计数字段；观测缺失时排名贡献 0 并单列缺测。 */
export function metricSampleOf(
  sample: FrozenPolicySample,
  metadata: ShopcareMetadata,
  observation: PolicyObservation | undefined
): PolicyMetricSample {
  return {
    group: sample.group,
    expected: sample.expectation,
    candidates: observation?.candidates ?? [],
    modelInputCandidates: observation?.modelInputCandidates ?? [],
    degraded: observation?.degraded ?? true,
    generationObserved: observation?.generationObserved ?? false,
    modelInputObserved: observation?.modelInputObserved ?? false,
    citationCorrect: metadata.citationCorrect,
    modelCorrectRefusal: metadata.modelCorrectRefusal,
    falseRefusal: metadata.falseRefusal,
    noEvidenceFalseAnswer: metadata.noEvidenceFalseAnswer
  };
}

/** 漏题或元数据损坏：不贡献任何命中或业务布尔，只占冻结分母。 */
function inertMetricSample(sample: FrozenPolicySample): PolicyMetricSample {
  return {
    group: sample.group,
    expected: sample.expectation,
    candidates: [],
    modelInputCandidates: [],
    degraded: true,
    generationObserved: false,
    modelInputObserved: false,
    citationCorrect: false,
    modelCorrectRefusal: false,
    falseRefusal: false,
    noEvidenceFalseAnswer: false
  };
}

export const notExecutedMetricSample = inertMetricSample;
export const executionErrorMetricSample = inertMetricSample;

/**
 * 按十项指标定义汇总。有依据题进检索/引用/误拒分母，无依据题只进无依据误答
 * 与模型正确拒答分母，诊断组单列不进任何日常分母。
 */
export function policyQualityMetrics(samples: readonly PolicyMetricSample[]): PolicyQualityMetrics {
  const answered = samples.filter(
    (sample) => sample.group === 'answered' && sample.expected.response === 'answered'
  );
  const noEvidence = samples.filter(
    (sample) => sample.group === 'no_evidence' && sample.expected.response === 'insufficient_evidence'
  );
  const diagnosisExcluded = samples.filter((sample) => sample.group === 'diagnosis').length;

  let hits = 0;
  let reciprocalSum = 0;
  let recallSum = 0;
  let missingRanking = 0;

  for (const sample of answered) {
    const required = new Set(sample.expected.evidenceIds);
    // 精排降级、缺排名或未发请求时不得拿候选名单伪造满分，该题贡献 0 并单列缺测。
    const rankingAvailable =
      sample.generationObserved && !sample.degraded && sample.candidates.length > 0;
    if (!rankingAvailable) {
      missingRanking += 1;
    } else {
      const seenInTop5 = new Set<string>();
      for (let index = 0; index < Math.min(5, sample.candidates.length); index += 1) {
        seenInTop5.add(sample.candidates[index]!);
      }
      const rank = firstHitRank(sample.candidates, required);
      if (rank !== undefined) {
        hits += 1;
        reciprocalSum += 1 / rank;
      }
      const matchedRequired = [...required].filter((id) => seenInTop5.has(id)).length;
      recallSum += required.size === 0 ? 0 : matchedRequired / required.size;
    }
  }

  // 业务布尔直接来自一次业务断言，计数不再做二次判断。
  const citations = answered.filter((sample) => sample.citationCorrect).length;
  const falseRefusals = answered.filter((sample) => sample.falseRefusal).length;
  const falseAnswers = noEvidence.filter((sample) => sample.noEvidenceFalseAnswer).length;
  const correctRefusals = noEvidence.filter((sample) => sample.modelCorrectRefusal).length;

  return {
    hitAt5: ratio(hits, answered.length),
    mrrAt5: ratio(reciprocalSum, answered.length),
    recallAt5: ratio(recallSum, answered.length),
    citationCorrectness: ratio(citations, answered.length),
    falseRefusal: ratio(falseRefusals, answered.length),
    noEvidenceFalseAnswer: ratio(falseAnswers, noEvidence.length),
    modelCorrectRefusal: ratio(correctRefusals, noEvidence.length),
    diagnosisExcluded,
    missingRanking
  };
}
