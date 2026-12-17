import { chatResponseSchema, type ChatResponse } from '../../shared/chat.js';
import type {
  DeploymentMode,
  DirectAnswerConfig,
  PolicyAnswerChain,
  RetrievalStrategy
} from '../config.js';
import {
  DeepSeekError,
  type DeepSeekFailureReason,
  type DeepSeekGeneration,
  type DeepSeekGenerator,
  type EvidenceCandidate
} from '../deepseek/client.js';
import {
  answerQuestion as answerFromFaq,
  policyDetailNotSpecified,
  type FaqAnswer
} from '../faq/answer.js';
import { findEvidenceCandidates, findQuestionTopics } from '../faq/candidates.js';
import { FAQ_CORPUS, FAQ_CORPUS_VERSION, type FaqEntry } from '../faq/corpus.js';
import { bm25Retrieve } from '../faq/bm25.js';
import {
  EmbeddingError,
  vectorIndex,
  vectorRetrieve,
  type EmbeddingClient,
  type VectorIndex
} from '../faq/vector.js';
import {
  corpusSignatureOf,
  type PolicyVectorIndexLoad
} from '../faq/policy-vectors/runtime.js';
import {
  POLICY_RERANK_POOL,
  reciprocalRankFusion,
  rerankCandidates,
  type RerankClient
} from '../faq/hybrid.js';
import { entryAnswersQuestion, retrieveFaq } from '../faq/retrieve.js';
import {
  DIRECT_ANSWER_SET,
  matchDirectAnswer,
  type DirectAnswerSet
} from '../faq/direct-answers.js';
import { validateGeneration, type GenerationProblem } from './validate-generation.js';
import {
  answerWithSimplifiedChain,
  SimplifiedUpstreamError
} from './simplified-answer.js';
import { rewritePolicyQuery } from './query-rewrite.js';
import {
  entryAppliesToQuestion,
  selectCandidateEvidence,
  selectCandidateEvidenceFrozen,
  type CandidateEvidenceContext
} from './candidate-evidence.js';
import { redactPolicyText } from '../guardrails/redact.js';
import type { RetrievalRoute, RouteObserver } from './retrieval-route.js';
import type {
  EvidenceReasonCode,
  GenerationReasonCode,
  RequestTrace
} from '../tracing/index.js';
import { recordIndexSource } from '../tracing/timing.js';
import {
  buildVerifiedFallbackAnswer,
  inferRuleIntent,
  runShadowIntent,
  type ShadowIntentOptions
} from '../policy-intent/shadow.js';
import type { VerifiedIntent } from '../policy-intent/types.js';
import type { PolicyReplyOutput } from './policy-reply-stream.js';

/** 上游不可用且无法降级时，由路由转换为受控的错误响应。 */
export class ChatUpstreamError extends Error {
  constructor(readonly reason: DeepSeekFailureReason) {
    super('生成服务暂时不可用。');
    this.name = 'ChatUpstreamError';
  }
}

export interface AnswerChatDeps {
  mode: DeploymentMode;
  /** 政策检索策略；缺省为规则基线。 */
  strategy?: RetrievalStrategy;
  /** 回答链路；缺省沿用旧门禁，只有显式启用才改写检索或改证据判定。 */
  answerChain?: PolicyAnswerChain;
  /** 硅基流动向量适配器；缺失或失败时向量策略降级到 BM25。 */
  embeddingClient?: EmbeddingClient;
  /**
   * 实例级预计算文档向量索引的启动加载结果；未设置时沿用逐次在线构建。
   * 只提供文档向量，不授予访问权；注入语料与索引语料不一致时禁止复用。
   */
  policyVectorIndex?: PolicyVectorIndexLoad;
  rerankEnabled?: boolean;
  rerankClient?: RerankClient;
  /** 简化链路的精排输入对照。普通政策和联合问答的入模预算各自独立。 */
  rerankCandidatePool?: 5 | 10;
  /** 已审核问法直答开关；HTTP 与 SSE 共用，缺省关闭。 */
  directAnswer?: DirectAnswerConfig;
  /** 冻结的直答问法集；缺省加载 content/direct-answers.json。 */
  directAnswerSet?: DirectAnswerSet;
  generate?: DeepSeekGenerator;
  policyReply?: PolicyReplyOutput;
  corpus?: readonly FaqEntry[];
  /** 实际检索路线观测器；评测据此区分完整双路与降级，不进入对外响应。 */
  observeRoute?: RouteObserver;
  /** 请求级追踪；缺省不记录。 */
  trace?: RequestTrace;
  /** 受控评测开关；只写观测器与 Trace，绝不改写本轮 HTTP 答复。 */
  shadowIntent?: ShadowIntentOptions;
  /** 受控评测注入的候选筛选版本；frozen 复现 5827e44 的旧 candidate 行为。 */
  candidateSelectionProfile?: 'current' | 'frozen';
  /** 受控评测注入的硬过滤上下文；普通请求使用当前版本与当前日期。 */
  candidateEvidenceContext?: Partial<CandidateEvidenceContext>;
}

/**
 * 本轮向量检索的文档索引来源。
 *
 * `online` 沿用逐次在线构建（未启用预计算）；`reuse` 只读复用实例级索引；
 * `unavailable` 表示已启用但不可用，调用方必须走 BM25 且不编码问题、不重建索引。
 */
type DocumentIndexSource =
  | { readonly kind: 'online' }
  | { readonly kind: 'reuse'; readonly index: VectorIndex }
  | { readonly kind: 'unavailable'; readonly reason: string };

/** 注入语料、不同权限集合或不匹配子集不得借用全库向量，一律按不可用处理。 */
function resolveDocumentIndexSource(
  deps: AnswerChatDeps,
  corpus: readonly FaqEntry[],
  corpusVersion: string
): DocumentIndexSource {
  const load = deps.policyVectorIndex;
  if (!load || load.status === 'unset') {
    return { kind: 'online' };
  }
  if (load.status === 'unavailable') {
    return { kind: 'unavailable', reason: load.reason };
  }
  if (
    corpusVersion !== load.value.corpusVersion ||
    corpusSignatureOf(corpus) !== load.value.corpusSignature
  ) {
    return {
      kind: 'unavailable',
      reason: 'policy_vector_index_unavailable:corpus_mismatch'
    };
  }
  return { kind: 'reuse', index: load.value.index };
}

/** 按来源取得文档索引：只有 `online` 才发起整库文档编码。 */
async function documentIndexFor(
  source: DocumentIndexSource,
  corpus: readonly FaqEntry[],
  corpusVersion: string,
  client: EmbeddingClient
): Promise<VectorIndex> {
  return source.kind === 'reuse'
    ? source.index
    : vectorIndex(corpus, corpusVersion, client);
}

/** 把检索分支里发生的降级累积下来，最后统一上报一条可核对的路线。 */
interface RouteState {
  vectorUsed: boolean;
  vectorReason?: string;
  rerankUsed: boolean;
  rerankReason?: string;
  /** 实际候选顺序；评测据此按真实名次算 Hit@5/MRR@5，而非用最终引用倒推。 */
  candidates: string[];
  /** 召回开始时间点；候选排序完成时结算为 retrievalMs。 */
  retrievalStart: number;
  /** 召回（含融合、重排）结束时结算；未设置时按请求结束时间兜底。 */
  retrievalMs?: number;
  /** 召回结算时刻（epoch 毫秒），供 Span 落在正确的时间线上。 */
  retrievalEndedAt?: number;
  /** 证据门禁的稳定原因；只在澄清分支填写，供评测聚合。 */
  evidenceReason?: EvidenceReasonCode;
  /** 证据判定耗时；与召回耗时分列，便于区分慢在哪一段。 */
  evidenceMs: number;
}

interface RouteResolution {
  route: RetrievalRoute;
  degraded: boolean;
  reason?: string;
}

/**
 * 按实际执行情况判定路线。
 *
 * 预置问答与生成模式共用这一份判定：任一处改动都同时作用于观测器、
 * 轨迹与评测，避免三个出口对同一请求给出不同路线。
 */
