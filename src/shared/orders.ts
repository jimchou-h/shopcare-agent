import { z } from 'zod';

/**
 * 合成演示单号：`SC-` 加 12 位英文字母或数字。
 * 服务端在校验前统一转成大写，浏览器只消费该格式的单号。
 */
export const DEMO_ORDER_ID_PATTERN = /^SC-[A-Z0-9]{12}$/;

/** 当前访客可查询的合成订单。字段只来自服务端种子数据，不含真实顾客信息。 */
export const demoOrderSchema = z.object({
  orderId: z.string().regex(DEMO_ORDER_ID_PATTERN),
  productName: z.string(),
  status: z.string()
});

export type DemoOrder = z.infer<typeof demoOrderSchema>;

/** 一条明细代表一件商品。历史订单没有可验证的商品映射时，SKU 为 null。 */
export const orderItemSchema = z.object({
  itemId: z.string().min(1).max(128),
  skuId: z.string().min(1).nullable(),
  productName: z.string().min(1),
  lineNumber: z.number().int().positive()
});

export type OrderItem = z.infer<typeof orderItemSchema>;

/** 订单详情保留领取回包的兼容字段，并附上签收时刻及购买时的明细快照。 */
export const demoOrderDetailsSchema = demoOrderSchema.extend({
  signedAt: z.number().int().nullable().optional(),
  items: z.array(orderItemSchema).min(1).optional()
});

export type DemoOrderDetails = z.infer<typeof demoOrderDetailsSchema>;

export const purchaseRecordSchema = demoOrderSchema.pick({ orderId: true, status: true }).extend({
  signedAt: z.number().int().nullable(),
  purchasedAt: z.number().int(),
  item: orderItemSchema
});

export type PurchaseRecord = z.infer<typeof purchaseRecordSchema>;

/** 领取示例订单的成功响应。重复领取同一有效会话返回同一笔订单。 */
export const demoSessionResponseSchema = z.object({
  status: z.literal('claimed'),
  order: demoOrderSchema
});

export type DemoSessionResponse = z.infer<typeof demoSessionResponseSchema>;

/** 领取示例订单失败的稳定错误码：forbidden 来源不受信任、unavailable 服务不可用、rate_limited 超限。 */
export const demoSessionErrorSchema = z.object({
  status: z.enum(['forbidden', 'unavailable', 'rate_limited']),
  message: z.string()
});
