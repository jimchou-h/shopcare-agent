import type { DeploymentMode, DirectAnswerConfig, PolicyAnswerChain, RetrievalStrategy } from '../config.js';
import type {
  DeepSeekGenerator,
  EvidenceCandidate
} from '../deepseek/client.js';
import type { DirectAnswerSet } from '../faq/direct-answers.js';
import { answerQuestion as answerFromFaq, type FaqAnswer } from '../faq/answer.js';
import { findEvidenceCandidates, findQuestionTopics } from '../faq/candidates.js';
import { FAQ_CORPUS_VERSION, type FaqEntry } from '../faq/corpus.js';
import { bm25Retrieve } from '../faq/bm25.js';
import {
  EmbeddingError,
  vectorIndex,
  vectorRetrieve,
  vectorRetrieveBatch,
  type EmbeddingClient,
  type VectorIndex
} from '../faq/vector.js';
import type { RankedCandidate } from '../faq/bm25.js';
import { corpusSignatureOf, type PolicyVectorIndexLoad } from '../faq/policy-vectors/runtime.js';
import {
  searchOnlinePolicyVectors,
  skippedVectorMeta,
  stableVectorFailure,
  vectorTraceAttributes,
  type OnlinePolicyVectorRuntime,
  type OnlineVectorMeta
} from '../faq/policy-vectors/online.js';
import type { VectorStore } from '../faq/policy-vectors/store.js';
import { POLICY_RERANK_POOL, reciprocalRankFusion, rerankCandidates, type RerankClient } from '../faq/hybrid.js';
import {
  contextualRerankQuery,
  degradeRewritePlan,
  planContextualQuery,
  type ContextualQueryGroup,
  type ContextualQueryPlan,
  type ContextualTraceSummary
} from './contextual-query-rewrite.js';
import type { ChatFocus } from '../chat/context-store.js';
import type { PolicyAspectsMap } from './policy-aspects.js';
import { entryAnswersQuestion, retrieveFaq } from '../faq/retrieve.js';
import {
  selectCandidateEvidence,
  type CandidateEvidenceContext,
  type CandidateEvidenceSelection
} from '../chat/candidate-evidence.js';
import { rewritePolicyQuery } from './query-rewrite.js';
import type { RetrievalRoute, RouteObserver } from '../chat/retrieval-route.js';
import type { EvidenceReasonCode, RequestTrace } from '../tracing/index.js';
import { recordIndexSource } from '../tracing/timing.js';
import { ServiceCircuitOpenError, type ServiceCircuits } from '../service-circuit.js';
import type { PolicyReplyOutput } from './policy-reply-stream.js';

/** 脱敏原问以及召回和筛选后的名单，供调用方记录，观测结果不参与答复。 */
export type ObservePolicyCandidates = (input: {
  question: string;
  retrievedCandidateIds: readonly string[];
  selectedCandidateIds?: readonly string[];
  corpus: readonly FaqEntry[];
  trace?: RequestTrace;
}) => Promise<void>;

type SelectedEvidence =
  Pick<CandidateEvidenceSelection, 'entries' | 'allowedEntryIds' | 'reason'> &
  Partial<Pick<CandidateEvidenceSelection,
    'protectedEntryIds' | 'supplementalEntryIds' | 'hardFilteredEntryIds' | 'filterReasons'>>;

/** 受控对照可提供普通政策的候选选择函数，与该选择器使用的精排范围一起传入。 */
export interface PolicyCandidateSelection {
  rerankPool: 5 | 10;
  select: (
    question: string,
    ranked: ReadonlyArray<{ id: string }>,
    corpus: readonly FaqEntry[]
  ) => SelectedEvidence;
}

