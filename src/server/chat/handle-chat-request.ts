import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  chatRequestSchema,
  GUARDRAIL_BLOCKED_MESSAGE,
  type ChatBlockedResponse,
  type ChatResponse,
  type ChatErrorResponse
} from '../../shared/chat.js';
import { isReturnFlowAction, type ReturnFlowResponse } from '../../shared/returns.js';
import {
  CHAT_CONTEXT_STATE_HEADER,
  CHAT_CONTEXT_STATE_RESET
} from '../../shared/context.js';
import type {
  DeploymentMode,
  DirectAnswerConfig,
  PolicyAnswerChain,
  RetrievalStrategy
} from '../config.js';
import type { DeepSeekGenerator } from '../deepseek/client.js';
import type { DemoRepository } from '../demo-session/repository.js';
import { hashSessionToken } from '../demo-session/token.js';
import { DEMO_SESSION_COOKIE, readCookie } from '../http/cookies.js';
import type { RateLimiter } from '../http/rate-limit.js';
import type { ModelBudget } from './model-budget.js';
import { isTrustedSameOrigin } from '../http/same-origin.js';
import type { OrderToolClient } from '../orders-mcp/client.js';
import {
  blockExchangeStart,
  handleAddressFlow,
  isStepAnswer as isAddressStepAnswer
} from '../address/flow.js';
import type { AddressStore } from '../address/store.js';
import { handleReturnFlow, recoverReturnFlow } from '../returns/flow.js';
import type { ReturnStore } from '../returns/store.js';
import type { ReturnSubmissionStore } from '../returns/submission-store.js';
import {
  handleExchangeFlow,
  isAffirmativeExchangeStatement,
  isStepAnswer as isExchangeStepAnswer
} from '../exchange/flow.js';
import { containsOrderToken, handleOrderQuestion, isExplicitOrderRequest } from '../orders/query.js';
import { ChatUpstreamError, answerChatQuestion, decideDirectAnswer } from '../policy/answer-question.js';
import {
  cachedResponse,
  isCacheEligible,
  isStandalonePublicQuestion,
  readCachedAnswer,
  writeCachedAnswer
} from './answer-cache.js';
import { FAQ_CORPUS, FAQ_CORPUS_VERSION, type FaqEntry } from '../faq/corpus.js';
import { isAuditedPolicyRoute } from '../faq/policy-route-audit.js';
import type { PolicyVectorIndexLoad } from '../faq/policy-vectors/runtime.js';
import { classifyInputGuardrail } from './input-guardrail.js';
import {
  CLASSIFY_RETRY_MESSAGE,
  classifyHandoffByRule,
  clarifyMessageFor,
  hasExplicitStart,
  hasSelectedAddressInstruction,
  isAuditedExchangeInstruction,
  type FlowState,
  type HandoffClassifier
} from './handoff.js';
import {
  commitChatFocus,
  exitChatFocus,
  intentContextHintOf,
  invalidateVisitorFocus,
  jointFocusOf,
  policyFocusOf,
  productFocusOf
} from './conversation-focus.js';
import { resolveIntent } from './resolve-intent.js';
import type { HandoffStore } from '../handoff/handoff-store.js';
import { currentHandoff, handoffPausedResponse, isHandoffBlocked } from '../handoff/handoff-pause.js';
import type { EmbeddingClient } from '../faq/vector.js';
import type { RerankClient } from '../faq/hybrid.js';
import type { RouteObserver } from './retrieval-route.js';
import { answerProductQuestion } from '../products/answer.js';
import { answerProductPolicyQuestion } from '../products/joint-answer.js';
import { productCatalog } from '../products/corpus.js';
import type { ChatContextStore } from './context-store.js';
import { resolveRequestContext } from './request-context.js';
import type { ShadowIntentOptions } from '../policy-intent/shadow.js';
import { runMultiPolicy, type MultiPolicyRuntime } from '../policy/multi-policy.js';
import type { PolicyReplyOutput } from '../policy/policy-reply-stream.js';
import { containsSensitiveInfo, redactPolicyText } from '../guardrails/redact.js';
import {
  EXCHANGE_ACTION_WITH_QUESTION_MESSAGE,
  EXCHANGE_EDIT_REASON_INVALID_MESSAGE,
  EXCHANGE_REASON_NOTE_MAX_CODEPOINTS,
  EXCHANGE_REASON_NOTE_ON_QUALITY_MESSAGE,
  EXCHANGE_REASON_NOTE_RESTRICTED_MESSAGE,
  EXCHANGE_REASON_NOTE_TOO_LONG_MESSAGE,
  EXCHANGE_REASON_NOTE_WRONG_ACTION_MESSAGE
} from '../../shared/exchange.js';
import type { RequestTrace, SupportTracer } from '../tracing/index.js';

const PUBLIC_POLICY_CORPUS = FAQ_CORPUS.filter((entry) => entry.access !== 'restricted');

/** 缓存运行时配置：由装配层按服务端配置构造，HTTP 与 SSE 共用同一份。 */
export interface AnswerCacheRuntime {
  config: import('./answer-cache.js').AnswerCacheConfig;
  store: import('./answer-cache.js').AnswerCacheStore;
  fingerprint: string;
  corpusVersion: string;
  corpus: readonly FaqEntry[];
}

