import { z } from 'zod';

/**
 * 同页咨询上下文契约。
 *
 * 句柄只用于把「同一页的连续咨询」串起来，不是业务会话：
 * 它不携带订单、访客或办理权限，页面只能把它放回请求头。
 */
export const CHAT_CONTEXT_HEADER = 'x-shopcare-context';

/** 初始化入口；同源 JSON 空对象，返回 `{ contextId }`。 */
export const CHAT_CONTEXT_ROUTE = '/api/chat/context';

/** 浏览器侧独立 Cookie；只作归属校验，HttpOnly 且脚本不可读。 */
export const CHAT_CONTEXT_COOKIE = 'shopcare_chat_context';

/** 记忆状态响应头：只有句柄失效、页面应丢弃旧句柄时才出现。 */
export const CHAT_CONTEXT_STATE_HEADER = 'x-shopcare-context-state';
export const CHAT_CONTEXT_STATE_RESET = 'reset';

/** 32 字节随机数按 base64url 编码为 43 字符；这里放宽到 128 以容忍客户端封装。 */
export const CHAT_CONTEXT_ID_MAX_LENGTH = 128;

export const chatContextIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(CHAT_CONTEXT_ID_MAX_LENGTH);

export const chatContextInitResponseSchema = z.object({
  contextId: chatContextIdSchema
});

export type ChatContextInitResponse = z.infer<typeof chatContextInitResponseSchema>;
