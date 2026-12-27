import { chatResponseSchema, type ChatResponse } from '../../shared/chat.js';
import type { DirectAnswerConfig } from '../config.js';
import { answerQuestion as answerFromFaq } from '../faq/answer.js';
import { FAQ_CORPUS, FAQ_CORPUS_VERSION, type FaqEntry } from '../faq/corpus.js';
import { retrieveFaq } from '../faq/retrieve.js';
import { DIRECT_ANSWER_SET, matchDirectAnswer, type DirectAnswerSet } from '../faq/direct-answers.js';
import type { CandidateEvidenceContext } from '../chat/candidate-evidence.js';
import { redactPolicyText } from '../guardrails/redact.js';
import { recordIndexSource } from '../tracing/timing.js';
import { skippedVectorMeta, vectorTraceAttributes } from '../faq/policy-vectors/online.js';
import { checkPolicyConditions } from '../policy-intent/rule-intent.js';
import { answerCompatibilityQuestion } from './compatibility-answer.js';
import { conclude, generateSimplified } from './generation-result.js';
import {
  answerFromBm25,
  answerFromHybrid,
  answerFromVector,
  collectGenerationCandidates,
  reportRoute,
  type AnswerChatDeps,
  type CandidateTimings,
  type RouteState
} from './collect-candidates.js';

export { ChatUpstreamError } from './generation-result.js';
export type { AnswerChatDeps } from './collect-candidates.js';
export { collectGenerationCandidates, hasUniqueKeywordFocus } from './collect-candidates.js';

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

/** 从配置选择预置或生成链路。正式 C 和兼容模式只共享候选收集及证据结算。 */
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
      if (retrieval.status === 'matched') routeState.candidates = [retrieval.entry.id];
      else if (retrieval.status === 'ambiguous') {
        routeState.candidates = corpus.map((entry) => entry.id);
      }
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
    let answer;
    if (strategy === 'bm25') answer = answerFromBm25(question, corpus, routeState);
    else if (strategy === 'vector') {
      answer = await answerFromVector(question, corpus, deps.embeddingClient, routeState, deps);
    } else if (strategy === 'rrf' || strategy === 'rrf-rerank') {
      answer = await answerFromHybrid(question, corpus, deps, routeState, strategy === 'rrf-rerank');
    } else answer = answerFromFaq(question, corpus);
    reportRoute(deps, strategy, routeState);
    await deps.observePolicyCandidates?.({
      question: redactPolicyText(question),
      retrievedCandidateIds: routeState.candidates,
      corpus,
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
      // 直答不进入向量阶段：只记录选定后端和跳过结果，不冒充已搜索或已编码。
      const backend = deps.onlinePolicyVectorRuntime ? 'milvus' : 'memory';
      for (const [key, value] of Object.entries(vectorTraceAttributes(skippedVectorMeta(backend)))) {
        deps.trace?.setAttribute(key, value);
      }
      return direct;
    }
  }

  // 证据按配置的检索策略收集；规则策略保持原有 retrieveFaq 行为，
  // bm25/vector/rrf 则把实际召回的候选交给模型，验证多路召回对生成的影响。
  const timings: CandidateTimings = { retrievalMs: 0, retrievalEndedAt: 0, gateMs: 0 };
  deps.trace?.startSpan('retrieval.candidates', {});
  const collected = await collectGenerationCandidates(question, corpus, deps, timings);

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
    ...(collected.route.contextual ? { contextual: collected.route.contextual } : {}),
    ...(collected.route.vector ? { vector: collected.route.vector } : {}),
    retrievalMs: timings.retrievalMs,
    rerankMs: collected.rerank?.durationMs ?? 0
  });

  const { candidates, contextual: _contextual, vector, ...routeAttributes } = collected.route;
  deps.trace?.addSpan(
    'retrieval.candidates',
    {
      ...routeAttributes,
      ...vectorTraceAttributes(vector),
      candidateIds: candidates,
      candidateCount: candidates.length
    },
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

  if (deps.answerChain === 'simplified') {
    const verifiedIntent = await checkPolicyConditions(
      redactPolicyText(question), modelInputCandidateIds, corpus, deps.trace
    );
    // 硬过滤的空名单是有效结果，只有字段缺省才能沿用既有保护名单。
    const answer = await generateSimplified({
      question,
      protectedCandidateIds: collected.hardFilteredCandidateIds ?? collected.protectedCandidateIds ?? modelInputCandidateIds,
      verifiedIntent,
      ...(collected.contextualPlan?.context ? { context: collected.contextualPlan.context } : {}),
      generate: deps.generate,
      policyReply: deps.policyReply,
      corpus
    }, deps.trace);
    return conclude(deps.trace, answer, answer.status === 'answered' ? undefined : 'insufficient_support', timings.gateMs);
  }

  await deps.observePolicyCandidates?.({
    question: redactPolicyText(question),
    retrievedCandidateIds: collected.route.candidates,
    selectedCandidateIds: modelInputCandidateIds,
    corpus,
    trace: deps.trace
  });
  return answerCompatibilityQuestion(question, corpus, collected, timings.gateMs, {
    answerChain: deps.answerChain,
    trace: deps.trace,
    generate: deps.generate
  });
}
