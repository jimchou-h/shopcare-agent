import { z } from 'zod';
import { faqSourceSchema } from './faq.js';
import { DEMO_ORDER_ID_PATTERN, orderItemSchema } from './orders.js';

/** 换货原因只允许两种结构化取值，运费说明由服务端按原因给出。 */
export const exchangeReasonSchema = z.enum(['quality', 'other']);

export type ExchangeReason = z.infer<typeof exchangeReasonSchema>;

/** 其他原因说明的最大 Unicode 码点数；超限提示修改，不静默截断。 */
export const EXCHANGE_REASON_NOTE_MAX_CODEPOINTS = 200;

// 说明字段的固定错误文案：不回显违规原文，便于页面提示与修正。
export const EXCHANGE_REASON_NOTE_TOO_LONG_MESSAGE =
  `其他原因说明不能超过 ${EXCHANGE_REASON_NOTE_MAX_CODEPOINTS} 个字符，请修改后重试。`;
export const EXCHANGE_REASON_NOTE_ON_QUALITY_MESSAGE = '质量问题不能填写说明，请修改后重试。';
export const EXCHANGE_REASON_NOTE_WRONG_ACTION_MESSAGE =
  '说明只能在「其他原因」动作中填写，请修改后重试。';
export const EXCHANGE_ACTION_WITH_QUESTION_MESSAGE =
  '其他原因说明不能与聊天问题一起提交，请分开提交。';
export const EXCHANGE_REASON_NOTE_RESTRICTED_MESSAGE =
  '其他原因说明含有限制填写的个人信息，请删除后重试。';
/** 返回修改动作只撤销当前进度，不接受新原因、说明或申报。 */
export const EXCHANGE_EDIT_REASON_INVALID_MESSAGE =
  '返回修改只能携带当前申报或确认标识，不能夹带原因、说明或申报。';

/**
 * 顾客对商品现状的申报。服务端只按申报判断，无法核实实物；
 * 赠品是否齐全仅在订单含赠品时才有意义，演示订单没有赠品数据，因此不阻塞资格。
 */
export const exchangeDeclarationSchema = z.object({
  itemIntact: z.boolean(),
  accessoriesComplete: z.boolean(),
  originalPackaging: z.boolean(),
  giftComplete: z.boolean()
});

export type ExchangeDeclaration = z.infer<typeof exchangeDeclarationSchema>;

/** 演示换货申请编号：`EX-` 加 12 位英文字母或数字。 */
export const EXCHANGE_APPLICATION_ID_PATTERN = /^EX-[A-Z0-9]{12}$/;

/** 已受理的换货申请回执；当前业务终态只有「已提交」。 */
export const exchangeApplicationSchema = z.object({
  applicationId: z.string().regex(EXCHANGE_APPLICATION_ID_PATTERN),
  status: z.literal('submitted'),
  orderId: z.string().regex(DEMO_ORDER_ID_PATTERN).optional(),
  item: orderItemSchema.optional(),
  /** 其他原因说明仅在顾客填写且归属本人时出现；历史申请不含该字段。 */
  reasonNote: z.string().optional()
});

export type ExchangeApplication = z.infer<typeof exchangeApplicationSchema>;

/** 预览请求：订单归属、原因与商品申报共同决定资格。 */
export const exchangePreviewRequestSchema = z.object({
  // 先 trim 再 toUpperCase 归一化单号，使小写输入也能通过大写正则校验。
  orderId: z
    .string()
    .trim()
    .toUpperCase()
    .regex(DEMO_ORDER_ID_PATTERN, { message: '订单号格式不正确。' }),
  itemId: orderItemSchema.shape.itemId.optional(),
  reason: exchangeReasonSchema,
  declaration: exchangeDeclarationSchema
});

export type ExchangePreviewRequest = z.infer<typeof exchangePreviewRequestSchema>;

/** 确认请求只携带不透明的确认标识，订单、原因与申报由服务端摘要还原。 */
export const exchangeConfirmRequestSchema = z.object({
  confirmationId: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9_-]{16,64}$/, { message: '确认标识格式不正确。' })
});

/** 换货资格原因包含签收、期限、商品状态及已提交退货冲突。 */
export const exchangeIneligibleReasonSchema = z.enum([
  'not_signed',
  'overdue',
  'condition_not_met',
  'return_exists'
]);

export type ExchangeIneligibleReason = z.infer<typeof exchangeIneligibleReasonSchema>;

/** 预览接口所有响应共用的 status 判别字段。 */
const exchangePreviewBase = { status: z.literal('exchange_preview') } as const;

/** 运费承担方与说明；borneBy 区分商家承担与顾客承担，页面和对话消息共用同一结构。 */
export const exchangeShippingSchema = z.object({
  borneBy: z.enum(['merchant', 'customer']),
  note: z.string()
});

/** 待确认的换货申请摘要；对话内办理与预览接口返回同一结构。 */
export const exchangeSummarySchema = z.object({
  orderId: z.string(),
  productName: z.string(),
  item: orderItemSchema.optional(),
  reason: exchangeReasonSchema,
  reasonLabel: z.string(),
  shipping: exchangeShippingSchema,
  sources: z.array(faqSourceSchema),
  /** 仅「其他原因」有值时附带说明，空值与历史摘要不生成该字段。 */
  reasonNote: z.string().optional()
});