export interface ChatRouteDeps {
  mode: DeploymentMode;
  /** 政策检索策略；缺省按规则基线，与公开演示默认一致。 */
  strategy?: RetrievalStrategy;
  /** 政策回答链路；缺省沿用旧门禁，服务端配置决定。 */
  answerChain?: PolicyAnswerChain;
  /** 向量适配器；没有时向量策略降级到 BM25。 */
  embeddingClient?: EmbeddingClient;
  /** 重排是否启用；缺省关闭。 */
  rerankEnabled?: boolean;
  rerankClient?: RerankClient;
  rerankCandidatePool?: 5 | 10;
  /** 已审核问法直答开关；缺省关闭，HTTP 与 SSE 共用同一份配置。 */
  directAnswer?: DirectAnswerConfig;
  policyPreclassificationEnabled?: boolean;
  /** 答案缓存运行时；缺省关闭，开启后 HTTP 与 SSE 共用同一份存储。 */
  answerCache?: AnswerCacheRuntime;
  /** 仅历史评测注入原文拆分回放；线上客户端协商字段沿用整句 C。 */
  policyPlanReplay?: MultiPolicyRuntime;
  observeRoute?: RouteObserver;
  /** 受控评测开关；默认关闭，普通请求不调用影子模型。 */
  shadowIntent?: ShadowIntentOptions;
  /** 受控评测的候选筛选版本；只影响入模名单，不影响影子与 HTTP 隔离。 */
  candidateSelectionProfile?: 'current' | 'frozen';
  /** 请求级追踪；缺省关闭，不影响响应契约。 */
  tracer?: SupportTracer;
  /** 否定或转述场景的模型分类器；缺省时按分类不可用处理。 */
  handoffClassifier?: HandoffClassifier;
  generate?: DeepSeekGenerator;
  /** 版本化商品目录；缺省用仓库 SQLite 快照，测试可注入临时目录。 */
  productCatalog?: import('../products/catalog.js').ProductCatalog;
  /** 同页咨询记忆；缺省不启用，缺省时带句柄的请求按无记忆处理。 */
  chatContext?: ChatContextStore;
  repository: DemoRepository;
  handoffStore: HandoffStore;
  rateLimiter: RateLimiter;
  modelBudget?: ModelBudget;
  /** 只读订单工具客户端；查单经 MCP 协议调用。 */
  orderToolClient: OrderToolClient;
  /** 改地址持久化；未提供时不启用改地址流程。 */
  addressStore?: AddressStore;
  returnStore?: ReturnStore;
  returnSubmissionStore?: Pick<ReturnSubmissionStore, 'recover'>;
  addressDemoOnly?: boolean;
  now?: () => number;
  /** 实例级预计算索引加载结果；JSON 与 SSE 共用同一份，随 deps 显式透传到问答用例。 */
  policyVectorIndex?: PolicyVectorIndexLoad;
}

/**
 * 读取当前会话的办理关联标识。
 *
 * 只在追踪开启时调用，避免为诊断多读一次库；没有会话或没有进度时返回 undefined。
 */
function readFlowId(
  deps: ChatRouteDeps,
  tokenHash: string | undefined,
  currentTime: number
): string | undefined {
  if (!tokenHash) {
    return undefined;
  }
  const session = deps.repository.findSession(tokenHash, currentTime);
  if (!session) {
    return undefined;
  }
  return deps.repository.findFlow(session.visitorId)?.flowId ?? undefined;
}

type BusinessFlow = Exclude<FlowState, 'none'>;

/** SSE 已在劫持后用 raw 写过同一个响应头；JSON 入口在这里补写，不重复覆盖。 */
function markContextReset(reply: FastifyReply): void {
  if (reply.raw.getHeader(CHAT_CONTEXT_STATE_HEADER) === undefined) {
    reply.header(CHAT_CONTEXT_STATE_HEADER, CHAT_CONTEXT_STATE_RESET);
  }
}

// 意图选择与咨询焦点的具体判断归各自模块；本入口只协调调用顺序与状态重读。

type ParsedChatRequest = ReturnType<typeof chatRequestSchema.parse>;

/**
 * 换货动作语义校验：说明不与聊天问题混传，说明只属于「其他原因」，
 * 去除首尾空白后按 Unicode 码点计数，并在写入前拦截可识别的敏感信息。
 * 只返回固定文案，不回显顾客原文；说明不进入分类、检索、缓存或任何外部请求。
 */
function validateExchangeAction(
  action: ParsedChatRequest['action'],
  hasQuestion: boolean,
  rawNotePresent: boolean,
  rawAction: unknown
): string | null {
  if (!action) {
    return null;
  }
  if (action.type === 'exchange_edit_reason') {
    // 修改只撤销当前进度，不与聊天问题混传；zod 会剥掉未声明字段，
    // 因此按原始报文检查夹带，避免新原因、说明或申报被静默忽略后仍退回。
    if (hasQuestion) {
      return EXCHANGE_ACTION_WITH_QUESTION_MESSAGE;
    }
    if (
      typeof rawAction === 'object' && rawAction !== null &&
      ['reasonNote', 'value', 'reason', 'declaration'].some((field) => field in rawAction)
    ) {
      return EXCHANGE_EDIT_REASON_INVALID_MESSAGE;
    }
    if (Boolean(action.interactionId) === Boolean(action.confirmationId)) {
      return EXCHANGE_EDIT_REASON_INVALID_MESSAGE;
    }
    return null;
  }
  if (action.type !== 'exchange_reason' && action.type !== 'exchange_declaration') {
    return null;
  }
  // zod 会剥掉未声明的字段，因此从原始报文判断说明是否被夹带到非「其他原因」动作。
  if (
    rawNotePresent &&
    (action.type !== 'exchange_reason' || action.value !== 'other')
  ) {
    return EXCHANGE_REASON_NOTE_WRONG_ACTION_MESSAGE;
  }
  // 表单与聊天框分属两个入口：同一请求混传 question 与换货动作一律拒绝，
  // 避免卡片内容被当作聊天语义、或聊天问题越过表单直接推进办理。页面只会单独提交其中之一。
  if (hasQuestion) {
    return EXCHANGE_ACTION_WITH_QUESTION_MESSAGE;
  }
  if (action.type !== 'exchange_reason') {
    return null;
  }
  const note = action.reasonNote;
  if (note === undefined) {
    return null;
  }
  if (action.value !== 'other') {
    return EXCHANGE_REASON_NOTE_ON_QUALITY_MESSAGE;
  }
  if (note.trim() === '') {
    return null;
  }
  if ([...note].length > EXCHANGE_REASON_NOTE_MAX_CODEPOINTS) {
    return EXCHANGE_REASON_NOTE_TOO_LONG_MESSAGE;
  }
  return containsSensitiveInfo(note) ? EXCHANGE_REASON_NOTE_RESTRICTED_MESSAGE : null;
}

export async function handleChatRequest(
  request: FastifyRequest,
  reply: FastifyReply,
  deps: ChatRouteDeps,
  trace: RequestTrace,
  onResult?: (status: number, body: unknown) => void,
  policyReply?: PolicyReplyOutput
): Promise<unknown> {
  const run = () => runChatRequest(request, reply, deps, trace, onResult, policyReply);
  return deps.modelBudget ? deps.modelBudget.run(run) : run();
}

