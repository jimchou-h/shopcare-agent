import type { PolicyAnswerChain } from '../../src/server/config.js';
import {
  runStrategyEvaluation,
  type EvalQuestion,
  type StrategyAnswer,
  type StrategyEvaluation
} from './strategy-runner.js';
import type { CompareStrategy } from './strategy-types.js';

/** 三组对照：现有链路、仅查询改写、完整候选链路。 */
export const ALL_ANSWER_CHAINS: readonly PolicyAnswerChain[] = [
  'legacy',
  'rewrite',
  'candidate'
];

export interface ChainComparison {
  version: string;
  strategies: readonly CompareStrategy[];
  chains: readonly PolicyAnswerChain[];
  /** 参与每题对照的政策题数；三共享同一题集与判分。 */
  samples: number;
  evaluations: Partial<Record<PolicyAnswerChain, StrategyEvaluation>>;
}

export interface ChainRunOptions {
  strategies: readonly CompareStrategy[];
  chains?: readonly PolicyAnswerChain[];
  version?: string;
  /** 同一回答模式下，按策略与链路构造独立问答入口并注入替身。 */
  answer: (
    question: EvalQuestion,
    strategy: CompareStrategy,
    chain: PolicyAnswerChain
  ) => Promise<StrategyAnswer>;
}

/**
 * 在同一回答模式、同一检索配置下只切换回答链路做对照。
 *
 * 每组的统计都复用既有策略评测器， rankings、降级、阶段归因与分母口径不变；
 * 调用方负责让三组使用相同语料、题集、判分和回答模式。
 */
export async function runChainComparison(
  questions: readonly EvalQuestion[],
  options: ChainRunOptions
): Promise<ChainComparison> {
  const chains = [...new Set(options.chains ?? ALL_ANSWER_CHAINS)];
  const evaluations: Partial<Record<PolicyAnswerChain, StrategyEvaluation>> = {};
  for (const chain of chains) {
    evaluations[chain] = await runStrategyEvaluation(questions, {
      strategies: options.strategies,
      version: options.version,
      answer: (question, strategy) => options.answer(question, strategy, chain)
    });
  }
  return {
    version: options.version ?? 'unknown',
    strategies: [...new Set(options.strategies)],
    chains,
    samples: questions.length,
    evaluations
  };
}
