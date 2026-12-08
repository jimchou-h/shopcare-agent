import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  chatRequestSchema,
  GUARDRAIL_BLOCKED_MESSAGE,
  type ChatBlockedResponse,
  type ChatErrorResponse
} from '../../shared/chat.js';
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
import { isTrustedSameOrigin } from '../http/same-origin.js';
import type { OrderToolClient } from '../orders-mcp/client.js';
import {
  blockExchangeStart,
  handleAddressFlow,
  isStepAnswer as isAddressStepAnswer
} from '../address/flow.js';
import type { AddressStore } from '../address/store.js';
import {
  handleExchangeFlow,
  isStepAnswer as isExchangeStepAnswer
} from '../exchange/flow.js';
import { handleOrderQuestion, isExplicitOrderRequest } from '../orders/query.js';
import { ChatUpstreamError, answerChatQuestion } from './answer-question.js';
import {
  cachedResponse,
  isCacheEligible,
  readCachedAnswer,
  writeCachedAnswer
} from './answer-cache.js';
import type { FaqEntry } from '../faq/corpus.js';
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
  HANDOFF_MESSAGE,
  isAuditedExchangeInstruction,
  MULTI_INTENT_CLARIFY_MESSAGE,
  type FlowState,
  type HandoffClassifier,
  type IntentName
} from './handoff.js';
import type { EmbeddingClient } from '../faq/vector.js';
import type { RerankClient } from '../faq/hybrid.js';
import type { RouteObserver } from './retrieval-route.js';
import type { ShadowIntentOptions } from '../policy-intent/shadow.js';
import {
  verifyPolicyPlan,
  type PlanRejectionReason
} from '../policy-intent/multi-plan.js';
import { runMultiPolicy, type MultiPolicyRuntime } from './multi-policy.js';
import { redactPolicyText } from '../guardrails/redact.js';
import {
  NOOP_REQUEST_TRACE,
  TRACE_HEADER,
  type RequestTrace,
  type SupportTracer
} from '../tracing/index.js';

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
  /** 已审核问法直答开关；缺省关闭，HTTP 与 SSE 共用同一份配置。 */
  directAnswer?: DirectAnswerConfig;
  /** 答案缓存运行时；缺省关闭，开启后 HTTP 与 SSE 共用同一份存储。 */
  answerCache?: AnswerCacheRuntime;
  /** 双诉求运行时；缺省关闭，只有显式协商 v2 的文本请求才可能进入。 */
  multiPolicy?: MultiPolicyRuntime;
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
  repository: DemoRepository;
  rateLimiter: RateLimiter;
  /** 只读订单工具客户端；查单经 MCP 协议调用。 */
  orderToolClient: OrderToolClient;
  /** 改地址持久化；未提供时不启用改地址流程。 */
  addressStore?: AddressStore;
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

interface IntentResolution {
  intent: IntentName | 'continue';
  source: 'none' | 'rule' | 'model';
  reason: string;
  /** 分类选中的办理入口：流程本身仍负责参数、归属和确认。 */
  forcedFlow?: 'exchange' | 'address';
  /** 多意图澄清等特殊文案；缺省由流程状态决定。 */
  message?: string;
  /** 分类服务超时或不可用时只提示重试，不臆造澄清结论。 */
  error?: boolean;
  /** 已核验的双诉求计划；只有它存在时才进入多诉求编排。 */
  multiPlan?: {
    items: [import('../policy-intent/multi-plan.js').PlannedItem, import('../policy-intent/multi-plan.js').PlannedItem];
    sharedConditions: import('../policy-intent/multi-plan.js').GroundedCondition[];
  };
  /** 计划不可用的稳定原因，由路由给出既有澄清文案。 */
  multiRejectReason?: PlanRejectionReason | 'planner_unavailable';
}

/** 分类器与计划共用一次调用；这里只拆开外层信封，计划本体仍由服务端核验。 */
/**
 * 问号或逗号分隔的办理指令：整句审核规则看不到它们，但政策拆分不能吞掉办理请求。
 * 只匹配明确的命令形式，政策问法里提到「换货期限」不会被误伤。
 */
const BUSINESS_COMMAND_PATTERN =
  /(?:我要|我想|帮我|请帮我|申请|办理|开始)(?:换货|改收货地址|修改收货地址|改地址|查订单|查询订单)|(?:查询订单号|订单号\s*[A-Za-z0-9])/u;

