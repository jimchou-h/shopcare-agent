import type { FastifyInstance, FastifyReply } from 'fastify';
import {
  returnConfirmRequestSchema,
  returnReceiptParamsSchema,
  type ReturnConfirmResponse,
  type ReturnReceiptResponse
} from '../../shared/returns.js';
import { hashSessionToken } from '../demo-session/token.js';
import { DEMO_SESSION_COOKIE, readCookie } from '../http/cookies.js';
import type { RateLimiter } from '../http/rate-limit.js';
import { isTrustedSameOrigin } from '../http/same-origin.js';
import type { ReturnToolClient } from '../orders-mcp/client.js';
import { RETURN_TOOL_NAME } from '../orders-mcp/return-tool.js';
import { NOOP_REQUEST_TRACE, TRACE_HEADER, type SupportTracer } from '../tracing/index.js';
import type { ReturnSubmissionStore } from './submission-store.js';

type Rejection = Extract<ReturnConfirmResponse, { status: 'rejected' }>['reason'];
const REJECTIONS: Record<Rejection, { http: number; message: string }> = {
  confirmation_unavailable: { http: 409, message: '当前退货确认已失效。请重新核对退货摘要。' },
  session_required: { http: 401, message: '演示会话已失效，请重新领取示例订单。' },
  handoff_active: { http: 409, message: '退货办理已暂停，请在人工接待结束后点击「继续原办理」。' },
  not_signed: { http: 409, message: '订单尚未签收。请在签收后重新核对退货资格。' },
  overdue: { http: 409, message: '已超过签收日起 7 天的无理由退货期限。' },
  exchange_exists: { http: 409, message: '这件商品已有换货申请，无法再提交退货。' },
  return_exists: { http: 409, message: '这件商品已有退货申请。' },
  origin_not_allowed: { http: 403, message: '请从当前页面确认退货。' },
  invalid_request: { http: 400, message: '退货确认请求格式无效。' },
  rate_limited: { http: 429, message: '请求过于频繁，请稍后再试。' }
};

function reject(reply: FastifyReply, reason: Rejection) {
  const { http, message } = REJECTIONS[reason];
  const response: ReturnConfirmResponse = { status: 'rejected', reason, message };
  return reply.code(http).send(response);
}

function unknownResult(reply: FastifyReply) {
  const response: ReturnConfirmResponse = { status: 'result_unknown', message: '退货提交结果待确认，请用原确认重试。' };
  return reply.code(503).send(response);
}

interface ReturnRouteDependencies {
  store: ReturnSubmissionStore;
  tool?: ReturnToolClient;
  tracer?: SupportTracer;
  rateLimiter: RateLimiter;
  now?: () => number;
}

/** 当前访客只能从本站明确确认；唯一一次申请写入由内网 MCP 执行。 */
export function registerReturnRoute(app: FastifyInstance, deps: ReturnRouteDependencies): void {
  const now = deps.now ?? Date.now;
  app.get('/api/returns/receipts/:applicationId', (request, reply) => {
    const unavailable: ReturnReceiptResponse = { status: 'receipt_unavailable', message: '退货回执不可用。' };
    reply.header('cache-control', 'private, no-store');
    if (!deps.rateLimiter.consume(request.ip)) return reply.code(429).send(unavailable);
    const token = readCookie(request.headers.cookie, DEMO_SESSION_COOKIE);
    const params = returnReceiptParamsSchema.safeParse(request.params);
    const receipt = token && params.success && isTrustedSameOrigin(request)
      ? deps.store.findReceipt(hashSessionToken(token), now(), params.data.applicationId)
      : null;
    if (!receipt) return reply.code(404).send(unavailable);
    const response: ReturnReceiptResponse = { status: 'submitted', ...receipt };
    return response;
  });

  app.post('/api/returns/confirm', async (request, reply) => {
    const propagated = request.headers[TRACE_HEADER];
    const trace = deps.tracer?.start({
      route: 'return_confirm',
      ...(typeof propagated === 'string' ? { traceId: propagated } : {})
    }) ?? NOOP_REQUEST_TRACE;
    if (trace.enabled) reply.header(TRACE_HEADER, trace.traceId);
    const started = performance.now();
    let resultCode = 'unavailable';

    const deny = (reason: Rejection) => {
      resultCode = reason;
      return reject(reply, reason);
    };
    try {
      if (!deps.rateLimiter.consume(request.ip)) return deny('rate_limited');
      if (
        (!request.headers.origin && request.headers['sec-fetch-site'] !== 'same-origin') ||
        !isTrustedSameOrigin(request)
      ) {
        return deny('origin_not_allowed');
      }
      const parsed = returnConfirmRequestSchema.safeParse(request.body);
      if (!parsed.success) return deny('invalid_request');
      const token = readCookie(request.headers.cookie, DEMO_SESSION_COOKIE);
      if (!token) return deny('session_required');
      const tokenHash = hashSessionToken(token);
      const authorization = deps.store.authorize({
        tokenHash,
        confirmationId: parsed.data.confirmationId,
        now
      });
      if (authorization.status === 'rejected') return deny(authorization.reason);
      if (!deps.tool) return unknownResult(reply);
      const result = await deps.tool.submit(authorization.binding, trace.enabled ? trace.traceId : undefined);
      resultCode = result.resultCode;
      if (result.resultCode === 'submitted') {
        const receipt = deps.store.findReceipt(tokenHash, now(), result.applicationId);
        const { orderId, itemId } = authorization.binding;
        if (!receipt || receipt.orderId !== orderId || receipt.item.itemId !== itemId) {
          resultCode = 'unavailable';
          return unknownResult(reply);
        }
        const response: ReturnConfirmResponse = { status: 'submitted', ...receipt };
        return response;
      }
      if (result.resultCode === 'unavailable' || result.resultCode === 'invalid_delegation' || result.resultCode === 'forbidden') {
        return unknownResult(reply);
      }
      return deny(result.resultCode);
    } catch {
      resultCode = 'unavailable';
      return unknownResult(reply);
    } finally {
      trace.addSpan('business.return_confirm', { toolName: RETURN_TOOL_NAME, resultCode }, performance.now() - started);
      trace.setAttribute('httpStatus', reply.statusCode);
      trace.end();
    }
  });
}
