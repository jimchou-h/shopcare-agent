import { z } from 'zod';
import { faqSourceSchema } from './faq.js';
import { DEMO_ORDER_ID_PATTERN } from './orders.js';

/**
 * 顾客提交的结构化收货地址。
 *
 * 全部为合成演示数据：姓名、电话、地区与详细地址由服务端本地校验和遮盖，
 * 不进入模型请求、日志或评测报告。
 */
export const shippingAddressSchema = z.object({
  recipient: z.string().trim().min(1),
  phone: z.string().trim().regex(/^1\d{10}$/, { message: '请输入 11 位手机号。' }),
  region: z.string().trim().min(1),
  detail: z.string().trim().min(1)
});

export type ShippingAddress = z.infer<typeof shippingAddressSchema>;

/** 未发货演示订单摘要；只含可公开的单号、商品与状态。 */
export const shippingOrderSchema = z.object({
  orderId: z.string().regex(DEMO_ORDER_ID_PATTERN),
  productName: z.string(),
  status: z.string()
});

export type ShippingOrder = z.infer<typeof shippingOrderSchema>;

/** 地址变更回执；当前业务终态只有「已提交」。 */
export const addressChangeSchema = z.object({
  changeId: z.string().regex(/^AD-[A-Z0-9]{12}$/),
  status: z.literal('submitted')
});

export type AddressChange = z.infer<typeof addressChangeSchema>;

/** 遮盖后的地址摘要：联系方式只显示掩码，地区与详细地址保留供顾客核对。 */
export const maskedAddressSchema = z.object({
  recipient: z.string(),
  maskedPhone: z.string(),
  region: z.string(),
  detail: z.string()
});

export type MaskedAddress = z.infer<typeof maskedAddressSchema>;

/** 待确认的地址变更摘要；confirmationId 是提交时的幂等标识。 */
export const addressChangeSummarySchema = z.object({
  order: shippingOrderSchema,
  address: maskedAddressSchema,
  sources: z.array(faqSourceSchema)
});

export type AddressChangeSummary = z.infer<typeof addressChangeSummarySchema>;

/** 确认请求只携带不透明的确认标识，订单与地址由服务端摘要还原。 */
export const addressConfirmRequestSchema = z.object({
  confirmationId: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9_-]{16,64}$/, { message: '确认标识格式不正确。' })
});

export type AddressConfirmRequest = z.infer<typeof addressConfirmRequestSchema>;

const addressConfirmBase = { status: z.literal('address_application') } as const;

const submittedAddressSchema = z.object({
  ...addressConfirmBase,
  outcome: z.literal('submitted'),
  change: addressChangeSchema
});

const addressConfirmNoticeSchema = z.object({
  ...addressConfirmBase,
  outcome: z.enum([
    'ineligible',
    'expired',
    'superseded',
    'invalid_confirmation',
    'not_found',
    'session_required'
  ]),
  message: z.string()
});

export const addressConfirmResponseSchema = z.discriminatedUnion('outcome', [
  submittedAddressSchema,
  addressConfirmNoticeSchema
]);

export type AddressConfirmResponse = z.infer<typeof addressConfirmResponseSchema>;

/** 地址接口稳定错误码，与业务结果分开表示。 */
export const addressErrorResponseSchema = z.object({
  status: z.enum(['invalid_request', 'forbidden', 'rate_limited', 'unavailable', 'handoff']),
  message: z.string()
});

export type AddressErrorResponse = z.infer<typeof addressErrorResponseSchema>;
