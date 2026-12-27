import type { EvalSample } from './contracts.js';
import { FAQ_CORPUS, FAQ_CORPUS_VERSION } from '../../src/server/faq/corpus.js';
import { bm25Retrieve } from '../../src/server/faq/bm25.js';
import { retrieveFaq } from '../../src/server/faq/retrieve.js';
import { reciprocalRankFusion } from '../../src/server/faq/hybrid.js';
import type { RankedCandidate } from '../../src/server/faq/bm25.js';
import type { CompareStrategy } from './strategy-types.js';

/** 参与对照的政策检索策略；与运行器共用同一组定义。 */
export type { CompareStrategy } from './strategy-types.js';

export interface StrategyMetric {
  numerator: number;
  denominator: number;
}

export interface StrategySummary {
  executed: number;
  hitAt1: StrategyMetric;
  hitAt5: StrategyMetric;
  mrrAt5: StrategyMetric;
}

/** 单题在单个策略下的候选条款 ID，顺序即名次。 */
export interface CandidateList {
  ids: string[];
  score: number | null;
}

export interface StrategySample {
  sampleId: string;
  category: string;
  expectedIds: string[];
  candidates: Record<CompareStrategy, CandidateList>;
  /** 该策略本题是否真的执行；未执行不得计作成功。 */
  executed: Record<CompareStrategy, boolean>;
  hitAt1: boolean;
}

export interface StrategyComparison {
  version: string;
  strategies: readonly CompareStrategy[];
  samples: StrategySample[];
  summary: Record<CompareStrategy, StrategySummary>;
  /** 策略不可用的原因；有记录时该策略全题未执行。 */
  degraded: Partial<Record<CompareStrategy, string>>;
}

export interface CompareOptions {
  strategies: readonly CompareStrategy[];
  /** 候选预算，规则与 BM25 同口径；默认 5。 */
  budget?: number;
  /** 注入依赖不可用场景；未执行的路线在报告中明确标记。 */
  unavailable?: Partial<Record<CompareStrategy, string>>;
  /** 向量候选提供函数；缺省时 vector 路线记为未配置，不冒充成功。 */
  vectorCandidates?: (question: string) => string[];
  corpus?: typeof FAQ_CORPUS;
  version?: string;
}

function ruleCandidates(question: string, corpus: typeof FAQ_CORPUS, budget: number): CandidateList {
  const result = retrieveFaq(question, corpus);
  if (result.status === 'none') {
    return { ids: [], score: null };
  }
  if (result.status === 'ambiguous') {
    // 规则基线在歧义时不给单一结论；候选按语料顺序保留，便于逐题定位变化。
    return { ids: corpus.slice(0, budget).map((entry) => entry.id), score: null };
  }
  return { ids: [result.entry.id], score: result.score };
}

function bm25Candidates(
  question: string,
  corpus: typeof FAQ_CORPUS,
  version: string,
  budget: number
): CandidateList {
  const ranked = bm25Retrieve(question, corpus, version, budget);
  return {
    ids: ranked.map((candidate) => candidate.id),
    score: ranked[0]?.score ?? null
  };
}

/** RRF 路线：把 BM25 与向量候选按条款 ID 融合，同一条款只占一个名次。 */
function rrfCandidates(
  question: string,
  corpus: typeof FAQ_CORPUS,
  version: string,
  budget: number,
  vectorCandidates?: (question: string) => string[]
): CandidateList {
  const rankedBm25 = bm25Retrieve(question, corpus, version, budget).map(
    (candidate): RankedCandidate => candidate
  );
  const rankedVector = (vectorCandidates?.(question) ?? [])
    .slice(0, budget)
    .map((id, index): RankedCandidate => {
      const entry = corpus.find((candidate) => candidate.id === id);
      return {
        id,
        title: entry?.title ?? id,
        topic: entry?.topic ?? '',
        excerpt: entry?.excerpt ?? '',
        version,
        score: 1 / (index + 1),
        strategy: 'vector'
      };
    });
  const fused = reciprocalRankFusion([rankedBm25, rankedVector], version, budget);
  return { ids: fused.map((candidate) => candidate.id), score: fused[0]?.score ?? null };
}

function emptyMetric(): StrategyMetric {
  return { numerator: 0, denominator: 0 };
}

/**
 * 在相同语料、题集、候选预算下逐题对照各检索策略。
 *
 * 报告保存候选条款 ID 与顺序、Hit@1、Hit@5、MRR@5，并标记实际执行路线；
 * 依赖不可用的策略全题记为未执行，不计作成功。延迟由实际运行器另行记录，
 * 不在这份确定性对照中混入不可复现的数值。
 */
