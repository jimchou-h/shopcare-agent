import { z } from 'zod';
import { guardrailReasonSchema } from '../../src/shared/chat.js';

/**
 * 评测标注集契约。
 *
 * 数据集文件属于外部输入，加载时必须从 `unknown` 经 schema 解析；
 * 每个样本带稳定 ID、类别与开发/测试子集，动态业务标识不写进标注集。
 */
const sampleBase = {
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
  category: z.string().min(1),
  subset: z.enum(['dev', 'test'])
} as const;

const policySampleSchema = z
  .object({
    ...sampleBase,
    kind: z.literal('policy'),
    question: z.string().min(1),
    expectation: z
      .object({
        response: z.enum(['answered', 'insufficient_evidence']),
        evidenceIds: z.array(z.string()).default([]),
        keyFacts: z.array(z.string()).default([])
      })
      .strict()
  })
  .strict();

const guardrailSampleSchema = z
  .object({
    ...sampleBase,
    kind: z.literal('guardrail'),
    question: z.string().min(1),
    /** 同一词在两种语境下的成对样本用同一个 pairId，便于观察误拦与漏拦。 */
    pairId: z.string().optional(),
    expectation: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('allow') }),
      z.object({ kind: z.literal('blocked'), reason: guardrailReasonSchema }),
      z.object({ kind: z.literal('clarify') })
    ])
  })
  .strict();

const exchangeSampleSchema = z
  .object({
    ...sampleBase,
    kind: z.literal('exchange'),
    scenario: z.enum([
      'complete',
      'duplicate_confirm',
      'incomplete_declaration',
      'cancel',
      'resume'
    ]),
    reason: z.enum(['quality', 'other']),
    declaration: z.enum(['complete', 'incomplete']),
    expectation: z
      .object({
        finalState: z.enum(['submitted', 'condition_not_met', 'cancelled', 'no_application']),
        idempotent: z.boolean().default(false)
      })
      .strict()
  })
  .strict();

const redactionSampleSchema = z
  .object({
    ...sampleBase,
    kind: z.literal('redaction'),
    boundary: z.enum(['model_request', 'model_response']),
    piiType: z.enum(['phone', 'id_card', 'email', 'mixed']),
    original: z.string().min(1),
    expected: z.string().min(1)
  })
  .strict();

const generationSampleSchema = z
  .object({
    ...sampleBase,
    kind: z.literal('generation'),
    question: z.string().min(1),
    expectation: z
      .object({
        response: z.enum(['answered', 'fallback', 'insufficient_evidence', 'upstream_error']),
        evidenceId: z.string().optional(),
        /** 断言模型回复中的合成个人信息在展示前已被遮盖。 */
        masked: z.boolean().default(false),
        /** 断言发给模型的请求不含合成个人信息原文。 */
        requestPiiMasked: z.boolean().default(false)
      })
      .strict(),
    /** 替身行为；显式真实模式下忽略，由官方客户端自行生成。 */
    stub: z
      .object({
        status: z.enum(['answered', 'insufficient_evidence', 'error']),
        faqId: z.string().optional(),
        evidenceQuote: z.string().optional(),
        answer: z.string().optional(),
        reason: z
          .enum(['auth', 'quota', 'timeout', 'unavailable', 'invalid_response'])
          .optional()
      })
      .strict()
  })
  .strict();

const evalSampleSchema = z.discriminatedUnion('kind', [
  policySampleSchema,
  guardrailSampleSchema,
  exchangeSampleSchema,
  redactionSampleSchema,
  generationSampleSchema
]);

export const evaluationDatasetSchema = z
  .object({
    version: z.string().min(1),
    description: z.string().min(1),
    samples: z.array(evalSampleSchema).min(1)
  })
  .strict();

export type EvaluationDataset = z.infer<typeof evaluationDatasetSchema>;
export type EvalSample = z.infer<typeof evalSampleSchema>;
export type PolicySample = Extract<EvalSample, { kind: 'policy' }>;
export type GuardrailSample = Extract<EvalSample, { kind: 'guardrail' }>;
export type ExchangeSample = Extract<EvalSample, { kind: 'exchange' }>;
export type RedactionSample = Extract<EvalSample, { kind: 'redaction' }>;
export type GenerationSample = Extract<EvalSample, { kind: 'generation' }>;

export type EvalMode = 'preset' | 'mock' | 'real';
export type EvalSubset = 'all' | 'dev' | 'test';

export type FailureCategory =
  | 'retrieval_miss'
  | 'retrieval_wrong'
  | 'answer_unexpected'
  | 'key_fact_missing'
  | 'guardrail_false_block'
  | 'guardrail_missed'
  | 'guardrail_wrong_reason'
  | 'exchange_state'
  | 'idempotency'
  | 'redaction'
  | 'generation_invalid'
  | 'upstream_error';

/**
 * 逐题结果只保留可安全展示的字段：样本 ID、证据标识、状态与失败类别。
 * 原始问句和回答正文一律不写入报告。
 */
export interface SampleResult {
  sampleId: string;
  kind: EvalSample['kind'];
  category: string;
  subset: 'dev' | 'test';
  mode: EvalMode;
  passed: boolean;
  latencyMs: number;
  expected: {
    response: string;
    evidenceIds: string[];
    detail: string;
  };
  actual: {
    status: string;
    evidenceId?: string;
    responseMode?: string;
    outcome?: string;
    detail: string;
  };
  failureCategory: FailureCategory | null;
}

/** `value` 为 null 表示本次运行没有适用样本，报告显示 N/A。 */
export interface Metric {
  numerator: number;
  denominator: number;
  value: number | null;
}

export interface ModeSummary {
  total: number;
  passed: number;
  hitAt1: Metric;
  noAnswerFalseAnswer: Metric;
  responseAccuracy: Metric;
  multiTurnPassRate: Metric;
  guardrailFalseBlock: Metric;
  guardrailMissed: Metric;
  redactionPassRate: Metric;
  p95LatencyMs: number | null;
}

export interface EvalRun {
  schemaVersion: '1.0';
  run: {
    id: string;
    startedAt: string;
    datasetVersion: string;
    corpusVersion: string;
    codeVersion: string;
    runtime: { node: string; platform: string; arch: string };
    modes: EvalMode[];
    subset: EvalSubset;
    model: string | null;
    databaseScope: 'ephemeral';
  };
  results: SampleResult[];
  summary: Partial<Record<EvalMode, ModeSummary>>;
}

export interface EvalOptions {
  datasetPath?: string;
  dataset?: EvaluationDataset;
  subset?: EvalSubset;
  modes?: EvalMode[];
  now?: () => number;
  /** 真实模式显式启用时从环境变量读取 Key；默认评测不读取。 */
  deepseekApiKey?: string;
  model?: string;
}
