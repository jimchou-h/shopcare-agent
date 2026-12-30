import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  exchangeConfirmRequestSchema,
  exchangePreviewRequestSchema,
  type ExchangeConfirmResponse,
  type ExchangePreviewResponse
} from '../../shared/exchange.js';
import type { DemoRepository } from '../demo-session/repository.js';
import { hashSessionToken } from '../demo-session/token.js';
import { DEMO_SESSION_COOKIE, readCookie } from '../http/cookies.js';
import type { RateLimiter } from '../http/rate-limit.js';
import { isTrustedSameOrigin } from '../http/same-origin.js';
import { evaluateExchangeEligibility, type ExchangeIneligibleReason } from './eligibility.js';
import { EXCHANGE_MESSAGES } from './messages.js';
import { currentHandoff, isHandoffBlocked } from '../handoff/handoff-pause.js';
import type { HandoffStore } from '../handoff/handoff-store.js';
import {
  NOOP_REQUEST_TRACE,
  TRACE_HEADER,
  type RequestTrace,
  type SupportTracer
} from '../tracing/index.js';
import {
  exchangeEligibilitySources,
  exchangeReasonLabel,
  exchangeShippingNotice,
  exchangeSummarySources
} from './policies.js';

export interface ExchangeRouteDeps {
  repository: DemoRepository;
  handoffStore: HandoffStore;
  rateLimiter: RateLimiter;
  /** 请求级追踪；缺省关闭，不影响响应契约。 */
  tracer?: SupportTracer;
  now?: () => number;
}

const INELIGIBLE_MESSAGES: Record<ExchangeIneligibleReason, string> = {
  not_signed: EXCHANGE_MESSAGES.notSigned,
  overdue: EXCHANGE_MESSAGES.overdue,
  condition_not_met: EXCHANGE_MESSAGES.conditionNotMet,
  return_exists: EXCHANGE_MESSAGES.returnExists
};

function previewDenied(reason: ExchangeIneligibleReason): ExchangePreviewResponse {
  return {
    status: 'exchange_preview',
outcome: 'ineligible',
reason,
    message: INELIGIBLE_MESSAGES[reason],
sources: exchangeEligibilitySources(reason)
  };
}

const PREVIEW_CONFLICT = {
  status: 'exchange_preview',
  outcome: 'active_flow_in_progress',
  message: '你正在聊天中办理售后，请先继续或取消原办理，再使用此入口。'
} as const;

const CONFIRM_MESSAGES = {
  session_required: EXCHANGE_MESSAGES.sessionRequired,
  expired: EXCHANGE_MESSAGES.expired,
  superseded: EXCHANGE_MESSAGES.superseded,
  invalid_confirmation: EXCHANGE_MESSAGES.invalidConfirmation,
  not_found: EXCHANGE_MESSAGES.notFound
} as const;

/**
 * 换货预览：核对当前访客的订单资格，并生成待确认摘要。
 *
 * 归属、签收与期限全部由服务端判断，页面提交的原因和申报只作为业务输入；
 * 请求通过同源与限流检查后才读取 Cookie。
 */
