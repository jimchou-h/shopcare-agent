import type { FastifyInstance } from 'fastify';
import {
  CHAT_CONTEXT_COOKIE,
  CHAT_CONTEXT_ROUTE,
  type ChatContextInitResponse
} from '../../shared/context.js';
import { hashSessionToken } from '../demo-session/token.js';
import type { DemoRepository } from '../demo-session/repository.js';
import { DEMO_SESSION_COOKIE, readCookie, serializeSessionCookie } from '../http/cookies.js';
import type { RateLimiter } from '../http/rate-limit.js';
import { isTrustedSameOrigin, trustedRequestProtocol } from '../http/same-origin.js';
import {
  CHAT_CONTEXT_TTL_MS,
  createContextToken,
  hashContextToken,
  type ChatContextStore
} from './context-store.js';

export interface ChatContextRouteDeps {
  store: ChatContextStore;
  repository: DemoRepository;
  rateLimiter: RateLimiter;
  now?: () => number;
}

/**
 * 申请同页咨询句柄。
 *
 * 该接口只作咨询隔离：不读取、创建或延期演示会话，也不授予任何订单权限。
 * 因此它可以被未领单的匿名顾客调用，与领取示例订单是两条互不影响的入口。
 */
export function registerChatContextRoute(app: FastifyInstance, deps: ChatContextRouteDeps): void {
  const now = deps.now ?? Date.now;

  app.post(CHAT_CONTEXT_ROUTE, async (request, reply) => {
    // 限流：与聊天、领取各自独立窗口，避免高频初始化挤占正常问答额度。
    if (!deps.rateLimiter.consume(request.ip)) {
      return reply.code(429).send({
        status: 'rate_limited',
        message: '请求过于频繁，请稍后重试。'
      });
    }

    // 同源校验早于任何 Cookie 读取与写入：外部页面不能借已有 Cookie 换发句柄。
    if (!isTrustedSameOrigin(request)) {
      return reply.code(403).send({
        status: 'forbidden',
        message: '请求来源不受信任。'
      });
    }

    const currentTime = now();
    // 访客绑定：只有当前有效的演示会话才记录 visitorId；匿名顾客按匿名记录，绝不代领订单。
    const sessionToken = readCookie(request.headers.cookie, DEMO_SESSION_COOKIE);
    const sessionTokenHash = sessionToken ? hashSessionToken(sessionToken) : undefined;
    const visitorId = sessionTokenHash
      ? deps.repository.findSession(sessionTokenHash, currentTime)?.visitorId
      : undefined;

    // 浏览器 Cookie 令牌沿用旧值：同一浏览器开两个页面时令牌相同，页句柄不同，
    // 两个页面的焦点仍互相隔离（存储按句柄摘要定位）。
    const existingToken = readCookie(request.headers.cookie, CHAT_CONTEXT_COOKIE);
    const cookieToken = existingToken ?? createContextToken();
    const issued = deps.store.issue({
      cookieDigest: hashContextToken(cookieToken),
      ...(visitorId ? { visitorId } : {}),
      now: currentTime
    });

    if (!existingToken) {
      reply.header(
        'set-cookie',
        serializeSessionCookie(CHAT_CONTEXT_COOKIE, cookieToken, {
          maxAgeSeconds: Math.floor(CHAT_CONTEXT_TTL_MS / 1000),
          secure: trustedRequestProtocol(request) === 'https'
        })
      );
    }

    // 句柄每次都是新值，任何缓存层都不应复用这次响应。
    reply.header('cache-control', 'no-store');
    const body: ChatContextInitResponse = { contextId: issued.contextId };
    return reply.code(201).send(body);
  });
}
