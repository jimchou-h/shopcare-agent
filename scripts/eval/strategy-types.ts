import type { PolicyAnswerChain } from '../../src/server/config.js';

/** 五组对照策略；rrf-rerank 表示强制开启重排的融合路线。 */
export type CompareStrategy = 'rule' | 'bm25' | 'vector' | 'rrf' | 'rrf-rerank';

/** 实际执行路线，与问答链路的 RetrievalRoute 一致。 */
export type RetrievalRoute =
  | 'rule'
  | 'bm25'
  | 'vector'
  | 'rrf'
  | 'rrf-rerank'
  | 'vector-fallback-bm25'
  | 'rrf-fallback-bm25'
  | 'rrf-rerank-fallback-bm25'
  | 'rrf-rerank-fallback-rrf';

export interface RetrievalObservation {
  requested: CompareStrategy;
  route: RetrievalRoute;
  degraded: boolean;
  reason?: string;
  /** 实际回答链路；三组对照据此分组。 */
  answerChain?: PolicyAnswerChain;
  /** 实际候选名次；Hit@5/MRR@5 按此计算。 */
  candidates: string[];
  /** 检索阶段耗时，从召回开始到候选排序完成。 */
  retrievalMs: number;
}

export const ALL_COMPARE_STRATEGIES: readonly CompareStrategy[] = [
  'rule',
  'bm25',
  'vector',
  'rrf',
  'rrf-rerank'
];