const combinedResultSchema = z
  .object({
    intent: z.enum(['policy', 'exchange', 'address', 'handoff', 'clarify']),
    policyPlan: z.unknown().optional()
  })
  .strict();

/** 旧替身的三分类结果映射到统一意图；未知值按不确定处理。 */
function normalizeIntent(value: unknown): IntentName | undefined {
  if (
    value === 'policy' ||
    value === 'exchange' ||
    value === 'address' ||
    value === 'handoff' ||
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
  context: { flowState: FlowState; hasSession: boolean; wantsMulti: boolean; policyText: string }
): Promise<IntentResolution> {
  const rule = classifyIntentByRule(question, {
    directAnswerEnabled: Boolean(deps.directAnswer?.enabled)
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

  // 显式协商 v2 且服务端启用时，意图与政策拆分共用一次模型调用。
  // 计划里的位置范围以脱敏文本为唯一坐标；任何结构或范围问题在这里收敛为澄清。
  if (context.wantsMulti) {
    const started = performance.now();
    trace.startSpan('chat.policy_plan', {});
    // 政策拆分不能替业务入口认领指令：查单、换货、改地址仍走既有路由或请顾客分开说明。
    if (
      isAuditedExchangeInstruction(question) ||
      isExplicitOrderRequest(question) ||
      hasMultipleBusinessIntents(question) ||
      BUSINESS_COMMAND_PATTERN.test(question)
    ) {
      trace.addSpan(
        'chat.policy_plan',
        { planKind: 'rejected', planReason: 'ambiguous_split' },
        performance.now() - started
      );
      return {
        intent: 'policy',
        source: 'none',
        reason: 'business_intent_in_policy_request',
        multiRejectReason: 'ambiguous_split'
      };
    }
    if (!deps.handoffClassifier?.classifyAndPlan) {
      trace.addSpan(
        'chat.policy_plan',
        { planKind: 'error', planReason: 'planner_unavailable' },
        performance.now() - started,
        undefined,
        'failed'
      );
      return {
        intent: 'policy',
        source: 'none',
        reason: 'planner_unavailable',
        multiRejectReason: 'planner_unavailable'
      };
    }
    try {
      const raw = await deps.handoffClassifier.classifyAndPlan({
        question: context.policyText,
        flowState: context.flowState,
        hasSession: context.hasSession
      });
      const envelope = combinedResultSchema.safeParse(raw);
      if (!envelope.success) {
        throw new Error('invalid planner envelope');
      }
      const intent = normalizeIntent(envelope.data.intent);
      if (!intent) {
        throw new Error('invalid planner intent');
      }
      // 模型先判意图：转人工与办理不能被一个合法计划劫持成政策答复。
      if (intent !== 'policy') {
        trace.addSpan(
          'chat.policy_plan',
          { planKind: 'skipped' },
          performance.now() - started
        );
        return {
          intent,
          source: 'model',
          reason: 'intent_model',
          ...(intent === 'exchange' || intent === 'address' ? { forcedFlow: intent } : {})
        };
      }
      const verified = verifyPolicyPlan(envelope.data.policyPlan, context.policyText);
      trace.addSpan(
        'chat.policy_plan',
        {
          planKind: verified.kind,
          ...(verified.kind === 'multiple'
            ? { itemCount: 2, sharedConditionCount: verified.sharedConditions.length }
            : {}),
          ...(verified.kind === 'single' ? { itemCount: 1 } : {}),
          ...(verified.kind === 'rejected' ? { planReason: verified.reason } : {})
        },
        performance.now() - started
      );
      if (verified.kind === 'multiple') {
        return {
          intent: 'policy',
          source: 'model',
          reason: 'intent_model',
          multiPlan: { items: verified.items, sharedConditions: verified.sharedConditions }
        };
      }
      if (verified.kind === 'single') {
        return { intent: 'policy', source: 'model', reason: 'intent_model' };
      }
      return {
        intent: 'policy',
        source: 'model',
        reason: 'intent_model',
        multiRejectReason: verified.reason
      };
    } catch {
      trace.addSpan(
        'chat.policy_plan',
        { planKind: 'error', planReason: 'planner_unavailable' },
        performance.now() - started,
        undefined,
        'failed'
      );
      return {
        intent: 'policy',
        source: 'model',
        reason: 'intent_model',
        multiRejectReason: 'planner_unavailable'
      };
    }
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
  if (deps.mode === 'deepseek' && deps.handoffClassifier) {
    try {
      const result = normalizeIntent(
        await deps.handoffClassifier.classify({
          question,
          flowState: context.flowState,
          hasSession: context.hasSession
        })
      );
      if (result) {
        intent = result;
        reason = 'intent_model';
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
  return {
    intent,
    source: reason === 'intent_model' ? 'model' : 'none',
    reason,
    ...(multiIntent ? { message: MULTI_INTENT_CLARIFY_MESSAGE } : {}),
    ...(failed ? { error: true } : {}),
    ...(intent === 'exchange' || intent === 'address' ? { forcedFlow: intent } : {})
  };
}

export async function handleChatRequest(
  request: FastifyRequest,
  reply: FastifyReply,
  deps: ChatRouteDeps,
  trace: RequestTrace,
  onResult?: (status: number, body: unknown) => void
): Promise<unknown> {
  // 时间源：测试注入固定时钟可复现会话过期和资格边界，生产用真实时间。
  const now = deps.now ?? Date.now;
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

  // 输入护栏：文本在读取或推进业务流程前校验。命中即返回稳定拦截结果，
  // 不读订单、不推进换货、不调用模型；结构化按钮动作不带 question，不受文本规则影响。
  if (parsed.data.question) {
    // 注入识别：classifyInputGuardrail 返回注入/跑题原因，null 表示放行；
    // 话题不明确时不拦，交给澄清路径，避免误伤正常售后问法。
    const guardrailStarted = performance.now();
    trace.startSpan('chat.guardrail', {});
    const reason = classifyInputGuardrail(parsed.data.question);
    trace.addSpan(
      'chat.guardrail',
      { decision: reason ? 'blocked' : 'allow', ...(reason ? { guardrailReason: reason } : {}) },
      performance.now() - guardrailStarted
    );
    if (reason) {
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
  const flowState: FlowState =
    session && deps.repository.findFlow(session.visitorId)
      ? 'exchange'
      : session && deps.addressStore?.findFlow(session.visitorId)
        ? 'address'
        : 'none';
  let forcedFlow: 'exchange' | 'address' | undefined;
  let routedSource: 'rule' | 'model' | undefined;
  let forcedPolicy = false;
  // v2 是浏览器对响应结构的显式协商；服务端开关与真实模式同时满足才生效。
  // 结构化动作不参与拆分，避免把政策计划带进写入流程。
  const wantsMulti = Boolean(
    deps.multiPolicy?.enabled &&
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
  const cacheNow = new Date(now());
  const cacheAllowed =
    !!cacheRuntime &&
    !!cacheQuestion &&
    parsed.data.action === undefined &&
    isCacheEligible(cacheQuestion, {
      flowState,
      pendingOrderQuery: Boolean(session?.pendingOrderQuery),
      directAnswerEnabled: Boolean(deps.directAnswer?.enabled),
      now: cacheNow,
      corpus: cacheRuntime?.corpus ?? []
    });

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
      const answer = await answerChatQuestion(parsed.data.question!, { ...deps, trace });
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
      onResult?.(reply.statusCode, answer);
      return answer;
    } catch (error) {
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

  // 当前流程的步骤补答不是新的单轮意图：只有流程自身能明确解析的答案才走这条入口。
  // 「质量问题可以换货吗？」虽然含步骤词，但属于政策插问，必须交给一次分类。
  const inFlowStepAnswer =
    flowState !== 'none' &&
    !!parsed.data.question &&
    (flowState === 'exchange'
      ? isExchangeStepAnswer(parsed.data.question)
      : isAddressStepAnswer(parsed.data.question)) &&
    classifyHandoffByRule(parsed.data.question) === 'no_signal' &&
    !isAuditedExchangeInstruction(parsed.data.question) &&
    !hasSelectedAddressInstruction(parsed.data.question) &&
    !isExplicitOrderRequest(parsed.data.question);

  // 统一分流：明确请求零分类；其余自由文本一次模型分流，分类失败只澄清。
  if (parsed.data.question && parsed.data.action === undefined && !inFlowStepAnswer) {
    const decision = await resolveIntent(parsed.data.question, deps, trace, {
      flowState,
      hasSession: Boolean(session),
      wantsMulti,
      policyText
    });
    if (decision.source !== 'none') {
      trace.setAttribute('routeSource', decision.source);
    }
    routedSource = decision.source === 'none' ? undefined : decision.source;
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
      const response = { status: 'handoff' as const, message: HANDOFF_MESSAGE };
      onResult?.(reply.statusCode, response);
      return response;
    }
    if (decision.intent === 'clarify') {
      trace.setAttribute('intent', 'clarify');
      startRoute('handoff', { outcome: 'clarify' });
      routed('handoff', { outcome: 'clarify' });
      const response = {
        status: 'insufficient_evidence' as const,
        message: decision.message ?? clarifyMessageFor(flowState)
      };
      onResult?.(reply.statusCode, response);
      return response;
    }
    if (decision.multiRejectReason) {
      trace.setAttribute('intent', 'policy');
      trace.setAttribute('capability', 'multi_policy');
      startRoute('policy', { outcome: 'plan_rejected' });
      routed('policy', { outcome: 'plan_rejected' });
      const response = {
        status: 'insufficient_evidence' as const,
        message: '目前只能分别处理明确的问题，请分开说明你的政策或办理诉求。'
      };
      onResult?.(reply.statusCode, response);
      return response;
    }
    if (decision.multiPlan) {
      trace.setAttribute('intent', 'policy');
      trace.setAttribute('capability', 'multi_policy');
      startRoute('policy', { outcome: 'multi_policy' });
      try {
        const response = await runMultiPolicy(
          { ...decision.multiPlan, question: policyText },
          { ...deps, trace },
          trace,
          deps.multiPolicy ?? { enabled: true }
        );
        onResult?.(reply.statusCode, response);
        return response;
      } finally {
        routed('policy', { outcome: 'multi_policy' });
      }
    }
    if (decision.intent === 'policy') {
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

  // 分类选中的办理入口用规范启动语句进入既有流程；参数、归属、确认仍由流程处理。
  const flowQuestion =
    forcedFlow === 'exchange'
      ? '我要换货'
      : forcedFlow === 'address'
        ? '我要改收货地址'
        : parsed.data.question;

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
  const exchangeResult = handleExchangeFlow(
    { question: flowQuestion, action: parsed.data.action },
    {
      repository: deps.repository,
      tokenHash,
      now: currentTime
    }
  );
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
    onResult?.(reply.statusCode, exchangeResult);
    return exchangeResult;
  }

  // 改地址：与换货并列的第二条流程，共用运行器；全程不调用模型。
  // 只有配置了地址存储且本轮有会话或地址命令时才可能认领，否则继续分发。
  if (deps.addressStore) {
    const addressResult = handleAddressFlow(
      { question: flowQuestion, action: parsed.data.action },
      {
        store: deps.addressStore,
        visitorId: session?.visitorId,
        tokenHash,
        now: currentTime
      }
    );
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

  // 查单：先于 FAQ 和模型分发；handleOrderQuestion 识别查单问法并经 MCP 工具查单，
  // 命中后直接返回，不再发起任何外部生成请求。
  const orderStarted = performance.now();
  const orderResult = await handleOrderQuestion(parsed.data.question, {
    repository: deps.repository,
    tokenHash,
    now: currentTime,
    orderTool: deps.orderToolClient,
    ...(trace.enabled ? { traceId: trace.traceId } : {}),
    onStart: () => trace.startSpan('business.order_query', {})
  });
  if (orderResult) {
    const outcome =
      orderResult.status === 'order_query' ? orderResult.outcome : orderResult.status;
    trace.addSpan(
      'business.order_query',
      { outcome },
      performance.now() - orderStarted
    );
    // 查单与正在进行的办理属于同一条服务路径：带上当前有效关联标识，
    // 让「查单 → 换货 → 确认」可以用一个 ID 串起来。
    const flowId = trace.enabled ? readFlowId(deps, tokenHash, currentTime) : undefined;
    startRoute('order_query', { outcome, ...(flowId ? { flowId } : {}) });
    routed('order_query', { outcome, ...(flowId ? { flowId } : {}) });
    onResult?.(reply.statusCode, orderResult);
    return orderResult;
  }

  // 话题切换：查单和换货都没接手，说明是新话题；setPending 清掉「等待补单号」状态，
  // 避免下一轮单独输入单号被误当成补问消费。
  if (tokenHash) {
    deps.repository.setPending(tokenHash, false, currentTime);
  }

  // 问答：answerChatQuestion 编排政策回答——预置检索 / 模型生成 / 证据校验 / 降级澄清，
  // 并在构造模型请求与展示正文时做个人信息脱敏。
  return await runPolicy();
}
