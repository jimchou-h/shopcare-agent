import type { FastifyInstance, FastifyRequest } from 'fastify';
import { DEMO_SESSION_COOKIE, readCookie, serializeSessionCookie } from '../http/cookies.js';
import type { RateLimiter } from '../http/rate-limit.js';
import { isTrustedSameOrigin } from '../http/same-origin.js';
import {
  DEFAULT_SESSION_TTL_MS,
  type DemoRepository
} from './repository.js';
import { createSessionToken, hashSessionToken } from './token.js';

export interface DemoSessionRouteDeps {
  repository: DemoRepository;
  rateLimiter: RateLimiter;
  ttlMs?: number;
  now?: () => number;
}

// 安全标记：直连 https 或反向代理透传的 https 都算安全请求，决定 Cookie 是否带 Secure。
function isSecureRequest(request: FastifyRequest): boolean {
  return (
    request.protocol === 'https' ||
    request.headers['x-forwarded-proto'] === 'https'
  );
}

/**
 * 领取示例订单：创建或复用当前浏览器的演示会话，并把会话绑定到一笔合成订单。
 * 同源校验在读取或写入任何 Cookie 之前完成，外部页面不能借已有 Cookie 建立新会话。
 */
export function registerDemoSessionRoute(
  app: FastifyInstance,
  deps: DemoSessionRouteDeps
): void {
  // 有效期与时钟：测试可注入短 TTL 和固定时钟，生产用默认 24 小时与真实时间。
  const ttlMs = deps.ttlMs ?? DEFAULT_SESSION_TTL_MS;
  const now = deps.now ?? Date.now;

  // 请求体兼容：领取接口不需要业务字段；预览代理或命令行客户端可能带表单/文本类型，
  // 先接收并忽略请求体，避免在进入路由前被 415 拒绝。
  for (const contentType of ['text/plain', 'application/x-www-form-urlencoded']) {
    app.addContentTypeParser(contentType, { parseAs: 'string' }, (_request, _body, done) => {
      done(null, undefined);
    });
  }

  app.post('/api/demo/session', async (request, reply) => {
    // 限流：consume 按来源 IP 扣减本轮额度，超限直接拒绝，不读写会话也不下发 Cookie。
    if (!deps.rateLimiter.consume(request.ip)) {
      return reply.code(429).send({
        status: 'rate_limited',
        message: '请求过于频繁，请稍后重试。'
      });
    }

    // 同源校验：isTrustedSameOrigin 挡住外部页面借已有 Cookie 建立新会话，早于任何 Cookie 读取与写入。
    if (!isTrustedSameOrigin(request)) {
      return reply.code(403).send({
        status: 'forbidden',
        message: '请求来源不受信任。'
      });
    }

    try {
      // 会话识别：readCookie 取令牌，hashSessionToken 转摘要，findSession 只认未过期会话；原始令牌不外传。
      const currentTime = now();
      const existingToken = readCookie(request.headers.cookie, DEMO_SESSION_COOKIE);
      const existingHash = existingToken ? hashSessionToken(existingToken) : null;
      const existingSession = existingHash
        ? deps.repository.findSession(existingHash, currentTime)
        : null;

      // 令牌复用：只有仍有效的会话才沿用原令牌；过期或未知凭证一律换发，
      // 避免旧 Cookie 因重新领取而重新生效并指向新订单。
      const token =
        existingSession && existingToken ? existingToken : createSessionToken();
      // 领取会话：claimSession 同事务清理过期数据并绑定一笔合成订单，重复领取返回同一单号。
      const claimed = deps.repository.claimSession(hashSessionToken(token), currentTime);

      // Cookie 下发：新建或换发令牌时写回浏览器，复用旧令牌不重复下发；secure 随请求协议决定。
      if (!existingSession) {
        reply.header(
          'set-cookie',
          serializeSessionCookie(DEMO_SESSION_COOKIE, token, {
            maxAgeSeconds: Math.floor(ttlMs / 1000),
            secure: isSecureRequest(request)
          })
        );
      }

      // 领取结果：只返回订单三要素，令牌与访客标识留在服务端。
      return {
        status: 'claimed',
        order: {
          orderId: claimed.order.orderId,
          productName: claimed.order.productName,
          status: claimed.order.status
        }
      };
    } catch (error) {
      // 错误兜底：存储不可用等内部错误记录日志后返回稳定结构，页面显示服务端文案而不是通用失败。
      request.log.error({ err: error }, '演示会话领取失败');
      return reply.code(503).send({
        status: 'unavailable',
        message: '领取服务暂时不可用，请稍后重试。'
      });
    }
  });
}
