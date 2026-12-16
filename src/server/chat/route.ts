import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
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
  isStepAnswer as isExchangeStepAnswer
} from '../exchange/flow.js';
import { containsOrderToken, handleOrderQuestion, isExplicitOrderRequest } from '../orders/query.js';
import { ChatUpstreamError, answerChatQuestion, decideDirectAnswer } from './answer-question.js';
import {
  cachedResponse,
  isCacheEligible,
  isStandalonePublicQuestion,
  readCachedAnswer,
  writeCachedAnswer
} from './answer-cache.js';
import { FAQ_CORPUS, FAQ_CORPUS_VERSION, type FaqEntry } from '../faq/corpus.js';
import { isAuditedPolicyRoute } from '../faq/policy-route-audit.js';
import { registerChatStreamRoute } from './stream-route.js';
import { classifyInputGuardrail } from './input-guardrail.js';
import {
  CLASSIFY_RETRY_MESSAGE,
  classifyHandoffByRule,
  classifyIntentByRule,
  clarifyMessageFor,
  hasExplicitStart,
  hasMultipleBusinessIntents,
  hasSelectedAddressInstruction,
  isAuditedExchangeInstruction,
  MULTI_INTENT_CLARIFY_MESSAGE,
  type FlowState,
  type HandoffClassifier,
  type IntentContextHint,
  type IntentName
} from './handoff.js';
import type { HandoffStore } from './handoff-store.js';
import { currentHandoff, handoffPausedResponse, isHandoffBlocked } from './handoff-pause.js';
import type { EmbeddingClient } from '../faq/vector.js';
import type { RerankClient } from '../faq/hybrid.js';
import type { RouteObserver } from './retrieval-route.js';
import { answerProductQuestion } from '../products/answer.js';
import { answerProductPolicyQuestion } from '../products/joint-answer.js';
import { productCatalog } from '../products/corpus.js';
import type { ChatContextStore, ChatFocus } from './context-store.js';
import { resolveRequestContext, type ResolvedChatContext } from './request-context.js';
import type { ShadowIntentOptions } from '../policy-intent/shadow.js';
import { verifyModelPolicyPlan, type VerifiedMultiPlan } from '../policy-intent/multi-plan.js';
import { runMultiPolicy, type MultiPolicyRuntime } from './multi-policy.js';
import type { PolicyReplyOutput } from './policy-reply-stream.js';
import { redactPolicyText } from '../guardrails/redact.js';
import {
  NOOP_REQUEST_TRACE,
  TRACE_HEADER,
  type RequestTrace,
  type SupportTracer
} from '../tracing/index.js';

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
}

