import { z } from 'zod';

/** 只读订单工具名；协议层与调用方共用同一常量，避免两端漂移。 */
export const ORDER_TOOL_NAME = 'orders_get_status';
/** 委托用途固定为只读查单，防止同一签名被复用到写操作。 */
export const ORDER_TOOL_PURPOSE = 'orders_get_status:read';
/** 委托放在 MCP 请求元数据里，不进入工具参数 schema。 */
export const ORDER_DELEGATION_META_KEY = 'shopcareDelegation';
/** 服务间身份放在 HTTP 头；浏览器和模型都接触不到。 */
export const MCP_TOKEN_HEADER = 'x-shopcare-mcp-token';
/** 单次工具调用默认超时；超时后按可重试故障处理。 */
export const DEFAULT_ORDER_TOOL_TIMEOUT_MS = 5_000;
/** 本地开发默认工具端点；Compose 内网用服务名覆盖。 */
export const DEFAULT_ORDER_MCP_ENDPOINT = 'http://127.0.0.1:3100/mcp';

export const orderToolArgumentsSchema = z.object({
  orderId: z.string().regex(/^SC-[A-Z0-9]{12}$/)
});

export const orderToolOrderSchema = z.object({
  orderId: z.string(),
  productName: z.string(),
  status: z.string()
});

export const orderToolResultCodeSchema = z.enum([
  'ok',
  'not_found',
  'forbidden',
  'invalid_delegation'
]);

export const orderToolResultSchema = z.object({
  resultCode: orderToolResultCodeSchema,
  order: orderToolOrderSchema.optional()
});

/** 委托内容由 HMAC 签名保护；签名字段本身也纳入 schema，避免半结构值混入。 */
export const orderDelegationSchema = z.object({
  // 访客标识由服务端生成，固定格式同时保证 HMAC 规范化输入不含换行。
  visitorId: z.string().regex(/^visitor_[a-f0-9]{24}$/),
  orderId: z.string().regex(/^SC-[A-Z0-9]{12}$/),
  purpose: z.literal(ORDER_TOOL_PURPOSE),
  expiresAt: z.number().int().positive(),
  signature: z.string().regex(/^[a-f0-9]{64}$/)
});

export type OrderToolOrder = z.infer<typeof orderToolOrderSchema>;
export type OrderToolResultCode = z.infer<typeof orderToolResultCodeSchema>;
export type OrderDelegation = z.infer<typeof orderDelegationSchema>;
