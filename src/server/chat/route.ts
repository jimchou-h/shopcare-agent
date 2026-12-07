import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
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
import { blockExchangeStart, handleAddressFlow } from '../address/flow.js';
import type { AddressStore } from '../address/store.js';
import { handleExchangeFlow } from '../exchange/flow.js';
import { handleOrderQuestion } from '../orders/query.js';
import { ChatUpstreamError, answerChatQuestion } from './answer-question.js';
import { registerChatStreamRoute } from './stream-route.js';
import { classifyInputGuardrail } from './input-guardrail.js';
import type { EmbeddingClient } from '../faq/vector.js';
import type { RerankClient } from '../faq/hybrid.js';
import type { RouteObserver } from './retrieval-route.js';
import type { ShadowIntentOptions } from '../policy-intent/shadow.js';
import {
  NOOP_REQUEST_TRACE,
  TRACE_HEADER,
  type RequestTrace,
  type SupportTracer
} from '../tracing/index.js';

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
  /** 精排直答门槛；缺省关闭，HTTP 与 SSE 共用同一份配置。 */
  directAnswer?: DirectAnswerConfig;
  observeRoute?: RouteObserver;
  /** 受控评测开关；默认关闭，普通请求不调用影子模型。 */
  shadowIntent?: ShadowIntentOptions;
  /** 受控评测的候选筛选版本；只影响入模名单，不影响影子与 HTTP 隔离。 */
  candidateSelectionProfile?: 'current' | 'frozen';
  /** 请求级追踪；缺省关闭，不影响响应契约。 */
  tracer?: SupportTracer;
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

  // 跨流程互斥：改地址办理中发起换货时先给出提示，避免同一访客双流程并存。
  if (deps.addressStore) {
    const activeSession = tokenHash
      ? deps.repository.findSession(tokenHash, currentTime)
      : null;
    const crossFlowBlock = blockExchangeStart(
      deps.addressStore,
      activeSession?.visitorId,
      parsed.data.question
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
    { question: parsed.data.question, action: parsed.data.action },
    {
      repository: deps.repository,
      tokenHash,
      now: currentTime
    }
  );
  if (exchangeResult) {
    const flowId =
      (trace.enabled ? readFlowId(deps, tokenHash, currentTime) : undefined) ?? exchangeFlowBefore;
    startRoute('exchange', {
      outcome: 'outcome' in exchangeResult ? exchangeResult.outcome : 'unknown',
      // 步骤名让轨迹能直接对上「原因 / 申报 / 摘要」，不必再猜 outcome=step 是哪一步。
      ...('step' in exchangeResult ? { step: exchangeResult.step } : {}),
      ...(flowId ? { flowId } : {})
    });
    routed('exchange', {
      outcome: 'outcome' in exchangeResult ? exchangeResult.outcome : 'unknown',
      ...('step' in exchangeResult ? { step: exchangeResult.step } : {}),
      ...(flowId ? { flowId } : {})
    });
    onResult?.(reply.statusCode, exchangeResult);
    return exchangeResult;
  }

  // 改地址：与换货并列的第二条流程，共用运行器；全程不调用模型。
  // 只有配置了地址存储且本轮有会话或地址命令时才可能认领，否则继续分发。
  if (deps.addressStore) {
    const session = tokenHash ? deps.repository.findSession(tokenHash, currentTime) : null;
    const addressResult = handleAddressFlow(
      { question: parsed.data.question, action: parsed.data.action },
      {
        store: deps.addressStore,
        visitorId: session?.visitorId,
        tokenHash,
        now: currentTime
      }
    );
    if (addressResult) {
      startRoute('address', {
        outcome: 'outcome' in addressResult ? addressResult.outcome : 'unknown'
      });
      routed('address', {
        outcome: 'outcome' in addressResult ? addressResult.outcome : 'unknown'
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

  startRoute('policy');
  try {
    // 问答：answerChatQuestion 编排政策回答——预置检索 / 模型生成 / 证据校验 / 降级澄清，
    // 并在构造模型请求与展示正文时做个人信息脱敏。
    const answer = await answerChatQuestion(parsed.data.question, { ...deps, trace });
    onResult?.(reply.statusCode, answer);
    return answer;
  } catch (error) {
    // 错误转换：只有上游故障转成受控错误文案；其它异常继续抛出，交给框架记录和处理。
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
    // 能力路由的完成事件必须晚于开始事件，且在业务分支结束后才结算。
    routed('policy');
  }
}
