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
import { demoOrderDetailsSchema, orderItemSchema } from './orders.js';
import {
  afterSalesOperationSchema,
  afterSalesSwitchActionSchema,
  hasAfterSalesSwitchActionType,
  isPurchaseAction,
  purchaseActionSchema,
  purchaseInteractionIdSchema,
  purchaseLookupActionSchema,
  purchaseQueryResponseSchema
} from './purchases.js';
import { handoffTicketSchema } from './handoff.js';
import { returnFlowActionSchema, returnFlowResponseSchema } from './returns.js';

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
    value: z.enum(['quality', 'other']),
    /**
     * 仅在「其他原因」动作中允许的选填说明。服务端统一 trim、校验长度与敏感信息；
     * 这里只约束类型，空串按未填处理，超限与非 other 夹带在共用入口显式拒绝。
     */
    reasonNote: z.string().trim().optional()
  }),
  z.object({
    type: z.literal('exchange_declaration'),
    interactionId: z.string().trim().min(1),
    value: z.enum(['complete', 'incomplete'])
  }),
  z.object({
    type: z.literal('exchange_edit_reason'),
    /**
     * 申报卡携带当前交互标识，有效摘要携带当前确认标识，严格二选一。
     * 两者都只用于核对要撤销的进度，确认标识绝不用于提交申请。
     * 二选一与禁止夹带新字段由服务端在原始报文上复核，zod 只做基础类型约束。
     */
    interactionId: z.string().trim().min(1).optional(),
    confirmationId: z.string().trim().min(1).optional()
  })
]);

export type ExchangeFlowAction = z.infer<typeof exchangeFlowActionSchema>;

export const addressDemoSelectionSchema = z.object({
  type: z.literal('address_select_demo'),
  interactionId: z.string().trim().min(1),
  optionId: z.string().trim().min(1).max(64)
});

/** 地址选项动作只携带选项和交互标识，地址数据由服务端给出。 */
export const addressFlowActionSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('address_select_order'),
    interactionId: z.string().trim().min(1),
    orderId: z.string().trim().min(1)
  }),
  addressDemoSelectionSchema
]);

export type AddressFlowAction = z.infer<typeof addressFlowActionSchema>;

/**
 * 双诉求响应版本。浏览器只能显式请求 v2，服务端开关关闭时仍然返回既有结构。
 * 结构化办理动作不能协商该版本，避免把政策拆分带进写入流程。
 */
export const policyResponseVersionSchema = z.literal(2);
export type PolicyResponseVersion = z.infer<typeof policyResponseVersionSchema>;

/** 服务端分配的政策子项标识；模型不得自行生成页面标签或 ID。 */
export const policyItemIdSchema = z.enum(['q1', 'q2']);
export type PolicyItemId = z.infer<typeof policyItemIdSchema>;