function resolveRoute(
  strategy: RetrievalStrategy | 'rule',
  state: {
    vectorUsed: boolean;
    vectorReason?: string;
    rerankRequested: boolean;
    rerankUsed: boolean;
    rerankReason?: string;
  }
): RouteResolution {
  if (strategy === 'bm25') {
    return { route: 'bm25', degraded: false };
  }
  if (strategy === 'vector') {
    if (state.vectorUsed) {
      return { route: 'vector', degraded: false };
    }
    return {
      route: 'vector-fallback-bm25',
      degraded: true,
      reason: state.vectorReason ?? '向量适配器不可用'
    };
  }
  if (strategy === 'rrf' || strategy === 'rrf-rerank') {
    if (!state.vectorUsed) {
      // 无向量时无法做双路融合，重排即便执行也不构成完整双路；统一记为降级。
      return {
        route: state.rerankRequested ? 'rrf-rerank-fallback-bm25' : 'rrf-fallback-bm25',
        degraded: true,
        reason: state.vectorReason ?? '向量适配器不可用'
      };
    }
    if (state.rerankRequested && !state.rerankUsed) {
      // 向量成功但重排失败：只能退回到 RRF 融合排序，不能记为完整 rrf-rerank。
      return {
        route: 'rrf-rerank-fallback-rrf',
        degraded: true,
        reason: state.rerankReason ?? '重排服务不可用'
      };
    }
    return {
      route: state.rerankRequested && state.rerankUsed ? 'rrf-rerank' : 'rrf',
      degraded: false
    };
  }
  return { route: 'rule', degraded: false };
}

/**
 * 是否申请了重排。
 *
 * 只看策略与开关，不看是否真的拿到适配器：`rrf-rerank` 缺适配器属于
 * 「申请了但没执行」，必须记为降级，不能悄悄退回完整 RRF。
 * 预置问答与生成模式共用本函数，避免两条路径给出相反路线。
 */
function isRerankRequested(
  strategy: RetrievalStrategy | 'rule',
  deps: AnswerChatDeps
): boolean {
  return (strategy === 'rrf' && !!deps.rerankEnabled && !!deps.rerankClient) ||
    strategy === 'rrf-rerank';
}

function reportRoute(
  deps: AnswerChatDeps,
  strategy: RetrievalStrategy | 'rule',
  state: RouteState
): void {
  // 召回结束时已结算就不再用请求结束时间，避免把证据判定和生成算进检索耗时。
  const retrievalMs = state.retrievalMs ?? Number((performance.now() - state.retrievalStart).toFixed(3));
  const rerankRequested = isRerankRequested(strategy, deps);
  const { route, degraded, reason } = resolveRoute(strategy, {
    vectorUsed: state.vectorUsed,
    ...(state.vectorReason ? { vectorReason: state.vectorReason } : {}),
    rerankRequested,
    rerankUsed: state.rerankUsed,
    ...(state.rerankReason ? { rerankReason: state.rerankReason } : {})
  });

  // 观察器与轨迹共用同一份路线结论，避免两个出口各算一遍出现口径漂移。
  if (deps.observeRoute) {
    deps.observeRoute({
      requested: strategy,
      route,
      degraded,
      ...(deps.answerChain ? { answerChain: deps.answerChain } : {}),
      candidates: state.candidates,
      retrievalMs,
      ...(reason ? { reason } : {})
    });
  }

  deps.trace?.addSpan(
    'retrieval.candidates',
    {
      requested: strategy,
      actualRoute: route,
      degraded,
      ...(deps.answerChain ? { answerChain: deps.answerChain } : {}),
      ...(reason ? { reason } : {}),
      ...(state.candidates.length > 0 ? { candidateIds: state.candidates } : {}),
      candidateCount: state.candidates.length
    },
    retrievalMs,
    state.retrievalEndedAt
  );
}

/**
 * BM25 的 top1 必须显著领先第二名才当作唯一证据。
 * 领先不足说明问法落在多个条款之间，按"证据不足"澄清比猜一条更安全。
 */
const BM25_LEAD_RATIO = 1.15;

function insufficientForEvidence(): FaqAnswer {
  return {
    status: 'insufficient_evidence',
    message:
      '现有资料无法唯一支持这个问题。请补充涉及的商品、时间或具体诉求，以便缩小范围。'
  };
}

/**
 * 问题里的政策关键词是否唯一聚焦在某个条款。
 *
 * 语义召回的合法改写常不含明确主题词（如"外包装扔了还能换新吗"没有"换货"二字），
 * 规则检索按"同分句主题+关键词"会判 none；但关键词分布仍可唯一指向一个条款。
 * 用"命中数严格最多"确认诉求重心，既放行这类改写，又不给无依据题背书。
 */
export function hasUniqueKeywordFocus(
  question: string,
  corpus: readonly FaqEntry[],
  topId: string
): boolean {
  const normalized = question.normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
  const countOf = (entry: FaqEntry): number =>
    entry.keywords.filter((keyword) =>
      normalized.includes(keyword.normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, ''))
    ).length;
  const topCount = countOf(corpus.find((entry) => entry.id === topId)!);
  if (topCount < 1) {
    return false;
  }
  // 严格大于其它条款：并列命中说明诉求仍分散，不能靠单条回答。
  return corpus.every(
    (entry) => entry.id === topId || countOf(entry) < topCount
  );
}

/**
 * 语义检索的通用证据门禁：规则检索若判为歧义就不采纳任何单条候选；
 * 问题提到的主题与 top1 不一致、或 top1 与次名分数几乎并列时同样澄清。
 *
 * 这条门禁对 BM25 / 向量 / 融合统一生效，避免增强路线绕过规则基线的证据校验。
 * 拒绝时同时给出稳定原因码，供轨迹与评测按同一口径聚合。
 */
function semanticEvidenceGate(
  question: string,
  corpus: readonly FaqEntry[],
  topId: string,
  topScore: number,
  secondScore: number | undefined,
  leadRatio: number
): EvidenceRejection | null {
  const top = corpus.find((entry) => entry.id === topId);
  if (!top) {
    return { reason: 'no_candidate', answer: insufficientForEvidence() };
  }
  // 关键词唯一聚焦某条款时，规则判 none/ambiguous 多因同义改写缺主题词或
  // 附带提到其它主题；此时 vm 召回的首位有明确诉求支撑，允许作为证据。
  const focused = hasUniqueKeywordFocus(question, corpus, topId);
  if (retrieveFaq(question, corpus).status === 'ambiguous' && !focused) {
    return { reason: 'ambiguous_request', answer: insufficientForEvidence() };
  }
  // 问题明确提到主题时，top1 必须落在其中；"会员积分"这类无政策主题不硬套条款。
  const topics = findQuestionTopics(question, corpus);
  if (topics.length > 1) {
    return { reason: 'topic_mismatch', answer: insufficientForEvidence() };
  }
  if (topics.length === 1 && topics[0] !== top.topic) {
    return { reason: 'topic_mismatch', answer: insufficientForEvidence() };
  }
  // 问题没有政策主题时，只有关键词唯一聚焦才放行：
  // 退化向量对"会员积分"这类无依据问题仍会给某条款满分，但关键词命中数为 0。
  if (topics.length === 0 && !focused && retrieveFaq(question, corpus).status !== 'matched') {
    return { reason: 'insufficient_support', answer: insufficientForEvidence() };
  }
  if (secondScore !== undefined && topScore > 0 && topScore < secondScore * leadRatio) {
    return { reason: 'insufficient_support', answer: insufficientForEvidence() };
  }
  return null;
}

interface EvidenceRejection {
  reason: EvidenceReasonCode;
  answer: FaqAnswer;
}

/**
 * 计时并执行证据门禁。
 *
 * 门禁耗时与召回耗时分列，排障时能区分"慢在检索"还是"慢在判定"；
 * 拒绝原因写回状态，请求结束时统一记入 `evidence.decision`。
 */
function gateEvidence(
  state: RouteState,
  question: string,
  corpus: readonly FaqEntry[],
  topId: string,
  topScore: number,
  secondScore: number | undefined,
  leadRatio: number
): FaqAnswer | null {
  const started = performance.now();
  const rejection = semanticEvidenceGate(question, corpus, topId, topScore, secondScore, leadRatio);
  state.evidenceMs = Number((performance.now() - started).toFixed(3));
  if (rejection) {
    state.evidenceReason = rejection.reason;
    return rejection.answer;
  }
  return null;
}

