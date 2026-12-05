import { z } from 'zod';
import {
  conditionSchema,
  matterSchema,
  policyObjectSchema,
  topicSchema
} from '../../src/server/policy-intent/types.js';
import type { RouteObserver } from '../../src/server/chat/retrieval-route.js';
import type { ShadowVerdict } from '../../src/server/policy-intent/shadow.js';
import type { ChatResponse } from '../../src/shared/chat.js';

/**
 * 影子对照的评测契约。
 *
 * 标注集与聚合报告都是外部输入/输出：字段严格，正文与问句只留在题集，
 * 绝不写进报告。这里只保留判定所需的枚举、标识、分子分母与耗时。
 */

const intentAnnotationSchema = z
  .object({
    topic: topicSchema,
    matter: matterSchema,
    objects: z.array(policyObjectSchema).default([]),
    conditions: z.array(conditionSchema).default([]),
    negatedMatters: z.array(matterSchema).default([])
  })
  .strict();

export const shadowSampleSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
    category: z.string().min(1),
    subset: z.enum(['dev', 'test']),
    question: z.string().min(1),
    expectation: z
      .object({
        response: z.enum(['answered', 'insufficient_evidence']),
        evidenceIds: z.array(z.string()).default([]),
        keyFacts: z.array(z.string()).default([])
      })
      .strict(),
    /** 只对有明确意图标注的单诉求题填写；缺失即不进入意图正确率分母。 */
    intent: intentAnnotationSchema.optional()
  })
  .strict();

export const shadowDatasetSchema = z
  .object({
    version: z.string().min(1),
    description: z.string().min(1),
    /** 公开开发集与独立留出集分开报告；旧题集可不带此字段。 */
    evaluationSet: z.enum(['public_dev', 'independent_holdout']).optional(),
    samples: z.array(shadowSampleSchema).min(1)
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

export type ShadowDataset = z.infer<typeof shadowDatasetSchema>;
export type ShadowSample = z.infer<typeof shadowSampleSchema>;
export type ShadowIntentAnnotation = z.infer<typeof intentAnnotationSchema>;

export interface MetricCount {
  numerator: number;
  denominator: number;
  value: number | null;
}

/** HTTP 错误响应不在对外 ChatResponse union 内，但超时等故障必须计入执行与延迟。 */
export type ShadowResponse = ChatResponse | { status: 'error'; message: string };

export interface ShadowAnswer {
  response: ShadowResponse;
  observation: Parameters<RouteObserver>[0];
  shadow?: ShadowVerdict;
  latencyMs: number;
  /** 实际送入回答生成器的候选 ID；证据保留率只认这份名单。 */
  modelInputCandidateIds?: string[];
  /** 影子侧用保留候选实际生成并校验后的答复；误答率只认这份实测结果。 */
  shadowResponse?: ShadowResponse;
  /** 影子侧实际送入生成器的候选 ID。 */
  shadowModelInputCandidateIds?: string[];
  /** 影子侧生成与校验耗时；已包含在开启影子的请求耗时内。 */
  shadowGenerationMs?: number;
}

export interface ShadowComparisonOptions {
  dataset: ShadowDataset;
  subset?: 'all' | 'dev' | 'test';
  budgetMs?: number;
  warmupRequests?: number;
  /** 同一题分别跑关闭影子与开启影子的请求，两边都必须实测。 */
  answer: (sample: ShadowSample, mode: 'baseline' | 'shadow') => Promise<ShadowAnswer>;
}

/** 聚合报告：不含问句、回答正文、引文或位置范围。 */
export interface ShadowComparison {
  schemaVersion: '1.0';
  run: {
    id: string;
    startedAt: string;
    datasetVersion: string;
    corpusVersion: string;
    codeVersion: string;
    subset: 'all' | 'dev' | 'test';
    budgetMs: number;
    executed: number;
    /** 每条链路预热请求数；预热不计入 P95。 */
    warmupRequests: number;
  };
  metrics: {
    intentAccuracy: MetricCount;
    evidenceRetention: MetricCount;
    /** 有答案题最终答复通过率：状态、引用与关键事实全部正确。 */
    answeredAccuracy: {
      baseline: MetricCount;
      shadow: MetricCount;
      shadowFailures: Record<string, number>;
    };
    /** 生成替身抛错后收敛成的可统计失败数。 */
    generationErrors: {
      baseline: number;
      shadow: number;
    };
    noAnswerFalseAnswer: {
      baseline: MetricCount;
      shadow: MetricCount;
      /** 影子侧实测误答中由生成正文造成的部分。 */
      shadowGenerated: MetricCount;
      /** 影子侧实测误答中由确定性回退造成的部分。 */
      shadowFallback: MetricCount;
    };
    /** 证据保留失分的构成：影子未生成与正确条款被挤掉。 */
    retentionLoss: {
      notGenerated: number;
      evidenceLost: number;
    };
    p95: {
      /** 关闭影子的请求 P95；预算判定只看这里。 */
      plannedCallMs: number | null;
      /** 开启影子的请求 P95，直接测量，不把内部影子耗时再加一遍。 */
      withShadowMs: number | null;
      /** 影子判断自身的 P95，仅作开销诊断。 */
      shadowInternalMs: number | null;
      /** 影子侧生成与校验的 P95，已含在 withShadowMs 内。 */
      shadowGenerationMs: number | null;
    };
  };
  reasonCodes: Record<string, number>;
  decision: 'within_budget' | 'over_budget';
  /** 本 Change 不切换默认策略；字段固定为 rule，供发布门槛复核。 */
  defaultStrategy: 'rule';
}