async function runChatRequest(
  request: FastifyRequest,
  reply: FastifyReply,
  deps: ChatRouteDeps,
  trace: RequestTrace,
  onResult?: (status: number, body: unknown) => void,
  policyReply?: PolicyReplyOutput
): Promise<unknown> {
  function sendModelLimit() {
    const result: ChatErrorResponse = { status: 'rate_limited', message: '演示模型调用额度暂时已满，请稍后重试。' };
    onResult?.(429, result);
    return reply.code(429).send(result);
  }

  // 时间源：测试注入固定时钟可复现会话过期和资格边界，生产用真实时间。
  const now = deps.now ?? Date.now;
  // SSE 客户端断开后不得提交迟到结果：业务结果照旧返回给调用方，但不再写入咨询记忆。
  const clientGone = (): boolean => policyReply?.signal.aborted === true;
  const startedAt = performance.now();
  // 能力分支：先记下本轮最终由谁处理，trace 结束时随请求属性导出。
  const startRoute = (capability: string, attributes: Record<string, string | number | boolean> = {}): void => {
    trace.startSpan('chat.route', { capability, ...attributes });
  };
  const routed = (capability: string, attributes: Record<string, string | number | boolean> = {}): void => {
    trace.setAttribute('capability', capability);
    // 关联标识同时写到请求级，按办理回查时不必先猜是哪条 Span。
    if (typeof attributes.flowId === 'string') {
      trace.setAttribute('flowId', attributes.flowId);
    }
    trace.addSpan(
      'chat.route',
      { capability, ...attributes },
      performance.now() - startedAt
    );
  };

  // 限流：consume 按来源 IP 扣减本轮额度，超限直接拒绝，不再进入任何业务用例。
  // 换货、查单、问答三条线各有独立窗口，互不挤占。
  if (!deps.rateLimiter.consume(request.ip)) {
    startRoute('rate_limited');
    routed('rate_limited');
    const limited: ChatErrorResponse = {
      status: 'rate_limited',
      message: '请求过于频繁，请稍后重试。'
    };
    onResult?.(429, limited);
    return reply.code(429).send(limited);
  }

  // 同源校验：isTrustedSameOrigin 检查请求来自本站页面，挡住外部站点直接调用公开接口。
  if (!isTrustedSameOrigin(request)) {
    startRoute('forbidden');
    routed('forbidden');
    const forbidden: ChatErrorResponse = {
      status: 'forbidden',
      message: '请求来源不受信任。'
    };
    onResult?.(403, forbidden);
    return reply.code(403).send(forbidden);
  }

  // 解析：用 shared 的 zod schema 把外部输入收敛成「文本问题」或「换货按钮动作」之一。
  // safeParse 不抛异常，结构不合法时走统一的错误响应，不进入后续分发。
  const parsed = chatRequestSchema.safeParse(request.body);
  if (!parsed.success) {
    startRoute('invalid');
    routed('invalid');
    const error: ChatErrorResponse = {
      status: 'invalid_request',
      message: parsed.error.issues[0]?.message ?? '请求格式不正确，请提供 question 字段。'
    };
    onResult?.(400, error);
    return reply.code(400).send(error);
  }

  // 换货说明的语义校验在任何状态写入与模型调用之前完成，违规原文不入库、不进日志。
  const rawAction = (request.body as { action?: unknown } | null)?.action;
  const rawNotePresent =
    typeof rawAction === 'object' && rawAction !== null && 'reasonNote' in rawAction;
  const actionError = validateExchangeAction(
    parsed.data.action, parsed.data.question !== undefined, rawNotePresent, rawAction
  );
  if (actionError) {
    startRoute('invalid');
    routed('invalid');
    const error: ChatErrorResponse = { status: 'invalid_request', message: actionError };
    onResult?.(400, error);
    return reply.code(400).send(error);
  }

  // 咨询上下文：句柄存在但不可用时按无记忆处理，并在响应头提示页面下一轮重建。
  // 放在解析之后：畸形请求与限流请求不占用记忆代次，也不会影响任何人的焦点。
  const chatContext = resolveRequestContext(request, {
    store: deps.chatContext,
    repository: deps.repository,
    now: deps.now
  });
  if (chatContext.reset) {
    markContextReset(reply);
    // 句柄不可用（过期、已清除、跨浏览器或身份不符）：只记固定枚举，不记录旧句柄。
    trace.setAttribute('memoryDecision', 'reset');
  }
  // 已登记为完整公开问法的问句可独立成立：忽略旧焦点，仍按直答、缓存、审核原序处理。
  // 其余带焦点的问句视为依赖上下文，从起点绕过公共读写与审核直答。
  const standalonePublic =
    parsed.data.action === undefined &&
    parsed.data.question !== undefined &&
    isStandalonePublicQuestion(parsed.data.question, PUBLIC_POLICY_CORPUS);
  const focusNeedsContext = chatContext.snapshot?.focus !== undefined && !standalonePublic;
  const contextHint = focusNeedsContext
    ? intentContextHintOf(chatContext.snapshot?.focus, deps)
    : undefined;

  // 提示注入必须先拦截；普通跑题延迟到交接状态检查之后决定。
  let deferredOffTopic = false;
  let guardrailDuration = 0;
  if (parsed.data.question) {
    // 注入识别：classifyInputGuardrail 返回注入/跑题原因，null 表示放行；
    // 话题不明确时不拦，交给澄清路径，避免误伤正常售后问法。
    const guardrailStarted = performance.now();
    trace.startSpan('chat.guardrail', {});
    const reason = classifyInputGuardrail(parsed.data.question);
    guardrailDuration = performance.now() - guardrailStarted;
    deferredOffTopic = reason === 'off_topic';
    if (!deferredOffTopic) {
      trace.addSpan('chat.guardrail', { decision: reason ? 'blocked' : 'allow', ...(reason ? { guardrailReason: reason } : {}) }, guardrailDuration);
    }
    if (reason && !deferredOffTopic) {
      startRoute('guardrail', { guardrailReason: reason });
      routed('guardrail', { guardrailReason: reason });
      const blocked: ChatBlockedResponse = {
        status: 'blocked',
        reason,
        message: GUARDRAIL_BLOCKED_MESSAGE
      };
      // 拦截结果：算一次已处理的对话，HTTP 200 让页面按助手消息展示固定提示。
      onResult?.(200, blocked);
    return reply.code(200).send(blocked);
    }
  }

  // 会话识别：响应来源由服务端确定，浏览器提交的字段无法改变部署模式。
  // readCookie 取出会话令牌，hashSessionToken 转成摘要供仓储按访客归属查询；
  // 原始令牌不传给业务层，也不进日志。
  const token = readCookie(request.headers.cookie, DEMO_SESSION_COOKIE);
  const tokenHash = token ? hashSessionToken(token) : undefined;
  const currentTime = now();

  const session = tokenHash ? deps.repository.findSession(tokenHash, currentTime) : null;
  let activeTicket;
  try {
    activeTicket = session ? deps.handoffStore.active(session.visitorId) : null;
  } catch {
    const error: ChatErrorResponse = { status: 'upstream_error', message: '交接服务暂时不可用，请稍后重试。' };
    onResult?.(503, error);
    return reply.code(503).send(error);
  }
  if (activeTicket) {
    if (deferredOffTopic) trace.addSpan('chat.guardrail', { decision: 'allow' }, guardrailDuration);
    const response = handoffPausedResponse(activeTicket);
    onResult?.(200, response);
    return response;
  }
  if (deferredOffTopic) {
    trace.addSpan('chat.guardrail', { decision: 'blocked', guardrailReason: 'off_topic' }, guardrailDuration);
    startRoute('guardrail', { guardrailReason: 'off_topic' });
    routed('guardrail', { guardrailReason: 'off_topic' });
    const blocked: ChatBlockedResponse = { status: 'blocked', reason: 'off_topic', message: GUARDRAIL_BLOCKED_MESSAGE };
    onResult?.(200, blocked);
    return reply.code(200).send(blocked);
  }
  const readActiveFlow = (): FlowState => {
    if (!session) return 'none';
    if (deps.repository.findFlow(session.visitorId)) return 'exchange';
    if (deps.addressStore?.findFlow(session.visitorId)) return 'address';
    if (deps.returnStore?.find(session.visitorId)) return 'return_request';
    return 'none';
  };
  let flowState = readActiveFlow();
  let forcedFlow: BusinessFlow | undefined;
  let routedSource: 'rule' | 'model' | undefined;
  let forcedPolicy = false;
  let deferOrderToExchange = false;
  // 分类开始前记下换货进度标识；迟到结果据此避免轮换另一页已重开的新卡。
  const exchangeFlowIdBefore =
    flowState === 'exchange' && session
      ? deps.repository.findFlow(session.visitorId)?.flowId ?? undefined
      : undefined;
  // 模型把办理中的消息判为换货时，按恢复接续，不按原句当成发起而重置进度。
  let resumeExchange = false;
  const runReturn = (
    input: Parameters<typeof handleReturnFlow>[0],
    activeFlow: FlowState
  ): ChatResponse | null => {
    if (!deps.returnStore || !deps.returnSubmissionStore) return null;
    const returnDeps = {
      repository: deps.repository, store: deps.returnStore, submissionStore: deps.returnSubmissionStore,
      tokenHash, now: currentTime
    };
    let response: ReturnFlowResponse | null;
    try {
      response = recoverReturnFlow(returnDeps);
      if (!response && (activeFlow === 'exchange' || activeFlow === 'address')) {
        const current = activeFlow === 'exchange' ? '换货' : '改地址';
        response = { status: 'return_flow', outcome: 'notice', message: `正在办理${current}，请先完成或取消后再办理退货。` };
      }
      response ??= handleReturnFlow(input, returnDeps);
    } catch (error) {
      if (isHandoffBlocked(error)) {
        const paused = currentHandoff(request, deps.repository, deps.handoffStore, now(), true);
        if (paused) { onResult?.(200, paused); return paused; }
      }
      throw error;
    }
    if (response) {
      const attributes = { outcome: response.outcome, ...('step' in response ? { step: response.step } : {}) };
      trace.setAttribute('intent', 'return_request');
      startRoute('return_request', attributes);
      routed('return_request', attributes);
      // 进入退货办理即退出咨询焦点：办理绑定、确认与提交权限仍由原流程决定。
      exitChatFocus(deps, chatContext, now());
      onResult?.(reply.statusCode, response);
    }
    return response;
  };
  if (parsed.data.action && isReturnFlowAction(parsed.data.action)) {
    const response = runReturn({ action: parsed.data.action }, flowState);
    if (response) return response;
  }
  // 只有离线评测的分类替身可以提供旧版计划，正式配置下始终按整句处理。
  const replayPlan = Boolean(
    deps.policyPlanReplay?.enabled &&
      deps.mode === 'deepseek' &&
      parsed.data.policyResponseVersion === 2 &&
      parsed.data.question &&
      parsed.data.action === undefined
  );
  const policyText = parsed.data.question ? redactPolicyText(parsed.data.question) : '';

  // 缓存只在服务端显式启用时进入本轮：未命中或资格不足都沿用原分流。
  // 资格判断放在模型分类之前，命中时才能真正省掉分类、召回、精排和生成调用。
  const cacheRuntime = deps.answerCache;
  const cacheQuestion = parsed.data.question;
  const cacheNow = new Date(currentTime);
  const publicContext = {
    flowState,
    pendingOrderQuery: Boolean(session?.pendingOrderQuery),
    directAnswerEnabled: Boolean(!deps.policyPreclassificationEnabled && deps.directAnswer?.enabled),
    now: cacheNow
  };
  const standaloneQuestion = parsed.data.action === undefined && cacheQuestion;
  // 此处只复用独立问句与公开数据边界。直答绑定和跳分类审核各自决定能否接走。
  // 依赖焦点的追问从起点绕过直答与缓存：聚焦后的「它的充电线丢了能退吗」既不是
  // 已登记问法，也不能靠拼接出的字符串二次命中。
  const publicPreclassification =
    deps.mode === 'deepseek' &&
    deps.policyPreclassificationEnabled &&
    !focusNeedsContext &&
    standaloneQuestion &&
    isCacheEligible(standaloneQuestion, { ...publicContext, corpus: PUBLIC_POLICY_CORPUS });

  if (publicPreclassification && cacheQuestion && deps.directAnswer?.enabled) {
    const directStarted = performance.now();
    const direct = decideDirectAnswer(cacheQuestion, FAQ_CORPUS, deps.directAnswer, undefined, {
      corpusVersion: FAQ_CORPUS_VERSION,
      now: cacheNow
    });
    if (direct.direct && direct.response?.status === 'answered') {
      trace.setAttribute('routeSource', 'rule');
      trace.setAttribute('mode', 'direct');
      trace.addSpan('direct.answer', { decision: 'direct', reason: direct.reason }, performance.now() - directStarted);
      trace.addSpan('evidence.decision', { decision: 'accepted', evidenceId: direct.response.source.id }, 0);
      // 独立政策直答成功同样切换焦点：清除可沿用的商品，避免下一轮跳回旧款。
      const focus = policyFocusOf(direct.response, PUBLIC_POLICY_CORPUS);
      if (focus.commit && !clientGone()) commitChatFocus(deps, chatContext, focus.focus, now());
      startRoute('policy');
      routed('policy');
      onResult?.(reply.statusCode, direct.response);
      return direct.response;
    }
  }

  const cacheAllowed = Boolean(
    standaloneQuestion && cacheRuntime && !focusNeedsContext &&
    isCacheEligible(standaloneQuestion, { ...publicContext, corpus: cacheRuntime.corpus })
  );

  if (cacheRuntime && cacheQuestion) {
    const lookupStarted = performance.now();
    trace.startSpan('cache.lookup', {});
    if (!cacheAllowed) {
      trace.addSpan(
        'cache.lookup',
        { decision: 'skip', reason: 'cache_ineligible' },
        performance.now() - lookupStarted
      );
    } else {
      const looked = await readCachedAnswer(
        cacheQuestion,
        cacheRuntime.store,
        cacheRuntime.config,
        cacheRuntime.corpusVersion,
        cacheRuntime.fingerprint,
        cacheRuntime.corpus,
        cacheNow
      );
      if (looked.status === 'hit') {
        // 命中轮只记缓存阶段与最终能力，不伪造检索、分类或生成阶段。
        trace.addSpan(
          'cache.lookup',
          { decision: 'hit', reason: 'cache_hit' },
          performance.now() - lookupStarted
        );
        trace.setAttribute('mode', 'generated');
        startRoute('policy');
        routed('policy');
        const response = cachedResponse(looked.payload);
        // 暖命中同样是独立政策成功：焦点改为政策主题，旧商品不再可沿用。
        const focus = policyFocusOf(response, PUBLIC_POLICY_CORPUS);
        if (focus.commit && !clientGone()) commitChatFocus(deps, chatContext, focus.focus, now());
        onResult?.(reply.statusCode, response);
        return response;
      }
      trace.addSpan(
        'cache.lookup',
        {
          // 故障与正常未命中用 decision 区分，reason 再给出稳定原因码。
          decision: looked.status === 'error' ? 'error' : 'miss',
          reason: looked.reason
        },
        performance.now() - lookupStarted
      );
    }
  }

  // 跨流程互斥只拦整句审核换货指令；复合句交给模型，模型选中换货后再走既有互斥。
  if (
    flowState === 'address' &&
    parsed.data.question &&
    parsed.data.action === undefined &&
    isAuditedExchangeInstruction(parsed.data.question)
  ) {
    const conflict = {
      status: 'address_flow' as const,
      outcome: 'notice' as const,
      message: '正在办理改地址，请先完成或回复「取消改地址」，再办理换货。'
    };
    startRoute('exchange', { outcome: 'cross_flow_block' });
    routed('exchange', { outcome: 'cross_flow_block' });
    onResult?.(reply.statusCode, conflict);
    return conflict;
  }

  // 政策分支抽成一处：分类选中政策与常规政策问句共用同一用例和错误映射。
  const runPolicy = async (): Promise<unknown> => {
    startRoute('policy');
    try {
      const answer = await answerChatQuestion(policyText, {
        ...deps,
        trace,
        policyReply,
        ...(deps.policyPreclassificationEnabled
          ? { candidateEvidenceContext: { corpusVersion: FAQ_CORPUS_VERSION, now: cacheNow } }
          : {})
      });
      if (deps.modelBudget?.denied()) return sendModelLimit();
      // 只有本轮通过了缓存资格、且答复是 C 校验通过的生成结果时才写入。
      // 写失败不改变已生成的答复，原因由缓存阶段单独记录。
      if (cacheRuntime && cacheAllowed && cacheQuestion) {
        const writeStarted = performance.now();
        const written = await writeCachedAnswer(
          cacheQuestion,
          answer,
          cacheRuntime.store,
          cacheRuntime.config,
          cacheRuntime.corpusVersion,
          cacheRuntime.fingerprint,
          cacheRuntime.corpus,
          cacheNow
        );
        trace.addSpan(
          'cache.lookup',
          { decision: written.status === 'stored' ? 'write' : 'skip', reason: written.reason },
          performance.now() - writeStarted
        );
      }
      // 已确认成功的纯政策答复一律切换话题并清除 SKU：缓存与直答的资格限制只决定
      // 是否读写公共资源，不决定记忆是否更新。商品联合分支由自己的提交边界保留 SKU；
      // 证据不足与上游故障不提交、也不续期。
      if (!clientGone()) {
        const focus = policyFocusOf(answer, PUBLIC_POLICY_CORPUS);
        if (focus.commit) commitChatFocus(deps, chatContext, focus.focus, now());
      }
      onResult?.(reply.statusCode, answer);
      return answer;
    } catch (error) {
      if (deps.modelBudget?.denied()) return sendModelLimit();
      if (error instanceof ChatUpstreamError) {
        const body: ChatErrorResponse = {
          status: 'upstream_error',
          message: '生成服务暂时不可用，请稍后重试。'
        };
        onResult?.(502, body);
        return reply.code(502).send(body);
      }
      throw error;
    } finally {
      routed('policy');
    }
  };

  if (publicPreclassification && cacheQuestion && isAuditedPolicyRoute(cacheQuestion, FAQ_CORPUS_VERSION)) {
    trace.setAttribute('routeSource', 'rule');
    trace.setAttribute('intent', 'policy');
    trace.addSpan('chat.intent_route', {
      decision: 'policy', intent: 'policy', routeSource: 'rule', reason: 'audited_policy_question'
    }, 0);
    return await runPolicy();
  }

  const runOrder = async (question: string, selectedByModel = false): Promise<ChatResponse | null> => {
    const started = performance.now();
    const response = await handleOrderQuestion(question, {
      repository: deps.repository,
      tokenHash,
      now: currentTime,
      orderTool: deps.orderToolClient,
      selectedByModel,
      promptForMixed: deps.mode === 'preset',
      ...(trace.enabled ? { traceId: trace.traceId } : {}),
      onStart: () => trace.startSpan('business.order_query', {})
    });
    if (!response) return null;
    const outcome = response.status === 'order_query' ? response.outcome : response.status;
    trace.addSpan('business.order_query', { outcome }, performance.now() - started);
    trace.setAttribute('intent', 'order_query');
    const flowId = trace.enabled ? readFlowId(deps, tokenHash, currentTime) : undefined;
    const attributes = { outcome, ...(flowId ? { flowId } : {}) };
    startRoute('order_query', attributes);
    routed('order_query', attributes);
    // 查单进入业务分支：本轮不再沿用咨询商品，避免把查单结果误当成商品咨询上下文。
    exitChatFocus(deps, chatContext, now());
    onResult?.(reply.statusCode, response);
    return response;
  };

  if (deps.mode === 'preset' && standaloneQuestion &&
      containsOrderToken(standaloneQuestion) && !isExplicitOrderRequest(standaloneQuestion)) {
    return await runOrder(standaloneQuestion);
  }

  // 当前流程的步骤补答不是新的单轮意图：只有服务端当前步骤能明确解析的答案才走这条入口。
  // 「质量问题可以换货吗？」虽然含步骤词，但属于政策插问，必须交给一次分类。
  // 「帮我申请退货」等陈述句也不再因缺少问号就被当成补答，按整句分类一次。
  const exchangeStep =
    flowState === 'exchange' && session
      ? deps.repository.findFlow(session.visitorId)?.step
      : undefined;
  const inFlowStepAnswer =
    !!parsed.data.question &&
    (flowState === 'exchange'
      ? isExchangeStepAnswer(parsed.data.question, exchangeStep)
      : flowState === 'address' && isAddressStepAnswer(parsed.data.question)) &&
    classifyHandoffByRule(parsed.data.question) === 'no_signal' &&
    !isAuditedExchangeInstruction(parsed.data.question) &&
    !hasSelectedAddressInstruction(parsed.data.question) &&
    !isExplicitOrderRequest(parsed.data.question) &&
    !containsOrderToken(parsed.data.question);

  // 统一分流：明确请求零分类；其余自由文本一次模型分流，分类失败只澄清。
  if (parsed.data.question && parsed.data.action === undefined && !inFlowStepAnswer) {
    const decision = await resolveIntent(parsed.data.question, deps, trace, {
      flowState,
      hasSession: Boolean(session),
      replayPlan,
      policyText,
      ...(contextHint ? { contextHint } : {})
    });
    // 模型等待期间另一个请求可能已启动或取消办理，写入前重新读取持久进度。
    flowState = readActiveFlow();
    if (decision.source !== 'none') {
      trace.setAttribute('routeSource', decision.source);
    }
    routedSource = decision.source === 'none' ? undefined : decision.source;
    if (deps.modelBudget?.denied()) return sendModelLimit();
    if (decision.error) {
      startRoute('handoff', { outcome: 'error' });
      routed('handoff', { outcome: 'error' });
      const body: ChatErrorResponse = {
        status: 'upstream_error',
        message: CLASSIFY_RETRY_MESSAGE
      };
      onResult?.(502, body);
      return reply.code(502).send(body);
    }
    if (decision.intent === 'handoff') {
      trace.setAttribute('intent', 'handoff');
      startRoute('handoff');
      routed('handoff');
      if (!session) {
        const response = { status: 'handoff' as const, outcome: 'session_required' as const, message: '请先领取示例订单，然后重新请求模拟人工。' };
        onResult?.(200, response);
        return response;
      }
      let response;
      const handoffStarted = performance.now();
      try {
        const ticket = deps.handoffStore.create(session.visitorId, session.orderId, currentTime);
        trace.addSpan('handoff.action', { handoffAction: 'create', handoffResult: 'ok', handoffState: ticket.state }, performance.now() - handoffStarted);
        // 人工接管：该访客的商品与政策焦点全部失效，坐席与顾客在接待中的原文都不进入记忆。
        // 即使建单这一页的句柄已失效，也要按会话里的访客身份清理其它页面。
        exitChatFocus(deps, chatContext, now());
        invalidateVisitorFocus(deps, session.visitorId);
        const stateLabel = ticket.state === 'waiting' ? '待接单' : ticket.state === 'in_progress' ? '处理中' : '已结束';
        response = { status: 'handoff' as const, outcome: 'ticket' as const, message: `模拟人工 · ${stateLabel}`, ticket };
      } catch {
        trace.addSpan('handoff.action', { handoffAction: 'create', handoffResult: 'error' }, performance.now() - handoffStarted);
        const error: ChatErrorResponse = { status: 'upstream_error', message: '交接服务暂时不可用，请稍后重试。' };
        onResult?.(503, error);
        return reply.code(503).send(error);
      }
      onResult?.(reply.statusCode, response);
      return response;
    }
    if (decision.intent === 'clarify') {
      if (flowState === 'return_request' && !decision.message) {
        const response = runReturn({ question: parsed.data.question }, flowState);
        if (response) return response;
      }
      trace.setAttribute('intent', 'clarify');
      // 有效分类澄清清掉可自动沿用的旧对象；上游失败走 error 分支，保持原焦点不动。
      if (!clientGone()) commitChatFocus(deps, chatContext, undefined, now());
      trace.setAttribute('memoryDecision', 'clarify');
      startRoute('handoff', { outcome: 'clarify', memoryDecision: 'clarify' });
      routed('handoff', { outcome: 'clarify', memoryDecision: 'clarify' });
      const response = {
        status: 'insufficient_evidence' as const,
        message: decision.message ?? clarifyMessageFor(flowState)
      };
      onResult?.(reply.statusCode, response);
      return response;
    }
    if (decision.intent === 'order_query') {
      // 缺单号的查单会开启补号步骤。正在换货时交给既有互斥处理。
      deferOrderToExchange = flowState === 'exchange' && !containsOrderToken(parsed.data.question);
      if (!deferOrderToExchange) return await runOrder(parsed.data.question, true);
    }
    if (decision.intent === 'product_qa') {
      // 商品问答只读版本化资料：型号解析与片段引用都在服务端完成，不进入办理或生成。
      trace.setAttribute('intent', 'product_qa');
      const started = performance.now();
      trace.startSpan('chat.route', { capability: 'product_qa' });
      // 索引按需加载：资料故障只让这一路说明暂不可用，不影响启动与其它能力。
      const catalog = deps.productCatalog ?? productCatalog();
      const answer = answerProductQuestion(policyText, catalog, {
        ...(chatContext.snapshot?.focus ? { focus: chatContext.snapshot.focus } : {})
      });
      // 记忆决策只进固定枚举；每轮只解析一次，模板渲染与回指判定共用同一个目标。
      // 句柄不可用时以「重置」为准：本轮的无记忆结果是失效造成的，而不是沿用判断。
      const memoryDecision = chatContext.reset ? 'reset' : answer.decision;
      trace.setAttribute('memoryDecision', memoryDecision);
      // 只有 answered 且唯一 SKU 才写入焦点，判断归位到 focus 模块；入口只管提交时机。
      // 客户端已断开（SSE 取消）时不提交本轮焦点，避免迟到结果改变下一轮。
      if (!clientGone()) commitChatFocus(deps, chatContext, productFocusOf(answer, catalog), now());
      const attributes = {
        capability: 'product_qa',
        status: answer.response.status,
        memoryDecision
      };
      trace.addSpan('chat.route', attributes, performance.now() - started);
      trace.setAttribute('capability', 'product_qa');
      routed('product_qa', attributes);
      onResult?.(reply.statusCode, answer.response);
      return answer.response;
    }
    if (decision.intent === 'product_policy_qa') {
      // 联合问答：商品与政策证据进入同一次生成，正文分段核验后发布；全程只读。
      trace.setAttribute('intent', 'product_policy_qa');
      const started = performance.now();
      trace.startSpan('chat.route', { capability: 'product_policy_qa' });
      try {
        // 商品对象与商品单问共用同一个解析器与同一份焦点；政策检索仍只用本轮脱敏原问。
        const catalog = deps.productCatalog ?? productCatalog();
        const answer = await answerProductPolicyQuestion(
          policyText,
          catalog,
          { ...deps, trace, policyReply },
          { ...(chatContext.snapshot?.focus ? { focus: chatContext.snapshot.focus } : {}) }
        );
        // 句柄不可用时以「重置」为准：本轮的无记忆结果是失效造成的，不是沿用判断。
        const memoryDecision = chatContext.reset ? 'reset' : answer.decision;
        trace.setAttribute('memoryDecision', memoryDecision);
        // 只有 answered 且带出唯一 SKU 才写联合焦点，判断归位到 focus 模块；入口只管提交时机。
        if (!clientGone()) commitChatFocus(deps, chatContext, jointFocusOf(answer, catalog), now());
        const attributes = {
          capability: 'product_policy_qa',
          status: answer.response.status,
          memoryDecision
        };
        trace.addSpan('chat.route', attributes, performance.now() - started);
        trace.setAttribute('capability', 'product_policy_qa');
        routed('product_policy_qa', attributes);
        onResult?.(reply.statusCode, answer.response);
        return answer.response;
      } catch (error) {
        trace.addSpan('chat.route', { capability: 'product_policy_qa', status: 'error' }, performance.now() - started);
        routed('product_policy_qa', { status: 'error' });
        if (error instanceof ChatUpstreamError) {
          const body: ChatErrorResponse = {
            status: 'upstream_error',
            message: '生成服务暂时不可用，请稍后重试。'
          };
          onResult?.(502, body);
          return reply.code(502).send(body);
        }
        throw error;
      }
    }
    if (decision.multiPlan && deps.policyPlanReplay) {
      trace.setAttribute('intent', 'policy');
      trace.setAttribute('capability', 'multi_policy');
      startRoute('policy', { outcome: 'multi_policy' });
      try {
        const response = await runMultiPolicy(
          decision.multiPlan,
          { ...deps, trace, policyReply },
          trace,
          deps.policyPlanReplay
        );
        onResult?.(reply.statusCode, response);
        return response;
      } finally {
        routed('policy', { outcome: 'multi_policy' });
      }
    }
    if (decision.intent === 'policy' ||
        (flowState === 'return_request' && (decision.reason === 'policy_fallback' || decision.reason === 'direct_rule'))) {
      trace.setAttribute('intent', 'policy');
      forcedPolicy = true;
    }
    // 分类选中当前正在办理的流程时不重启，保留原步骤与已收集信息。
    if (decision.forcedFlow && decision.forcedFlow !== flowState) {
      forcedFlow = decision.forcedFlow;
    }
    // 模型识别为正在办理的换货且是明确肯定续办表达时按恢复接续；否定句只重问当前
    // 步骤、保留标识。携带分类前标识以防另一页取消重开后迟到结果替换新卡。
    if (
      decision.intent === 'exchange' &&
      flowState === 'exchange' &&
      isAffirmativeExchangeStatement(parsed.data.question ?? '')
    ) {
      resumeExchange = true;
    }
  }

  // 分类已判政策：不进入办理或查单认领，直接走政策用例。
  if (forcedPolicy) {
    return await runPolicy();
  }

  if (forcedFlow === 'return_request') {
    const response = runReturn({ command: 'start' }, flowState);
    if (response) return response;
  }

  // 分类选中的办理入口用规范启动语句进入既有流程；参数、归属、确认仍由流程处理。
  const flowQuestion =
    forcedFlow === 'exchange'
      ? '我要换货'
      : forcedFlow === 'address'
        ? '我要改收货地址'
        : deferOrderToExchange
          ? '查订单'
          : parsed.data.question;

  if (flowState === 'return_request' && flowQuestion) {
    if (hasExplicitStart(flowQuestion, 'exchange') || hasExplicitStart(flowQuestion, 'address')) {
      const response = {
        status: 'return_flow' as const, outcome: 'notice' as const,
        message: '正在办理退货，请先完成或取消后再发起其他办理。'
      };
      startRoute('return_request', { outcome: 'cross_flow_block' });
      routed('return_request', { outcome: 'cross_flow_block' });
      onResult?.(reply.statusCode, response);
      return response;
    }
    if (!containsOrderToken(flowQuestion) && !isExplicitOrderRequest(flowQuestion)) {
      const response = runReturn({ question: flowQuestion }, flowState);
      if (response) return response;
    }
  }

  // 换货办理中明确切换改地址：沿用跨流程互斥，先提示结束当前办理，保留原进度。
  if (
    flowState === 'exchange' &&
    deps.addressStore &&
    flowQuestion &&
    hasExplicitStart(flowQuestion, 'address')
  ) {
    // 沿用既有互斥契约：仍由换货流程回 notice，避免改变前端既有渲染分支。
    const conflict = {
      status: 'exchange_flow' as const,
      outcome: 'notice' as const,
      message: '正在办理换货，请先完成或回复「取消换货」，再办理改地址。'
    };
    startRoute('address', { outcome: 'cross_flow_block' });
    routed('address', { outcome: 'cross_flow_block' });
    onResult?.(reply.statusCode, conflict);
    return conflict;
  }

  // 改地址办理中带前缀的明确切换（「不改地址了，我要换货」）同样沿用互斥契约。
  if (flowState === 'address' && flowQuestion && hasExplicitStart(flowQuestion, 'exchange')) {
    const conflict = {
      status: 'address_flow' as const,
      outcome: 'notice' as const,
      message: '正在办理改地址，请先完成或回复「取消改地址」，再办理换货。'
    };
    startRoute('exchange', { outcome: 'cross_flow_block' });
    routed('exchange', { outcome: 'cross_flow_block' });
    onResult?.(reply.statusCode, conflict);
    return conflict;
  }

  // 跨流程互斥：改地址办理中发起换货时先给出提示，避免同一访客双流程并存。
  if (deps.addressStore) {
    const crossFlowBlock = blockExchangeStart(
      deps.addressStore,
      session?.visitorId,
      flowQuestion
    );
    if (crossFlowBlock) {
      startRoute('address', { outcome: 'cross_flow_block' });
      routed('address', { outcome: 'cross_flow_block' });
      onResult?.(reply.statusCode, crossFlowBlock);
      return crossFlowBlock;
    }
  }

  // 换货：优先接管，办理中的补问与查单互斥，且全程不进入模型。
  // handleExchangeFlow 只认当前步骤能解析的输入，认领时返回响应，否则返回 null 继续往下。
  // 追踪开启时先记下办理关联标识：本轮的「开始换货」会生成新标识，取消或提交后进度又被清掉。
  const exchangeFlowBefore = trace.enabled ? readFlowId(deps, tokenHash, currentTime) : undefined;
  let exchangeResult;
  try {
    exchangeResult = handleExchangeFlow(
    {
      question: flowQuestion,
      action: parsed.data.action,
      ...(resumeExchange
        ? { intent: 'resume' as const, expectedFlowId: exchangeFlowIdBefore }
        : {})
    },
    {
      repository: deps.repository,
      tokenHash,
      now: currentTime
    }
    );
  } catch (error) {
    if (isHandoffBlocked(error)) {
      const paused = currentHandoff(request, deps.repository, deps.handoffStore, now(), true);
      if (paused) { onResult?.(200, paused); return paused; }
    }
    throw error;
  }
  if (exchangeResult) {
    const flowId =
      (trace.enabled ? readFlowId(deps, tokenHash, currentTime) : undefined) ?? exchangeFlowBefore;
    trace.setAttribute('intent', 'exchange');
    startRoute('exchange', {
      outcome: 'outcome' in exchangeResult ? exchangeResult.outcome : 'unknown',
      // 步骤名让轨迹能直接对上「原因 / 申报 / 摘要」，不必再猜 outcome=step 是哪一步。
      ...('step' in exchangeResult ? { step: exchangeResult.step } : {}),
      ...(flowId ? { flowId } : {}),
      ...(routedSource ? { intent: 'exchange', routeSource: routedSource } : {})
    });
    routed('exchange', {
      outcome: 'outcome' in exchangeResult ? exchangeResult.outcome : 'unknown',
      ...('step' in exchangeResult ? { step: exchangeResult.step } : {}),
      ...(flowId ? { flowId } : {}),
      ...(routedSource ? { intent: 'exchange', routeSource: routedSource } : {})
    });
    // 进入换货办理即退出咨询焦点：办理绑定与提交权限只来自会话与流程记录。
    exitChatFocus(deps, chatContext, now());
    onResult?.(reply.statusCode, exchangeResult);
    return exchangeResult;
  }

  // 改地址：与换货并列的第二条流程，共用运行器；全程不调用模型。
  // 只有配置了地址存储且本轮有会话或地址命令时才可能认领，否则继续分发。
  if (deps.addressStore) {
    let addressResult;
    try {
      addressResult = handleAddressFlow(
      { question: flowQuestion, action: parsed.data.action },
      {
        store: deps.addressStore,
        demoOnly: deps.addressDemoOnly,
        visitorId: session?.visitorId,
        tokenHash,
        now: currentTime
      }
      );
    } catch (error) {
      if (isHandoffBlocked(error)) {
        const paused = currentHandoff(request, deps.repository, deps.handoffStore, now(), true);
        if (paused) { onResult?.(200, paused); return paused; }
      }
      throw error;
    }
    if (addressResult) {
      trace.setAttribute('intent', 'address');
      startRoute('address', {
        outcome: 'outcome' in addressResult ? addressResult.outcome : 'unknown',
        ...(routedSource ? { intent: 'address', routeSource: routedSource } : {})
      });
      routed('address', {
        outcome: 'outcome' in addressResult ? addressResult.outcome : 'unknown',
        ...(routedSource ? { intent: 'address', routeSource: routedSource } : {})
      });
      // 进入改地址办理即退出咨询焦点：地址与确认仍只由原流程校验。
      exitChatFocus(deps, chatContext, now());
      onResult?.(reply.statusCode, addressResult);
      return addressResult;
    }
  }

  // 动作校验：结构化动作由办理流程处理；到这里仍没有文本时不再进入问答。
  if (!parsed.data.question) {
    startRoute('invalid');
    routed('invalid');
    const error: ChatErrorResponse = {
      status: 'invalid_request',
      message: '请求格式不正确，请提供 question 字段。'
    };
    onResult?.(400, error);
    return reply.code(400).send(error);
  }

  // 审核查单指令与补单号共用本地提取和只读工具，不请求模型。
  const orderResult = await runOrder(parsed.data.question);
  if (orderResult) return orderResult;

  // 话题切换：查单和换货都没接手，说明是新话题；setPending 清掉「等待补单号」状态，
  // 避免下一轮单独输入单号被误当成补问消费。
  if (tokenHash) {
    deps.repository.setPending(tokenHash, false, currentTime);
  }

  // 问答：answerChatQuestion 编排政策回答——预置检索 / 模型生成 / 证据校验 / 降级澄清，
  // 并在构造模型请求与展示正文时做个人信息脱敏。
  return await runPolicy();
}
