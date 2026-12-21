import { randomBytes } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { chatResponseSchema } from '../../shared/chat.js';
import { CHAT_CONTEXT_COOKIE } from '../../shared/context.js';
import { hashContextToken } from '../chat/context-store.js';
import type { DemoRepository } from '../demo-session/repository.js';
import { hashSessionToken } from '../demo-session/token.js';
import { DEMO_SESSION_COOKIE } from '../http/cookies.js';
import { isTrustedSameOrigin } from '../http/same-origin.js';
import type { RequestTrace } from '../tracing/index.js';
import type { FeedbackDiagnostics } from './store.js';

export const FEEDBACK_TOKEN_TTL_MS = 30 * 60 * 1000;
const MAX_BINDINGS = 5000;
const COOKIE_FORMAT = /^[A-Za-z0-9_-]{43}$/u;

interface Ownership {
  browserDigest: string;
  sessionDigest?: string;
  visitorId?: string;
}

interface BoundReply {
  owner: Ownership;
  expiresAt: number;
  diagnostics: FeedbackDiagnostics;
}

interface PendingBrowser {
  active: number;
  invalidated: boolean;
}

/** 缺少 Cookie 和携带非法 Cookie 分开处理，后者不能按匿名归属签发。 */
function credential(request: FastifyRequest, name: string): string | undefined | null {
  let token: string | undefined;
  for (const part of (request.headers.cookie ?? '').split(';')) {
    const separator = part.indexOf('=');
    if (separator < 0 || part.slice(0, separator).trim() !== name) continue;
    const value = part.slice(separator + 1).trim();
    if (token || !COOKIE_FORMAT.test(value)) return null;
    token = value;
  }
  return token;
}

function browserDigestOf(request: FastifyRequest): string | undefined {
  const token = credential(request, CHAT_CONTEXT_COOKIE);
  return token ? hashContextToken(token) : undefined;
}

function sameOwner(left: Ownership, right: Ownership | undefined): boolean {
  return right !== undefined && left.browserDigest === right.browserDigest
    && left.sessionDigest === right.sessionDigest && left.visitorId === right.visitorId;
}

/**
 * 保存单实例短期绑定。明文凭据只返回给回复所属页面；
 * 库内和内存都使用摘要，签发与提交均以服务端当前会话核验归属。
 */
export function createFeedbackBindings(repository: DemoRepository, now: () => number) {
  const bindings = new Map<string, BoundReply>();
  const pending = new Map<string, PendingBrowser>();

  function ownership(
    request: FastifyRequest, currentTime: number, browserDigest = browserDigestOf(request)
  ): Ownership | undefined {
    if (!browserDigest) return undefined;
    const sessionToken = credential(request, DEMO_SESSION_COOKIE);
    if (sessionToken === null) return undefined;
    if (sessionToken === undefined) return { browserDigest };
    const sessionDigest = hashSessionToken(sessionToken);
    const session = repository.findSession(sessionDigest, currentTime);
    if (!session) return undefined;
    return { browserDigest, sessionDigest, visitorId: session.visitorId };
  }

  function begin(request: FastifyRequest) {
    if (!isTrustedSameOrigin(request)) return undefined;
    let owner: Ownership | undefined;
    try {
      owner = ownership(request, now());
    } catch {
      return undefined;
    }
    if (!owner) return undefined;
    const { browserDigest } = owner;
    let active = pending.get(browserDigest);
    if (!active) {
      if (pending.size >= MAX_BINDINGS) return undefined;
      active = { active: 0, invalidated: false };
      pending.set(browserDigest, active);
    }
    const requestOwner = owner;
    const requestState = active;
    requestState.active++;
    return {
      issue(body: unknown, trace?: RequestTrace) {
        if (requestState.invalidated) return undefined;
        try {
          const response = chatResponseSchema.safeParse(body);
          if (!response.success) return undefined;
          const status = response.data.status;
          if (status !== 'answered' && status !== 'insufficient_evidence' && status !== 'multi_policy') return undefined;
          const signedAt = now();
          if (!sameOwner(requestOwner, ownership(request, signedAt))) return undefined;

          for (const [key, entry] of bindings) {
            if (entry.expiresAt <= signedAt) bindings.delete(key);
          }
          if (bindings.size >= MAX_BINDINGS) {
            const oldest = bindings.keys().next().value;
            if (oldest) bindings.delete(oldest);
          }
          const token = randomBytes(32).toString('hex');
          bindings.set(hashContextToken(token), {
            owner: requestOwner,
            expiresAt: signedAt + FEEDBACK_TOKEN_TTL_MS,
            diagnostics: {
              responseStatus: status,
              traceId: trace?.enabled && trace.traceId.length === 32 && /^[a-f0-9]{32}$/u.test(trace.traceId)
                ? trace.traceId : null
            }
          });
          return token;
        } catch {
          // 反馈签发失败只隐藏该入口，原业务回复仍照常交付。
          return undefined;
        }
      },
      close() {
        requestState.active--;
        if (requestState.active === 0 && pending.get(browserDigest) === requestState) pending.delete(browserDigest);
      }
    };
  }

  return {
    begin,
    authorize(request: FastifyRequest, tokenHash: string, currentTime: number): FeedbackDiagnostics | undefined {
      const bound = bindings.get(tokenHash);
      if (!bound) return undefined;
      if (bound.expiresAt <= currentTime) {
        bindings.delete(tokenHash);
        return undefined;
      }
      const browserDigest = browserDigestOf(request);
      if (browserDigest !== bound.owner.browserDigest) return undefined;
      return sameOwner(bound.owner, ownership(request, currentTime, browserDigest)) ? bound.diagnostics : undefined;
    },
    browserSessionChanged(request: FastifyRequest) {
      const browserDigest = browserDigestOf(request);
      if (!browserDigest) return;
      const active = pending.get(browserDigest);
      // 并发领单换发会话时，已经发出的聊天请求仍带旧 Cookie，必须同时作废在途签发。
      if (active) {
        active.invalidated = true;
        pending.delete(browserDigest);
      }
      for (const [key, entry] of bindings) {
        if (entry.owner.browserDigest === browserDigest) bindings.delete(key);
      }
    }
  };
}

export type FeedbackBindings = ReturnType<typeof createFeedbackBindings>;