export function registerChatRoute(app: FastifyInstance, deps: ChatRouteDeps): void {
  app.post('/api/chat', async (request, reply) => {
    // 请求级 Trace：启用时生成诊断 ID 并写入响应头；关闭时是零开销替身。
    const trace = deps.tracer?.start({ route: 'chat' }) ?? NOOP_REQUEST_TRACE;
    if (trace.enabled) {
      reply.header(TRACE_HEADER, trace.traceId);
    }
    let failed = false;
    try {
      return await handleChatRequest(request, reply, deps, trace);
    } catch (error) {
      // 未处理异常由 Fastify 转成 500，此时 reply.statusCode 还是默认 200；
      // 先标记失败，结束轨迹时写真实结果。
      failed = true;
      trace.setAttribute('httpStatus', 500);
      throw error;
    } finally {
      if (!failed) {
        // 正常返回以框架最终状态码为准（200/429/403/400/502 等）。
        trace.setAttribute('httpStatus', reply.statusCode);
      }
      trace.end();
    }
  });

  // SSE 入口复用同一业务处理与 deps，默认 JSON 入口不受影响。
  registerChatStreamRoute(app, deps);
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

/**
 * 分类提示：只带已核实的咨询类型与公开型号/政策主题。
 *
 * 型号从当前目录回读，不在会话里维护第二份映射；目录不可用时只带咨询类型。
 * 历史问句、候选列表、页句柄与上一轮答复都不进入提示。
 */
function buildIntentContextHint(
  focus: ChatFocus | undefined,
  deps: ChatRouteDeps
): IntentContextHint | undefined {
  if (!focus) return undefined;
  if (focus.kind === 'policy') {
    return focus.policyTopic ? { kind: 'policy', policyTopic: focus.policyTopic } : undefined;
  }
  if (!focus.productId) return undefined;
  const catalog = deps.productCatalog ?? productCatalog();
  // 目录换版后旧焦点不能复用（解析器同样按指纹拒绝），提示也不能指向新目录的型号。
  if (focus.catalogFingerprint !== catalog.fingerprint) return undefined;
  const model = catalog.product(focus.productId)?.model;
  return { kind: focus.kind, ...(model ? { model } : {}) };
}

/**
 * 焦点提交：只在业务结果边界写入，并且必须带回读取时捕获的代次。
 *
 * 代次不符（同一页有更新的请求）、记录已过期或绑定变化时提交失败，
 * 迟到结果因此无法覆盖更新的焦点，也无法重建已清除的记录。
 */
function commitChatFocus(
  deps: ChatRouteDeps,
  context: ResolvedChatContext,
  focus: ChatFocus | undefined,
  now: number
): void {
  const snapshot = context.snapshot;
  if (!snapshot || !deps.chatContext) return;
  try {
    deps.chatContext.commit(snapshot, { ...(focus ? { focus } : {}), now });
  } catch {
    // 记忆不可用不阻断业务响应：本轮照常返回结果，下一轮自然按无记忆处理。
  }
}

/**
 * 进入查单、办理或人工交接时退出当前页的咨询焦点。
 *
 * 业务状态与提交权限只依据服务端会话与流程记录；咨询记忆不随办理延续。
 * 人工接管还要作废该访客其它页面的焦点，由调用方在建单成功后另行触发。
 */
function exitChatFocus(
  deps: ChatRouteDeps,
  context: ResolvedChatContext,
  now: number
): void {
  commitChatFocus(deps, context, undefined, now);
}

/** 人工建单后让该访客所有页面上已确认的商品或政策焦点失效。 */
function invalidateVisitorFocus(deps: ChatRouteDeps, visitorId: string): void {
  if (!deps.chatContext) return;
  try {
    deps.chatContext.invalidateVisitor(visitorId);
  } catch {
    // 记忆清理失败不影响业务交接：旧焦点最迟在 30 分钟内自然过期。
  }
}

/**
 * 独立政策答复的可沿用焦点。
 *
 * 成功答复一律换成政策焦点并清除 SKU；只有全部政策出处都能映射到唯一公开主题时
 * 才带 `policyTopic` 与语料版本，多主题或无法映射时不任选其一。
 * 证据不足与失败不提交，避免把没有结论的轮次当成一次有效咨询。
 */
function policyFocusOf(
  response: ChatResponse,
  corpus: readonly FaqEntry[]
): { commit: boolean; focus?: ChatFocus } {
  if (response.status !== 'answered') return { commit: false };
  const topics = new Set<string>();
  let mappable = true;
  for (const source of response.sources ?? [response.source]) {
    // 商品出处不属于政策主题；联合问答的焦点由商品与政策两侧共同决定。
    if (source.kind === 'product') continue;
    const entry = corpus.find((candidate) => candidate.id === source.id);
    if (!entry) {
      mappable = false;
      continue;
    }
    topics.add(entry.topic);
  }
  const topic = mappable && topics.size === 1 ? [...topics][0] : undefined;
  return {
    commit: true,
    focus: {
      kind: 'policy',
      ...(topic ? { policyTopic: topic, corpusVersion: FAQ_CORPUS_VERSION } : {})
    }
  };
}

interface IntentResolution {
  intent: IntentName | 'continue';
  source: 'none' | 'rule' | 'model';
  reason: string;
  /** 分类选中的办理入口：流程本身仍负责参数、归属和确认。 */
  forcedFlow?: BusinessFlow;
  /** 多意图澄清等特殊文案；缺省由流程状态决定。 */
  message?: string;
  /** 分类服务超时或不可用时只提示重试，不臆造澄清结论。 */
  error?: boolean;
  /** 已核验的双诉求计划；只有它存在时才进入多诉求编排。 */
  multiPlan?: VerifiedMultiPlan;
}

/** 旧替身的三分类结果映射到统一意图；未知值按不确定处理。 */
function normalizeIntent(value: unknown): IntentName | undefined {
  if (
    value === 'policy' ||
    value === 'exchange' ||
    value === 'address' ||
    value === 'return_request' ||
    value === 'handoff' ||
    value === 'order_query' ||
    value === 'product_qa' ||
    value === 'product_policy_qa' ||
    value === 'clarify'
  ) {
    return value;
  }
  if (value === 'continue_route') {
    return 'policy';
  }
  return undefined;
}

/**
 * 统一单轮路由：规则给出明确诉求时零分类，未判定时最多一次模型分流。
 * 明确转人工优先于同句办理请求；分类与生成分开写轨迹，互不冒用。
 */
async function resolveIntent(
  question: string,
  deps: ChatRouteDeps,
  trace: RequestTrace,
  context: {
    flowState: FlowState;
    hasSession: boolean;
    replayPlan: boolean;
    policyText: string;
    /** 已核实的咨询类型与公开标识；只作提示，不替顾客确认型号。 */
    contextHint?: IntentContextHint;
  }
): Promise<IntentResolution> {
  const rule = classifyIntentByRule(question, {
    directAnswerEnabled: Boolean(!deps.policyPreclassificationEnabled && deps.directAnswer?.enabled)
  });
  if (rule.outcome === 'matched' && rule.intent === 'handoff') {
    const started = performance.now();
    trace.startSpan('chat.intent_route', {});
    trace.addSpan(
      'chat.intent_route',
      { decision: 'handoff', intent: 'handoff', routeSource: 'rule', reason: rule.reason },
      performance.now() - started
    );
    return { intent: 'handoff', source: 'rule', reason: rule.reason };
  }
  if (rule.outcome === 'matched') {
    return {
      intent: 'continue',
      source: 'rule',
      reason: rule.reason,
      ...(rule.flow ? { forcedFlow: rule.flow } : {})
    };
  }

  const multiIntent = hasMultipleBusinessIntents(question);
  // 本地预置模式没有分类器：政策问法沿用既有问答，其余只澄清，不伪造模型结论。
  if (deps.mode !== 'deepseek' || !deps.handoffClassifier) {
    if (rule.fallbackIntent === 'policy') {
      return {
        intent: 'continue',
        source: 'rule',
        reason: 'policy_fallback'
      };
    }
    return { intent: 'clarify', source: 'none', reason: 'intent_unavailable' };
  }

  const started = performance.now();
  trace.startSpan('chat.intent_route', {});
  let intent: IntentName = 'clarify';
  let reason = 'intent_unavailable';
  let failed = false;
  let rawPlan: unknown;
  let rawConfidence: unknown;
  if (deps.mode === 'deepseek' && deps.handoffClassifier) {
    try {
      const classification = await deps.handoffClassifier.classify({
        question: context.policyText,
        flowState: context.flowState,
        hasSession: context.hasSession,
        // 提示走独立字段：分类器输入不掺入历史消息、候选或上一轮答复。
        ...(context.contextHint ? { contextHint: context.contextHint } : {}),
        ...(context.replayPlan ? { policyPlanning: true } : {})
      });
      const result = normalizeIntent(typeof classification === 'object' && classification
        ? classification.intent : classification);
      if (result) {
        intent = result;
        reason = 'intent_model';
        if (context.replayPlan && result === 'policy' && typeof classification === 'object' && classification) {
          rawPlan = classification.policyPlan;
          rawConfidence = classification.splitConfidence;
        }
      } else {
        failed = true;
      }
    } catch {
      // 服务超时/异常与普通不确定分开：前者提示重试，后者才问主诉。
      failed = true;
    }
  }
  trace.addSpan(
    'chat.intent_route',
    {
      decision: failed ? 'error' : intent,
      intent,
      routeSource: reason === 'intent_model' ? 'model' : 'none',
      reason
    },
    performance.now() - started
  );
  let multiPlan: IntentResolution['multiPlan'];
  if (intent === 'policy' && context.replayPlan) {
    const planStarted = performance.now();
    trace.startSpan('chat.policy_plan', {});
    const verified = verifyModelPolicyPlan(context.policyText, rawPlan, rawConfidence);
    multiPlan = verified.plan;
    trace.addSpan(
      'chat.policy_plan',
      verified.diagnostic,
      performance.now() - planStarted
    );
  }

  return {
    intent,
    source: reason === 'intent_model' ? 'model' : 'none',
    reason,
    ...(multiIntent ? { message: MULTI_INTENT_CLARIFY_MESSAGE } : {}),
    ...(failed ? { error: true } : {}),
    ...(intent === 'exchange' || intent === 'address' || intent === 'return_request' ? { forcedFlow: intent } : {}),
    ...(multiPlan ? { multiPlan } : {})
  };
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
    ? buildIntentContextHint(chatContext.snapshot?.focus, deps)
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

  // 当前流程的步骤补答不是新的单轮意图：只有流程自身能明确解析的答案才走这条入口。
  // 「质量问题可以换货吗？」虽然含步骤词，但属于政策插问，必须交给一次分类。
  const inFlowStepAnswer =
    !!parsed.data.question &&
    (flowState === 'exchange'
      ? isExchangeStepAnswer(parsed.data.question)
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
      // 提交边界：只有 answered 且唯一 SKU 才写入焦点（指纹取自同一目录实例，
      // 换版后旧指纹自然失效）；歧义、未收录、资料不可用与澄清都清除可沿用的旧焦点，
      // 避免下一轮又跳回上一轮的旧款。
      const answerFocus: ChatFocus | undefined =
        answer.response.status === 'answered' && answer.productId
          ? {
              kind: 'product',
              productId: answer.productId,
              catalogFingerprint: catalog.fingerprint
            }
          : undefined;
      // 客户端已断开（SSE 取消）时不提交本轮焦点，避免迟到结果改变下一轮。
      if (!clientGone()) commitChatFocus(deps, chatContext, answerFocus, now());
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
        // 提交边界：只有 answered 且带出唯一 SKU 才写联合焦点；政策主题只在唯一时附带。
        // 歧义、未收录、资料不可用与澄清都清除可沿用的旧对象，避免下一轮跳回旧款。
        const answerFocus: ChatFocus | undefined =
          answer.response.status === 'answered' && answer.productId
            ? {
                kind: 'joint',
                productId: answer.productId,
                catalogFingerprint: catalog.fingerprint,
                ...(answer.policyTopic
                  ? { policyTopic: answer.policyTopic, corpusVersion: FAQ_CORPUS_VERSION }
                  : {})
              }
            : undefined;
        if (!clientGone()) commitChatFocus(deps, chatContext, answerFocus, now());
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
    { question: flowQuestion, action: parsed.data.action },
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
