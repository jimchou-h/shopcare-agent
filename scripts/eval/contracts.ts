import { z } from 'zod';
import { guardrailReasonSchema } from '../../src/shared/chat.js';
import type { RouteObserver } from '../../src/server/chat/retrieval-route.js';
import type { TraceRecord } from '../../src/server/tracing/index.js';
import type { PolicyDiagnosis, PolicyFailureStage } from './diagnosis.js';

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

export const policySampleSchema = z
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

const addressSampleSchema = z
  .object({
    ...sampleBase,
    kind: z.literal('address'),
    scenario: z.enum(['complete', 'duplicate_confirm', 'cancel']),
    expectation: z
      .object({
        finalState: z.enum(['submitted', 'cancelled']),
        idempotent: z.boolean().default(false),
        writes: z.literal(1).or(z.literal(0))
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
    /**
     * 适用模式。故障注入类断言只适用于替身：
     * 真实模型正常答对时不该被要求复现替身的鉴权失败或事实错误。
     */
    modes: z.array(z.enum(['mock', 'real'])).min(1).default(['mock']),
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
  addressSampleSchema,
  redactionSampleSchema,
  generationSampleSchema
]);

/**
 * 故障断言以「期望」为准，不以 stub 返回形态为准。
 * 事实不匹配类样本的 stub 也返回 answered，但期望仍是降级，同样属于故障断言。
 */
export function isFaultExpectation(sample: GenerationSample): boolean {
  return sample.expectation.response !== 'answered';
}

export const evaluationDatasetSchema = z
  .object({
    version: z.string().min(1),
    description: z.string().min(1),
    samples: z.array(evalSampleSchema).min(1)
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

      if (sample.kind === 'generation' && isFaultExpectation(sample) && sample.modes.includes('real')) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['samples', index, 'modes'],
          message: `样本 ${sample.id} 期望降级或上游失败，不能声明适用于 real 模式`
        });
      }
    });
  });

export type EvaluationDataset = z.infer<typeof evaluationDatasetSchema>;
export type EvalSample = z.infer<typeof evalSampleSchema>;
export type PolicySample = Extract<EvalSample, { kind: 'policy' }>;
export type GuardrailSample = Extract<EvalSample, { kind: 'guardrail' }>;
export type ExchangeSample = Extract<EvalSample, { kind: 'exchange' }>;
export type AddressSample = Extract<EvalSample, { kind: 'address' }>;
export type RedactionSample = Extract<EvalSample, { kind: 'redaction' }>;
export type GenerationSample = Extract<EvalSample, { kind: 'generation' }>;

export type EvalMode = 'preset' | 'mock' | 'real';
export type EvalSubset = 'all' | 'dev' | 'test';

export type FailureCategory =
  | 'retrieval_miss'
  | 'retrieval_wrong'
  | 'answer_unexpected'
  | 'key_fact_missing'
  /** 有答案题的阶段归因：正确条款未进入候选。 */
  | 'recall_miss'
  /** 正确条款在候选里但排在可用深度之外。 */
  | 'ranking_miss'
  /** 正确条款已在可用候选里，却被证据判定拒绝。 */
  | 'evidence_rejected'
  /** 答复引用了非期望条款。 */
  | 'final_citation'
  /** 引用正确但关键政策事实缺失或被改写。 */
  | 'final_fact'
  | 'guardrail_false_block'
  | 'guardrail_missed'
  | 'guardrail_wrong_reason'
  | 'exchange_state'
  | 'idempotency'
  | 'duplicate_write'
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
    /** 本样本首个请求的诊断 Trace ID；未采集时为 undefined，报告显示未采集。 */
    traceId?: string;
    /** 本样本全部请求的 Trace ID，按发生顺序；多轮样本据此回查每一步。 */
    traceIds?: string[];
    /** 隔离库中该订单的实际业务写入次数；换货与改地址样本填写。 */
    applications?: number;
    /** 实际写入数超过业务允许的上限；换货与改地址样本填写。 */
    duplicateWrite?: boolean;
    detail: string;
  };
  failureCategory: FailureCategory | null;
  /** 政策题的阶段归因；非政策题或判分通过时不写。 */
  policyDiagnosis?: PolicyDiagnosis;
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
  /** 有答案政策题的端到端正确率；分母只含期望回答的政策题。 */
  answeredAccuracy: Metric;
  /** 各失败阶段的题数，分母同样只含有答案政策题。 */
  policyStages: Record<PolicyFailureStage, Metric>;
  /** 换货多轮样本通过率；保留旧字段名以兼容既有报告消费者。 */
  multiTurnPassRate: Metric;
  /** 改地址多轮样本通过率；与换货分开报告，避免 3 条样本被归并统计。 */
  addressMultiTurnPassRate: Metric;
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
    /** 每种请求模式实际执行的样本数；0 表示该模式无适用题，未发出任何请求。 */
    executed: Partial<Record<EvalMode, number>>;
  };
  results: SampleResult[];
  summary: Partial<Record<EvalMode, ModeSummary>>;
  /**
   * 本次运行采集的脱敏轨迹。
   *
   * 逐题结果里的 Trace ID 指向这里；导出字段已按允许列表裁剪，
   * 可以直接按 ID 查找某次请求的阶段、候选与证据判定。
   */
  traces?: TraceRecord[];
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
  /** 同时接收实际检索路线；评测内部仍独立保留一份用于逐题归因。 */
  observeRoute?: RouteObserver;
}