/** 问答接口的请求体：文本问题或结构化换货动作，至少提供一项。 */
export const chatRequestSchema = z
  .object({
    question: z
      .string({ error: '请输入售后问题。' })
      .trim()
      .min(1, { message: '请输入售后问题。' })
      .optional(),
    action: z.union([
      exchangeFlowActionSchema,
      addressFlowActionSchema,
      returnFlowActionSchema,
      purchaseActionSchema,
      afterSalesSwitchActionSchema
    ]).optional(),
    policyResponseVersion: policyResponseVersionSchema.optional()
  })
  // 至少提供一项：纯动作（换货按钮）或纯文本都合法，但两者皆空必须拒绝，
  // 否则请求既无法进入换货状态机，也无法进入问答，页面会拿到无意义的响应。
  .refine((value) => value.question !== undefined || value.action !== undefined, {
    message: '请输入售后问题。'
  })
  // v2 只描述政策文本的响应结构；动作请求带上它属于无效请求。
  .refine((value) => value.policyResponseVersion === undefined || value.action === undefined, {
    message: '办理动作不支持多诉求响应。'
  })
  .refine((value) => value.question === undefined || !isPurchaseAction(value.action), {
    message: '请单独提交购买查询或商品明细操作。'
  })
  .refine((value) => value.question === undefined || !hasAfterSalesSwitchActionType(value.action), {
    message: '请单独提交售后切换操作。'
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

/**
 * 闲聊与投诉引导：服务端固定短答，一次展示。
 * 严格限定三个字段，不携带政策出处、反馈凭据、订单详情或办理动作。
 */
export const conversationResponseSchema = z.strictObject({
  status: z.literal('conversation'),
  kind: z.enum(['chitchat', 'complaint']),
  message: z.string().trim().min(1)
});

export type ConversationResponse = z.infer<typeof conversationResponseSchema>;

/**
 * 明确要求转人工但当前部署未提供交接能力：只给固定提示，不带政策出处或订单详情。
 */
export const handoffResponseSchema = z.object({
  status: z.literal('handoff'),
  message: z.string(),
  outcome: z.literal('session_required')
}).or(z.object({
  status: z.literal('handoff'),
  message: z.string(),
  outcome: z.literal('ticket'),
  ticket: handoffTicketSchema
}));

export type HandoffResponse = z.infer<typeof handoffResponseSchema>;

/** 本轮受控体谅短句的固定模板；只随已分类成功的单政策与查单结果返回。 */
export const SUPPORT_MESSAGE_TEMPLATES = {
  frustration: '抱歉让你费心了。',
  anger: '很抱歉给你带来不好的体验。'
} as const;

export const supportMessageSchema = z.enum([
  SUPPORT_MESSAGE_TEMPLATES.frustration,
  SUPPORT_MESSAGE_TEMPLATES.anger
]);

export type SupportMessage = z.infer<typeof supportMessageSchema>;

/** 本轮实际采用的回答来源：预置、已审核问法直答、模型生成或上游失败后的预置降级。 */
export const chatModeSchema = z.enum(['preset', 'direct', 'generated', 'fallback']);

export type ChatMode = z.infer<typeof chatModeSchema>;

// 字段保持可选，兼容已经归档的问答契约；当前服务在回答中显式返回来源。
const answeredChatResponseSchema = z.object({
  status: z.literal('answered'),
  answer: z.string(),
  source: faqSourceSchema,
  sources: z.array(faqSourceSchema).min(2).optional(),
  mode: chatModeSchema.optional(),
  purchaseAction: purchaseLookupActionSchema.optional(),
  /** 仅服务端按当轮情绪模板选出的固定短句；缺失表示本轮无附加措辞。 */
  supportMessage: supportMessageSchema.optional()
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
    order: demoOrderDetailsSchema,
    purchaseInteractionId: purchaseInteractionIdSchema.optional(),
    /** 已受理的换货申请；查单时一并返回，刷新页面也能恢复回执。 */
    exchange: exchangeApplicationSchema.optional(),
    exchanges: z.array(exchangeApplicationSchema).optional(),
    /** 仅已分类且查到本人订单时，按当轮情绪附加的固定短句。 */
    supportMessage: supportMessageSchema.optional()
  }),
  z.object({
    status: z.literal('order_query'),
    // 查单未命中的细分：not_found 查无此单；invalid_number 单号格式错误；
    // 其余均为引导类结果，只给文案、不携带任何订单详情。
    outcome: z.enum([
      'not_found',
      'number_required',
      'invalid_number',
      'session_required',
      'ask_separately',
      'query_hint',
      'tool_unavailable'
    ]),
    message: z.string()
  })
]);

/**
 * 对话内办理换货由服务端状态机推进，页面只展示当前步骤、摘要或结果。
 * 摘要复用与预览接口相同的结构与确认标识，提交仍走 `/api/exchange/confirm`。
 * exchangeFlowBase 是这组响应共用的 status 判别字段，页面据此确认这是一条换货流程消息。
 */
const exchangeFlowBase = { status: z.literal('exchange_flow') } as const;