/**
 * 混合策略：BM25 与向量双路召回后做 RRF 融合，可选重排。
 *
 * 向量不可用（无凭证或故障）时只用 BM25 一路，仍走同样的出处校验；
 * 重排失败由 rerankCandidates 保留融合排序，不让第三方依赖影响回答。
 */
async function answerFromHybrid(
  question: string,
  corpus: readonly FaqEntry[],
  deps: AnswerChatDeps,
  routeState: RouteState,
  forceRerank: boolean
): Promise<FaqAnswer> {
  const bm25 = bm25Retrieve(question, corpus, FAQ_CORPUS_VERSION);
  let vectorCandidates: ReturnType<typeof bm25Retrieve> = [];
  const documentSource = resolveDocumentIndexSource(deps, corpus, FAQ_CORPUS_VERSION);
  // 索引来源只记枚举：snapshot 命中预计算、online 逐次编码、unavailable 降级。
  recordIndexSource(
    documentSource.kind === 'reuse'
      ? 'snapshot'
      : documentSource.kind === 'unavailable'
        ? 'unavailable'
        : 'online'
  );
  if (documentSource.kind === 'unavailable') {
    // 已启用预计算但索引不可用：不编码问题、不重建，避免用查询去匹配无效索引。
    routeState.vectorReason = documentSource.reason;
  } else if (!deps.embeddingClient) {
    routeState.vectorReason = '向量适配器未配置';
  } else {
    try {
      const index = await documentIndexFor(
        documentSource,
        corpus,
        FAQ_CORPUS_VERSION,
        deps.embeddingClient
      );
      vectorCandidates = await vectorRetrieve(question, index, deps.embeddingClient);
      routeState.vectorUsed = true;
    } catch (error) {
      // 向量是增强路线：失败时只用 BM25 一路继续融合，并记录原因供评测区分。
      vectorCandidates = [];
      routeState.vectorReason =
        error instanceof EmbeddingError ? error.reason : '向量适配器异常';
    }
  }

  let fused = reciprocalRankFusion([bm25, vectorCandidates], FAQ_CORPUS_VERSION);
  // 融合完成即结算召回耗时；重排单独计时，查询耗时不再被证据判定拉长。
  routeState.retrievalMs = Number((performance.now() - routeState.retrievalStart).toFixed(3));
  routeState.retrievalEndedAt = Date.now();
  if ((forceRerank || deps.rerankEnabled) && deps.rerankClient) {
    // 重排前的名次必须单独留存：轨迹要能回答"是不是重排把正确条款挤下去了"，
    // 只记录最终顺序无法区分重排生效与本来同序。
    const beforeRerank = fused.map((candidate) => candidate.id);
    const rerankStarted = performance.now();
    // 用重排函数显式返回的执行状态判定，不用候选顺序推断：
    // 截断或原本同序都会让顺序不变，无法据此区分成功与失败。
    const outcome = await rerankCandidates(question, fused, deps.rerankClient);
    fused = [...outcome.candidates];
    routeState.rerankUsed = outcome.applied;
    if (outcome.reason) {
      routeState.rerankReason = outcome.reason;
    }
    deps.trace?.addSpan(
      'retrieval.rerank',
      {
        applied: outcome.applied,
        ...(outcome.reason ? { reason: outcome.reason } : {}),
        beforeIds: beforeRerank,
        afterIds: fused.map((candidate) => candidate.id)
      },
      performance.now() - rerankStarted
    );
  }
  // 记录最终融合（及重排后）的真实名次，评测按此计算 Hit@5/MRR@5。
  routeState.candidates = fused.map((candidate) => candidate.id);

  const ruleMatch = routeState.rerankUsed ? retrieveFaq(question, corpus) : undefined;
  // 重排可改变相关性名次。已唯一确认适用的条款仍须在候选预算内，才可作为回答证据。
  const top = ruleMatch?.status === 'matched'
    ? fused.find((candidate) => candidate.id === ruleMatch.entry.id)
    : fused[0];
  if (!top) {
    routeState.evidenceReason = 'no_candidate';
    return {
      status: 'insufficient_evidence',
      message:
        '没有找到与这个问题对应的政策说明。请补充涉及的商品、时间或具体诉求，例如「换货期限是多久？」。'
    };
  }
  const entry = corpus.find((candidate) => candidate.id === top.id);
  if (!entry) {
    return answerFromBm25(question, corpus, routeState);
  }
  // 融合排序只是排序，不替代证据校验：用 BM25 原始分数与规则歧义判定共同把关。
  const bm25Top = bm25[0];
  const blocked = gateEvidence(
    routeState,
    question,
    corpus,
    top.id,
    bm25Top?.id === top.id ? bm25Top.score : 0,
    bm25Top?.id === top.id ? bm25[1]?.score : bm25Top?.score,
    BM25_LEAD_RATIO
  );
  if (blocked) {
    return blocked;
  }
  return {
    status: 'answered',
    answer: entry.answer,
    source: {
      id: entry.id,
      title: entry.title,
      excerpt: entry.excerpt,
      version: FAQ_CORPUS_VERSION
    }
  };
}

/**
 * 向量策略：有适配器就用硅基流动向量检索；缺凭证、超时或格式异常都降级到 BM25。
 * 降级只换检索路线，答案仍走同一出处与证据校验，不把上游错误暴露给顾客。
 */
async function answerFromVector(
  question: string,
  corpus: readonly FaqEntry[],
  client: EmbeddingClient | undefined,
  routeState: RouteState,
  deps: AnswerChatDeps
): Promise<FaqAnswer> {
  const documentSource = resolveDocumentIndexSource(deps, corpus, FAQ_CORPUS_VERSION);
  recordIndexSource(
    documentSource.kind === 'reuse'
      ? 'snapshot'
      : documentSource.kind === 'unavailable'
        ? 'unavailable'
        : 'online'
  );
  if (documentSource.kind === 'unavailable') {
    routeState.vectorReason = documentSource.reason;
    return answerFromBm25(question, corpus, routeState);
  }
  if (!client) {
    routeState.vectorReason = '向量适配器未配置';
    return answerFromBm25(question, corpus, routeState);
  }
  try {
    // 有效预计算索引只读复用；未启用时才逐次构建精确索引。
    const index = await documentIndexFor(documentSource, corpus, FAQ_CORPUS_VERSION, client);
    const candidates = await vectorRetrieve(question, index, client);
    routeState.vectorUsed = true;
    routeState.candidates = candidates.map((candidate) => candidate.id);
    routeState.retrievalMs = Number((performance.now() - routeState.retrievalStart).toFixed(3));
    routeState.retrievalEndedAt = Date.now();
    const top = candidates[0];
    if (!top) {
      routeState.evidenceReason = 'no_candidate';
      return {
        status: 'insufficient_evidence',
        message:
          '没有找到与这个问题对应的政策说明。请补充涉及的商品、时间或具体诉求，例如「换货期限是多久？」。'
      };
    }
    // 余弦分数集中，不用领先比判歧义，但必须过主题与规则歧义门禁：
    // 退化向量会把所有条款排成同分，没有这道门禁就会给无答案题伪造出处。
    const blocked = gateEvidence(
      routeState,
      question,
      corpus,
      top.id,
      top.score,
      candidates[1]?.score,
      1.0
    );
    if (blocked) {
      return blocked;
    }
    const entry = corpus.find((candidate) => candidate.id === top.id);
    if (!entry) {
      return answerFromBm25(question, corpus, routeState);
    }
    return {
      status: 'answered',
      answer: entry.answer,
      source: {
        id: entry.id,
        title: entry.title,
        excerpt: entry.excerpt,
        version: FAQ_CORPUS_VERSION
      }
    };
  } catch (error) {
    // 向量是增强路线：任何适配器故障（含替身抛出的普通错误）都降级到 BM25，
    // 不让第三方依赖影响问答可用性；降级结果仍走同一出处与证据校验。
    routeState.vectorReason =
      error instanceof EmbeddingError ? error.reason : '向量适配器异常';
    return answerFromBm25(question, corpus, routeState);
  }
}

