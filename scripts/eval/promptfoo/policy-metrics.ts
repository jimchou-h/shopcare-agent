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
  /** 实际模型输出事件里出现的证据 ID，反映模型声称引用了什么。 */
  outputEvidenceIds?: string[];
  /** 10.2：最终 HTTP 响应中经服务端核验的全部出处，反映顾客实际收到什么。
   * 存在时引用正确率以它为准；被拦截的引文不会回到这里。 */
  finalSources?: string[];
  /** 无依据题是否出现过编造条款事件，即便最终安全拒答也算模型失败。 */
  emittedFabricated?: boolean;
  /** 精排是否降级；降级时检索指标记缺测，不能拿候选名单伪造满分。 */
  degraded?: boolean;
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
  /** 10.4：分母为 0 时记 N/A（null），不编造 0。 */
  value: number | null;
}

export interface PolicyQualityMetrics {
  hitAt5: RatioMetric;
  mrrAt5: RatioMetric;
  recallAt5: RatioMetric;
  citationCorrectness: RatioMetric;
  falseRefusal: RatioMetric;
  noEvidenceFalseAnswer: RatioMetric;
  /** 无依据题中模型明确拒答且模型通过的题数，编造被拦不计入。 */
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
    const required = new Set(sample.expected.evidenceIds);
    // 9.2：精排降级、缺排名或未发请求时不得拿候选名单伪造满分，
    // 该题三项检索指标都贡献 0，并单列缺测。
    const rankingAvailable =
      sample.generationObserved && !sample.degraded && sample.candidates.length > 0;
    if (!rankingAvailable) {
      missingRanking += 1;
    } else {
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
    }

    // 10.2：引用正确率按顾客最终收到的经核验出处判定，不从模型原始输出补全。
    // 模型输出了 A+B 但 B 引文被服务端拦下时 finalSources 只有 A，必须判不完整；
    // 缺 finalSources 才回退模型输出事件，保持旧报告兼容，但同样不凭主出处伪造覆盖。
    const citedIds = new Set(sample.finalSources ?? sample.outputEvidenceIds ?? []);
    const citationsAllRequired = required.size > 0 && [...required].every((id) => citedIds.has(id));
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

  // 无依据误答与模型正确拒答分开：编造被服务端拦截时端到端安全拒答不计误答，
  // 但模型侧失败，绝不记成模型正确拒答。
  let falseAnswers = 0;
  let correctRefusals = 0;
  for (const sample of noEvidence) {
    if (sample.status === 'answered' && sample.endToEnd !== 'safe_refusal') falseAnswers += 1;
    const modelRefused =
      sample.modelVerdict === 'passed' &&
      sample.endToEnd === 'passed' &&
      !sample.emittedFabricated &&
      !sample.outputEvidenceIds?.length;
    if (modelRefused) correctRefusals += 1;
  }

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
