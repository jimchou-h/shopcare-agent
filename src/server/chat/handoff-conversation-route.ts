import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { handoffSendMessageSchema, type HandoffEvent, type HandoffSender } from '../../shared/handoff.js';
import type { DemoRepository } from '../demo-session/repository.js';
import { hashSessionToken } from '../demo-session/token.js';
import { DEMO_SESSION_COOKIE, readCookie } from '../http/cookies.js';
import type { RateLimiter } from '../http/rate-limit.js';
import { isTrustedSameOrigin } from '../http/same-origin.js';
import type { HandoffStore } from './handoff-store.js';

const HEARTBEAT_MS = 15_000;
const MAX_TIMER_MS = 2_147_483_647;
const MAX_CONNECTIONS_PER_VISITOR = 8;
const MAX_CONNECTIONS = 512;

interface HandoffConversationRouteDeps {
  repository: DemoRepository;
  store: HandoffStore;
  rateLimiter: RateLimiter;
  now?: () => number;
}

function sendRateLimit(reply: FastifyReply) {
  return reply.code(429).send({ status: 'rate_limited', message: '请求过于频繁，请稍后重试。' });
}

function sendUnavailable(reply: FastifyReply) {
  return reply.code(503).send({ status: 'upstream_error', message: '交接服务暂时不可用，请稍后重试。' });
}

function sendNotFound(reply: FastifyReply) {
  return reply.code(404).send({ status: 'not_found', message: '工单不存在。' });
}

function sendInvalidCursor(reply: FastifyReply) {
  return reply.code(400).send({ status: 'invalid_request', message: '分页游标格式不正确。' });
}

function parseCursor(value: unknown): number | null {
  if (value === undefined) return 0;
  if (typeof value !== 'string' || !/^(?:0|[1-9]\d*)$/u.test(value)) return null;
  const cursor = Number(value);
  return Number.isSafeInteger(cursor) ? cursor : null;
}