export interface AnswerChatDeps {
  mode: DeploymentMode;
  /** 政策检索策略；缺省为规则基线。 */
  strategy?: RetrievalStrategy;
  /** 回答链路；缺省沿用旧门禁，只有显式启用才改写检索或改证据判定。 */
  answerChain?: PolicyAnswerChain;
  /** 硅基流动向量适配器；缺失或失败时向量策略降级到 BM25。 */
  embeddingClient?: EmbeddingClient;
  serviceCircuits?: ServiceCircuits;
  /**
   * 实例级预计算文档向量索引的启动加载结果；未设置时沿用逐次在线构建。
   * 只提供文档向量，不授予访问权；注入语料与索引语料不一致时禁止复用。
   */
  policyVectorIndex?: PolicyVectorIndexLoad;
  /** 可选向量后端查询适配器；当前 Memory 路径不消费它，供共享召回显式接入。 */
  vectorStore?: VectorStore;
  /** 显式 Milvus 后端的只读在线绑定运行时；缺省沿用 Memory 路径。 */
  onlinePolicyVectorRuntime?: OnlinePolicyVectorRuntime;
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
  observePolicyCandidates?: ObservePolicyCandidates;
  candidateSelection?: PolicyCandidateSelection;
  /** 受控评测注入的硬过滤上下文；普通请求使用当前版本与当前日期。 */
  candidateEvidenceContext?: Partial<CandidateEvidenceContext>;
  /** 本轮已核验的同页焦点；仅由服务端请求入口传入，不来自 HTTP 请求体。 */
  focus?: ChatFocus;
  /** 查询策略组别；仅由服务端评测装配注入，生产默认 B（A 为回退与基线）。 */
  contextualQueryGroup?: ContextualQueryGroup;
  /** 测试注入的维度映射；省略时按当前映射加载。 */
  policyAspects?: PolicyAspectsMap | null;
}

/**
 * 本轮向量检索的文档索引来源。
 *
 * `online` 沿用逐次在线构建（未启用预计算）；`reuse` 只读复用实例级索引；
 * `unavailable` 表示已启用但不可用，调用方必须走 BM25 且不编码问题、不重建索引。
 */
export type DocumentIndexSource =
  | { readonly kind: 'online' }
  | { readonly kind: 'reuse'; readonly index: VectorIndex }
  | { readonly kind: 'remote'; readonly runtime: OnlinePolicyVectorRuntime }
  | { readonly kind: 'unavailable'; readonly reason: string };

