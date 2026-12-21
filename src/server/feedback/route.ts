import type { FastifyInstance } from 'fastify';
import { FEEDBACK_ROUTE, feedbackRequestSchema } from '../../shared/feedback.js';
import { hashContextToken } from '../chat/context-store.js';
import type { RateLimiter } from '../http/rate-limit.js';
import { isTrustedSameOrigin } from '../http/same-origin.js';
import type { FeedbackBindings } from './bindings.js';
import type { createFeedbackStore } from './store.js';

const INVALID = { status: 'invalid_request', message: '请选择有效的反馈原因。' };
const UNAVAILABLE = { status: 'feedback_unavailable', message: '这条回复已无法评价。' };
const BUSY = { status: 'upstream_error', message: '暂时无法保存反馈，请稍后重试。' };

/** 仅接受本站当前访客的固定原因。每次提交先复核归属，再访问 SQLite。 */
export function registerFeedbackRoute(app: FastifyInstance, deps: {
  bindings: FeedbackBindings;
  store: ReturnType<typeof createFeedbackStore>;
  rateLimiter: RateLimiter;
  now: () => number;
}): void {
  app.post(FEEDBACK_ROUTE, {
    async onRequest(request, reply) {
      reply.header('cache-control', 'no-store');
      if (!deps.rateLimiter.consume(request.ip)) {
        return reply.code(429).send({ status: 'rate_limited', message: '请求过于频繁，请稍后重试。' });
      }
      if (!isTrustedSameOrigin(request)) {
        return reply.code(403).send({ status: 'forbidden', message: '请求来源不受信任。' });
      }
    },
    errorHandler(error, _request, reply) {
      // 框架的请求解析错误可能包含原始输入；本入口只返回固定文案。
      const status = error.statusCode;
      if (status === 413 || status === 415) return reply.code(status).send(INVALID);
      if (status === 400) return reply.code(400).send(INVALID);
      return reply.code(503).send(BUSY);
    }
  }, async (request, reply) => {
    const submitted = feedbackRequestSchema.safeParse(request.body);
    if (!submitted.success) return reply.code(400).send(INVALID);
    try {
      const { feedbackToken, reason } = submitted.data;
      const tokenHash = hashContextToken(feedbackToken);
      const now = deps.now();
      const diagnostics = deps.bindings.authorize(request, tokenHash, now);
      if (!diagnostics) return reply.code(404).send(UNAVAILABLE);
      const result = deps.store.record(tokenHash, reason, diagnostics, now);
      if (result === 'feedback_unavailable') return reply.code(404).send(UNAVAILABLE);
      if (result === 'already_recorded') {
        return reply.code(409).send({ status: result, message: '这条回复已收到反馈。' });
      }
      return { status: 'recorded' };
    } catch {
      return reply.code(503).send(BUSY);
    }
  });
}