export function registerHandoffConversationRoutes(app: FastifyInstance, deps: HandoffConversationRouteDeps): void {
  const now = deps.now ?? Date.now;
  const connections = new Set<() => void>();
  const visitorConnections = new Map<string, number>();
  app.addHook('preClose', async () => {
    for (const close of connections) close();
  });

  function authorize(request: FastifyRequest, reply: FastifyReply) {
    reply.header('cache-control', 'private, no-store');
    if (!deps.rateLimiter.consume(request.ip)) {
      sendRateLimit(reply);
      return null;
    }
    if (!isTrustedSameOrigin(request)) {
      reply.code(403).send({ status: 'forbidden', message: '请求来源不受信任。' });
      return null;
    }
    const token = readCookie(request.headers.cookie, DEMO_SESSION_COOKIE);
    const tokenHash = token ? hashSessionToken(token) : null;
    const time = now();
    try {
      if (tokenHash) {
        const session = deps.repository.findSession(tokenHash, time);
        if (session) return { session, tokenHash, time };
      }
      reply.code(401).send({ status: 'session_required', message: '请先领取示例订单。' });
    } catch {
      sendUnavailable(reply);
    }
    return null;
  }

  app.get('/api/handoff/conversation', async (request, reply) => {
    try {
      const authorized = authorize(request, reply);
      if (authorized) return deps.store.snapshot(authorized.session.visitorId);
    } catch {
      return sendUnavailable(reply);
    }
  });

  app.get<{ Querystring: { before?: unknown } }>('/api/handoff/history', async (request, reply) => {
    try {
      const authorized = authorize(request, reply);
      if (!authorized) return;
      const { before } = request.query;
      if (before !== undefined && (typeof before !== 'string' || before.length === 0 || before.length > 128)) {
        return sendInvalidCursor(reply);
      }
      return deps.store.history(authorized.session.visitorId, before) ?? sendNotFound(reply);
    } catch {
      return sendUnavailable(reply);
    }
  });

  app.get<{ Params: { ticketId: string }; Querystring: { before?: unknown } }>('/api/handoff/:ticketId/messages', async (request, reply) => {
    try {
      const authorized = authorize(request, reply);
      if (!authorized) return;
      const before = request.query.before === undefined ? undefined : parseCursor(request.query.before);
      if (before === null || before === 0) return sendInvalidCursor(reply);
      return deps.store.messageHistory(authorized.session.visitorId, request.params.ticketId, before) ?? sendNotFound(reply);
    } catch {
      return sendUnavailable(reply);
    }
  });

  function registerMessageRoute(path: string, sender: HandoffSender): void {
    app.post<{ Params: { ticketId: string } }>(path, {
      errorHandler(error, _request, reply) {
        reply.header('cache-control', 'private, no-store');
        if (error.statusCode && error.statusCode >= 400 && error.statusCode < 500) {
          return reply.code(error.statusCode).send({ status: 'invalid_request', message: '消息格式不正确。' });
        }
        return sendUnavailable(reply);
      }
    }, async (request, reply) => {
      try {
        const authorized = authorize(request, reply);
        if (!authorized) return;
        const input = handoffSendMessageSchema.safeParse(request.body);
        if (!input.success) return reply.code(400).send({ status: 'invalid_request', message: '消息格式不正确。' });

        const result = deps.store.sendMessage(authorized.session.visitorId, request.params.ticketId, sender, input.data, authorized.time);
        if (result.outcome === 'ok') return { message: result.message };
        if (result.outcome === 'not_found') return sendNotFound(reply);
        return reply.code(409).send({
          status: 'conflict', reason: result.outcome,
          message: result.outcome === 'client_message_conflict' ? '该消息标识已用于其他内容。' : '工单当前无法接收消息。'
        });
      } catch {
        return sendUnavailable(reply);
      }
    });
  }

  registerMessageRoute('/api/handoff/:ticketId/messages', 'customer');
  registerMessageRoute('/api/agent/handoff/:ticketId/messages', 'agent');

  app.get<{ Querystring: { cursor?: unknown } }>('/api/handoff/events', { exposeHeadRoute: false }, async (request, reply) => {
    const authorized = authorize(request, reply);
    if (!authorized) return;
    const { session, tokenHash } = authorized;
    const { visitorId } = session;
    const count = visitorConnections.get(visitorId) ?? 0;
    if (connections.size >= MAX_CONNECTIONS || count >= MAX_CONNECTIONS_PER_VISITOR) return sendRateLimit(reply);
    const initialCursor = parseCursor(request.headers['last-event-id'] ?? request.query.cursor);

    const response = reply.raw;
    reply.hijack();
    response.statusCode = 200;
    response.setHeader('content-type', 'text/event-stream; charset=utf-8');
    response.setHeader('cache-control', 'private, no-cache, no-store, no-transform');
    response.setHeader('x-accel-buffering', 'no');

    let closed = false;
    let sequence = initialCursor ?? 0;
    let expiryTimer: ReturnType<typeof setTimeout> | undefined;

    function cleanUp(): void {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      clearTimeout(expiryTimer);
      response.off('drain', flush);
      unsubscribe();
      connections.delete(close);
      const remaining = (visitorConnections.get(visitorId) ?? 1) - 1;
      if (remaining === 0) visitorConnections.delete(visitorId);
      else visitorConnections.set(visitorId, remaining);
    }

    function close(): void {
      cleanUp();
      if (response.destroyed || response.writableEnded) return;
      if (response.writableNeedDrain) response.destroy();
      else response.end();
    }

    function write(event: HandoffEvent): boolean {
      const id = 'sequence' in event ? `id: ${event.sequence}\n` : '';
      return response.write(`${id}data: ${JSON.stringify(event)}\n\n`);
    }

    function validSession() {
      const active = deps.repository.findSession(tokenHash, now());
      if (active?.visitorId === visitorId) return active;
      write({ type: 'terminal', reason: 'session_required' });
      close();
      return null;
    }

    function scheduleExpiry(expiresAt: number): void {
      const delay = Math.min(MAX_TIMER_MS, Math.max(0, expiresAt - now()));
      expiryTimer = setTimeout(() => {
        try {
          const active = validSession();
          if (active?.expiresAt !== undefined) scheduleExpiry(active.expiresAt);
        } catch {
          close();
        }
      }, delay);
    }

    function flush(): void {
      if (closed || response.writableNeedDrain) return;
      try {
        if (!validSession()) return;
        if (initialCursor === null || sequence > deps.store.eventCursor(visitorId)) {
          write({ type: 'reset' });
          close();
          return;
        }
        while (!response.writableNeedDrain) {
          const events = deps.store.eventsAfter(visitorId, sequence);
          if (events.length === 0) break;
          for (const event of events) {
            if (event.sequence !== sequence + 1) {
              write({ type: 'reset' });
              close();
              return;
            }
            sequence = event.sequence;
            if (!write(event)) return;
          }
        }
      } catch {
        close();
      }
    }

    const unsubscribe = deps.store.subscribe(visitorId, flush);
    const heartbeat = setInterval(() => {
      try {
        if (validSession() && !response.writableNeedDrain) response.write(': heartbeat\n\n');
      } catch {
        close();
      }
    }, HEARTBEAT_MS);
    connections.add(close);
    visitorConnections.set(visitorId, count + 1);
    response.on('drain', flush);
    response.once('close', cleanUp);
    response.once('error', close);
    if (session.expiresAt !== undefined) scheduleExpiry(session.expiresAt);

    // 空工单也需要立刻接通。先注册监听，再从游标读库，避免漏掉快照后已提交的变化。
    response.write(': connected\n\n');
    flush();
  });
}
