import { z } from 'zod';

/**
 * 单诉求政策意图的设计契约。
 *
 * 运行时一律从 `unknown` 经严格 schema 解析：供应商输出、评测文件与外部输入
 * 都不能直接信任。字段与 change design 保持一致，避免两套口径漂移。
 */

export const topicSchema = z.enum(['return', 'refund']);

export const matterSchema = z.enum([
  'return_condition',
  'refund_initiation',
  'refund_arrival',
  'refund_destination',
  'partial_refund',
  'refund_fee'
]);

export const policyObjectSchema = z.enum([
  'item',
  'packaging',
  'accessory',
  'gift',
  'refund',
  'payment_account',
  'fee'
]);

export const conditionSchema = z.discriminatedUnion('key', [
  z.object({ key: z.literal('inspection'), value: z.enum(['passed', 'pending']) }).strict(),
  z.object({ key: z.literal('return_extent'), value: z.enum(['partial', 'full']) }).strict(),
  z.object({
    key: z.literal('shipment_context'),
    value: z.enum(['domestic', 'cross_border'])
  }).strict()
]);

export const sourceSpanSchema = z
  .object({
    start: z.number().int().nonnegative(),
    end: z.number().int().nonnegative(),
    quote: z.string().min(1)
  })
  .strict();

const grounded = <T extends z.ZodTypeAny>(value: T) =>
  z.object({ value, source: sourceSpanSchema }).strict();

const intentBase = {
  question: sourceSpanSchema,
  conditions: z.array(grounded(conditionSchema)),
  background: z.array(sourceSpanSchema),
  negatedMatters: z.array(grounded(matterSchema))
} as const;

// 共享字段必须并入每个分支：交集会让 strict 分支互相把对方字段当成未知字段。
export const questionIntentSchema = z.discriminatedUnion('state', [
  z
    .object({
      ...intentBase,
      state: z.literal('resolved'),
      topic: grounded(topicSchema),
      matter: grounded(matterSchema),
      objects: z.array(grounded(policyObjectSchema))
    })
    .strict(),
  z
    .object({
      ...intentBase,
      state: z.literal('unknown'),
      reason: z.enum(['no_supported_matter', 'missing_context'])
    })
    .strict(),
  z
    .object({
      ...intentBase,
      state: z.literal('ambiguous'),
      reason: z.literal('conflicting_matter')
    })
    .strict()
]);

export const verifiedIntentSchema = z
  .object({
    intent: questionIntentSchema,
    basis: z.enum(['rule_verified', 'model_proposed'])
  })
  .strict();

export const singlePolicyPlanSchema = z
  .object({ id: z.literal('q1'), verified: verifiedIntentSchema })
  .strict();

export const capabilitySchema = z
  .object({
    clauseId: z.string().min(1),
    corpusVersion: z.string().min(1),
    topic: topicSchema,
    matter: matterSchema.exclude(['refund_fee']),
    objects: z.array(policyObjectSchema),
    requires: z.array(conditionSchema)
  })
  .strict();

export const capabilityFileSchema = z
  .object({
    schemaVersion: z.literal(1),
    corpusVersion: z.string().min(1),
    entries: z.array(capabilitySchema)
  })
  .strict();

export type Topic = z.infer<typeof topicSchema>;
export type Matter = z.infer<typeof matterSchema>;
export type PolicyObject = z.infer<typeof policyObjectSchema>;
export type Condition = z.infer<typeof conditionSchema>;
export type SourceSpan = z.infer<typeof sourceSpanSchema>;
export type QuestionIntent = z.infer<typeof questionIntentSchema>;
export type VerifiedIntent = z.infer<typeof verifiedIntentSchema>;
export type SinglePolicyPlan = z.infer<typeof singlePolicyPlanSchema>;
export type Capability = z.infer<typeof capabilitySchema>;