export function compareStrategies(
  samples: readonly EvalSample[],
  options: CompareOptions
): StrategyComparison {
  const budget = options.budget ?? 5;
  const corpus = options.corpus ?? FAQ_CORPUS;
  const version = options.version ?? FAQ_CORPUS_VERSION;
  const strategies = [...new Set(options.strategies)];
  const degraded: Partial<Record<CompareStrategy, string>> = {};
  for (const strategy of strategies) {
    const reason = options.unavailable?.[strategy];
    if (reason) {
      degraded[strategy] = reason;
    } else if (strategy === 'rrf-rerank') {
      degraded[strategy] = '候选比较器不支持精排，本路线未执行';
    } else if (strategy === 'vector' && !options.vectorCandidates) {
      // 没有向量适配器时明确标为未执行；替身或空结果都不能冒充真实向量对照。
      degraded[strategy] = '向量适配器未配置，本路线未执行';
    }
  }

  // 逐题只写入实际参与对照的策略；类型上仍按完整映射使用，读取处已有非空断言。
  const emptySummaries: Partial<Record<CompareStrategy, StrategySummary>> = {};
  const summaries = emptySummaries as Record<CompareStrategy, StrategySummary>;
  for (const strategy of strategies) {
    summaries[strategy] = {
      executed: 0,
      hitAt1: emptyMetric(),
      hitAt5: emptyMetric(),
      mrrAt5: emptyMetric()
    };
  }

  const comparisonSamples: StrategySample[] = [];
  for (const sample of samples) {
    // 只有带问句的样本才能检索；换货、改地址、脱敏等样本由各自的运行器验证。
    if (!('question' in sample)) {
      continue;
    }
    const expectedIds =
      sample.kind === 'policy' ? [...sample.expectation.evidenceIds] : [];
    const { question } = sample;
    // 逐题只写入实际参与对照的策略；类型上仍按完整映射使用，读取处已有非空断言。
    const emptyCandidates: Partial<Record<CompareStrategy, CandidateList>> = {};
    const candidates = emptyCandidates as Record<CompareStrategy, CandidateList>;
    const emptyExecuted: Partial<Record<CompareStrategy, boolean>> = {};
    const executed = emptyExecuted as Record<CompareStrategy, boolean>;

    for (const strategy of strategies) {
      if (degraded[strategy]) {
        candidates[strategy] = { ids: [], score: null };
        executed[strategy] = false;
        continue;
      }
      executed[strategy] = true;
      if (strategy === 'rule') candidates[strategy] = ruleCandidates(question, corpus, budget);
      else if (strategy === 'bm25') {
        candidates[strategy] = bm25Candidates(question, corpus, version, budget);
      } else if (strategy === 'vector' && options.vectorCandidates) {
        const ids = options.vectorCandidates(question).slice(0, budget);
        candidates[strategy] = { ids, score: null };
      } else if (strategy === 'rrf') {
        // 无向量适配器时 RRF 退化为单路 BM25，与问答降级行为一致。
        const vector = options.vectorCandidates;
        candidates[strategy] = rrfCandidates(question, corpus, version, budget, vector);
      } else candidates[strategy] = { ids: [], score: null };
    }

    const top = candidates[strategies[0]!]?.ids[0];
    comparisonSamples.push({
      sampleId: sample.id,
      category: sample.category,
      expectedIds,
      candidates,
      executed,
      hitAt1: top !== undefined && expectedIds.includes(top)
    });

    for (const strategy of strategies) {
      if (executed[strategy]) {
        summaries[strategy]!.executed += 1;
      }
    }

    // 只有带标注证据的政策题进入命中分母，其它题仍保留候选用于逐题对照。
    if (expectedIds.length === 0) {
      continue;
    }
    for (const strategy of strategies) {
      if (!executed[strategy]) {
        continue;
      }
      const summary = summaries[strategy]!;
      const { ids } = (candidates[strategy]!);
      const rank = ids.findIndex((id) => expectedIds.includes(id));
      summary.hitAt1.denominator += 1;
      summary.hitAt5.denominator += 1;
      summary.mrrAt5.denominator += 1;
      if (rank === 0) {
        summary.hitAt1.numerator += 1;
      }
      if (rank >= 0 && rank < 5) {
        summary.hitAt5.numerator += 1;
        summary.mrrAt5.numerator += 1 / (rank + 1);
      }
    }
  }

  // 未执行的策略 executed 为 0、分母保持 0；报告据此区分 N/A 与全错。
  return {
    version,
    strategies,
    samples: comparisonSamples,
    summary: summaries,
    degraded
  };
}