/** 注入语料、不同权限集合或不匹配子集不得借用全库向量，一律按不可用处理。 */
export function resolveDocumentIndexSource(
  deps: AnswerChatDeps,
  corpus: readonly FaqEntry[],
  corpusVersion: string
): DocumentIndexSource {
  if (deps.onlinePolicyVectorRuntime) {
    return { kind: 'remote', runtime: deps.onlinePolicyVectorRuntime };
  }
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
export async function documentIndexFor(
  source: DocumentIndexSource,
  corpus: readonly FaqEntry[],
  corpusVersion: string,
  client: EmbeddingClient
): Promise<VectorIndex> {
  return source.kind === 'reuse'
    ? source.index
    : vectorIndex(corpus, corpusVersion, client);
}

interface VectorCandidateRetrieval {
  lists: RankedCandidate[][];
  used: boolean;
  reason?: string;
  meta?: OnlineVectorMeta;
}

/** 只用于脱敏观测：优先看显式 Milvus 运行时，否则沿用 Memory。 */
function selectedVectorBackend(deps: AnswerChatDeps): 'memory' | 'milvus' {
  return deps.onlinePolicyVectorRuntime ? 'milvus' : 'memory';
}

/** 非向量策略或未进入向量阶段时仍记录选定与跳过事实。 */
export function vectorSkipMeta(deps: AnswerChatDeps): OnlineVectorMeta {
  return skippedVectorMeta(selectedVectorBackend(deps));
}

/**
 * 共享政策召回的向量分支。
 *
 * Memory 路径沿用预计算文件或在线构建；显式 Milvus 路径复用一轮只读绑定并严格映射
 * 本地公开条款。任一失败只返回整批空结果与稳定原因，由既有 BM25 证据链接管。
 * 两条路径都记录选定/实际后端、查询编码与搜索次数、耗时与稳定降级原因。
 */
async function retrieveVectorCandidates(
  queries: readonly string[],
  deps: AnswerChatDeps,
  corpus: readonly FaqEntry[],
  source: DocumentIndexSource
): Promise<VectorCandidateRetrieval> {
  const empty = () => queries.map(() => [] as RankedCandidate[]);
  if (source.kind === 'remote') {
    if (!deps.embeddingClient) {
      return {
        lists: empty(),
        used: false,
        reason: '向量适配器未配置',
        meta: {
          backend: 'milvus',
          actualBackend: 'bm25',
          encodeCalls: 0,
          searchCalls: 0,
          result: 'degraded',
          failure: '向量适配器未配置'
        }
      };
    }
    const outcome = await searchOnlinePolicyVectors({
      runtime: source.runtime,
      embeddingClient: deps.embeddingClient,
      corpus,
      corpusVersion: FAQ_CORPUS_VERSION,
      queries,
      serviceCircuits: deps.serviceCircuits
    });
    return {
      lists: outcome.used ? outcome.candidates : empty(),
      used: outcome.used,
      ...(outcome.reason ? { reason: outcome.reason } : {}),
      meta: outcome.meta
    };
  }
  if (source.kind === 'unavailable') {
    return {
      lists: empty(),
      used: false,
      reason: source.reason,
      meta: {
        backend: 'memory',
        actualBackend: 'bm25',
        encodeCalls: 0,
        searchCalls: 0,
        result: 'degraded',
        failure: stableVectorFailure(source.reason)
      }
    };
  }
  if (!deps.embeddingClient) {
    return {
      lists: empty(),
      used: false,
      reason: '向量适配器未配置',
      meta: {
        backend: 'memory',
        actualBackend: 'bm25',
        encodeCalls: 0,
        searchCalls: 0,
        result: 'degraded',
        failure: '向量适配器未配置'
      }
    };
  }
  let queryEncodeCalls = 0;
  let searchCalls = 0;
  const searchStarted = performance.now();
  try {
    const client = deps.embeddingClient;
    const index = source.kind === 'reuse'
      ? source.index
      : await documentIndexFor(source, corpus, FAQ_CORPUS_VERSION, client);
    // 只统计查询编码调用；在线构建文档索引的外呼由既有 timing 字段单列。
    const countingClient: EmbeddingClient = {
      ...client,
      embed: async (inputs) => {
        try {
          const vectors = await client.embed(inputs);
          queryEncodeCalls += 1;
          return vectors;
        } catch (error) {
          if (!(error instanceof ServiceCircuitOpenError)) queryEncodeCalls += 1;
          throw error;
        }
      }
    };
    const lists = queries.length === 1
      ? [await vectorRetrieve(queries[0]!, index, countingClient)]
      : await vectorRetrieveBatch(queries, index, countingClient);
    searchCalls = lists.length;
    const searchMs = Number((performance.now() - searchStarted).toFixed(3));
    return {
      lists,
      used: true,
      meta: {
        backend: 'memory',
        actualBackend: 'memory',
        encodeCalls: queryEncodeCalls,
        encodedQueries: queries.length,
        searchCalls,
        searchMs,
        result: 'ok'
      }
    };
  } catch (error) {
    let reason = '向量适配器异常';
    if (error instanceof ServiceCircuitOpenError) reason = 'service_circuit_open';
    else if (error instanceof EmbeddingError) reason = error.reason;
    const failure = stableVectorFailure(reason);
    return {
      lists: empty(),
      used: false,
      reason,
      meta: {
        backend: 'memory',
        actualBackend: 'bm25',
        encodeCalls: queryEncodeCalls,
        searchCalls,
        ...(error instanceof ServiceCircuitOpenError ? {} : { searchMs: Number((performance.now() - searchStarted).toFixed(3)) }),
        result: 'degraded',
        failure
      }
    };
  }
}

function indexSourceLabel(source: DocumentIndexSource, remoteUsed?: boolean): 'online' | 'snapshot' | 'unavailable' | 'remote' {
  if (source.kind === 'remote') return remoteUsed ? 'remote' : 'unavailable';
  if (source.kind === 'reuse') return 'snapshot';
  if (source.kind === 'unavailable') return 'unavailable';
  return 'online';
}

/** 把检索分支里发生的降级累积下来，最后统一上报一条可核对的路线。 */
export interface RouteState {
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
  /** 显式 Milvus 后端的脱敏绑定、计数与耗时事实；Memory 路径不填。 */
  vector?: OnlineVectorMeta;
}

export interface RouteResolution {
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
export function resolveRoute(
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
export function isRerankRequested(
  strategy: RetrievalStrategy | 'rule',
  deps: AnswerChatDeps
): boolean {
  return (strategy === 'rrf' && !!deps.rerankEnabled && !!deps.rerankClient) ||
    strategy === 'rrf-rerank';
}

export function reportRoute(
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
      ...(reason ? { reason } : {}),
      ...(state.vector ? { vector: state.vector } : {})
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
      ...vectorTraceAttributes(state.vector ?? vectorSkipMeta(deps)),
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
export const BM25_LEAD_RATIO = 1.15;

export function insufficientForEvidence(): FaqAnswer {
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
      normalized.includes(keyword.normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, ''))).length;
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
export function semanticEvidenceGate(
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

export interface EvidenceRejection {
  reason: EvidenceReasonCode;
  answer: FaqAnswer;
}

/**
 * 计时并执行证据门禁。
 *
 * 门禁耗时与召回耗时分列，排障时能区分"慢在检索"还是"慢在判定"；
 * 拒绝原因写回状态，请求结束时统一记入 `evidence.decision`。
 */
export function gateEvidence(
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
export async function answerFromHybrid(
  question: string,
  corpus: readonly FaqEntry[],
  deps: AnswerChatDeps,
  routeState: RouteState,
  forceRerank: boolean
): Promise<FaqAnswer> {
  const bm25 = bm25Retrieve(question, corpus, FAQ_CORPUS_VERSION);
  let vectorCandidates: ReturnType<typeof bm25Retrieve> = [];
  const documentSource = resolveDocumentIndexSource(deps, corpus, FAQ_CORPUS_VERSION);
  // 索引来源只记枚举：snapshot 命中预计算、remote 已验物理集、unavailable 降级。
  recordIndexSource(indexSourceLabel(documentSource));
  const retrieved = await retrieveVectorCandidates([question], deps, corpus, documentSource);
  routeState.vector = retrieved.meta;
  if (documentSource.kind === 'remote') {
    recordIndexSource(indexSourceLabel(documentSource, retrieved.used));
  }
  if (retrieved.used) {
    vectorCandidates = retrieved.lists[0] ?? [];
    routeState.vectorUsed = true;
  } else {
    // 向量是增强路线：失败时只用 BM25 一路继续融合，并记录原因供评测区分。
    routeState.vectorReason = retrieved.reason ?? '向量适配器异常';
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
export async function answerFromVector(
  question: string,
  corpus: readonly FaqEntry[],
  client: EmbeddingClient | undefined,
  routeState: RouteState,
  deps: AnswerChatDeps
): Promise<FaqAnswer> {
  const documentSource = resolveDocumentIndexSource(deps, corpus, FAQ_CORPUS_VERSION);
  recordIndexSource(indexSourceLabel(documentSource));
  const effectiveDeps = deps.embeddingClient === client ? deps : { ...deps, embeddingClient: client };
  const retrieved = await retrieveVectorCandidates([question], effectiveDeps, corpus, documentSource);
  routeState.vector = retrieved.meta;
  if (documentSource.kind === 'remote') {
    recordIndexSource(indexSourceLabel(documentSource, retrieved.used));
  }
  if (!retrieved.used || !client) {
    routeState.vectorReason = retrieved.reason ?? '向量适配器未配置';
    return answerFromBm25(question, corpus, routeState);
  }
  {
    const candidates = retrieved.lists[0] ?? [];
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
  }
}

export function answerFromBm25(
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
export interface CandidateTimings {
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
    contextual?: ContextualTraceSummary;
    vector?: OnlineVectorMeta;
  };
  /** 本轮上下文改写计划（含枚举槽位与改写问）；仅服务端内部传递，不进入公开响应或轨迹原文。 */
  contextualPlan?: ContextualQueryPlan;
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
  // 规则与 BM25 没有向量外呼，记 unused；其余按解析结果记在线、快照、远端或不可用。
  recordIndexSource(
    strategy === 'rule' || strategy === 'bm25'
      ? 'unused'
      : indexSourceLabel(documentSource)
  );
  // 仅正式简化链 + 混合精排策略具备上下文改写资格；预置、旧链、规则/BM25 保持原行为。
  const eligible =
    chain === 'simplified' && (strategy === 'rrf' || strategy === 'rrf-rerank');
  const contextualPlan = planContextualQuery({
    question,
    focus: deps.focus,
    assignedGroup: deps.contextualQueryGroup,
    aspects: deps.policyAspects,
    eligible
  });
  // 改写只用于召回与重排；规则判歧义、证据判定和模型提问都继续用用户原问。
  const baselineQuestion = chain === 'legacy' ? question : rewritePolicyQuery(question);
  const retrievalQuestion =
    contextualPlan.actualGroup === 'B' && contextualPlan.rewrittenQuestion
      ? rewritePolicyQuery(contextualPlan.rewrittenQuestion)
      : baselineQuestion;
  const rerankQuery = contextualPlan.context
    ? contextualRerankQuery(question, contextualPlan.context)
    : retrievalQuestion;
  let effectivePlan = contextualPlan;
  let contextualListCount = 0;
  let contextualQueryEncodeCount = 0;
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
  let vectorMeta: OnlineVectorMeta | undefined;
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
    const retrieved = await retrieveVectorCandidates(
      [retrievalQuestion],
      deps,
      corpus,
      documentSource
    );
    vectorMeta = retrieved.meta;
    if (documentSource.kind === 'remote') {
      recordIndexSource(indexSourceLabel(documentSource, retrieved.used));
    }
    if (retrieved.used) {
      ranked = retrieved.lists[0] ?? [];
      vectorUsed = true;
      settleRetrieval();
    } else {
      // 索引失配或失败时禁止用查询编码去匹配无效索引，也不在线重建。
      vectorReason = retrieved.reason ?? '向量适配器异常';
      ranked = bm25Retrieve(retrievalQuestion, corpus, FAQ_CORPUS_VERSION);
      settleRetrieval();
    }
  } else {
    // rrf / rrf-rerank：双路召回后融合，重排失败保留融合排序。
    if (contextualPlan.actualGroup === 'C' && contextualPlan.rewrittenQuestion) {
      // C 双查询：O 与 R 各自独立召回，四表先求和再截断；禁止先按问截断到 Top K。
      const oQuery = rewritePolicyQuery(question);
      const rQuery = rewritePolicyQuery(contextualPlan.rewrittenQuestion);
      // 原问侧 BM25 整体异常直接上抛，不把仅改写侧的结果伪报为 C 成功。
      const oBm25 = bm25Retrieve(oQuery, corpus, FAQ_CORPUS_VERSION);
      let rBm25: ReturnType<typeof bm25Retrieve> = [];
      let rewriteFailed = false;
      try {
        rBm25 = bm25Retrieve(rQuery, corpus, FAQ_CORPUS_VERSION);
      } catch {
        // 改写侧局部异常而原问可用：只用原问结果并撤下历史提示，不补搜、不重试。
        rewriteFailed = true;
        effectivePlan = degradeRewritePlan(contextualPlan);
      }
      let oVector: ReturnType<typeof bm25Retrieve> = [];
      let rVector: ReturnType<typeof bm25Retrieve> = [];
      const retrieved = await retrieveVectorCandidates(
        [oQuery, rQuery],
        deps,
        corpus,
        documentSource
      );
      vectorMeta = retrieved.meta;
      if (documentSource.kind === 'remote') {
        recordIndexSource(indexSourceLabel(documentSource, retrieved.used));
      }
      if (!retrieved.used) {
        // 批量不可用、条数/维度/顺序异常或超时：整批弃用并按 BM25 降级，不拆两次请求。
        vectorReason = retrieved.reason ?? '向量适配器异常';
        effectivePlan = { ...effectivePlan, degradationReason: 'vector_unavailable' };
      } else {
        // 一次 embed([O, R]) 提交两条不同实际查询，按返回位置稳定绑定。
        oVector = retrieved.lists[0] ?? [];
        rVector = retrieved.lists[1] ?? [];
        vectorUsed = true;
        contextualQueryEncodeCount = 2;
      }
      if (rewriteFailed) {
        ranked = reciprocalRankFusion([oBm25, oVector], FAQ_CORPUS_VERSION, POLICY_RERANK_POOL, [1, 1]);
        contextualListCount = 2;
      } else if (vectorUsed) {
        ranked = reciprocalRankFusion(
          [oBm25, oVector, rBm25, rVector], FAQ_CORPUS_VERSION, POLICY_RERANK_POOL, [1, 1, 0.5, 0.5]
        );
        contextualListCount = 4;
      } else {
        // 向量降级时 C 仍融合两份 BM25，权重与四表口径一致。
        ranked = reciprocalRankFusion(
          [oBm25, rBm25], FAQ_CORPUS_VERSION, POLICY_RERANK_POOL, [1, 0.5]
        );
        contextualListCount = 2;
      }
    } else {
      const bm25 = bm25Retrieve(retrievalQuestion, corpus, FAQ_CORPUS_VERSION);
      let vector: ReturnType<typeof bm25Retrieve> = [];
      const retrieved = await retrieveVectorCandidates(
        [retrievalQuestion],
        deps,
        corpus,
        documentSource
      );
      vectorMeta = retrieved.meta;
      if (documentSource.kind === 'remote') {
        recordIndexSource(indexSourceLabel(documentSource, retrieved.used));
      }
      if (retrieved.used) {
        vector = retrieved.lists[0] ?? [];
        vectorUsed = true;
        contextualQueryEncodeCount = 1;
      } else {
        vectorReason = retrieved.reason ?? '向量适配器异常';
        vector = [];
        effectivePlan = { ...effectivePlan, degradationReason: 'vector_unavailable' };
      }
      ranked = reciprocalRankFusion([bm25, vector], FAQ_CORPUS_VERSION);
      contextualListCount = 2;
    }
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
      const poolSize = deps.candidateSelection?.rerankPool ??
        (chain === 'simplified' ? deps.rerankCandidatePool ?? defaultPool : 5);
      // B/C 共用同一精排提示：O 加固定的上一轮维度短语，A 沿用现行输入。
      const outcome = await rerankCandidates(
        effectivePlan.context ? rerankQuery : retrievalQuestion,
        ranked, deps.rerankClient, poolSize
      );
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
  const contextualSummary: ContextualTraceSummary = {
    assignedGroup: contextualPlan.assignedGroup,
    actualGroup: effectivePlan.actualGroup,
    ...(effectivePlan.skipReason ? { skipReason: effectivePlan.skipReason } : {}),
    ...(effectivePlan.degradationReason ? { degradationReason: effectivePlan.degradationReason } : {}),
    ...(effectivePlan.targetClauseId ? { targetClauseId: effectivePlan.targetClauseId } : {}),
    listCount: contextualListCount,
    queryEncodeCount: contextualQueryEncodeCount,
    durationMs: Number((performance.now() - retrievalStarted).toFixed(3))
  };
  // 显式注入实验组、或生产默认 B 实际触发改写时才记上下文遥测；
  // 未触发且未注入时单问轨迹字段保持原样。
  const recordContextual =
    deps.contextualQueryGroup !== undefined ||
    effectivePlan.actualGroup !== 'A' ||
    effectivePlan.skipReason === 'rewrite_side_failed';
  if (recordContextual) {
    deps.trace?.setAttribute('contextualAssignedGroup', contextualSummary.assignedGroup);
    deps.trace?.setAttribute('contextualActualGroup', contextualSummary.actualGroup);
    if (contextualSummary.skipReason) deps.trace?.setAttribute('contextualSkipReason', contextualSummary.skipReason);
    if (contextualSummary.degradationReason) deps.trace?.setAttribute('contextualDegradation', contextualSummary.degradationReason);
    if (contextualSummary.targetClauseId) deps.trace?.setAttribute('contextualTargetClauseId', contextualSummary.targetClauseId);
    deps.trace?.setAttribute('contextualListCount', contextualSummary.listCount);
    deps.trace?.setAttribute('contextualQueryEncodeCount', contextualSummary.queryEncodeCount);
    deps.trace?.setAttribute('contextualRewriteMs', contextualSummary.durationMs);
  }
  const routeMeta = {
    requested: strategy,
    answerChain: chain,
    actualRoute: resolvedRoute.route,
    degraded: resolvedRoute.degraded,
    ...(resolvedRoute.reason ? { reason: resolvedRoute.reason } : {}),
    candidates: ranked.map((candidate) => candidate.id),
    ...(recordContextual ? { contextual: contextualSummary } : {}),
    ...(vectorMeta ? { vector: vectorMeta } : { vector: vectorSkipMeta(deps) })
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
    contextualPlan: effectivePlan,
    ...(rerankMeta ? { rerank: rerankMeta } : {})
  });

  // 候选链路：重排分数只排序，是否可用由候选支撑与后续引文/事实校验决定。
  // 这里刻意不调用旧前置门禁，避免规则判歧义或分差不足否决已召回的适用条款。
  if (deps.answerChain === 'candidate' || deps.answerChain === 'simplified') {
    const candidateStarted = performance.now();
    deps.trace?.startSpan('evidence.selection', {});
    const selected: SelectedEvidence = (orderMode === 'policy'
      ? deps.candidateSelection?.select(question, ranked, corpus)
      : undefined) ?? selectCandidateEvidence(question, ranked, corpus, {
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
      ...(selected.protectedEntryIds ? { protectedCandidateIds: selected.protectedEntryIds } : {}),
      ...(selected.supplementalEntryIds ? { supplementalCandidateIds: selected.supplementalEntryIds } : {}),
      ...(selected.hardFilteredEntryIds ? { hardFilteredCandidateIds: selected.hardFilteredEntryIds } : {}),
      ...(selected.filterReasons ? { hardFilterReasons: selected.filterReasons } : {}),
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

export function toEvidenceCandidate(entry: FaqEntry): EvidenceCandidate {
  return {
    faqId: entry.id,
    title: entry.title,
    questionExamples: entry.questions,
    excerpt: entry.excerpt
  };
}

