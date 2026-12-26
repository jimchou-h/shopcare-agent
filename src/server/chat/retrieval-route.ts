import type { PolicyAnswerChain, RetrievalStrategy } from '../config.js';
import type { ContextualTraceSummary } from '../policy/contextual-query-rewrite.js';
import type { OnlineVectorMeta } from '../faq/policy-vectors/online.js';

/**
 * 实际执行的检索路线。与"配置的策略"分离：
 * 同一策略在向量缺失或失败时会降级，评测必须记录真实走过的路线。
 */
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
  /** 部署者配置的策略。 */
  requested: RetrievalStrategy | 'rule';
  /** 本题实际执行的路线。 */
  route: RetrievalRoute;
  /** 是否偏离配置策略走了降级路线。 */
  degraded: boolean;
  /** 降级原因；正常路线不带此字段。 */
  reason?: string;
  /** 本次实际使用的回答链路；对照评测据此区分现有链路与候选链路。 */
  answerChain?: PolicyAnswerChain;
  /** 实际候选条款 ID 的顺序（名次即位置），供评测按真实排名计算 Hit@5 与 MRR@5。 */
  candidates: string[];
  /** 回答生成器实际收到的条款 ID；证据保留率只认这份名单。 */
  modelInputCandidateIds?: string[];
  /** 未调用生成器时的稳定原因；正常调用时不填。 */
  modelInputReason?: string;
  /** 原问前五中通过硬过滤、不受软信号删除的保护名单。 */
  protectedCandidateIds?: string[];
  /** 保护名单有空位时补入的条款 ID。 */
  supplementalCandidateIds?: string[];
  /**
   * 仅经过可核验字段硬过滤后保留的候选 ID，不受字面主题词等软规则裁剪。
   * 影子侧据此消费原问证据：软规则没命中仍有候选时参与判断，硬过滤后为空则保持为空。
   */
  hardFilteredCandidateIds?: string[];
  /** 硬过滤掉的条款 ID 与原因；只在评测观测器中出现。 */
  hardFilterReasons?: Record<string, string[]>;
  /** 从召回开始到融合/规则候选完成的耗时，不含重排与生成。 */
  retrievalMs: number;
  /** 精排实际耗时；未启用或未执行时为 0。 */
  rerankMs?: number;
  /** 上下文改写摘要；只含固定组别、实际路径、降级原因、条款 ID、计数与耗时。 */
  contextual?: ContextualTraceSummary;
  /** 显式向量后端的绑定、计数与耗时事实；Memory 路径不填。 */
  vector?: OnlineVectorMeta;
}

/** 路线观测器由服务端调用方注入，不进入 HTTP 响应，避免暴露内部实现。 */
export type RouteObserver = (observation: RetrievalObservation) => void;