export function registerExchangeRoute(
  app: FastifyInstance,
  deps: ExchangeRouteDeps
): void {
  const now = deps.now ?? Date.now;

  app.post('/api/exchange/preview', async (request, reply) => {
    // 限流按来源 IP 扣减额度，超限直接拒绝，不读取订单也不消耗摘要。
    if (!deps.rateLimiter.consume(request.ip)) {
      return reply.code(429).send({
        status: 'rate_limited',
        message: EXCHANGE_MESSAGES.rateLimited
      });
    }

    // 同源校验挡住外部站点直接调用，避免伪造预览消耗顾客配额。
    if (!isTrustedSameOrigin(request)) {
      return reply.code(403).send({
        status: 'forbidden',
        message: EXCHANGE_MESSAGES.forbidden
      });
    }

    // 用 zod schema 把请求体收敛成合法订单与申报，结构不合法不入业务。
    const parsed = exchangePreviewRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        status: 'invalid_request',
        message: parsed.error.issues[0]?.message ?? EXCHANGE_MESSAGES.invalidRequest
      });
    }

    try {
      const currentTime = now();
      // 读 Cookie 并转成摘要定位访客；原始令牌不进业务层，会话失效则不生成摘要。
      const token = readCookie(request.headers.cookie, DEMO_SESSION_COOKIE);
      const tokenHash = token ? hashSessionToken(token) : undefined;
      const session = tokenHash ? deps.repository.findSession(tokenHash, currentTime) : null;
      if (!session || !tokenHash) {
        const body: ExchangePreviewResponse = {
          status: 'exchange_preview',
          outcome: 'session_required',
          message: EXCHANGE_MESSAGES.sessionRequired
        };
        return body;
      }
      const paused = currentHandoff(request, deps.repository, deps.handoffStore, currentTime);
      if (paused) return reply.code(409).send(paused);

      const expectedSwitchGeneration = deps.repository.latestSwitchGeneration?.(session.visitorId);
      // 越界订单与不存在订单返回同一结果，避免泄露其他访客的单号。
      const { orderId, itemId } = parsed.data;
      const target = deps.repository.findOrderItem(session.visitorId, orderId, itemId);
      if (!target) {
        if (itemId === undefined &&
          (deps.repository.findOrder(session.visitorId, orderId)?.items.length ?? 0) > 1) {
          const body: ExchangePreviewResponse = {
            status: 'exchange_preview', outcome: 'item_required', message: '请先选择这笔订单中要换货的商品。'
          };
          return body;
        }
        const body: ExchangePreviewResponse = {
          status: 'exchange_preview',
          outcome: 'not_found',
          message: EXCHANGE_MESSAGES.notFound
        };
        return body;
      }
      const { order, item } = target;

      // 同单正在聊天办理时旧预览不得替换摘要，先提示继续或取消原办理，
      // 避免对话卡与预览入口同时给出两份可提交内容。无聊天进度时保留原契约。
      const activeFlow = deps.repository.findFlow(session.visitorId);
      if (activeFlow || deps.repository.hasOtherActiveFlow?.(session.visitorId)) return PREVIEW_CONFLICT;

      // 同一明细已受理时直接返回原回执。
      const existingApplication = deps.repository.findExchangeApplication(
        session.visitorId,
        order.orderId,
        item.itemId
      );
      if (existingApplication) {
        const body: ExchangePreviewResponse = {
          status: 'exchange_preview',
          outcome: 'already_submitted',
          application: existingApplication
        };
        return body;
      }
      if (deps.repository.hasSubmittedReturn(session.visitorId, order.orderId, item.itemId)) {
        return previewDenied('return_exists');
      }

      // 以服务端签收时间和顾客申报判定资格，不信任页面对期限或商品状态的描述。
      const eligibility = evaluateExchangeEligibility({
        signedAt: order.status === '已签收' ? order.signedAt : null,
        now: currentTime,
        declaration: parsed.data.declaration
      });
      if (!eligibility.eligible) {
        return previewDenied(eligibility.reason);
      }

      // 资格通过后生成待确认摘要，旧摘要作废，返回确认标识与有效期供提交使用。
      const preview = deps.repository.replacePreview({
        tokenHash,
        visitorId: session.visitorId,
        orderId: order.orderId,
        itemId: item.itemId,
        reason: parsed.data.reason,
        declaration: parsed.data.declaration,
        now: currentTime,
        clock: now,
        expectedSwitchGeneration
      });
      if (!preview) {
        if (deps.repository.findFlow(session.visitorId) || deps.repository.hasOtherActiveFlow?.(session.visitorId)) {
          return PREVIEW_CONFLICT;
        }
        return deps.repository.hasSubmittedReturn(session.visitorId, order.orderId, item.itemId)
          ? previewDenied('return_exists')
          : { status: 'exchange_preview', outcome: 'not_found', message: EXCHANGE_MESSAGES.notFound };
      }

      const body: ExchangePreviewResponse = {
        status: 'exchange_preview',
        outcome: 'eligible',
        confirmationId: preview.confirmationId,
        expiresAt: preview.expiresAt,
        summary: {
          orderId: order.orderId,
          productName: item.productName,
          item,
          reason: parsed.data.reason,
          reasonLabel: exchangeReasonLabel(parsed.data.reason),
          shipping: exchangeShippingNotice(parsed.data.reason),
          sources: exchangeSummarySources()
        }
      };
      return body;
    } catch (error) {
      if (isHandoffBlocked(error)) {
        const paused = currentHandoff(request, deps.repository, deps.handoffStore, now(), true);
        if (paused) return reply.code(409).send(paused);
      }
      // 存储不可用等内部错误返回稳定结构，页面可以展示可重试文案。
      request.log.error({ err: error }, '换货预览失败');
      return reply.code(503).send({
        status: 'unavailable',
        message: EXCHANGE_MESSAGES.unavailable
      });
    }
  });

  /**
   * 换货确认：请求只携带确认标识，服务端在同一事务中复核摘要与资格后写入申请。
   *
   * 同一确认重复或并发提交返回原申请；跨来源请求在读取 Cookie 前就被拒绝，
   * 不会消耗顾客的待确认摘要。
   */
  app.post('/api/exchange/confirm', async (request, reply) => {
    // 确认请求可沿用页面本轮 Trace ID；启用时同样只对外暴露诊断 ID。
    const propagated = request.headers[TRACE_HEADER];
    const trace =
      deps.tracer?.start({
        route: 'exchange_confirm',
        ...(typeof propagated === 'string' ? { traceId: propagated } : {})
      }) ?? NOOP_REQUEST_TRACE;
    if (trace.enabled) {
      reply.header(TRACE_HEADER, trace.traceId);
    }
    try {
      return await handleConfirm(request, reply, deps, trace, now);
    } finally {
      trace.setAttribute('httpStatus', reply.statusCode);
      trace.end();
    }
  });
}

