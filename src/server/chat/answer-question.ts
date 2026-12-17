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

/* 候选收集、召回与证据筛选已归位到 policy/collect-candidates；此处保留公开导出以维持既有调用入口。 */
export type { AnswerChatDeps } from '../policy/collect-candidates.js';
export {
  collectGenerationCandidates,
  hasUniqueKeywordFocus
} from '../policy/collect-candidates.js';
import {
  answerFromBm25,
  answerFromHybrid,
  answerFromVector,
  collectGenerationCandidates,
  insufficientForEvidence,
  reportRoute,
  toEvidenceCandidate,
  type AnswerChatDeps,
  type CandidateTimings,
  type RouteState
} from '../policy/collect-candidates.js';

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