function answerFromBm25(
  question: string,
  corpus: readonly FaqEntry[],
  routeState: RouteState
): FaqAnswer {
  const candidates = bm25Retrieve(question, corpus, FAQ_CORPUS_VERSION);
  routeState.candidates = candidates.map((candidate) => candidate.id);
  routeState.retrievalMs = Number((performance.now() - routeState.retrievalStart).toFixed(3));
  routeState.retrievalEndedAt = Date.now();
  const top = candidates[0];
  if (!top) {
    routeState.evidenceReason = 'no_candidate';
    return {
      status: 'insufficient_evidence',
      message:
        '没有找到与这个问题对应的政策说明。请补充涉及的商品、时间或具体诉求，例如「换货期限是多久？」。'
    };
  }
  const second = candidates[1];
  if (second && top.score < second.score * BM25_LEAD_RATIO) {
    routeState.evidenceReason = 'insufficient_support';
    return {
      status: 'insufficient_evidence',
      message:
        '现有资料对应了多条可能的政策，无法确定哪一条适用。请补充涉及的商品、时间或具体诉求，以便缩小范围。'
    };
  }
  const entry = corpus.find((candidate) => candidate.id === top.id);
  if (!entry) {
    return answerFromFaq(question, corpus);
  }
  // 与向量/融合共用同一证据门禁：无政策主题的问法（如"分期付款""积分"）
  // 即使 BM25 有词项重叠命中候选，也必须澄清，不能套用无关条款的出处。
  const blocked = gateEvidence(
    routeState,
    question,
    corpus,
    top.id,
    top.score,
    second?.score,
    BM25_LEAD_RATIO
  );
  if (blocked) {
    return blocked;
  }
  return {
    status: 'answered',
    answer: entry.answer,
    source: {
      id: entry.id,
      title: entry.title,
      excerpt: entry.excerpt,
      version: FAQ_CORPUS_VERSION
    }
  };
}

/**
 * 生成模式的证据收集：按配置的检索策略取候选，与预置模式共用同一召回链。
 *
 * 返回唯一命中标记供上游失败时的降级判定；候选经证据门禁过滤，
 * 避免把无依据或歧义问题交给模型自由发挥。
 */
/** 召回与门禁的实际耗时；由调用方传入并回填，避免 Span 结算晚于真实阶段。 */
interface CandidateTimings {
  retrievalMs: number;
  retrievalEndedAt: number;
  gateMs: number;
}

