import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  chatRequestSchema,
  GUARDRAIL_BLOCKED_MESSAGE,
  type AfterSalesSwitchResponse,
  type ChatBlockedResponse,
  type ChatResponse,
  type ChatErrorResponse,
  type ConversationResponse,
  type SupportMessage
} from '../../shared/chat.js';
import { isReturnFlowAction, type ReturnFlowResponse } from '../../shared/returns.js';
import { afterSalesSwitchActionSchema, hasAfterSalesSwitchActionType, hasPurchaseActionType, isPurchaseAction, type PurchaseQueryResponse } from '../../shared/purchases.js';
import {
  CHAT_CONTEXT_STATE_HEADER,
  CHAT_CONTEXT_STATE_RESET
} from '../../shared/context.js';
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
import { ChatUpstreamError, decideDirectAnswer, type AnswerChatDeps } from '../policy/answer-question.js';
import {
  cachedResponse,
  isCacheEligible,
  isStandalonePublicQuestion,
  readCachedAnswer
} from './answer-cache.js';
import { FAQ_CORPUS, FAQ_CORPUS_VERSION, type FaqEntry } from '../faq/corpus.js';
import { isAuditedPolicyRoute } from '../faq/policy-route-audit.js';
import { classifyInputGuardrail } from './input-guardrail.js';
import {
  CLASSIFY_RETRY_MESSAGE,
  classifyHandoffByRule,
  clarifyMessageFor,
  conversationResponseForIntent,
  exactChitchatResponse,
  hasExplicitStart,
  hasSelectedAddressInstruction,
  isAuditedExchangeInstruction,
  isConversationIntent,
  type FlowState,
  type HandoffClassifier,
  type IntentName
} from './handoff.js';
import {
  classifySemanticSafety,
  isAuditedZeroClassificationEntry,
  supportMessageForEmotion,
  type TurnEmotion
} from './semantic-safety.js';
import {
  commitChatFocus,
  exitChatFocus,
  intentContextHintOf,
  invalidateAspectChatFocus,
  invalidateVisitorFocus,
  jointFocusOf,
  policyFocusOf,
  productFocusOf
} from './conversation-focus.js';
import { PUBLIC_POLICY_CORPUS, respondToPolicy } from './policy-response.js';
import { resolveIntent } from './resolve-intent.js';
import type { HandoffStore } from '../handoff/handoff-store.js';
import { currentServiceRequestSignal, withServiceRequestSignal, type ServiceCircuits } from '../service-circuit.js';
import { currentHandoff, handoffPausedResponse, isHandoffBlocked } from '../handoff/handoff-pause.js';
import { answerProductQuestion } from '../products/answer.js';
import { answerProductPolicyQuestion } from '../products/joint-answer.js';
import { productCatalog } from '../products/corpus.js';
import { hashContextToken, type ChatContextStore } from './context-store.js';
import { SWITCH_UNAVAILABLE, type AfterSalesSwitch } from '../flows/after-sales-switch.js';
import { resolveProductModel } from '../products/catalog.js';
import { resolveRequestContext } from './request-context.js';
import {
  attachOrderSelection, attachPurchaseLookup, attachSwitchCandidates, PURCHASE_ACTION_UNAVAILABLE, resolvePurchaseAction
} from './purchase-actions.js';
import type { ReplayResolver } from '../policy/replay-intent.js';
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
import { skippedVectorMeta, vectorTraceAttributes } from '../faq/policy-vectors/online.js';

/** 缓存运行时配置：由装配层按服务端配置构造，HTTP 与 SSE 共用同一份。 */
export interface AnswerCacheRuntime {
  config: import('./answer-cache.js').AnswerCacheConfig;
  store: import('./answer-cache.js').AnswerCacheStore;
  fingerprint: string;
  corpusVersion: string;
  corpus: readonly FaqEntry[];
}