/** 状态机推进中的当前步骤：携带 orderId 与 interactionId，页面据此渲染按钮并回传。 */
const exchangeFlowStepSchema = z.object({
  ...exchangeFlowBase,
  outcome: z.literal('step'),
  step: z.enum(['reason', 'declaration']),
  orderId: z.string(),
  item: orderItemSchema.optional(),
  /** 本轮步骤的交互标识；按钮提交时原样带回，服务端据此校验所属轮次。 */
  interactionId: z.string(),
  /**
   * 本轮接续时刚被替代的上一交互标识，由服务端权威给出。
   *
   * 仅同页、同访客、同订单、同一步恢复时附带，供页面迁移草稿；其它场景省略。
   * 页面不得提交该字段，它只用于关联、不参与授权。
   */
  replacesInteractionId: z.string().optional(),
  message: z.string(),
  reason: exchangeReasonSchema.optional(),
  /** 已记录的其他原因说明随步骤恢复回读，空值不生成该字段。 */
  reasonNote: z.string().optional(),
  options: z.array(z.string())
});

/** 信息收集完成后的待确认摘要，确认标识与预览接口一致，提交走 /api/exchange/confirm。 */
const exchangeFlowSummarySchema = z.object({
  ...exchangeFlowBase,
  outcome: z.literal('summary'),
  confirmationId: z.string(),
  expiresAt: z.number().int(),
  summary: exchangeSummarySchema
});

/** 订单不满足换货条件：给出原因和 FAQ 依据，不进入确认步骤。 */
const exchangeFlowIneligibleSchema = z.object({
  ...exchangeFlowBase,
  outcome: z.literal('ineligible'),
  reason: exchangeIneligibleReasonSchema,
  message: z.string(),
  sources: z.array(faqSourceSchema)
});

/** 同一订单已有申请时直接回执原申请，避免重复办理。 */
const exchangeFlowAlreadySubmittedSchema = z.object({
  ...exchangeFlowBase,
  outcome: z.literal('already_submitted'),
  application: exchangeApplicationSchema,
  message: z.string()
});

/** 用户取消办理：只回文案，不携带订单或申请详情。 */
const exchangeFlowCancelledSchema = z.object({
  ...exchangeFlowBase,
  outcome: z.literal('cancelled'),
  message: z.string()
});

/** 不推进状态的提示消息，例如补问或等待用户操作。 */
const exchangeFlowNoticeSchema = z.object({
  ...exchangeFlowBase,
  outcome: z.literal('notice'),
  message: z.string(),
  /**
   * 提示对应的生命周期原因；只有明确给出原因的提示才改变页面卡片权限。
   * 当前仅「摘要过期」会顶替旧卡，普通确认提示不使当前卡失效。
   */
  lifecycleReason: z.literal('expired').optional()
});

/** 缺少会话令牌时无法归属订单，先引导领取示例订单。 */
const exchangeFlowSessionRequiredSchema = z.object({
  ...exchangeFlowBase,
  outcome: z.literal('session_required'),
  message: z.string()
});

/** 换货办理的全部结果按 outcome 判别；页面只按当前 outcome 选择渲染分支。 */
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
  example: z.string().optional(),
  options: z.array(z.object({ id: z.string(), label: z.string() })).optional()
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
 * 双诉求响应中的单个政策结果。
 *
 * 状态与原因码都是服务端固定枚举；页面只按它们选择文案，不解析模型自由文本。
 * answered 带已校验正文与出处；insufficient/unavailable 只带稳定原因，不给政策结论。
 */