export type ExchangeSummary = z.infer<typeof exchangeSummarySchema>;

/** 预览成功时的待确认摘要；`confirmationId` 是提交时的幂等标识。 */
const eligiblePreviewSchema = z.object({
  ...exchangePreviewBase,
  outcome: z.literal('eligible'),
  confirmationId: z.string(),
  expiresAt: z.number().int(),
  summary: exchangeSummarySchema
});

/** 预览判定不符合资格：返回原因和 FAQ 依据，不生成确认标识。 */
const ineligiblePreviewSchema = z.object({
  ...exchangePreviewBase,
  outcome: z.literal('ineligible'),
  reason: exchangeIneligibleReasonSchema,
  message: z.string(),
  sources: z.array(faqSourceSchema)
});

/** 同一订单已有申请时，预览直接返回原回执。 */
const alreadySubmittedPreviewSchema = z.object({
  ...exchangePreviewBase,
  outcome: z.literal('already_submitted'),
  application: exchangeApplicationSchema
});

/** 无会话归属时不返回订单信息，先引导领取示例订单。 */
const sessionRequiredPreviewSchema = z.object({
  ...exchangePreviewBase,
  outcome: z.literal('session_required'),
  message: z.string()
});

/** 订单查不到时返回，不携带任何订单详情。 */
const notFoundPreviewSchema = z.object({
  ...exchangePreviewBase,
  outcome: z.literal('not_found'),
  message: z.string()
});

const itemRequiredPreviewSchema = z.object({
  ...exchangePreviewBase,
  outcome: z.literal('item_required'),
  message: z.string()
});

/**
 * 同单正在聊天办理时旧预览入口返回：先继续或取消原办理，不替换聊天进度。
 * 不携带任何摘要或确认标识，避免与对话中的可提交卡并存。
 */
const activeFlowPreviewSchema = z.object({
  ...exchangePreviewBase,
  outcome: z.literal('active_flow_in_progress'),
  message: z.string()
});

/** 预览结果按 outcome 判别：只有 eligible 带确认标识，其余分支均不可提交。 */
export const exchangePreviewResponseSchema = z.discriminatedUnion('outcome', [
  eligiblePreviewSchema,
  ineligiblePreviewSchema,
  alreadySubmittedPreviewSchema,
  sessionRequiredPreviewSchema,
  notFoundPreviewSchema,
  itemRequiredPreviewSchema,
  activeFlowPreviewSchema
]);

export type ExchangePreviewResponse = z.infer<typeof exchangePreviewResponseSchema>;

/** 确认接口所有响应共用的 status 判别字段。 */
const exchangeConfirmBase = { status: z.literal('exchange_application') } as const;

/** 确认成功；同一确认重试也返回同一申请编号。 */
const submittedApplicationSchema = z.object({
  ...exchangeConfirmBase,
  outcome: z.literal('submitted'),
  application: exchangeApplicationSchema
});

/** 确认阶段重新判定为不符合资格：原因和依据与预览阶段一致。 */
const ineligibleConfirmSchema = z.object({
  ...exchangeConfirmBase,
  outcome: z.literal('ineligible'),
  reason: exchangeIneligibleReasonSchema,
  message: z.string(),
  sources: z.array(faqSourceSchema)
});

/** 确认标识已过期，需重新预览获取新的标识。 */
const expiredConfirmSchema = z.object({
  ...exchangeConfirmBase,
  outcome: z.literal('expired'),
  message: z.string()
});

/** 该确认已被后续申请取代，旧标识不再受理，防止并发重复提交。 */
const supersededConfirmSchema = z.object({
  ...exchangeConfirmBase,
  outcome: z.literal('superseded'),
  message: z.string()
});

/** 格式合法但不存在的确认标识，服务端摘要无法还原申请内容。 */
const invalidConfirmationSchema = z.object({
  ...exchangeConfirmBase,
  outcome: z.literal('invalid_confirmation'),
  message: z.string()
});

/** 确认同样要求会话归属，避免跨访客提交他人确认标识。 */
const sessionRequiredConfirmSchema = z.object({
  ...exchangeConfirmBase,
  outcome: z.literal('session_required'),
  message: z.string()
});

/** 确认时订单已查不到，不返回订单详情。 */
const notFoundConfirmSchema = z.object({
  ...exchangeConfirmBase,
  outcome: z.literal('not_found'),
  message: z.string()
});

/** 确认结果按 outcome 判别：expired/superseded/invalid 均表示标识失效但语义不同，需分别提示。 */
export const exchangeConfirmResponseSchema = z.discriminatedUnion('outcome', [
  submittedApplicationSchema,
  ineligibleConfirmSchema,
  expiredConfirmSchema,
  supersededConfirmSchema,
  invalidConfirmationSchema,
  sessionRequiredConfirmSchema,
  notFoundConfirmSchema
]);

export type ExchangeConfirmResponse = z.infer<typeof exchangeConfirmResponseSchema>;

/** 换货接口的稳定错误码，与业务结果分开表示。 */
export const exchangeErrorResponseSchema = z.object({
  status: z.enum(['invalid_request', 'forbidden', 'rate_limited', 'unavailable', 'handoff']),
  message: z.string()
});

export type ExchangeErrorResponse = z.infer<typeof exchangeErrorResponseSchema>;
