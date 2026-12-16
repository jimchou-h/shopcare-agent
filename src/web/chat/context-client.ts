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
/**
 * 句柄代次。
 *
 * 重置或清除会递增代次：更早发起的初始化即使稍后成功，也不能把旧句柄写回，
 * 因此「清除后立刻提问」一定使用新句柄，不会漏回已作废的那一个。
 */
let epoch = 0;

/** 首问最多等待初始化的时长；超时按「无记忆」继续，不阻塞顾客提问。 */
const FIRST_TURN_WAIT_MS = 800;

/** 页面级重置通知：本轮仍按原句作答，但要告知顾客没有续记。 */
const resetListeners = new Set<() => void>();

/**
 * 订阅服务端下发的重置状态。
 *
 * 重置只说明本轮的咨询记忆未接续：完整问句仍能回答，下一轮会换新句柄。
 * 页面据此给出可见说明，而不是静默重建让顾客以为型号仍被记住。
 */
export function subscribeChatContextReset(listener: () => void): () => void {
  resetListeners.add(listener);
  return () => {
    resetListeners.delete(listener);
  };
}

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
  const startedAt = epoch;
  pending ??= requestContext().then((id) => {
    // 期间发生过重置或清除：这次初始化已过期，结果直接丢弃。
    if (startedAt !== epoch) return undefined;
    pending = undefined;
    if (id) contextId = id;
    return id;
  });
  return pending;
}

/** 丢弃旧句柄；服务端要求重置或页面主动清除时调用，下一轮重新申请。 */
export function resetChatContext(): void {
  epoch += 1;
  contextId = undefined;
  pending = undefined;
}

/**
 * 清除本页咨询记忆。
 *
 * 先在本地丢弃句柄，再按当前归属通知服务端作废：即使请求失败或迟到，本页也不会
 * 再复用作废前的句柄。清除只影响咨询焦点，不删除历史消息、未发送草稿或业务记录。
 *
 * 返回 `cleared` 表示服务端已确认作废；`page_only` 表示仅本页重置，服务端未确认，
 * 旧记录会在保留期结束时自然过期。调用方据此如实提示范围。
 */
export async function clearChatContext(): Promise<'cleared' | 'page_only'> {
  const previous = contextId;
  resetChatContext();

  let outcome: 'cleared' | 'page_only' = previous ? 'page_only' : 'cleared';
  if (previous) {
    try {
      const response = await fetch(CHAT_CONTEXT_ROUTE, {
        method: 'DELETE',
        // 句柄只放请求头：URL、查询串与埋点都不会带上凭证。
        headers: { [CHAT_CONTEXT_HEADER]: previous }
      });
      if (response.status === 204) outcome = 'cleared';
    } catch {
      // 网络失败与清除失败同解：只声明本页已重置。
    }
  }

  // 清除后换新句柄：下一次完整提问可以重新建立焦点，而不是停在无记忆状态。
  void startChatContext();
  return outcome;
}

/**
 * 本轮聊天请求应携带的上下文请求头。
 *
 * 初始化仍在进行时最多等待 FIRST_TURN_WAIT_MS：首问有机会带上下文，
 * 但初始化慢或失败不能挡住顾客提问。若初始化已经失败，本次提交会重新尝试一次：
 * 每次提交最多一次请求，既有界又不会让页面在服务恢复前一直停在无记忆状态。
 */
export async function chatContextHeaders(
  timeoutMs = FIRST_TURN_WAIT_MS
): Promise<Record<string, string>> {
  if (!contextId && !pending) {
    // 上一次初始化失败：在下一次正常提交时补一次有界重试。
    void startChatContext();
  }
  if (!contextId && pending) {
    contextId = await withTimeout(pending, timeoutMs);
  }
  // 挂载时的初始化刚好失败：本次提交再补一次（每次提交最多两次请求），
  // 服务恢复后顾客不必等到下一轮才重新获得记忆。
  if (!contextId && !pending) {
    void startChatContext();
    if (pending) {
      contextId = await withTimeout(pending, timeoutMs);
    }
  }
  return contextId ? { [CHAT_CONTEXT_HEADER]: contextId } : {};
}

/**
 * 读取响应里的记忆状态。
 *
 * 服务端只在句柄不可用时下发 `reset`：本轮仍按顾客原句作答，下一轮重建句柄。
 * 同时通知页面展示「本轮未续记」，避免顾客误以为旧型号仍被沿用。
 */
export function noteChatContextState(headers: Headers | undefined): void {
  if (headers?.get(CHAT_CONTEXT_STATE_HEADER) !== CHAT_CONTEXT_STATE_RESET) return;
  resetChatContext();
  for (const listener of resetListeners) {
    listener();
  }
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
