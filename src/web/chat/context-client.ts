import {
  CHAT_CONTEXT_HEADER,
  CHAT_CONTEXT_ROUTE,
  CHAT_CONTEXT_STATE_HEADER,
  CHAT_CONTEXT_STATE_RESET,
  chatContextInitResponseSchema
} from '../../shared/context';

/**
 * 当前页的咨询句柄。
 *
 * 只用页面内存：不用 localStorage，也不跨标签共享。刷新或新开标签页会重新申请，
 * 因此别的页面无法凭同一浏览器 Cookie 沿用本页的焦点。
 */
let contextId: string | undefined;
let pending: Promise<string | undefined> | undefined;

/** 首问最多等待初始化的时长；超时按「无记忆」继续，不阻塞顾客提问。 */
const FIRST_TURN_WAIT_MS = 800;

async function requestContext(): Promise<string | undefined> {
  try {
    const response = await fetch(CHAT_CONTEXT_ROUTE, {
      method: 'POST',
      // 显式发送 JSON 空对象；句柄与 Cookie 都由服务端生成。
      headers: { 'content-type': 'application/json' },
      body: '{}'
    });
    if (!response.ok) return undefined;
    const parsed = chatContextInitResponseSchema.safeParse(await response.json());
    return parsed.success ? parsed.data.contextId : undefined;
  } catch {
    // 初始化失败只意味着本轮没有记忆，完整问题仍可按单轮契约回答。
    return undefined;
  }
}

/**
 * 申请本页句柄；同一页面只初始化一次。
 *
 * 页面挂载时调用。失败后不缓存失败结果：下一次带焦点追问会重新申请，
 * 也不会把上一次的失败状态当成长期结论。
 */
export function startChatContext(): Promise<string | undefined> {
  if (contextId) return Promise.resolve(contextId);
  pending ??= requestContext().then((id) => {
    pending = undefined;
    if (id) contextId = id;
    return id;
  });
  return pending;
}

/** 丢弃旧句柄；服务端要求重置或页面主动清除时调用，下一轮重新申请。 */
export function resetChatContext(): void {
  contextId = undefined;
  pending = undefined;
}

/**
 * 本轮聊天请求应携带的上下文请求头。
 *
 * 初始化仍在进行时最多等待 FIRST_TURN_WAIT_MS：首问有机会带上下文，
 * 但初始化慢或失败不能挡住顾客提问。
 */
export async function chatContextHeaders(
  timeoutMs = FIRST_TURN_WAIT_MS
): Promise<Record<string, string>> {
  if (!contextId && pending) {
    contextId = await withTimeout(pending, timeoutMs);
  }
  return contextId ? { [CHAT_CONTEXT_HEADER]: contextId } : {};
}

/**
 * 读取响应里的记忆状态。
 *
 * 服务端只在句柄不可用时下发 `reset`：本轮仍按顾客原句作答，下一轮重建句柄。
 */
export function noteChatContextState(headers: Headers | undefined): void {
  if (headers?.get(CHAT_CONTEXT_STATE_HEADER) !== CHAT_CONTEXT_STATE_RESET) return;
  resetChatContext();
  // 立刻为下一轮重新申请，避免顾客连续追问时每轮都落回无记忆。
  void startChatContext();
}

function withTimeout(
  promise: Promise<string | undefined>,
  timeoutMs: number
): Promise<string | undefined> {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(undefined);
    }, timeoutMs);
    void promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(undefined);
      }
    );
  });
}
