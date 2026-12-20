import { z } from 'zod';

/**
 * 本目录只定义评测侧样本契约。期望值与判分条件留在断言侧，
 * 交给被测方的输入由 toIntentModelInput 显式白名单构造。
 */
export const INTENT_LABELS = [
  'policy',
  'exchange',
  'address',
  'return_request',
  'handoff',
  'order_query',
  'product_qa',
  'product_policy_qa',
  'clarify'
] as const;

export type IntentLabel = (typeof INTENT_LABELS)[number];

export const FLOW_STATES = ['none', 'exchange', 'address', 'return_request'] as const;
export const INTENT_GROUPS = ['core', 'near_neighbor'] as const;
export const POLICY_GROUPS = ['answered', 'no_evidence', 'diagnosis'] as const;

export type IntentGroup = (typeof INTENT_GROUPS)[number];
export type PolicyGroup = (typeof POLICY_GROUPS)[number];

/** 与正式分类器一致：只允许已核实的咨询类型与公开标识。 */
export const intentContextHintSchema = z
  .object({
    kind: z.enum(['product', 'joint', 'policy']),
    model: z.string().min(1).optional(),
    policyTopic: z.string().min(1).optional()
  })
  .strict();
export type IntentContextHint = z.infer<typeof intentContextHintSchema>;

export const intentSampleSchema = z
  .object({
    id: z.string().regex(/^intent-[a-z0-9][a-z0-9-]*$/),
    subset: z.literal('dev'),
    group: z.enum(INTENT_GROUPS),
    question: z.string().min(1),
    flowState: z.enum(FLOW_STATES),
    hasSession: z.boolean(),
    contextHint: intentContextHintSchema.optional(),
    expectation: z
      .object({ label: z.enum(INTENT_LABELS) })
      .strict()
  })
  .strict();

export const intentDatasetSchema = z
  .object({
    version: z.literal('intent-dev-v1'),
    description: z.string().min(1),
    samples: z.array(intentSampleSchema).min(1)
  })
  .strict()
  .superRefine((dataset, context) => {
    const seen = new Set<string>();
    dataset.samples.forEach((sample, index) => {
      if (seen.has(sample.id)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['samples', index, 'id'],
          message: `重复样本 ID：${sample.id}`
        });
      }
      seen.add(sample.id);
    });
  });

const policyGroupEntrySchema = z
  .object({
    sampleId: z.string().regex(/^policy-[a-z0-9][a-z0-9-]*$/),
    group: z.enum(POLICY_GROUPS)
  })
  .strict();

export const policyGroupManifestSchema = z
  .object({
    version: z.literal('policy-groups-v1'),
    sourceDatasetVersion: z.literal('v1'),
    subset: z.literal('dev'),
    kind: z.literal('policy'),
    description: z.string().min(1),
    samples: z.array(policyGroupEntrySchema).min(1)
  })
  .strict()
  .superRefine((manifest, context) => {
    const seen = new Set<string>();
    manifest.samples.forEach((entry, index) => {
      if (seen.has(entry.sampleId)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['samples', index, 'sampleId'],
          message: `重复政策样本 ID：${entry.sampleId}`
        });
      }
      seen.add(entry.sampleId);
    });
  });

export type IntentSample = z.infer<typeof intentSampleSchema>;
export type IntentDataset = z.infer<typeof intentDatasetSchema>;
export type PolicyGroupEntry = z.infer<typeof policyGroupEntrySchema>;
export type PolicyGroupManifest = z.infer<typeof policyGroupManifestSchema>;

/** 分类器实际接收的字段；不含 ID、分组或期望标签。 */
export type IntentModelInput = Pick<IntentSample, 'question' | 'flowState' | 'hasSession' | 'contextHint'>;

export function toIntentModelInput(sample: IntentSample): IntentModelInput {
  return {
    question: sample.question,
    flowState: sample.flowState,
    hasSession: sample.hasSession,
    ...(sample.contextHint === undefined ? {} : { contextHint: sample.contextHint })
  };
}

/** 判分状态：执行错误与未执行保留在预定分母内，不并入通过或业务失败。 */
export const VERDICTS = ['passed', 'failed', 'execution_error', 'not_executed', 'needs_review'] as const;
export type Verdict = (typeof VERDICTS)[number];

/** 意图套件的失败原因；错标签与执行故障分开，便于逐题定位。 */
export const INTENT_FAILURE_KINDS = [
  'wrong_label',
  'not_called',
  'invalid_structure',
  'timeout',
  'upstream_error',
  'unmatched_fixture',
  'budget_exhausted',
  'model_mismatch',
  'blocked_destination',
  'aborted',
  'http_auth',
  'http_rate_limited',
  'http_5xx'
] as const;
export type IntentFailureKind = (typeof INTENT_FAILURE_KINDS)[number];