export const policyItemSchema = z.discriminatedUnion('status', [
  z.object({
    id: policyItemIdSchema,
    label: z.string(),
    status: z.literal('answered'),
    answer: z.string(),
    source: faqSourceSchema,
    mode: z.literal('generated')
  }),
  z.object({
    id: policyItemIdSchema,
    label: z.string(),
    status: z.literal('insufficient_evidence'),
    message: z.string(),
    reason: z.enum(['no_evidence', 'capability_missing', 'missing_context', 'invalid_evidence'])
  }),
  z.object({
    id: policyItemIdSchema,
    label: z.string(),
    status: z.literal('unavailable'),
    message: z.string(),
    reason: z.enum([
      'retrieval_timeout',
      'retrieval_unavailable',
      'generation_timeout',
      'generation_unavailable',
      'invalid_generation',
      'invalid_item'
    ])
  })
]);

export type PolicyItem = z.infer<typeof policyItemSchema>;

/**
 * 仅在服务端启用且客户端显式协商时出现的双子项响应。
 * 两项都存在，即使同时失败也用本结构，让页面能按原问顺序展示。
 */
export const multiPolicyResponseSchema = z.object({
  status: z.literal('multi_policy'),
  schemaVersion: z.literal(2),
  items: z.tuple([policyItemSchema, policyItemSchema])
});

export type MultiPolicyResponse = z.infer<typeof multiPolicyResponseSchema>;

/**
 * 问答接口的响应契约，页面也用它在渲染前校验外部输入。
 * 只有结构完整时才进入对应渲染分支，避免异常响应在渲染出处或订单时崩溃。
 * 查单结果本身按 `outcome` 判别，这里用普通联合承载它与政策回答。
 */
const afterSalesSwitchStepSchema = z.enum(['reason', 'declaration', 'confirmation']);
const afterSalesSwitchItemSchema = z.object({
  operation: afterSalesOperationSchema,
  orderId: z.string(),
  purchasedAt: z.number(),
  item: orderItemSchema
});

export const afterSalesSwitchResponseSchema = z.discriminatedUnion('outcome', [
  z.object({
    status: z.literal('after_sales_switch'),
    outcome: z.literal('proposal'),
    proposalId: purchaseInteractionIdSchema,
    expiresAt: z.number(),
    sourceFlow: afterSalesSwitchItemSchema.extend({ step: afterSalesSwitchStepSchema }),
    targetFlow: afterSalesSwitchItemSchema,
    message: z.string()
  }),
  z.object({
    status: z.literal('after_sales_switch'),
    outcome: z.literal('switched'),
    proposalId: purchaseInteractionIdSchema,
    firstWrite: z.boolean(),
    message: z.string(),
    current: z.object({
      operation: afterSalesOperationSchema,
      step: afterSalesSwitchStepSchema.or(z.literal('order'))
    }).optional(),
    progress: z.union([exchangeFlowResponseSchema, returnFlowResponseSchema]).optional()
  }),
  z.object({
    status: z.literal('after_sales_switch'),
    outcome: z.enum(['kept', 'unavailable', 'ineligible', 'pending', 'same_target', 'choose_item']),
    message: z.string()
  })
]);

export type AfterSalesSwitchResponse = z.infer<typeof afterSalesSwitchResponseSchema>;

export const chatResponseSchema = z.union([
  afterSalesSwitchResponseSchema,
  answeredChatResponseSchema,
  insufficientEvidenceResponseSchema,
  orderQueryResponseSchema,
  purchaseQueryResponseSchema,
  exchangeFlowResponseSchema,
  addressFlowResponseSchema,
  returnFlowResponseSchema,
  chatBlockedResponseSchema,
  conversationResponseSchema,
  handoffResponseSchema,
  multiPolicyResponseSchema
]);

export type ChatResponse = z.infer<typeof chatResponseSchema>;

export const handoffResumeResponseSchema = z.discriminatedUnion('outcome', [
  z.object({
    outcome: z.literal('resumed'),
message: z.string(),
    response: z.union([exchangeFlowStepSchema, exchangeFlowSummarySchema, addressFlowStepSchema, addressFlowSummarySchema, returnFlowResponseSchema])
  }),
  z.object({ outcome: z.literal('needs_review'), message: z.string() }),
  z.object({ outcome: z.literal('chat_only'), message: z.string() })
]);
