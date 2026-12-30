import type { FastifyRequest } from 'fastify';
import { CHAT_CONTEXT_COOKIE, CHAT_CONTEXT_HEADER, chatContextIdSchema } from '../../shared/context.js';
import { hasAfterSalesSwitchActionType, hasPurchaseActionType } from '../../shared/purchases.js';
import { hashSessionToken } from '../demo-session/token.js';
import type { DemoRepository } from '../demo-session/repository.js';
import { DEMO_SESSION_COOKIE, readCookie } from '../http/cookies.js';
import { hashContextToken, type ChatContextSnapshot, type ChatContextStore } from './context-store.js';

/**
 * 本轮可用的咨询上下文。
 *
 * `snapshot` 有值表示句柄、浏览器 Cookie 与访客绑定全部核对通过；
 * `reset` 只在「带了句柄但不可用」时为真，页面据此丢弃旧句柄并在下一轮重建。
 */
export interface ResolvedChatContext {
  snapshot?: ChatContextSnapshot;
  reset: boolean;
}

export interface ResolveChatContextOptions {
  store?: ChatContextStore;
  repository: DemoRepository;
  now?: () => number;
}

const EMPTY: ResolvedChatContext = { reset: false };

// JSON 与 SSE 共用同一份解析结果：SSE 需要在首帧前写响应头，业务处理随后复用，
// 因此一次请求只读取、只分配一次代次，避免同一轮被判成两次请求。
const resolved = new WeakMap<FastifyRequest, ResolvedChatContext>();

/**
 * 解析当前请求的咨询上下文。
 *
 * 没有句柄时完全走旧路径：不读 Cookie、不查会话、不触碰存储。
 * 句柄存在但不可用时按「无记忆」处理，绝不借此读取他人的焦点。
 */
export function resolveRequestContext(
  request: FastifyRequest,
  options: ResolveChatContextOptions
): ResolvedChatContext {
  const cached = resolved.get(request);
  if (cached) return cached;
  const value = resolve(request, options);
  resolved.set(request, value);
  return value;
}

function resolve(
  request: FastifyRequest,
  options: ResolveChatContextOptions
): ResolvedChatContext {
  const raw = request.headers[CHAT_CONTEXT_HEADER];
  const handle = chatContextIdSchema.safeParse(Array.isArray(raw) ? raw[0] : raw);
  // 可选请求头：没有携带就保持单轮行为，连 Cookie 都不读。
  if (raw === undefined) return EMPTY;
  if (!handle.success) return { reset: true };
  // 句柄无法核验（未装配存储）时按无记忆处理，业务请求照常完成。
  if (!options.store) return { reset: true };

  const now = (options.now ?? Date.now)();
  const cookieToken = readCookie(request.headers.cookie, CHAT_CONTEXT_COOKIE);
  let visitorId: string | undefined;
  try {
    const sessionToken = readCookie(request.headers.cookie, DEMO_SESSION_COOKIE);
    visitorId = sessionToken
      ? options.repository.findSession(hashSessionToken(sessionToken), now)?.visitorId
      : undefined;
  } catch {
    // 会话存储故障不能让咨询记忆变成业务故障：本轮按无记忆继续。
    return { reset: true };
  }

  const action = (request.body as { action?: unknown } | null)?.action;
  const snapshot = options.store.read({
    contextId: handle.data,
    ...(cookieToken ? { cookieDigest: hashContextToken(cookieToken) } : {}),
    ...(visitorId ? { visitorId } : {}),
    readOnly: hasPurchaseActionType(action) || hasAfterSalesSwitchActionType(action),
    now
  });
  return snapshot ? { snapshot, reset: false } : { reset: true };
}
