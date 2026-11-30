import { z } from 'zod';
import {
  addressChangeSchema,
  addressChangeSummarySchema,
  shippingOrderSchema
} from './address.js';
import {
  exchangeApplicationSchema,
  exchangeIneligibleReasonSchema,
  exchangeReasonSchema,
  exchangeSummarySchema
} from './exchange.js';
import { faqSourceSchema } from './faq.js';
import { demoOrderSchema } from './orders.js';

export { faqSourceSchema };

/**
 * 换货步骤按钮提交的结构化动作。
 *
 * 动作携带当前步骤的交互标识，服务端据此确认按钮属于本轮提问；
 * 过期按钮、跨轮或跨订单的标识不会推进办理。
 */
export const exchangeFlowActionSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('exchange_reason'),
    interactionId: z.string().trim().min(1),
    value: z.enum(['quality', 'other'])
  }),
  z.object({
    type: z.literal('exchange_declaration'),
    interactionId: z.string().trim().min(1),
    value: z.enum(['complete', 'incomplete'])
  })
]);

export type ExchangeFlowAction = z.infer<typeof exchangeFlowActionSchema>;

/** 改地址步骤按钮：选择当前访客的未发货订单，动作携带本轮交互标识。 */
export const addressFlowActionSchema = z.object({
  type: z.literal('address_select_order'),
  interactionId: z.string().trim().min(1),
  orderId: z.string().trim().min(1)
});

export type AddressFlowAction = z.infer<typeof addressFlowActionSchema>;

/** 问答接口的请求体：文本问题或结构化换货动作，至少提供一项。 */
export const chatRequestSchema = z
  .object({
    question: z
      .string({ required_error: '请输入售后问题。' })
      .trim()
      .min(1, { message: '请输入售后问题。' })
      .optional(),
    action: z.union([exchangeFlowActionSchema, addressFlowActionSchema]).optional()
  })
  .refine((value) => value.question !== undefined || value.action !== undefined, {
    message: '请输入售后问题。'
  });

/** 请求无法处理、生成服务不可用或来源不受信任时返回的稳定错误码，与业务结果区分。 */
export const chatErrorResponseSchema = z.object({
  status: z.enum(['invalid_request', 'upstream_error', 'forbidden', 'rate_limited']),
  message: z.string()
});

export type ChatErrorResponse = z.infer<typeof chatErrorResponseSchema>;

/**
 * 护栏拦截的稳定原因。注入类改写系统指令，跑题类明显超出售后范围；
 * 无法确定话题不拦截，继续走澄清路径。
 */
export const guardrailReasonSchema = z.enum(['prompt_injection', 'off_topic']);
export type GuardrailReason = z.infer<typeof guardrailReasonSchema>;

/** 拦截属于一次已处理的对话：HTTP 200 且给出可继续咨询的固定提示。 */
export const GUARDRAIL_BLOCKED_MESSAGE = '我可以帮你查询订单、办理换货或解答售后政策。';

export const chatBlockedResponseSchema = z.object({
  status: z.literal('blocked'),
  reason: guardrailReasonSchema,
  message: z.string()
});

export type ChatBlockedResponse = z.infer<typeof chatBlockedResponseSchema>;

/** 本轮实际采用的回答来源：预置、模型生成或上游失败后的预置降级。 */
export const chatModeSchema = z.enum(['preset', 'generated', 'fallback']);

export type ChatMode = z.infer<typeof chatModeSchema>;

// 字段保持可选，兼容已经归档的问答契约；当前服务在回答中显式返回来源。
const answeredChatResponseSchema = z.object({
  status: z.literal('answered'),
  answer: z.string(),
  source: faqSourceSchema,
  mode: chatModeSchema.optional()
});

/** 证据不足时只返回引导文案，不携带任何政策结论或引用。 */
const insufficientEvidenceResponseSchema = z.object({
  status: z.literal('insufficient_evidence'),
  message: z.string(),
  mode: chatModeSchema.optional()
});

/**
 * 查单由服务端确定性处理，结果与模型生成的政策回答分开表示。
 * `found` 携带订单摘要；其余结果只带引导文案，不携带任何订单详情。
 */
export const orderQueryResponseSchema = z.discriminatedUnion('outcome', [
  z.object({
    status: z.literal('order_query'),
    outcome: z.literal('found'),
    order: demoOrderSchema,
    /** 已受理的换货申请；查单时一并返回，刷新页面也能恢复回执。 */
    exchange: exchangeApplicationSchema.optional()
  }),
  z.object({
    status: z.literal('order_query'),
    outcome: z.enum([
      'not_found',
      'number_required',
      'invalid_number',
      'session_required',
      'ask_separately',
      'query_hint'
    ]),
    message: z.string()
  })
]);

