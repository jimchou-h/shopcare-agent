import { z } from 'zod';
import { faqSourceSchema } from './faq.js';
import { DEMO_ORDER_ID_PATTERN, demoOrderDetailsSchema, orderItemSchema } from './orders.js';

const interactionId = z.string().trim().min(1).max(64);
const orderId = z.string().regex(DEMO_ORDER_ID_PATTERN);
const applicationId = z.string();
const reason = z.enum(['no_reason', 'quality', 'other']);
const condition = z.enum(['complete', 'incomplete']);

export const returnFlowActionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('return_start') }),
  z.object({ type: z.literal('return_resume') }),
  z.object({ type: z.literal('return_cancel'), interactionId }),
  z.object({ type: z.literal('return_order'), interactionId, orderId, itemId: orderItemSchema.shape.itemId.optional() }),
  z.object({ type: z.literal('return_reason'), interactionId, value: reason }),
  z.object({ type: z.literal('return_declaration'), interactionId, value: condition })
]);
export type ReturnFlowAction = z.infer<typeof returnFlowActionSchema>;

/** 对已由本站请求契约校验过的动作分派退货行为。 */
export function isReturnFlowAction(action: { type: string }): action is ReturnFlowAction {
  return action.type.startsWith('return_');
}

export const returnIneligibleReasonSchema = z.enum([
  'order_unavailable', 'not_signed', 'overdue', 'condition_not_met', 'exchange_exists'
]);
export type ReturnIneligibleReason = z.infer<typeof returnIneligibleReasonSchema>;

export const returnSummarySchema = z.object({
  orderId,
  productName: z.string(),
  item: orderItemSchema.optional(),
  reason: z.literal('no_reason'),
  reasonLabel: z.string(),
  condition: z.string(),
  shipping: z.string(),
  submissionNotice: z.string(),
  sources: z.array(faqSourceSchema)
});

const responseBase = { status: z.literal('return_flow') } as const;
const stepBase = { ...responseBase, outcome: z.literal('step'), message: z.string(), interactionId } as const;

/** 办理结果只展示当前访客的选择与步骤。 */
export const returnFlowResponseSchema = z.discriminatedUnion('outcome', [
  z.discriminatedUnion('step', [
    z.object({ ...stepBase, step: z.literal('order'), orders: z.array(demoOrderDetailsSchema) }),
    z.object({
      ...stepBase,
step: z.literal('reason'),
      orderId,
      item: orderItemSchema.optional(),
      options: z.array(z.object({ value: reason, label: z.string() }))
    }),
    z.object({
      ...stepBase,
step: z.literal('declaration'),
      orderId,
      item: orderItemSchema.optional(),
      options: z.array(z.object({ value: condition, label: z.string() }))
    })
  ]),
  z.object({
    ...responseBase,
    outcome: z.literal('summary'),
    interactionId,
    confirmationId: z.string().min(1),
    expiresAt: z.number().int(),
    summary: returnSummarySchema
  }),
  z.object({
    ...responseBase,
    outcome: z.literal('manual'),
    interactionId,
    orderId: orderId.optional(),
    item: orderItemSchema.optional(),
    message: z.string(),
    sources: z.array(faqSourceSchema)
  }),
  z.object({
    ...responseBase,
    outcome: z.literal('ineligible'),
    reason: returnIneligibleReasonSchema,
    message: z.string(),
    sources: z.array(faqSourceSchema)
  }),
  z.object({
    ...responseBase,
    outcome: z.literal('receipt'),
    applicationId,
    orderId: orderId.optional(),
    item: orderItemSchema.optional(),
    message: z.string()
  }),
  z.object({
    ...responseBase,
    outcome: z.literal('pending'),
    confirmationId: z.uuid(),
    orderId: orderId.optional(),
    item: orderItemSchema.optional(),
    message: z.string()
  }),
  z.object({
    ...responseBase,
    outcome: z.enum(['notice', 'session_required', 'cancelled']),
    message: z.string()
  })
]);
export type ReturnFlowResponse = z.infer<typeof returnFlowResponseSchema>;

/** 同源确认只接受当前摘要标识。订单、会话和申报由服务端读取。 */
export const returnConfirmRequestSchema = z.strictObject({
  confirmationId: z.uuid()
});
export type ReturnConfirmRequest = z.infer<typeof returnConfirmRequestSchema>;

export const returnSubmissionDenialSchema = z.enum([
  'confirmation_unavailable', 'session_required', 'handoff_active',
  'not_signed', 'overdue', 'exchange_exists', 'return_exists'
]);

const submittedReceiptSchema = z.object({
  status: z.literal('submitted'), applicationId, orderId: orderId.optional(), item: orderItemSchema.optional()
});

export const returnConfirmResponseSchema = z.discriminatedUnion('status', [
  submittedReceiptSchema,
  z.object({ status: z.literal('result_unknown'), message: z.string() }),
  z.object({
    status: z.literal('rejected'),
    reason: z.union([
      returnSubmissionDenialSchema,
      z.enum(['origin_not_allowed', 'invalid_request', 'rate_limited'])
    ]),
    message: z.string()
  })
]);
export type ReturnConfirmResponse = z.infer<typeof returnConfirmResponseSchema>;

export const returnReceiptParamsSchema = z.object({ applicationId: z.string().regex(/^RT-[0-9A-F]{18}$/) });
export const returnReceiptResponseSchema = z.discriminatedUnion('status', [
  submittedReceiptSchema,
  z.object({ status: z.literal('receipt_unavailable'), message: z.string() })
]);
export type ReturnReceiptResponse = z.infer<typeof returnReceiptResponseSchema>;