/** 供同轮多诉求复用同一套召回、硬过滤与候选择优；单问链路行为不变。 */
export async function collectGenerationCandidates(
  question: string,
  corpus: readonly FaqEntry[],
  deps: AnswerChatDeps,
  timings: CandidateTimings,
  orderMode: 'policy' | 'ranked' = 'policy'
): Promise<{
  entries: FaqEntry[];
  matched: boolean;
  allowedEntryIds: string[];
  /** 回答生成器实际收到的条款 ID；候选链路按保护名单填写。 */
  modelInputCandidateIds?: string[];
  protectedCandidateIds?: string[];
  supplementalCandidateIds?: string[];
  /** 仅经可核验字段硬过滤后的候选，不受软范围规则裁剪，供影子侧消费。 */
  hardFilteredCandidateIds?: string[];
  hardFilterReasons?: Record<string, string[]>;
  /** 没有候选时的稳定原因；有候选时不填。 */
  reason?: EvidenceReasonCode;
  /** 实际执行的召回路线；生成模式同样要能解释候选从哪来、有没有降级。 */
  route: {
    requested: RetrievalStrategy | 'rule';
    actualRoute: RetrievalRoute;
    degraded: boolean;
    reason?: string;
    candidates: string[];
  };
  /** 重排执行情况；未申请重排时不填。 */
  rerank?: {
    applied: boolean;
    reason?: string;
    beforeIds: string[];
    afterIds: string[];
    /** 重排自身耗时；与召回耗时分列。 */
    durationMs: number;
    /** 精排器原始分数，供直答门槛使用；融合分数不得写入。 */
    scoresById: Record<string, number>;
    scoredCount: number;
    requestedCount: number;
    availableCount: number;
  };
}> {
  const strategy = deps.strategy ?? 'rule';
  const chain = deps.answerChain ?? 'legacy';
  // 一次判定本轮文档索引来源；同轮多问段共用同一份只读向量，各自独立编码问题。
  const documentSource = resolveDocumentIndexSource(deps, corpus, FAQ_CORPUS_VERSION);
  // 规则与 BM25 没有向量外呼，记 unused；其余按解析结果记在线、快照或不可用。
  recordIndexSource(
    strategy === 'rule' || strategy === 'bm25'
      ? 'unused'
      : documentSource.kind === 'reuse'
        ? 'snapshot'
        : documentSource.kind === 'unavailable'
          ? 'unavailable'
          : 'online'
  );
  // 改写只用于召回与重排；规则判歧义、证据判定和模型提问都继续用用户原问。
  const retrievalQuestion = chain === 'legacy' ? question : rewritePolicyQuery(question);
  const retrievalStarted = performance.now();
  // 召回在融合完成时结算：重排与证据判定各自计时，不再混进召回阶段。
  const settleRetrieval = (): void => {
    timings.retrievalMs = Number((performance.now() - retrievalStarted).toFixed(3));
    timings.retrievalEndedAt = Date.now();
  };
  if (strategy === 'rule') {
    const retrieval = retrieveFaq(retrievalQuestion, corpus);
    if (retrieval.status === 'matched') {
      settleRetrieval();
      return {
        entries: [retrieval.entry],
        matched: true,
        allowedEntryIds: [retrieval.entry.id],
        route: {
          requested: 'rule',
          actualRoute: 'rule',
          degraded: false,
          candidates: [retrieval.entry.id]
        }
      };
    }
    if (retrieval.status === 'ambiguous') {
      settleRetrieval();
      return {
        entries: [],
        matched: false,
        allowedEntryIds: [],
        reason: 'ambiguous_request',
        route: {
          requested: 'rule',
          actualRoute: 'rule',
          degraded: false,
          candidates: corpus.map((entry) => entry.id)
        }
      };
    }
    // 规则基线：未命中但主题明确时给该主题全部候选，沿用既有行为。
    // 具体诉求筛选针对语义多路召回（候选跨条款混排），不改变规则基线口径。
    const fallback = findEvidenceCandidates(retrievalQuestion, corpus);
    settleRetrieval();
    return {
      entries: fallback,
      matched: false,
      allowedEntryIds: fallback.map((item) => item.id),
      ...(fallback.length === 0 ? { reason: 'no_candidate' as const } : {}),
      route: {
        requested: 'rule',
        actualRoute: 'rule',
        degraded: false,
        candidates: fallback.map((item) => item.id)
      }
    };
  }

  // 与预置模式共用同一套降级判定：生成模式也必须如实记录向量/重排是否失败。
  let vectorUsed = false;
  let vectorReason: string | undefined;
  let rerankRequested = false;
  let rerankUsed = false;
  let rerankReason: string | undefined;
  let rerankMs = 0;
  let beforeRerank: string[] | undefined;
  let afterRerank: string[] | undefined;
  let rerankScores: Record<string, number> = {};
  let rerankScoredCount = 0;
  let rerankRequestedCount = 0;
  let rerankAvailableCount = 0;

  let ranked: ReturnType<typeof bm25Retrieve>;
  if (strategy === 'bm25') {
    ranked = bm25Retrieve(retrievalQuestion, corpus, FAQ_CORPUS_VERSION);
    settleRetrieval();
  } else if (strategy === 'vector') {
    if (documentSource.kind === 'unavailable') {
      // 索引失配时禁止用查询编码去匹配无效索引，也不在线重建。
      vectorReason = documentSource.reason;
      ranked = bm25Retrieve(retrievalQuestion, corpus, FAQ_CORPUS_VERSION);
      settleRetrieval();
    } else if (!deps.embeddingClient) {
      vectorReason = '向量适配器未配置';
      ranked = bm25Retrieve(retrievalQuestion, corpus, FAQ_CORPUS_VERSION);
      // 没有适配器也实际跑了 BM25，召回耗时要如实结算，不能记成 0ms。
      settleRetrieval();
    } else {
      try {
        const index = await documentIndexFor(
          documentSource,
          corpus,
          FAQ_CORPUS_VERSION,
          deps.embeddingClient
        );
        ranked = await vectorRetrieve(retrievalQuestion, index, deps.embeddingClient);
        vectorUsed = true;
        settleRetrieval();
      } catch (error) {
        vectorReason = error instanceof EmbeddingError ? error.reason : '向量适配器异常';
        ranked = bm25Retrieve(retrievalQuestion, corpus, FAQ_CORPUS_VERSION);
        settleRetrieval();
      }
    }
  } else {
    // rrf / rrf-rerank：双路召回后融合，重排失败保留融合排序。
    const bm25 = bm25Retrieve(retrievalQuestion, corpus, FAQ_CORPUS_VERSION);
    let vector: ReturnType<typeof bm25Retrieve> = [];
    if (documentSource.kind === 'unavailable') {
      vectorReason = documentSource.reason;
    } else if (deps.embeddingClient) {
      try {
        const index = await documentIndexFor(
          documentSource,
          corpus,
          FAQ_CORPUS_VERSION,
          deps.embeddingClient
        );
        vector = await vectorRetrieve(retrievalQuestion, index, deps.embeddingClient);
        vectorUsed = true;
      } catch (error) {
        vectorReason = error instanceof EmbeddingError ? error.reason : '向量适配器异常';
        vector = [];
      }
    } else {
      vectorReason = '向量适配器未配置';
    }
    ranked = reciprocalRankFusion([bm25, vector], FAQ_CORPUS_VERSION);
    settleRetrieval();
    rerankRequested = isRerankRequested(strategy, deps);
    if (rerankRequested && !deps.rerankClient) {
      // 申请了重排却没有适配器：与预置模式一致，记为降级而不是完整 RRF。
      rerankReason = '重排服务不可用';
    }
    if (rerankRequested && deps.rerankClient) {
      beforeRerank = ranked.map((candidate) => candidate.id);
      deps.trace?.startSpan('retrieval.rerank', {});
      const rerankStarted = performance.now();
      // 多政策问题的必要依据可能排在融合第 6–10 名。商品联合问答未观察到收益，保留五条。
      const defaultPool = orderMode === 'policy' ? POLICY_RERANK_POOL : 5;
      const poolSize = chain === 'simplified' && deps.candidateSelectionProfile !== 'frozen'
        ? deps.rerankCandidatePool ?? defaultPool
        : 5;
      const outcome = await rerankCandidates(retrievalQuestion, ranked, deps.rerankClient, poolSize);
      rerankMs = Number((performance.now() - rerankStarted).toFixed(3));
      ranked = [...outcome.candidates];
      rerankUsed = outcome.applied;
      rerankScores = outcome.scores;
      rerankScoredCount = outcome.scoredCount;
      rerankRequestedCount = outcome.requestedCount;
      rerankAvailableCount = outcome.availableCount;
      if (outcome.reason) {
        rerankReason = outcome.reason;
      }
      afterRerank = ranked.map((candidate) => candidate.id);
    }
  }

  const resolvedRoute = resolveRoute(strategy, {
    vectorUsed,
    ...(vectorReason ? { vectorReason } : {}),
    rerankRequested,
    rerankUsed,
    ...(rerankReason ? { rerankReason } : {})
  });
  const routeMeta = {
    requested: strategy,
    answerChain: chain,
    actualRoute: resolvedRoute.route,
    degraded: resolvedRoute.degraded,
    ...(resolvedRoute.reason ? { reason: resolvedRoute.reason } : {}),
    candidates: ranked.map((candidate) => candidate.id)
  };
  const rerankMeta =
    beforeRerank !== undefined
      ? {
          applied: rerankUsed,
          ...(rerankReason ? { reason: rerankReason } : {}),
          beforeIds: beforeRerank,
          afterIds: afterRerank ?? [],
          durationMs: rerankMs,
          scoresById: rerankScores,
          scoredCount: rerankScoredCount,
          requestedCount: rerankRequestedCount,
          availableCount: rerankAvailableCount
        }
      : undefined;
  const withMeta = <T extends object>(value: T) => ({
    ...value,
    route: routeMeta,
    ...(rerankMeta ? { rerank: rerankMeta } : {})
  });

  // 候选链路：重排分数只排序，是否可用由候选支撑与后续引文/事实校验决定。
  // 这里刻意不调用旧前置门禁，避免规则判歧义或分差不足否决已召回的适用条款。
  if (deps.answerChain === 'candidate' || deps.answerChain === 'simplified') {
    const candidateStarted = performance.now();
    if (orderMode === 'policy' && deps.candidateSelectionProfile === 'frozen') {
      deps.trace?.startSpan('evidence.selection', {});
      const frozen = selectCandidateEvidenceFrozen(question, ranked, corpus);
      timings.gateMs = Number((performance.now() - candidateStarted).toFixed(3));
      return withMeta({
        entries: frozen.entries,
        matched: retrieveFaq(question, corpus).status === 'matched',
        allowedEntryIds: frozen.allowedEntryIds,
        modelInputCandidateIds: frozen.allowedEntryIds,
        ...(frozen.reason ? { reason: frozen.reason } : {})
      });
    }
    deps.trace?.startSpan('evidence.selection', {});
    const selected = selectCandidateEvidence(question, ranked, corpus, {
      corpusVersion: FAQ_CORPUS_VERSION,
      now: new Date(),
      ...deps.candidateEvidenceContext
    }, orderMode);
    timings.gateMs = Number((performance.now() - candidateStarted).toFixed(3));
    return withMeta({
      entries: selected.entries,
      // 降级是否复用预置结论仍以原问的唯一命中为准，不能用改写结果放宽。
      matched: retrieveFaq(question, corpus).status === 'matched',
      allowedEntryIds: selected.allowedEntryIds,
      modelInputCandidateIds: selected.allowedEntryIds,
      protectedCandidateIds: selected.protectedEntryIds,
      supplementalCandidateIds: selected.supplementalEntryIds,
      hardFilteredCandidateIds: selected.hardFilteredEntryIds,
      hardFilterReasons: selected.filterReasons,
      ...(selected.reason ? { reason: selected.reason } : {})
    });
  }

  const top = ranked[0];
  if (!top) {
    return withMeta({ entries: [], matched: false, allowedEntryIds: [], reason: 'no_candidate' as const });
  }
  const entry = corpus.find((candidate) => candidate.id === top.id);
  if (!entry) {
    return withMeta({ entries: [], matched: false, allowedEntryIds: [], reason: 'no_candidate' as const });
  }
  // 与预置模式一致：无政策主题、歧义或证据不足时不给模型候选。
  const gateStarted = performance.now();
  const gate = semanticEvidenceGate(
    question,
    corpus,
    top.id,
    top.score,
    ranked[1]?.score,
    BM25_LEAD_RATIO
  );
  timings.gateMs = Number((performance.now() - gateStarted).toFixed(3));
  if (gate) {
    return withMeta({
      entries: [],
      matched: false,
      allowedEntryIds: [],
      reason: gate.reason
    });
  }
  // 分层筛选：有具体诉求命中时只给能回答该诉求的条款；
  // 纯主题问法（关键词未命中）沿用整个主题候选，避免把合法问法误判为无依据。
  const resolved = ranked
    .map((candidate) => corpus.find((item) => item.id === candidate.id))
    .filter((item): item is FaqEntry => !!item);
  const intentEntries = resolved.filter((item) => entryAnswersQuestion(item, question));
  if (intentEntries.length > 0) {
    // 期限问题只留期限条款：流程/条件条款虽同主题，却答非所问。
    const entries = intentEntries.slice(0, 5);
    return withMeta({
      entries,
      matched: retrieveFaq(question, corpus).status === 'matched',
      allowedEntryIds: entries.map((item) => item.id)
    });
  }

  // 没有具体诉求命中时，只有主题明确才退回主题候选（保留既有"未命中但主题明确"行为）。
  const topics = findQuestionTopics(question, corpus);
  if (topics.length !== 1) {
    return withMeta({
      entries: [],
      matched: false,
      allowedEntryIds: [],
      reason: 'topic_mismatch' as const
    });
  }
  const topicEntries = resolved.filter((item) => topics.includes(item.topic));
  return withMeta({
    entries: topicEntries.slice(0, 5),
    matched: false,
    allowedEntryIds: topicEntries.map((item) => item.id),
    ...(topicEntries.length === 0 ? { reason: 'intent_mismatch' as const } : {})
  });
}