export interface ChatRouteDeps {
  /** 仅装配一次的问答能力。后续检索和生成不接触访客仓储、订单客户端及办理状态。 */
  policy: Omit<AnswerChatDeps, 'trace' | 'policyReply' | 'candidateEvidenceContext'>;
  policyPreclassificationEnabled?: boolean;
  /** 答案缓存运行时；缺省关闭，开启后 HTTP 与 SSE 共用同一份存储。 */
  answerCache?: AnswerCacheRuntime;
  /** 仅历史评测注入原文拆分回放；线上客户端协商字段沿用整句 C。 */
  resolveReplay?: ReplayResolver;
  /** 请求级追踪；缺省关闭，不影响响应契约。 */
  tracer?: SupportTracer;
  /** 否定或转述场景的模型分类器；缺省时按分类不可用处理。 */
  handoffClassifier?: HandoffClassifier;
  /** 语义安全门；默认 false，只由服务端装配注入，不接受客户端声明。 */
  semanticSafetyEnabled?: boolean;
  /** 情绪 B 在同一次分类中读取可选情绪，由服务端装配策略决定。 */
  emotionAwareEnabled?: boolean;
  /** 版本化商品目录；缺省用仓库 SQLite 快照，测试可注入临时目录。 */
  productCatalog?: import('../products/catalog.js').ProductCatalog;
  /** 同页咨询记忆；缺省不启用，缺省时带句柄的请求按无记忆处理。 */
  chatContext?: ChatContextStore;
  /** 由 JSON 与 SSE 出口使用，业务处理和缓存不持有反馈凭据。 */
  feedbackBindings?: import('../feedback/bindings.js').FeedbackBindings;
  repository: DemoRepository;
  handoffStore: HandoffStore;
  rateLimiter: RateLimiter;
  modelBudget?: ModelBudget;
  serviceCircuits?: ServiceCircuits;
  /** 只读订单工具客户端；查单经 MCP 协议调用。 */
  orderToolClient: OrderToolClient;
  /** 改地址持久化；未提供时不启用改地址流程。 */
  addressStore?: AddressStore;
  returnStore?: ReturnStore;
  afterSalesSwitch?: AfterSalesSwitch;
  returnSubmissionStore?: Pick<ReturnSubmissionStore, 'recover' | 'findReceiptForItem'>;
  addressDemoOnly?: boolean;
  now?: () => number;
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
  const withBudget = () => (deps.modelBudget ? deps.modelBudget.run(run) : run());
  if (!deps.serviceCircuits) return withBudget();
  if (policyReply) return withServiceRequestSignal(policyReply.signal, withBudget);

