import type { FastifyInstance } from 'fastify';
import type { DemoRepository } from '../demo-session/repository.js';
import { hashSessionToken } from '../demo-session/token.js';
import { DEMO_SESSION_COOKIE, readCookie } from '../http/cookies.js';
import type { RateLimiter } from '../http/rate-limit.js';
import { isTrustedSameOrigin } from '../http/same-origin.js';
import type { HandoffStore } from './handoff-store.js';
import { handoffActionSchema } from '../../shared/handoff.js';

/** 两个读取入口均按有效会话校验归属，未知编号与越界编号不可区分。 */
export function registerHandoffReadRoutes(app: FastifyInstance, deps: {
  repository: DemoRepository; store: HandoffStore; rateLimiter: RateLimiter; now?: () => number;
}) {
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
      const result = deps.store.act(session.visitorId, request.params.ticketId, parsed.data.action, now);
      if (result.outcome === 'not_found') return reply.code(404).send({ status: 'not_found', message: '工单不存在。' });
      if (result.outcome === 'conflict') return reply.code(409).send({ status: 'conflict', message: '工单状态已变化，请刷新状态。' });
      return { ticket: result.ticket, message: parsed.data.action === 'claim' ? '模拟坐席已接单。' : parsed.data.action === 'withdraw' ? '已撤回模拟交接，可以继续使用助手。' : '模拟交接已结束，可以返回助手继续咨询。' };
    } catch {
      return reply.code(503).send({ status: 'upstream_error', message: '交接服务暂时不可用，请稍后重试。' });
    }
  });
}