/**
 * 对话内办理换货由服务端状态机推进，页面只展示当前步骤、摘要或结果。
 * 摘要复用与预览接口相同的结构与确认标识，提交仍走 `/api/exchange/confirm`。
 */
const exchangeFlowBase = { status: z.literal('exchange_flow') } as const;

const exchangeFlowStepSchema = z.object({
  ...exchangeFlowBase,
  outcome: z.literal('step'),
  step: z.enum(['reason', 'declaration']),
  orderId: z.string(),
  /** 本轮步骤的交互标识；按钮提交时原样带回，服务端据此校验所属轮次。 */
  interactionId: z.string(),
  message: z.string(),
  reason: exchangeReasonSchema.optional(),
  options: z.array(z.string())
});

const exchangeFlowSummarySchema = z.object({
  ...exchangeFlowBase,
  outcome: z.literal('summary'),
  confirmationId: z.string(),
  expiresAt: z.number().int(),
  summary: exchangeSummarySchema
});

const exchangeFlowIneligibleSchema = z.object({
  ...exchangeFlowBase,
  outcome: z.literal('ineligible'),
  reason: exchangeIneligibleReasonSchema,
  message: z.string(),
  sources: z.array(faqSourceSchema)
});

const exchangeFlowAlreadySubmittedSchema = z.object({
  ...exchangeFlowBase,
  outcome: z.literal('already_submitted'),
  application: exchangeApplicationSchema,
  message: z.string()
});

const exchangeFlowCancelledSchema = z.object({
  ...exchangeFlowBase,
  outcome: z.literal('cancelled'),
  message: z.string()
});

const exchangeFlowNoticeSchema = z.object({
  ...exchangeFlowBase,
  outcome: z.literal('notice'),
  message: z.string()
});

const exchangeFlowSessionRequiredSchema = z.object({
  ...exchangeFlowBase,
  outcome: z.literal('session_required'),
  message: z.string()
});

export const exchangeFlowResponseSchema = z.discriminatedUnion('outcome', [
  exchangeFlowStepSchema,
  exchangeFlowSummarySchema,
  exchangeFlowIneligibleSchema,
  exchangeFlowAlreadySubmittedSchema,
  exchangeFlowCancelledSchema,
  exchangeFlowNoticeSchema,
  exchangeFlowSessionRequiredSchema
]);

export type ExchangeFlowResponse = z.infer<typeof exchangeFlowResponseSchema>;

/**
 * 对话内办理改地址由服务端流程推进；页面只展示订单选择、遮盖摘要或结果。
 * 提交走独立的地址确认接口，摘要的确认标识只由服务端生成。
 */
const addressFlowBase = { status: z.literal('address_flow') } as const;

const addressFlowStepSchema = z.object({
  ...addressFlowBase,
  outcome: z.literal('step'),
  step: z.enum(['address']),
  order: shippingOrderSchema,
  interactionId: z.string(),
  message: z.string(),
  example: z.string().optional()
});

const addressFlowSummarySchema = z.object({
  ...addressFlowBase,
  outcome: z.literal('summary'),
  confirmationId: z.string(),
  expiresAt: z.number().int(),
  summary: addressChangeSummarySchema
});

const addressFlowChangedSchema = z.object({
  ...addressFlowBase,
  outcome: z.literal('already_changed'),
  change: addressChangeSchema,
  message: z.string()
});

const addressFlowRejectedSchema = z.object({
  ...addressFlowBase,
  outcome: z.enum(['ineligible', 'cancelled', 'notice', 'session_required']),
  message: z.string()
});

export const addressFlowResponseSchema = z.discriminatedUnion('outcome', [
  addressFlowStepSchema,
  addressFlowSummarySchema,
  addressFlowChangedSchema,
  addressFlowRejectedSchema
]);

export type AddressFlowResponse = z.infer<typeof addressFlowResponseSchema>;

/**
 * 问答接口的响应契约，页面也用它在渲染前校验外部输入。
 * 只有结构完整时才进入对应渲染分支，避免异常响应在渲染出处或订单时崩溃。
 * 查单结果本身按 `outcome` 判别，这里用普通联合承载它与政策回答。
 */
export const chatResponseSchema = z.union([
  answeredChatResponseSchema,
  insufficientEvidenceResponseSchema,
  orderQueryResponseSchema,
  exchangeFlowResponseSchema,
  addressFlowResponseSchema,
  chatBlockedResponseSchema
]);

export type ChatResponse = z.infer<typeof chatResponseSchema>;