/** 记录确认阶段：结果、是否真正写入以及同一条办理的关联标识。 */
function recordConfirm(
  trace: RequestTrace,
  durationMs: number,
  attributes: {
    outcome: string;
    firstWrite?: boolean;
    flowId?: string;
  }
): void {
  // 关联标识同时写到请求级，按办理回查时不必逐条 Span 比对。
  if (attributes.flowId) {
    trace.setAttribute('flowId', attributes.flowId);
  }
  trace.addSpan(
    'business.exchange_confirm',
    {
      outcome: attributes.outcome,
      ...(attributes.firstWrite === undefined ? {} : { firstWrite: attributes.firstWrite }),
      ...(attributes.flowId ? { flowId: attributes.flowId } : {})
    },
    durationMs
  );
}

async function handleConfirm(
  request: FastifyRequest,
  reply: FastifyReply,
  deps: ExchangeRouteDeps,
  trace: RequestTrace,
  now: () => number
): Promise<unknown> {
  const started = performance.now();
  // 限流同样按来源 IP 独立扣减，超限不触碰任何待确认摘要。
  if (!deps.rateLimiter.consume(request.ip)) {
    trace.setAttribute('capability', 'rate_limited');
    return reply.code(429).send({
      status: 'rate_limited',
      message: EXCHANGE_MESSAGES.rateLimited
    });
  }

  // 跨来源请求在读取 Cookie 前就被拒绝，不会消耗顾客的待确认摘要。
  if (!isTrustedSameOrigin(request)) {
    trace.setAttribute('capability', 'forbidden');
    return reply.code(403).send({
      status: 'forbidden',
      message: EXCHANGE_MESSAGES.forbidden
    });
  }

  // 确认请求只接受合法的确认标识，多余字段不影响写入。
  const parsed = exchangeConfirmRequestSchema.safeParse(request.body);
  if (!parsed.success) {
    trace.setAttribute('capability', 'invalid');
    return reply.code(400).send({
      status: 'invalid_request',
      message: parsed.error.issues[0]?.message ?? EXCHANGE_MESSAGES.invalidRequest
    });
  }

  try {
    const currentTime = now();
    // 确认同样用 Cookie 摘要定位访客，确保提交归属当前会话。
    const token = readCookie(request.headers.cookie, DEMO_SESSION_COOKIE);
    const tokenHash = token ? hashSessionToken(token) : undefined;
    const session = tokenHash ? deps.repository.findSession(tokenHash, currentTime) : null;
    if (!session || !tokenHash) {
      trace.setAttribute('capability', 'confirm');
      recordConfirm(trace, performance.now() - started, { outcome: 'session_required' });
      const body: ExchangeConfirmResponse = {
        status: 'exchange_application',
        outcome: 'session_required',
        message: EXCHANGE_MESSAGES.sessionRequired
      };
      return body;
    }
    // 仓储在同一事务中复核摘要、归属与资格后写入，结果已涵盖幂等与各类失效情况。
    trace.startSpan('business.exchange_confirm', {});
    const result = deps.repository.confirmExchange({
      tokenHash,
      visitorId: session.visitorId,
      confirmationId: parsed.data.confirmationId,
      clock: now
    });

    trace.setAttribute('capability', 'confirm');

    // 新写入或重试命中已有申请：统一回传申请回执，轨迹区分两者。
    if (result.outcome === 'submitted') {
      recordConfirm(trace, performance.now() - started, {
        outcome: 'submitted',
        firstWrite: result.firstWrite,
        ...(result.flowId ? { flowId: result.flowId } : {})
      });
      const body: ExchangeConfirmResponse = {
        status: 'exchange_application',
        outcome: 'submitted',
        application: result.application
      };
      return body;
    }

    // 写入时刻复核不通过：附上对应政策，提示重新核对。
    if (result.outcome === 'ineligible') {
      recordConfirm(trace, performance.now() - started, {
        outcome: 'ineligible',
        ...(result.flowId ? { flowId: result.flowId } : {})
      });
      const body: ExchangeConfirmResponse = {
        status: 'exchange_application',
        outcome: 'ineligible',
        reason: result.reason,
        message: INELIGIBLE_MESSAGES[result.reason],
        sources: exchangeEligibilitySources(result.reason)
      };
      return body;
    }

    // 会话或摘要失效等结果沿用固定文案，仅在确认归属后记录办理标识。
    recordConfirm(trace, performance.now() - started, {
      outcome: result.outcome,
      ...('flowId' in result && result.flowId ? { flowId: result.flowId } : {})
    });
    const body: ExchangeConfirmResponse = {
      status: 'exchange_application',
      outcome: result.outcome,
      message: CONFIRM_MESSAGES[result.outcome]
    };
    return body;
  } catch (error) {
    if (isHandoffBlocked(error)) {
      const paused = currentHandoff(request, deps.repository, deps.handoffStore, now(), true);
      if (paused) return reply.code(409).send(paused);
    }
    request.log.error({ err: error }, '换货确认失败');
    trace.setAttribute('capability', 'confirm');
    recordConfirm(trace, performance.now() - started, { outcome: 'unavailable' });
    return reply.code(503).send({
      status: 'unavailable',
      message: EXCHANGE_MESSAGES.unavailable
    });
  }
}
