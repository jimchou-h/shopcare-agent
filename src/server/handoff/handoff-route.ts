import type { FastifyInstance } from 'fastify';
import type { DemoRepository } from '../demo-session/repository.js';
import { hashSessionToken } from '../demo-session/token.js';
import { DEMO_SESSION_COOKIE, readCookie } from '../http/cookies.js';
import type { RateLimiter } from '../http/rate-limit.js';
import { isTrustedSameOrigin } from '../http/same-origin.js';
import type { HandoffStore } from './handoff-store.js';
import { handoffActionSchema } from '../../shared/handoff.js';
import { handleExchangeFlow } from '../exchange/flow.js';
import { handleAddressFlow } from '../address/flow.js';
import { createAddressStore } from '../address/store.js';
import { resumeReturnAfterHandoff } from '../returns/flow.js';
import { createReturnStore } from '../returns/store.js';
import { createReturnSubmissionStore } from '../returns/submission-store.js';
import { NOOP_REQUEST_TRACE, type SupportTracer } from '../tracing/index.js';
import { registerHandoffConversationRoutes } from './handoff-conversation-route.js';

/** 两个读取入口均按有效会话校验归属，未知编号与越界编号不可区分。 */
export function registerHandoffReadRoutes(app: FastifyInstance, deps: {
  repository: DemoRepository; store: HandoffStore; rateLimiter: RateLimiter; now?: () => number;
  addressDemoOnly?: boolean; tracer?: SupportTracer;
}) {
  registerHandoffConversationRoutes(app, deps);
  app.get<{ Params: { ticketId: string } }>('/api/handoff/:ticketId', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    if (!deps.rateLimiter.consume(request.ip)) {
      return reply.code(429).send({ status: 'rate_limited', message: '请求过于频繁，请稍后重试。' });
    }
    if (!isTrustedSameOrigin(request)) {
      return reply.code(403).send({ status: 'forbidden', message: '请求来源不受信任。' });
    }
    try {
      const token = readCookie(request.headers.cookie, DEMO_SESSION_COOKIE);
      const session = token ? deps.repository.findSession(hashSessionToken(token), (deps.now ?? Date.now)()) : null;
      if (!session) {
        return reply.code(401).send({ status: 'session_required', message: '请先领取示例订单。' });
      }
      const ticket = request.params.ticketId === 'current' ? deps.store.current(session.visitorId) : deps.store.find(session.visitorId, request.params.ticketId);
      if (!ticket && request.params.ticketId !== 'current') {
        return reply.code(404).send({ status: 'not_found', message: '工单不存在。' });
      }
      return { ticket };
    } catch {
      return reply.code(503).send({ status: 'upstream_error', message: '交接服务暂时不可用，请稍后重试。' });
    }
  });
  app.post<{ Params: { ticketId: string } }>('/api/handoff/:ticketId/actions', async (request, reply) => {
    const trace = deps.tracer?.start({ route: 'handoff_action' }) ?? NOOP_REQUEST_TRACE;
    const started = performance.now();
    let tracedAction: 'claim' | 'close' | 'withdraw' | 'resume' | undefined;
    try {
    reply.header('cache-control', 'no-store');
    if (!deps.rateLimiter.consume(request.ip)) return reply.code(429).send({ status: 'rate_limited', message: '请求过于频繁，请稍后重试。' });
    if (!isTrustedSameOrigin(request)) return reply.code(403).send({ status: 'forbidden', message: '请求来源不受信任。' });
    try {
      const now = (deps.now ?? Date.now)();
      const token = readCookie(request.headers.cookie, DEMO_SESSION_COOKIE);
      const session = token ? deps.repository.findSession(hashSessionToken(token), now) : null;
      if (!session) return reply.code(401).send({ status: 'session_required', message: '请先领取示例订单。' });
      const parsed = handoffActionSchema.safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ status: 'invalid_request', message: '操作格式不正确。' });
      tracedAction = parsed.data.action;
      if (parsed.data.action === 'resume') {
        const result = deps.store.resume(session.visitorId, request.params.ticketId, now, (kind, db) => {
          if (kind === 'exchange') {
            if (deps.repository.database !== db) return null;
            return handleExchangeFlow({ question: '继续换货' }, { repository: deps.repository, tokenHash: hashSessionToken(token!), now });
          }
          if (kind === 'return') {
            if (deps.repository.database !== db) return null;
            return resumeReturnAfterHandoff({
              repository: deps.repository,
store: createReturnStore(db),
submissionStore: createReturnSubmissionStore(db),
              tokenHash: hashSessionToken(token!),
now
            });
          }
          return handleAddressFlow({ question: '继续改地址' }, { store: createAddressStore(db, deps.addressDemoOnly), visitorId: session.visitorId, tokenHash: hashSessionToken(token!), now, demoOnly: deps.addressDemoOnly });
        });
        trace.addSpan('handoff.action', { handoffAction: 'resume', handoffResult: result.outcome, ...(['resumed', 'needs_review', 'chat_only'].includes(result.outcome) ? { handoffState: 'closed' } : {}) }, performance.now() - started);
        if (result.outcome === 'not_found') return reply.code(404).send({ status: 'not_found', message: '工单不存在。' });
        if (result.outcome === 'conflict') return reply.code(409).send({ status: 'conflict', message: '工单状态已变化，请刷新状态。' });
        let message = '原办理已结束或不存在，可以返回助手继续咨询。';
        if (result.outcome === 'resumed') message = '已继续原办理，请核对并完成当前步骤。';
        else if (result.outcome === 'needs_review') message = '原办理需要重新核对或已不符合资格，请返回助手。';
        return { ...result, message };
      }
      const result = deps.store.act(session.visitorId, request.params.ticketId, parsed.data.action, now);
      trace.addSpan('handoff.action', { handoffAction: parsed.data.action, handoffResult: result.outcome, ...(result.outcome === 'ok' ? { handoffState: result.ticket.state } : {}) }, performance.now() - started);
      if (result.outcome === 'not_found') return reply.code(404).send({ status: 'not_found', message: '工单不存在。' });
      if (result.outcome === 'conflict') return reply.code(409).send({ status: 'conflict', message: '工单状态已变化，请刷新状态。' });
      let message = '模拟交接已结束，可以返回助手继续咨询。';
      if (parsed.data.action === 'claim') message = '模拟坐席已接单。';
      else if (parsed.data.action === 'withdraw') message = '已撤回模拟交接，可以继续使用助手。';
      return { ticket: result.ticket, message };
    } catch {
      if (tracedAction) trace.addSpan('handoff.action', { handoffAction: tracedAction, handoffResult: 'error' }, performance.now() - started);
      return reply.code(503).send({ status: 'upstream_error', message: '交接服务暂时不可用，请稍后重试。' });
    }
    } finally {
      trace.setAttribute('httpStatus', reply.statusCode);
      trace.end();
    }
  });
}