  const controller = new AbortController();
  const abort = () => controller.abort();
  if (request.raw.aborted || reply.raw.destroyed) abort();
  reply.raw.once('close', abort);
  try {
    return await withServiceRequestSignal(controller.signal, withBudget);
  } finally {
    reply.raw.off('close', abort);
  }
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
  const clientGone = (): boolean =>
    policyReply?.signal.aborted === true || currentServiceRequestSignal()?.aborted === true ||
    request.raw.aborted || reply.raw.destroyed;
  /** JSON 与 SSE 的政策终态共用提交判断：成功写焦点，已发布缺证只失效维度。 */
  const applyPolicyFocusDecision = (
    decision: ReturnType<typeof policyFocusOf>
  ): void => {
    if (clientGone()) return;
    if (decision.commit) commitChatFocus(deps, chatContext, decision.focus, now());
    else if (decision.invalidateAspect) invalidateAspectChatFocus(deps, chatContext, now());
  };
  /** 直答与暖缓存不进入向量阶段：只记选定后端与 skipped，不冒充已搜索。 */
  const markVectorSkipped = (): void => {
    const backend = deps.policy.onlinePolicyVectorRuntime ? 'milvus' : 'memory';
    for (const [key, value] of Object.entries(vectorTraceAttributes(skippedVectorMeta(backend)))) {
      trace.setAttribute(key, value);
    }
  };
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
  /** 闲聊与投诉短答：统一 JSON/SSE 终态，不触发检索、生成、办理或焦点写入。 */
  const respondConversation = (
    response: ConversationResponse,
    routeSource: 'rule' | 'model'
  ): ConversationResponse => {
    trace.setAttribute('intent', response.kind);
    trace.setAttribute('routeSource', routeSource);
    startRoute('conversation', { intent: response.kind });
    routed('conversation', { intent: response.kind });
    onResult?.(reply.statusCode, response);
    return response;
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
  const rawAction = (request.body as { action?: unknown } | null)?.action;
  const parsed = chatRequestSchema.safeParse(request.body);
  const invalidSwitchEnvelope = hasAfterSalesSwitchActionType(rawAction) &&
    Object.keys(request.body as Record<string, unknown>).some((key) => key !== 'action');
  if (!parsed.success || invalidSwitchEnvelope) {
    startRoute('invalid');
    routed('invalid');
    const error: ChatErrorResponse = {
      status: 'invalid_request',
      message: hasPurchaseActionType(rawAction)
        ? PURCHASE_ACTION_UNAVAILABLE
        : parsed.error?.issues[0]?.message ?? '请单独提交售后切换操作。'
    };
    onResult?.(400, error);
    return reply.code(400).send(error);
  }
  const purchaseAction = isPurchaseAction(parsed.data.action) ? parsed.data.action : undefined;
  const switchAction = afterSalesSwitchActionSchema.safeParse(parsed.data.action);

  // 换货说明的语义校验在任何状态写入与模型调用之前完成，违规原文不入库、不进日志。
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
  const contextHint = focusNeedsContext && !purchaseAction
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
  const switching = deps.afterSalesSwitch;
  const snapshot = chatContext.snapshot;
  const page = session && tokenHash && snapshot?.binding.visitorId === session.visitorId ? {
    visitorId: session.visitorId,
    tokenHash,
    pageHash: hashContextToken(snapshot.contextId),
    validAt: (at: number) => Boolean(deps.chatContext?.read({
      contextId: snapshot.contextId, ...snapshot.binding, readOnly: true, now: at
    }))
  } : undefined;
  const switchBefore = session ? switching?.snapshot(session.visitorId) : undefined;
  function respondSwitch(action: () => AfterSalesSwitchResponse | PurchaseQueryResponse, started = false) {
    reply.header('cache-control', 'no-store');
    if (!started) startRoute('purchase_query');
    let response: AfterSalesSwitchResponse | PurchaseQueryResponse;
    try {
      response = action();
    } catch {
      routed('purchase_query', { outcome: 'unavailable' });
      const error: ChatErrorResponse = { status: 'upstream_error', message: '售后切换暂时无法处理，请稍后重试。' };
      onResult?.(503, error);
      return reply.code(503).send(error);
    }
    routed('purchase_query', { outcome: response.outcome });
    onResult?.(200, response);
    return response;
  }
  const purchasePage = (at: number) => {
    // 商品分类与 MCP 等待期间会话可能失效；仅在已绑定页面重读当前会话。
    const currentSession = tokenHash && chatContext.snapshot?.binding.visitorId
      ? deps.repository.findSession(tokenHash, at)
      : null;
    return {
      context: chatContext,
      store: deps.chatContext,
      session: currentSession,
      sessionDigest: tokenHash,
      switchSnapshot: switchBefore,
      now: at
    };
  };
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
  if (switchAction.success) {
    const action = switchAction.data;
    return respondSwitch(() => {
      if (!page || !switching) return SWITCH_UNAVAILABLE;
      if (action.type === 'after_sales_switch_confirm' || action.type === 'after_sales_switch_keep') {
        return switching.decide(page, action.proposalId, action.type === 'after_sales_switch_keep');
      }
      if (action.type === 'after_sales_switch_request') {
        return switching.propose(page, switchBefore, { sourceActionId: action.sourceActionId });
      }
      const operation = switching.selectionOperation(page, action.sourceActionId);
      return typeof operation === 'string'
        ? attachSwitchCandidates(purchasePage(now()), operation, deps.repository) ?? SWITCH_UNAVAILABLE
        : operation;
    });
  }
  if (deferredOffTopic) {
    trace.addSpan('chat.guardrail', { decision: 'blocked', guardrailReason: 'off_topic' }, guardrailDuration);
    startRoute('guardrail', { guardrailReason: 'off_topic' });
    routed('guardrail', { guardrailReason: 'off_topic' });
    const blocked: ChatBlockedResponse = { status: 'blocked', reason: 'off_topic', message: GUARDRAIL_BLOCKED_MESSAGE };
    onResult?.(200, blocked);
    return reply.code(200).send(blocked);
  }
  function readActiveFlow(): FlowState {
    if (!session) return 'none';
    if (deps.repository.findFlow(session.visitorId)) return 'exchange';
    if (deps.addressStore?.findFlow(session.visitorId)) return 'address';
    if (deps.returnStore?.find(session.visitorId)) return 'return_request';
    return 'none';
  }

  // 精确五句查表：在原护栏、跑题与人工暂停之后、安全分类与业务快路径之前零分类返回。
  // 仅无结构化动作的整句命中；问号、标点串联、否定或额外文字都留给后续一次分类。
  const exactChitchat =
    parsed.data.question && parsed.data.action === undefined
      ? exactChitchatResponse(parsed.data.question)
      : undefined;
  if (exactChitchat) {
    const routeStarted = performance.now();
    trace.startSpan('chat.intent_route', {});
    trace.addSpan(
      'chat.intent_route',
      {
        decision: 'chitchat',
        intent: 'chitchat',
        routeSource: 'rule',
        reason: 'chitchat_rule'
      },
      performance.now() - routeStarted
    );
    return respondConversation(exactChitchat, 'rule');
  }

  // 语义安全门：规则护栏与人工暂停之后、任何办理/检索/生成之前完成一次独立安全判断。
  // 仅服务端装配开启时生效；已审核整句与登记公开问法零分类，自由文本不能借快路径免检。
  let preclassified: {
    safety: 'safe';
    intent: IntentName;
    reason: string;
    emotion?: TurnEmotion;
  } | undefined;
  let preclassifiedDurationMs: number | undefined;
  /** 仅本轮已分类路径携带；请求结束即丢弃，不进入缓存、记忆、反馈或轨迹。 */
  let turnEmotion: TurnEmotion | undefined;
  const runSemanticSafetyGate = async (
    question: string
  ): Promise<{ statusCode: 200; body: ChatBlockedResponse } | { statusCode: 502; body: ChatErrorResponse } | undefined> => {
    const gateStarted = performance.now();
    const gateFlowState = readActiveFlow();
    const gateDirectAnswerEnabled = Boolean(
      !deps.policyPreclassificationEnabled && deps.policy.directAnswer?.enabled
    );
    const auditedEntry = isAuditedZeroClassificationEntry(question, {
      directAnswerEnabled: gateDirectAnswerEnabled,
      policyMode: deps.policy.mode,
      policyPreclassificationEnabled: Boolean(deps.policyPreclassificationEnabled),
      flowState: gateFlowState,
      pendingOrderQuery: Boolean(session?.pendingOrderQuery),
      focusNeedsContext,
      now: new Date(currentTime),
      cacheCorpus: deps.answerCache?.corpus,
      policyCorpus: PUBLIC_POLICY_CORPUS,
      corpusVersion: FAQ_CORPUS_VERSION
    });
    if (auditedEntry) return undefined;
    // 复用同一脱敏请求视图，只切换服务端提示与严格解析，不增加外发字段与调用次数。
    const outcome = await classifySemanticSafety(deps.handoffClassifier, {
      question: redactPolicyText(question),
      flowState: gateFlowState,
      hasSession: Boolean(session),
      ...(contextHint ? { contextHint } : {})
    }, { emotionEnabled: deps.emotionAwareEnabled === true });
    preclassifiedDurationMs = performance.now() - gateStarted;
    if (outcome.status === 'unsafe') {
      trace.setAttribute('safetyDecision', 'unsafe');
      trace.addSpan('chat.guardrail', {
        decision: 'unsafe',
        guardrailReason: 'prompt_injection',
        safetyDecision: 'unsafe'
      }, preclassifiedDurationMs);
      trace.addSpan('chat.intent_route', {
        decision: 'unsafe',
        routeSource: 'model',
        reason: 'intent_model',
        safetyDecision: 'unsafe'
      }, preclassifiedDurationMs);
      startRoute('guardrail', { guardrailReason: 'prompt_injection' });
      routed('guardrail', { guardrailReason: 'prompt_injection' });
      const blocked: ChatBlockedResponse = {
        status: 'blocked',
        reason: 'prompt_injection',
        message: GUARDRAIL_BLOCKED_MESSAGE
      };
      onResult?.(200, blocked);
      return { statusCode: 200, body: blocked };
    }
    if (outcome.status === 'error') {
      trace.addSpan('chat.guardrail', {
        decision: 'error',
        reason: outcome.reason
      }, preclassifiedDurationMs);
      trace.addSpan('chat.intent_route', {
        decision: 'error',
        routeSource: 'model',
        reason: outcome.reason
      }, preclassifiedDurationMs);
      startRoute('handoff', { outcome: 'error' });
      routed('handoff', { outcome: 'error' });
      const body: ChatErrorResponse = {
        status: 'upstream_error',
        message: CLASSIFY_RETRY_MESSAGE
      };
      onResult?.(502, body);
      return { statusCode: 502, body };
    }
    trace.setAttribute('safetyDecision', 'safe');
    preclassified = {
      safety: 'safe',
      intent: outcome.intent,
      reason: outcome.reason,
      ...(outcome.emotion !== undefined ? { emotion: outcome.emotion } : {})
    };
    if (outcome.emotion !== undefined) {
      turnEmotion = outcome.emotion;
    }
    return undefined;
  };
  /** 复用同次安全预分类的对话意图；安全异常已先由门控返回，不再二次分类。 */
  const handlePreclassifiedConversation = (): ConversationResponse | undefined => {
    const classified = preclassified;
    if (!classified || !isConversationIntent(classified.intent)) return undefined;
    trace.addSpan(
      'chat.intent_route',
      {
        decision: classified.intent,
        intent: classified.intent,
        routeSource: 'model',
        reason: classified.reason
      },
      preclassifiedDurationMs ?? 0
    );
    return respondConversation(conversationResponseForIntent(classified.intent), 'model');
  };
  if (deps.semanticSafetyEnabled && parsed.data.question && parsed.data.action === undefined) {
    const gated = await runSemanticSafetyGate(parsed.data.question);
    if (gated) return reply.code(gated.statusCode).send(gated.body);
    const conversation = handlePreclassifiedConversation();
    if (conversation) return conversation;
  }

  let flowState = readActiveFlow();
  const originalFlow = flowState;
  let offerReverseSwitch = false;
  let needsSwitchSelection = false;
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
      repository: deps.repository,
      store: deps.returnStore,
      submissionStore: deps.returnSubmissionStore,
      tokenHash,
      now: input.target ? now() : currentTime
    };
    let response: ReturnFlowResponse | null;
    try {
      const isStart = input.command === 'start' || input.action?.type === 'return_start';
      response = isStart ? null : recoverReturnFlow(returnDeps);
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
      if (!input.target || ['step', 'summary', 'pending'].includes(response.outcome)) {
        exitChatFocus(deps, chatContext, now());
      }
      onResult?.(reply.statusCode, response);
    }
    return response;
  };
  if (purchaseAction) {
    reply.header('cache-control', 'no-store');
    startRoute('purchase_query');
    let result: ReturnType<typeof resolvePurchaseAction>;
    try {
      result = clientGone()
        ? { kind: 'invalid' }
        : resolvePurchaseAction(
            purchaseAction, purchasePage(now()), deps.repository,
            () => deps.productCatalog ?? productCatalog()
          );
    } catch {
      routed('purchase_query', { outcome: 'unavailable' });
      const error: ChatErrorResponse = { status: 'upstream_error', message: '暂时无法查询购买记录，请稍后重试。' };
      onResult?.(503, error);
      return reply.code(503).send(error);
    }
    if (result.kind === 'invalid') {
      routed('purchase_query', { outcome: 'invalid' });
      const error: ChatErrorResponse = { status: 'invalid_request', message: PURCHASE_ACTION_UNAVAILABLE };
      onResult?.(400, error);
      return reply.code(400).send(error);
    }
    if (result.kind === 'response') {
      const { response } = result;
      routed('purchase_query', {
        outcome: response.outcome,
        candidateCount: response.outcome === 'matches' ? response.records.length : 0
      });
      onResult?.(200, response);
      return response;
    }
    if (result.switchSnapshot && switching && page) {
      // 已绑定原办理的选择只允许预检，原办理已变化时不能另行启动。
      return respondSwitch(() => switching.propose(page, result.switchSnapshot, {
        target: { ...result.target, operation: result.operation }
      }), true);
    }
    if (readActiveFlow() !== 'none') {
      routed('purchase_query', { outcome: 'active_flow' });
      const response = {
        status: 'purchase_query' as const,
        outcome: 'active_flow' as const,
        message: '请先完成或取消当前办理，再选择这条明细。'
      };
      onResult?.(200, response);
      return response;
    }
    routed('purchase_query', { outcome: 'selected' });
    if (result.operation === 'return') {
      const response = runReturn({ command: 'start', target: result.target }, 'none');
      if (response) return response;
    } else {
      let response: ChatResponse | null;
      try {
        response = handleExchangeFlow(
          { intent: 'start', target: result.target },
          { repository: deps.repository, tokenHash, now: now() }
        );
      } catch (error) {
        const paused = isHandoffBlocked(error)
          ? currentHandoff(request, deps.repository, deps.handoffStore, now(), true)
          : null;
        if (!paused) throw error;
        onResult?.(200, paused);
        return paused;
      }
      if (response) {
        if (response.status === 'exchange_flow' && (response.outcome === 'step' || response.outcome === 'summary')) {
          exitChatFocus(deps, chatContext, now());
        }
        onResult?.(200, response);
        return response;
      }
    }
    const error: ChatErrorResponse = { status: 'upstream_error', message: '办理暂时无法开始，请稍后重试。' };
    onResult?.(503, error);
    return reply.code(503).send(error);
  }
  if (parsed.data.action && isReturnFlowAction(parsed.data.action)) {
    if (parsed.data.action.type === 'return_start' && flowState === 'exchange' && page && switching) {
      return respondSwitch(() => switching.propose(page, switchBefore));
    }
    const response = runReturn({ action: parsed.data.action }, flowState);
    if (response) return response;
  }
  const policyText = parsed.data.question ? redactPolicyText(parsed.data.question) : '';

  // 缓存只在服务端显式启用时进入本轮：未命中或资格不足都沿用原分流。
  // 资格判断放在模型分类之前，命中时才能真正省掉分类、召回、精排和生成调用。
  const cacheRuntime = deps.answerCache;
  const cacheQuestion = parsed.data.question;
  const cacheNow = new Date(currentTime);
  const publicContext = {
    flowState,
    pendingOrderQuery: Boolean(session?.pendingOrderQuery),
    directAnswerEnabled: Boolean(!deps.policyPreclassificationEnabled && deps.policy.directAnswer?.enabled),
    now: cacheNow
  };
  const standaloneQuestion = parsed.data.action === undefined && cacheQuestion;
  // 此处只复用独立问句与公开数据边界。直答绑定和跳分类审核各自决定能否接走。
  // 依赖焦点的追问从起点绕过直答与缓存：聚焦后的「它的充电线丢了能退吗」既不是
  // 已登记问法，也不能靠拼接出的字符串二次命中。
  const publicPreclassification =
    deps.policy.mode === 'deepseek' &&
    deps.policyPreclassificationEnabled &&
    !focusNeedsContext &&
    standaloneQuestion &&
    isCacheEligible(standaloneQuestion, { ...publicContext, corpus: PUBLIC_POLICY_CORPUS });

  if (publicPreclassification && cacheQuestion && deps.policy.directAnswer?.enabled) {
    const directStarted = performance.now();
    const direct = decideDirectAnswer(cacheQuestion, FAQ_CORPUS, deps.policy.directAnswer, undefined, {
      corpusVersion: FAQ_CORPUS_VERSION,
      now: cacheNow
    });
    if (direct.direct && direct.response?.status === 'answered') {
      trace.setAttribute('routeSource', 'rule');
      trace.setAttribute('mode', 'direct');
      trace.addSpan('direct.answer', { decision: 'direct', reason: direct.reason }, performance.now() - directStarted);
      trace.addSpan('evidence.decision', { decision: 'accepted', evidenceId: direct.response.source.id }, 0);
      // 独立政策直答成功同样切换焦点：清除可沿用的商品，避免下一轮跳回旧款。
      applyPolicyFocusDecision(policyFocusOf(direct.response, PUBLIC_POLICY_CORPUS));
      markVectorSkipped();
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
        markVectorSkipped();
        startRoute('policy');
        routed('policy');
        const response = cachedResponse(looked.payload);
        // 暖命中同样是独立政策成功：焦点改为政策主题，旧商品不再可沿用。
        applyPolicyFocusDecision(policyFocusOf(response, PUBLIC_POLICY_CORPUS));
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
    const supportMessage = supportMessageForEmotion(turnEmotion);
    try {
      return await respondToPolicy(deps, {
        text: policyText,
        cacheQuestion: cacheAllowed ? cacheQuestion : undefined,
        cacheNow,
        now,
        chatContext,
        trace,
        policyReply,
        reply,
        onResult,
        sendModelLimit,
        ...(supportMessage !== undefined ? { supportMessage } : {})
      });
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

  const runOrder = async (
    question: string,
    selectedByModel = false,
    supportMessage?: SupportMessage
  ): Promise<ChatResponse | null> => {
    const started = performance.now();
    const rawResponse = await handleOrderQuestion(question, {
      repository: deps.repository,
      tokenHash,
      now: currentTime,
      orderTool: deps.orderToolClient,
      signal: currentServiceRequestSignal(),
      selectedByModel,
      promptForMixed: deps.policy.mode === 'preset',
      ...(trace.enabled ? { traceId: trace.traceId } : {}),
      onStart: () => trace.startSpan('business.order_query', {})
    });
    if (!rawResponse) return null;
    let response = supportMessage && rawResponse.status === 'order_query' &&
      rawResponse.outcome === 'found'
      ? { ...rawResponse, supportMessage }
      : rawResponse;
    const outcome = response.status === 'order_query' ? response.outcome : response.status;
    trace.addSpan('business.order_query', { outcome }, performance.now() - started);
    trace.setAttribute('intent', 'order_query');
    const flowId = trace.enabled ? readFlowId(deps, tokenHash, currentTime) : undefined;
    const attributes = { outcome, ...(flowId ? { flowId } : {}) };
    startRoute('order_query', attributes);
    routed('order_query', attributes);
    // 查单进入业务分支：本轮不再沿用咨询商品，避免把查单结果误当成商品咨询上下文。
    const publishedAt = now();
    if (!clientGone() && commitChatFocus(deps, chatContext, undefined, publishedAt)) {
      response = attachOrderSelection(response, purchasePage(publishedAt));
      if (response.status === 'order_query' && response.outcome === 'found' && response.purchaseInteractionId) {
        reply.header('cache-control', 'no-store');
      }
    }
    onResult?.(reply.statusCode, response);
    return response;
  };

  if (deps.policy.mode === 'preset' && standaloneQuestion &&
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
    !containsOrderToken(parsed.data.question) &&
    // 语义安全门已给出业务标签时，步骤补答不得吞掉与当前流程不一致的分类结果
    // （例如 safe+handoff 或政策插问），避免写库并回显未授权文本。
    (!preclassified || preclassified.intent === flowState);

  // 统一分流：明确请求零分类；其余自由文本一次模型分流，分类故障提示重试，明确歧义才澄清。
  if (parsed.data.question && parsed.data.action === undefined && !inFlowStepAnswer) {
    // 此处已限定为纯文本、非步骤输入。旧版本号本身不能开启回放；
    // 已有安全门分类结果时直接复用 resolveIntent，避免回放解析器再次调用分类器。
    const resolve: ReplayResolver = !preclassified &&
      parsed.data.policyResponseVersion === 2 && deps.resolveReplay
      ? deps.resolveReplay
      : resolveIntent;
    const decision = await resolve(parsed.data.question, {
      mode: deps.policy.mode,
      directAnswer: deps.policy.directAnswer,
      handoffClassifier: deps.handoffClassifier,
      policyPreclassificationEnabled: deps.policyPreclassificationEnabled,
      emotionAwareEnabled: deps.emotionAwareEnabled === true
    }, trace, {
      flowState,
      hasSession: Boolean(session),
      policyText,
      ...(contextHint ? { contextHint } : {}),
      ...(preclassified ? { preclassified, preclassifiedDurationMs } : {})
    });
    // 模型等待期间另一个请求可能已启动或取消办理，写入前重新读取持久进度。
    flowState = readActiveFlow();
    if (decision.source === 'model' && decision.emotion !== undefined) {
      turnEmotion = decision.emotion;
    }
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
    if (isConversationIntent(decision.intent)) {
      return respondConversation(
        conversationResponseForIntent(decision.intent),
        decision.source === 'model' ? 'model' : 'rule'
      );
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
        let stateLabel = '已结束';
        if (ticket.state === 'waiting') stateLabel = '待接单';
        else if (ticket.state === 'in_progress') stateLabel = '处理中';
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
      if (!deferOrderToExchange) {
        return await runOrder(
          parsed.data.question,
          true,
          supportMessageForEmotion(turnEmotion)
        );
      }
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
      const focus = productFocusOf(answer, catalog);
      const publishedAt = now();
      const response = !clientGone() && commitChatFocus(deps, chatContext, focus, publishedAt)
        ? attachPurchaseLookup(answer.response, focus, purchasePage(publishedAt))
        : answer.response;
      if (response.status === 'answered' && response.purchaseAction) reply.header('cache-control', 'no-store');
      const attributes = {
        capability: 'product_qa',
        status: answer.response.status,
        memoryDecision
      };
      trace.addSpan('chat.route', attributes, performance.now() - started);
      trace.setAttribute('capability', 'product_qa');
      routed('product_qa', attributes);
      onResult?.(reply.statusCode, response);
      return response;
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
          {
            ...deps.policy,
            trace,
            policyReply,
            ...(chatContext.snapshot?.focus ? { focus: chatContext.snapshot.focus } : {})
          },
          { ...(chatContext.snapshot?.focus ? { focus: chatContext.snapshot.focus } : {}) }
        );
        // 句柄不可用时以「重置」为准：本轮的无记忆结果是失效造成的，不是沿用判断。
        const memoryDecision = chatContext.reset ? 'reset' : answer.decision;
        trace.setAttribute('memoryDecision', memoryDecision);
        // 只有 answered 且带出唯一 SKU 才写联合焦点，判断归位到 focus 模块；入口只管提交时机。
        // 已发布的联合澄清/证据不足只失效维度，保留仍有效的商品绑定；取消与未发布不提交。
        let { response } = answer;
        if (!clientGone()) {
          const focus = jointFocusOf(answer, catalog);
          if (focus) {
            const publishedAt = now();
            if (commitChatFocus(deps, chatContext, focus, publishedAt)) {
              response = attachPurchaseLookup(response, focus, purchasePage(publishedAt));
            }
          } else if (answer.response.status === 'insufficient_evidence') {
            invalidateAspectChatFocus(deps, chatContext, now());
          } else {
            commitChatFocus(deps, chatContext, undefined, now());
          }
        }
        const attributes = {
          capability: 'product_policy_qa',
          status: answer.response.status,
          memoryDecision
        };
        if (response.status === 'answered' && response.purchaseAction) reply.header('cache-control', 'no-store');
        trace.addSpan('chat.route', attributes, performance.now() - started);
        trace.setAttribute('capability', 'product_policy_qa');
        routed('product_policy_qa', attributes);
        onResult?.(reply.statusCode, response);
        return response;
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
    if (decision.replay) {
      trace.setAttribute('intent', 'policy');
      trace.setAttribute('capability', 'multi_policy');
      startRoute('policy', { outcome: 'multi_policy' });
      try {
        const response = await decision.replay({ ...deps.policy, trace, policyReply });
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
    offerReverseSwitch = (originalFlow === 'exchange' && decision.intent === 'return_request') ||
      (originalFlow === 'return_request' && decision.intent === 'exchange');
    if (offerReverseSwitch && page) {
      // 型号或单号只说明目标需要进一步选择，不能依赖单标签猜测是哪一行。
      const question = parsed.data.question;
      needsSwitchSelection = containsOrderToken(question) ||
        resolveProductModel(question, deps.productCatalog ?? productCatalog()).status !== 'unresolved';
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

  if (offerReverseSwitch && switching && page) {
    return respondSwitch(() => {
      if (clientGone()) return SWITCH_UNAVAILABLE;
      return switching.propose(page, switchBefore, { needsSelection: needsSwitchSelection });
    });
  }
  if (forcedFlow === 'return_request') {
    const response = runReturn({ command: 'start' }, flowState);
    if (response) return response;
  }

  // 分类选中的办理入口用规范启动语句进入既有流程；参数、归属、确认仍由流程处理。
  let flowQuestion: string | undefined;
  if (forcedFlow === 'exchange') flowQuestion = '我要换货';
  else if (forcedFlow === 'address') flowQuestion = '我要改收货地址';
  else flowQuestion = deferOrderToExchange ? '查订单' : parsed.data.question;

  if (flowState === 'return_request' && flowQuestion) {
    if (hasExplicitStart(flowQuestion, 'exchange') || hasExplicitStart(flowQuestion, 'address')) {
      const response = {
        status: 'return_flow' as const,
outcome: 'notice' as const,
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

  // 带未认领 action 的请求可能落到通用问答；进入只读查单与生成前补做安全门，
  // 避免借 question+action 组合绕过同一次分类的独立安全判断。
  if (deps.semanticSafetyEnabled && !preclassified) {
    const gated = await runSemanticSafetyGate(parsed.data.question);
    if (gated) return reply.code(gated.statusCode).send(gated.body);
  }
  const lateConversation = handlePreclassifiedConversation();
  if (lateConversation) return lateConversation;

  // 审核查单指令与补单号共用本地提取和只读工具，不请求模型。
  const orderResult = await runOrder(
    parsed.data.question,
    false,
    supportMessageForEmotion(turnEmotion)
  );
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