function toEvidenceCandidate(entry: FaqEntry): EvidenceCandidate {
  return {
    faqId: entry.id,
    title: entry.title,
    questionExamples: entry.questions,
    excerpt: entry.excerpt
  };
}

interface FallbackContext {
  /** 简化影子须由已核验意图授予回退；未授予时不能生成确定性答复。 */
  allowed?: boolean;
  verified?: VerifiedIntent;
  capabilityId?: string;
}

/**
 * 模型拒答或校验失败时的确定性回退。
 *
 * 只在本轮证据里找唯一适用条款，并检查真正要发送的文案是否覆盖所问对象。
 * 结论遗漏时改用包含全部对象的已核验原文；没有完整摘录就澄清，不臆造政策。
 */
function fallbackOrClarify(
  question: string,
  matched: boolean,
  corpus: readonly FaqEntry[],
  evidence: readonly FaqEntry[],
  strict: boolean,
  context: FallbackContext = {}
): ChatResponse {
  const ruleIntent = inferRuleIntent(question);
  const verified: VerifiedIntent | undefined =
    context.verified ??
    (ruleIntent ? { intent: ruleIntent, basis: 'rule_verified' } : undefined);

  if (context.allowed !== false) {
    const applicable = evidence.filter((entry) =>
      entryAppliesToQuestion(question, entry, corpus)
    );
    const scoped =
      context.verified?.basis === 'rule_verified' && context.capabilityId
        ? applicable.filter((entry) => entry.id === context.capabilityId)
        : applicable;
    if (scoped.length === 1) {
      const built = buildVerifiedFallbackAnswer(scoped[0]!, verified);
      if (built) {
        return { status: 'answered', ...built, mode: 'fallback' };
      }
    }
  }

  // 候选链路只接受本轮可核验证据；规则检索的结论不能越权复用。
  if (strict) {
    return insufficientForEvidence();
  }
  const preset = answerFromFaq(question, corpus);
  // 只有模型这条线此前唯一命中过同一政策、且预置回答确实给出结论时，
  // 才以 fallback 模式复用该结论；否则保留澄清文案，不臆造政策。
  if (matched && preset.status === 'answered') {
    return { ...preset, mode: 'fallback' };
  }
  return preset;
}

/**
 * 编排一轮同源问答。
 *
 * 预置模式只走确定性检索。真实模式先用检索圈定有限证据：
 * 唯一命中时允许模型改写该条目的结论，主题明确的未命中问法才交给模型在主题候选内选择；
 * 歧义或主题不明直接澄清，不发起模型请求。生成结果必须通过引用和政策事实校验，
 * 上游失败或校验不通过时，能独立确认政策就降级，否则澄清或交给路由返回可重试错误。
 */
export type DirectAnswerReason =
  | 'direct_disabled'
  | 'direct_not_matched'
  | 'direct_clause_unavailable'
  | 'direct_not_covered'
  | 'direct_selected';

interface DirectAnswerDecision {
  direct: boolean;
  reason: DirectAnswerReason;
  response?: ChatResponse;
}

/**
 * 已审核问法直答：在检索之前按完整问法匹配冻结文案，并复核绑定条款。
 *
 * 业务路由已经先处理查单、办理与转人工；这里只处理单一政策咨询。
 * 分数、候选数、降级状态都不参与决策，命中时检索、精排与生成调用均为零。
 */
export function decideDirectAnswer(
  question: string,
  corpus: readonly FaqEntry[],
  config: DirectAnswerConfig | undefined,
  set: DirectAnswerSet = DIRECT_ANSWER_SET,
  context: CandidateEvidenceContext = { corpusVersion: FAQ_CORPUS_VERSION, now: new Date() }
): DirectAnswerDecision {
  if (!config?.enabled) {
    return { direct: false, reason: 'direct_disabled' };
  }
  const match = matchDirectAnswer(question, corpus, set, context);
  if (!match.matched) {
    return { direct: false, reason: match.reason };
  }
  const parsed = chatResponseSchema.safeParse({
    status: 'answered',
    answer: redactPolicyText(match.entry.answer),
    source: {
      id: match.clause.id,
      title: match.clause.title,
      excerpt: match.clause.excerpt,
      version: context.corpusVersion
    },
    mode: 'direct'
  });
  if (!parsed.success) {
    return { direct: false, reason: 'direct_not_covered' };
  }
  return { direct: true, reason: 'direct_selected', response: parsed.data };
}

