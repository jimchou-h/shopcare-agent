import type { PolicyGroup } from './contracts.js';

/**
 * 7.2：检索与业务指标从正式 C 的实际阶段派生，不重跑请求、不读替身内部标记。
 *
 * K 取 retrieval.candidates（精排后、入模预算裁剪前）的前五个位置；重复 ID 只贡献一次命中。
 * 模型行为（modelVerdict）、服务端拦截（citationVerdict）与最终回答（endToEnd）分别保留，
 * 不用最终状态倒推检索排名或模型表现。诊断组只展示，不进日常分母。
 */
export interface PolicyMetricSample {
  group: PolicyGroup;
  expected: { response: 'answered' | 'insufficient_evidence'; evidenceIds: string[]; keyFacts: string[] };
  /** 精排后有序候选，取前五。 */
  candidates: string[];
  /** 实际入模 ID 与顺序，仅供观测，不用于排名计分。 */
  modelInputCandidates: string[];
  status: string;
  sourceId?: string;
  quoteLocatable: boolean;
  verdict: string;
  modelVerdict: string;
  citationVerdict: string;
  endToEnd: string;
  generationObserved: boolean;
  modelInputObserved: boolean;
}

export interface RatioMetric {
  numerator: number;
  denominator: number;
  value: number;
}

export interface PolicyQualityMetrics {
  hitAt5: RatioMetric;
  mrrAt5: RatioMetric;
  recallAt5: RatioMetric;
  citationCorrectness: RatioMetric;
  falseRefusal: RatioMetric;
  noEvidenceFalseAnswer: RatioMetric;
  diagnosisExcluded: number;
  missingRanking: number;
}

function ratio(numerator: number, denominator: number): RatioMetric {
  return { numerator, denominator, value: denominator === 0 ? 0 : numerator / denominator };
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

/**
 * 按[十项质量指标]派生检索与业务指标。有依据题进检索/引用/误拒分母，
 * 无依据题只进无依据误答分母，诊断组单列不进任何日常分母。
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
  let citations = 0;
  let falseRefusals = 0;
  let missingRanking = 0;

  for (const sample of answered) {
    // 精排降级、缺排名或未发请求：该检索题贡献 0 命中并单列缺测，不伪造排名。
    if (!sample.generationObserved || sample.candidates.length === 0) {
      missingRanking += 1;
    }
    const required = new Set(sample.expected.evidenceIds);
    const seenInTop5 = new Set<string>();
    for (let index = 0; index < Math.min(5, sample.candidates.length); index += 1) {
      const id = sample.candidates[index]!;
      if (seenInTop5.has(id)) continue;
      seenInTop5.add(id);
    }
    const rank = firstHitRank(sample.candidates, required);
    if (rank !== undefined) {
      hits += 1;
      reciprocalSum += 1 / rank;
    }
    const matchedRequired = [...required].filter((id) => seenInTop5.has(id)).length;
    recallSum += required.size === 0 ? 0 : matchedRequired / required.size;

    // 引用正确：最终有出处、引文可定位、出处属于必需条款且覆盖全部 G。
    const citationsAllRequired = [...required].every((id) => id === sample.sourceId);
    const citationOk =
      sample.status === 'answered' &&
      !!sample.sourceId &&
      sample.quoteLocatable &&
      required.has(sample.sourceId) &&
      citationsAllRequired &&
      sample.citationVerdict === 'validated';
    if (citationOk) citations += 1;

    // 误拒：有依据题最终返回证据不足或要求澄清，且端到端未通过。
    const finalRefusal =
      sample.status === 'insufficient_evidence' || sample.status === 'clarify';
    if (finalRefusal && sample.endToEnd !== 'passed') falseRefusals += 1;
  }

  // 无依据误答：无依据题最终向顾客给出无支持答案；安全拒答不计。
  let falseAnswers = 0;
  for (const sample of noEvidence) {
    if (sample.status === 'answered' && sample.endToEnd !== 'safe_refusal') falseAnswers += 1;
  }

  return {
    hitAt5: ratio(hits, answered.length),
    mrrAt5: ratio(reciprocalSum, answered.length),
    recallAt5: ratio(recallSum, answered.length),
    citationCorrectness: ratio(citations, answered.length),
    falseRefusal: ratio(falseRefusals, answered.length),
    noEvidenceFalseAnswer: ratio(falseAnswers, noEvidence.length),
    diagnosisExcluded,
    missingRanking
  };
}
