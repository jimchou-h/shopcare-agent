import { z } from 'zod';
import { chatErrorResponseSchema, chatResponseSchema } from './chat.js';
import { feedbackTokenSchema } from './feedback.js';

/**
 * 流式聊天事件契约。
 *
 * 阶段事件只携带可公开的稳定标识、状态与服务端实测耗时；
 * 正文增量只携带已经过服务端核验和脱敏的完整片段。出处随终态返回。
 */
export const CHAT_STREAM_HEADER = 'x-shopcare-stream';
/** 与服务端 tracing 的响应头一致，页面据此取 Trace ID。 */
export const TRACE_HEADER = 'x-shopcare-trace-id';
export const CHAT_STREAM_ACCEPT = 'text/event-stream';
export const CHAT_ANSWER_STREAM_HEADER = 'x-shopcare-answer-stream';

/** 阶段标识：与服务端 tracing 的阶段一一对应，页面据此本地化标签。 */
export const chatStageSchema = z.enum([
  'chat.guardrail',
  'chat.handoff',
  'chat.intent_route',
  'chat.policy_plan',
  'chat.route',
  'retrieval.candidates',
  'retrieval.rerank',
  'shadow.decision',
  'evidence.selection',
  'evidence.decision',
  'direct.answer',
  'cache.lookup',
  'generation.answer',
  'business.order_query',
  'business.exchange_confirm',
  'tool.orders_get_status'
]);

export type ChatStage = z.infer<typeof chatStageSchema>;

export const chatStageStatusSchema = z.enum(['running', 'completed', 'failed', 'cancelled']);

export type ChatStageStatus = z.infer<typeof chatStageStatusSchema>;

const stageAttributesSchema = z.record(
  z.string(),
  z.union([z.string(), z.number(), z.boolean(), z.array(z.string())])
);

export const chatStageEventSchema = z.object({
  type: z.literal('stage'),
  /** 同一轮里的阶段实例序号，用于区分重试或重复阶段。 */
  sequence: z.number().int().nonnegative(),
  stage: chatStageSchema,
  status: chatStageStatusSchema,
  traceId: z.string().min(1),
  /** 服务端实测耗时；进行中的阶段不带该字段。 */
  durationMs: z.number().nonnegative().optional(),
  attributes: stageAttributesSchema
});

export const chatFinalEventSchema = z.object({
  type: z.literal('final'),
  traceId: z.string().min(1),
  /** 服务端从收到请求到结果就绪的整轮实测耗时。 */
  totalMs: z.number().nonnegative().optional(),
  /** 仅随可评价的已完成咨询返回，供当前页面提交反馈。 */
  feedbackToken: feedbackTokenSchema.optional(),
  response: chatResponseSchema
});

export const chatErrorEventSchema = z.object({
  type: z.literal('error'),
  traceId: z.string().min(1),
  error: chatErrorResponseSchema
});

export const chatAnswerDeltaEventSchema = z.object({
  type: z.literal('answer_delta'),
  traceId: z.string().min(1),
  text: z.string().min(1).max(2048)
});

export const chatStreamEventSchema = z.discriminatedUnion('type', [
  chatStageEventSchema,
  chatAnswerDeltaEventSchema,
  chatFinalEventSchema,
  chatErrorEventSchema
]);

export type ChatStreamEvent = z.infer<typeof chatStreamEventSchema>;