export async function answerChatQuestion(
  question: string,
  deps: AnswerChatDeps
): Promise<ChatResponse> {
  // 默认用固定 FAQ 语料；测试可注入自定义语料复现检索与校验边界。
  const corpus = deps.corpus ?? FAQ_CORPUS;

  // 预置模式不调用生成模型：按配置选择检索策略，结果确定可复现。
  if (deps.mode === 'preset') {
    const strategy = deps.strategy ?? 'rule';
    // 规则与 BM25 路线没有向量外呼；向量与融合路线的来源在具体分支再记。
    if (strategy === 'rule' || strategy === 'bm25') {
      recordIndexSource('unused');
    }
    const retrievalStart = performance.now();
    const routeState: RouteState = {
      vectorUsed: false,
      rerankUsed: false,
      candidates: [],
      retrievalStart,
      evidenceMs: 0
    };
    if (strategy === 'rule') {
      // 规则基线也记录候选名次，评测才能与其它策略按同一口径计算排名指标。
      const retrieval = retrieveFaq(question, corpus);
      routeState.candidates =
        retrieval.status === 'matched'
          ? [retrieval.entry.id]
          : retrieval.status === 'ambiguous'
            ? corpus.map((entry) => entry.id)
            : [];
      // 规则基线不走语义门禁，澄清原因直接来自检索结果。
      if (retrieval.status === 'ambiguous') {
        routeState.evidenceReason = 'ambiguous_request';
      } else if (retrieval.status === 'none') {
        routeState.evidenceReason = 'no_candidate';
      }
      // 规则基线没有独立召回段，检索即为这一次匹配；耗时与检索阶段一致。
      routeState.retrievalMs = Number((performance.now() - retrievalStart).toFixed(3));
      routeState.retrievalEndedAt = Date.now();
      routeState.evidenceMs = routeState.retrievalMs;
    }
    const answer =
      strategy === 'bm25'
        ? answerFromBm25(question, corpus, routeState)
        : strategy === 'vector'
          ? await answerFromVector(question, corpus, deps.embeddingClient, routeState, deps)
          : strategy === 'rrf' || strategy === 'rrf-rerank'
          ? await answerFromHybrid(question, corpus, deps, routeState, strategy === 'rrf-rerank')
          : answerFromFaq(question, corpus);
    reportRoute(deps, strategy, routeState);
    // 影子链路只在受控评测启用时运行；脱敏文本是位置范围的唯一坐标。
    // 结论交给观测器与 Trace，不参与本轮任何答复分支。
    await runShadowIntent({
      question: redactPolicyText(question),
      candidates: routeState.candidates,
      corpus,
      options: deps.shadowIntent,
      trace: deps.trace
    });
    // 证据判定单独成段：拒答原因与最终引用都在这里，排障不必再猜是哪条分支。
    deps.trace?.addSpan(
      'evidence.decision',
      {
        decision: answer.status === 'answered' ? 'accepted' : 'clarify',
        ...(answer.status === 'answered' ? { evidenceId: answer.source.id } : {}),
        ...(answer.status === 'answered' ? {} : { status: answer.status }),
        ...(routeState.evidenceReason ? { reasonCode: routeState.evidenceReason } : {})
      },
      routeState.evidenceMs
    );
    return { ...answer, mode: 'preset' };
  }

  // 真实模式必须有模型实现，否则配置不成立，直接报错而非静默降级。
  if (!deps.generate) {
    throw new Error('真实模式缺少模型调用实现。');
  }

  // 已审核问法直答在检索之前完成。HTTP 与 SSE 共用这一用例，命中时两条入口
  // 都不做召回、重排或生成；未命中才继续下面的检索链路。
  if (deps.directAnswer?.enabled) {
    const directStarted = performance.now();
    deps.trace?.startSpan('direct.answer', {});
    const decision = decideDirectAnswer(
      question,
      corpus,
      deps.directAnswer,
      deps.directAnswerSet ?? DIRECT_ANSWER_SET,
      {
        corpusVersion: deps.candidateEvidenceContext?.corpusVersion ?? FAQ_CORPUS_VERSION,
        ...(deps.candidateEvidenceContext?.now
          ? { now: deps.candidateEvidenceContext.now }
          : { now: new Date() }),
        ...(deps.candidateEvidenceContext?.questionDate
          ? { questionDate: deps.candidateEvidenceContext.questionDate }
          : {}),
        ...(deps.candidateEvidenceContext?.accessGrantedIds
          ? { accessGrantedIds: deps.candidateEvidenceContext.accessGrantedIds }
          : {})
      }
    );
    deps.trace?.addSpan(
      'direct.answer',
      { decision: decision.direct ? 'direct' : 'generate', reason: decision.reason },
      performance.now() - directStarted
    );
    const direct = decision.response;
    if (decision.direct && direct?.status === 'answered') {
      deps.trace?.addSpan(
        'evidence.decision',
        { decision: 'accepted', evidenceId: direct.source.id },
        performance.now() - directStarted
      );
      deps.trace?.setAttribute('mode', 'direct');
      return direct;
    }
  }

  // 证据按配置的检索策略收集；规则策略保持原有 retrieveFaq 行为，
  // bm25/vector/rrf 则把实际召回的候选交给模型，验证多路召回对生成的影响。
  const timings: CandidateTimings = { retrievalMs: 0, retrievalEndedAt: 0, gateMs: 0 };
  deps.trace?.startSpan('retrieval.candidates', {});
  const collected = await collectGenerationCandidates(question, corpus, deps, timings);
  const { entries: evidence, matched, allowedEntryIds, reason } = collected;

  // 生成模式同样向观测器上报真实路线与候选：降级、空候选都要能解释。
  // 之前这里只写轨迹不写观测器，导致生成评测拿不到候选名次。
  deps.observeRoute?.({
    requested: collected.route.requested,
    route: collected.route.actualRoute,
    degraded: collected.route.degraded,
    ...(collected.route.reason ? { reason: collected.route.reason } : {}),
    ...(deps.answerChain ? { answerChain: deps.answerChain } : {}),
    candidates: [...collected.route.candidates],
    modelInputCandidateIds: [...(collected.modelInputCandidateIds ?? collected.allowedEntryIds)],
    ...(collected.entries.length === 0 && collected.reason
      ? { modelInputReason: collected.reason }
      : {}),
    ...(collected.protectedCandidateIds
      ? { protectedCandidateIds: [...collected.protectedCandidateIds] }
      : {}),
    ...(collected.supplementalCandidateIds
      ? { supplementalCandidateIds: [...collected.supplementalCandidateIds] }
      : {}),
    ...(collected.hardFilteredCandidateIds
      ? { hardFilteredCandidateIds: [...collected.hardFilteredCandidateIds] }
      : {}),
    ...(collected.hardFilterReasons ? { hardFilterReasons: collected.hardFilterReasons } : {}),
    retrievalMs: timings.retrievalMs,
    rerankMs: collected.rerank?.durationMs ?? 0
  });

  const { candidates, ...routeAttributes } = collected.route;
  deps.trace?.addSpan(
    'retrieval.candidates',
    { ...routeAttributes, candidateIds: candidates, candidateCount: candidates.length },
    timings.retrievalMs,
    timings.retrievalEndedAt || undefined
  );
  if (collected.rerank) {
    const { durationMs, scoresById: _scoresById, ...rerankAttributes } = collected.rerank;
    deps.trace?.addSpan('retrieval.rerank', rerankAttributes, durationMs);
  }
  // 回答调用实际收到的名单单独成段，评测不再用重排名冒充入模证据。
  const modelInputCandidateIds = collected.modelInputCandidateIds ?? collected.allowedEntryIds;
  if (modelInputCandidateIds.length > 0 || collected.reason) {
    deps.trace?.addSpan(
      'evidence.selection',
      {
        candidateIds: modelInputCandidateIds,
        candidateCount: modelInputCandidateIds.length,
        ...(collected.entries.length === 0 && collected.reason
          ? { reasonCode: collected.reason }
          : {})
      },
      timings.gateMs
    );
  }

  // 影子只看脱敏后的判定输入；即便开启也绝不参与本轮 HTTP 答复的校验或回退。
  const simplified = deps.answerChain === 'simplified';
  const shadowCandidates =
    deps.shadowIntent?.profile === 'simplified' || simplified
      ? modelInputCandidateIds
      : collected.route.candidates;
  const verdict = await runShadowIntent({
    question: redactPolicyText(question),
    candidates: shadowCandidates,
    corpus,
    // 正式链路 C 自己需要判定结果核对条件；评测开关仍互不干扰。
    options: simplified ? { enabled: true, profile: 'simplified' } : deps.shadowIntent,
    trace: deps.trace
  });

  /**
   * 结算证据判定：以最终响应为准，而不是分支入口的预期。
   *
   * 只有真正返回 answered 才算采纳；否则记录实际澄清原因。
   */
  const conclude = (
    answer: ChatResponse,
    reasonCode: EvidenceReasonCode | undefined,
    /** 本轮证据判定耗时；只含门禁与校验，不含生成。 */
    evidenceDurationMs: number
  ): ChatResponse => {
    const answered = answer.status === 'answered';
    deps.trace?.addSpan(
      'evidence.decision',
      {
        decision: answered ? 'accepted' : 'clarify',
        ...(answered ? { evidenceId: answer.source.id } : {}),
      ...(answered && answer.sources ? { evidenceIds: answer.sources.map(({ id }) => id) } : {}),
        ...(answered ? {} : { status: answer.status }),
        ...(!answered && reasonCode ? { reasonCode } : {})
      },
      evidenceDurationMs
    );
    // 本轮最终采用的回答来源：generated / fallback / preset。
    if ('mode' in answer && answer.mode) {
      deps.trace?.setAttribute('mode', answer.mode);
    }
    return answer;
  };

  // 简化版 C 正式链路：用硬过滤候选和判定结果走共享入口，一次生成、不跑 A/B 对照。
  if (simplified) {
    const protectedIds =
      collected.hardFilteredCandidateIds ?? collected.protectedCandidateIds ?? modelInputCandidateIds;
    const simplifiedStarted = performance.now();
    // 只记录调用当帧实际入模的名单；没有发起模型调用时保持 undefined，不写占位数组。
    let actualModelInputCandidateIds: string[] | undefined;
    let generationReasonCode: GenerationReasonCode | undefined;
    let validationProblem: GenerationProblem | undefined;
    let validationDiagnostics: GenerationProblem[] | undefined;
    let telemetryAttributes: Record<string, string | number> = {};
    deps.trace?.startSpan('generation.answer', {});
    try {
      const answer = await answerWithSimplifiedChain({
        question,
        protectedCandidateIds: protectedIds,
        verdict,
        generate: deps.generate,
        policyReply: deps.policyReply,
        corpus,
        onCall: (candidateIds) => {
          actualModelInputCandidateIds = [...candidateIds];
        },
        onTelemetry: (telemetry) => {
          // 与旧链路同名字段：经属性白名单校验后由 Langfuse 映射成原生用量。
          telemetryAttributes = {
            ...(telemetry.model ? { model: telemetry.model } : {}),
            ...(telemetry.inputTokens !== undefined ? { inputTokens: telemetry.inputTokens } : {}),
            ...(telemetry.outputTokens !== undefined ? { outputTokens: telemetry.outputTokens } : {})
          };
        },
        onGenerationOutcome: (reasonCode) => {
          generationReasonCode = reasonCode;
        },
        onValidationProblem: (problem) => {
          validationProblem = problem;
        },
        onValidationDiagnostics: (problems) => {
          validationDiagnostics = [...problems];
        }
      });
      const usedFallback = answer.status === 'answered' && answer.mode === 'fallback';
      deps.trace?.addSpan(
        'generation.answer',
        {
          status: answer.status === 'answered' ? 'accepted' : 'clarify',
          ...(answer.status === 'answered' ? { mode: answer.mode, evidenceId: answer.source.id } : {}),
          ...(actualModelInputCandidateIds ? { modelInputCandidateIds: actualModelInputCandidateIds } : {}),
          ...(generationReasonCode ? { generationReasonCode } : {}),
          ...(validationProblem ? { validationProblem } : {}),
          ...(validationDiagnostics ? { validationDiagnostics } : {}),
          ...(usedFallback ? { fallback: true } : {}),
          ...telemetryAttributes
        },
        performance.now() - simplifiedStarted,
        undefined,
        usedFallback ? 'failed' : 'completed'
      );
      if (answer.status === 'answered' && answer.mode) {
        deps.trace?.setAttribute('mode', answer.mode);
      }
      return conclude(
        answer,
        answer.status === 'answered' ? undefined : 'insufficient_support',
        timings.gateMs
      );
    } catch (error) {
      if (error instanceof SimplifiedUpstreamError) {
        deps.trace?.addSpan(
          'generation.answer',
          {
            status: 'error',
            ...(actualModelInputCandidateIds ? { modelInputCandidateIds: actualModelInputCandidateIds } : {}),
            generationReasonCode: 'upstream_error',
            ...telemetryAttributes
          },
          performance.now() - simplifiedStarted,
          undefined,
          'failed'
        );
        // 生成故障必须返回可重试错误；候选排名不再触发第二次直答或回退。
        throw new ChatUpstreamError('timeout');
      }
      throw error;
    }
  }

  // 没有任何证据就不发模型请求，直接澄清（或由确定性检索给出结论）。
  if (evidence.length === 0) {
    return conclude(
      deps.answerChain === 'candidate' ? insufficientForEvidence() : answerFromFaq(question, corpus),
      reason ?? 'no_candidate',
      timings.gateMs
    );
  }

  try {
    // 检索与证据判断用原始问题；只有构造模型请求时才脱敏个人信息与地址原文。
    // 地址属于顾客业务数据，不能发给第三方模型；generate 只拿到脱敏问题和有限候选。
    const generationStarted = performance.now();
    deps.trace?.startSpan('generation.answer', {});
    // 与简化链路一致：遥测里的入模名单直接来自本次模型调用的 candidates。
    const generationCandidates = evidence.map(toEvidenceCandidate);
    const actualModelInputCandidateIds = generationCandidates.map((entry) => entry.faqId);
    let generationReasonCode: GenerationReasonCode | undefined;
    let validationProblem: GenerationProblem | undefined;
    let validationDiagnostics: GenerationProblem[] | undefined;
    let generation: DeepSeekGeneration;
    let telemetryAttributes: Record<string, string | number> = {};
    try {
      generation = await deps.generate.generate({
        question: redactPolicyText(question),
        candidates: generationCandidates
      });
      // 遥测来自同一次调用：模型名与用量随结果返回，接受/拒绝/回退都记录同一份，
      // 避免在不同分支重复计数或漏记。
      const telemetry = generation.telemetry;
      telemetryAttributes = {
        ...(telemetry?.model ? { model: telemetry.model } : {}),
        ...(telemetry?.inputTokens !== undefined ? { inputTokens: telemetry.inputTokens } : {}),
        ...(telemetry?.outputTokens !== undefined ? { outputTokens: telemetry.outputTokens } : {})
      };
    } catch (error) {
      // 上游失败也要留下阶段与稳定原因，否则只看到 502 却不知道卡在模型。
      deps.trace?.addSpan(
        'generation.answer',
        {
          status: 'error',
          modelInputCandidateIds: actualModelInputCandidateIds,
          generationReasonCode: 'upstream_error',
          ...(error instanceof DeepSeekError ? { reason: error.reason } : {}),
          ...(matched ? { fallback: true } : {})
        },
        performance.now() - generationStarted,
        undefined,
        'failed'
      );
      throw error;
    }
    const generationMs = performance.now() - generationStarted;

    // 政策缺少所问细节时，通用条款无法补齐该信息，直接返回固定说明。
    if (generation.status === 'insufficient_evidence') {
      const detailNotSpecified = generation.reason === 'policy_detail_not_specified';
      generationReasonCode = detailNotSpecified
        ? 'policy_detail_not_specified'
        : 'model_insufficient_evidence';
      const usedFallback = matched && !detailNotSpecified;
      deps.trace?.addSpan(
        'generation.answer',
        {
          status: 'insufficient_evidence',
          modelInputCandidateIds: actualModelInputCandidateIds,
          generationReasonCode,
          ...(usedFallback ? { fallback: true } : {}),
          ...telemetryAttributes
        },
        generationMs,
        undefined,
        usedFallback ? 'failed' : 'completed'
      );
      if (detailNotSpecified) {
        return conclude(policyDetailNotSpecified(), 'insufficient_support', timings.gateMs);
      }
      return conclude(
        fallbackOrClarify(
          question,
          matched,
          corpus,
          evidence,
          deps.answerChain === 'candidate'
        ),
        'insufficient_support',
        timings.gateMs
      );
    }

    // validateGeneration 核对候选身份、结构、引文、原文事实与出站范围，未通过不得展示。
    // 只有校验通过的条款 ID 才能作为 evidenceId 导出，模型自报的 faqId 一律不采信。
    const validationStarted = performance.now();
    const validation = validateGeneration(generation, evidence, allowedEntryIds);
    if (!validation.ok) {
      validationProblem = validation.problem;
    } else if (validation.diagnostics?.length) {
      validationDiagnostics = [...validation.diagnostics];
    }
    // HTTP 答复路径与影子完全解耦：这里只做线上既有校验，不读影子判定。
    const applicable =
      deps.answerChain !== 'candidate' ||
      !validation.ok ||
      entryAppliesToQuestion(question, validation.entry, corpus);
    const validationMs = Number((performance.now() - validationStarted).toFixed(3));
    const usedFallback = !validation.ok || !applicable;
    if (usedFallback && !generationReasonCode) {
      generationReasonCode = 'citation_validation_failed';
    }
    deps.trace?.addSpan(
      'generation.answer',
      {
        status: validation.ok && applicable ? 'accepted' : 'rejected',
        modelInputCandidateIds: actualModelInputCandidateIds,
        ...(generationReasonCode ? { generationReasonCode } : {}),
        ...(validationProblem ? { validationProblem } : {}),
        ...(validationDiagnostics ? { validationDiagnostics } : {}),
        ...(validation.ok && applicable
          ? { evidenceId: validation.source.id }
          : { ...(matched ? { fallback: true } : {}) }),
        ...telemetryAttributes
      },
      generationMs,
      undefined,
      usedFallback ? 'failed' : 'completed'
    );
    // 校验或适用性失败同样降级：唯一命中时复用预置结论，否则澄清。
    if (!validation.ok || !applicable) {
      return conclude(
        fallbackOrClarify(
          question,
          matched,
          corpus,
          evidence,
          deps.answerChain === 'candidate'
        ),
        'insufficient_support',
        timings.gateMs + validationMs
      );
    }

    return conclude(
      {
        status: 'answered',
        // 结构、引用与政策事实校验通过后才遮盖正文；出处是固定语料字段，不受影响。
        answer: redactPolicyText(validation.answer),
        source: validation.source,
        mode: 'generated'
      },
      undefined,
      timings.gateMs + validationMs
    );
  } catch (error) {
    // 只有上游 DeepSeek 故障才走降级；其它异常原样抛出交框架处理。
    if (error instanceof DeepSeekError) {
      // 此前唯一命中过政策、或候选链路已有本轮可核验证据时，上游故障仍能安全回退。
      if (matched || deps.answerChain === 'candidate') {
        return conclude(
          fallbackOrClarify(
            question,
            true,
            corpus,
            evidence,
            deps.answerChain === 'candidate'
          ),
          'insufficient_support',
          timings.gateMs
        );
      }
      // 没有可独立确认的政策，转成受控上游错误由路由返回可重试提示。
      throw new ChatUpstreamError(error.reason);
    }
    throw error;
  }
}
