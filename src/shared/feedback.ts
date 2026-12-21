import { z } from 'zod';

export const FEEDBACK_TOKEN_HEADER = 'x-shopcare-feedback-token';
export const FEEDBACK_ROUTE = '/api/chat/feedback';

export const feedbackTokenSchema = z.string().length(64).regex(/^[a-f0-9]{64}$/u);
export const feedbackReasonSchema = z.enum(['off_topic', 'incorrect', 'incomplete', 'unresolved', 'other']);
export type FeedbackReason = z.infer<typeof feedbackReasonSchema>;

/** 顾客提交固定原因。严格拒绝额外的诊断字段及自由文本。 */
export const feedbackRequestSchema = z.strictObject({
  feedbackToken: feedbackTokenSchema,
  reason: feedbackReasonSchema
});
export type FeedbackRequest = z.infer<typeof feedbackRequestSchema>;

export const feedbackResponseSchema = z.object({ status: z.literal('recorded') });
