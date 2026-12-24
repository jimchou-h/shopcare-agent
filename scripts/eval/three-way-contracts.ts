import { z } from 'zod';
import type { ConfirmArgs } from './external-call-guard.js';
import type { RetrievalObservation } from '../../src/server/chat/retrieval-route.js';
import type { ShadowVerdict } from './policy-intent-shadow.js';
import {
  shadowSampleSchema,
  type MetricCount,
  type ShadowResponse
} from './shadow-contracts.js';

export type { MetricCount } from './shadow-contracts.js';

/**
 * A/B/C 三路对照契约。
 *
 * 题集只保留标注与问句；报告只保留枚举、分子分母、原因码和耗时，
 * 不写问句、答复正文、引文或 SourceSpan。
 */

export const THREE_WAY_ROUTES = ['A', 'B', 'C'] as const;
export type ThreeWayRoute = (typeof THREE_WAY_ROUTES)[number];

export const threeWayDatasetSchema = z
  .object({
    version: z.string().min(1),
    description: z.string().min(1),
    evaluationSet: z.enum(['public_dev', 'independent_holdout']),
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

export type ThreeWayDataset = z.infer<typeof threeWayDatasetSchema>;
export type ThreeWaySample = z.infer<typeof shadowSampleSchema>;

export type ThreeWayGenerationStatus =
  | 'generated'
  | 'fallback'
  | 'refused'
  | 'error'
  | 'not_called';

export interface ThreeWayAnswer {
  /** 最终要判分的答复；上游故障另有独立字段记录。 */
  response: ShadowResponse;
  observation: RetrievalObservation;
  /** 被评估策略自己的端到端耗时；B/C 不含 HTTP 对照生成。 */
  latencyMs: number;
  /** HTTP 对照请求耗时，只作诊断，不进入策略 P95。 */
  baselineHttpLatencyMs?: number;
  /** B/C 策略自身发生的检索耗时；A 不填，避免重复计入 HTTP 全链路。 */
  strategyRetrievalMs?: number;
  /** B/C 策略自身发生的精排耗时；A 不填，避免重复计入 HTTP 全链路。 */
  strategyRerankMs?: number;
  modelInputCandidateIds: string[];
  protectedCandidateIds?: string[];
  generationStatus: ThreeWayGenerationStatus;
  /** 生成或回退过程中出现上游故障；即使最终答复成功也保留。 */
  upstreamError?: boolean;
  reasonCode?: string;
  verdict?: ShadowVerdict;
}

export interface ThreeWayRunConfig {
  datasetVersion: string;
  corpusVersion: string;
  codeVersion: string;
  retrievalStrategy: string;
  answerChain: string;
  candidateBudget: number;
  model: string;
  generationMode: 'stub' | 'real';
  /** 真机检索配置；只记录模型名，不记录任何 Key。 */
  embeddingModel?: string;
  rerankModel?: string;
  evaluator: string;
  evaluationSet: 'public_dev' | 'independent_holdout';
  indexFingerprint?: string;
}

export interface RouteMetrics {
  answeredAccuracy: MetricCount;
  answeredFailures: Record<string, number>;
  noAnswerFalseAnswer: MetricCount;
  noAnswerGenerated: MetricCount;
  noAnswerFallback: MetricCount;
  hitAt5: MetricCount;
  evidenceRetention: MetricCount;
  retentionLoss: { notCalled: number; evidenceLost: number };
  scopeAnsweredAccuracy: MetricCount;
  intentAccuracy: MetricCount;
  p95EndToEndMs: number | null;
  generationErrors: number;
  generationModes: Record<ThreeWayGenerationStatus, number>;
  degradedRequests: number;
  routeCounts: Record<string, number>;
  reasonCodes: Record<string, number>;
}

export interface ThreeWayComparison {
  schemaVersion: '2.0';
  run: {
    id: string;
    startedAt: string;
    datasetVersion: string;
    corpusVersion: string;
    codeVersion: string;
    subset: 'all' | 'dev' | 'test';
    budgetMs: number;
    executed: number;
    warmupRequests: number;
    /** HTTP 对照请求的 P95；与 A/B/C 策略 P95 分列。 */
    httpBaselineP95Ms: number | null;
    config: ThreeWayRunConfig;
  };
  metrics: Record<ThreeWayRoute, RouteMetrics>;
  /** 配置或执行条件不一致时列出稳定原因；非空即不可用于发布判断。 */
  configDifferences: string[];
  comparable: boolean;
  defaultStrategy: 'rule';
}

export interface ThreeWayComparisonOptions {
  dataset: ThreeWayDataset;
  subset?: 'all' | 'dev' | 'test';
  budgetMs?: number;
  warmupRequests?: number;
  config: ThreeWayRunConfig;
  configDifferences?: readonly string[];
  answer: (
    sample: ThreeWaySample,
    route: ThreeWayRoute
  ) => Promise<ThreeWayAnswer>;
}

export interface ThreeWayCliOptions {
  datasetPath: string;
  outputDir: string;
  subset: 'all' | 'dev' | 'test';
  budgetMs: number;
  evaluationSet: 'public_dev' | 'independent_holdout';
  evaluator: string;
  generationMode: 'stub' | 'real';
  maxCalls?: number;
  confirmArgs?: ConfirmArgs;
  datasetDigest?: string;
  cases?: number;
}

export function parseThreeWayArgs(argv: readonly string[]): ThreeWayCliOptions {
  const options: ThreeWayCliOptions = {
    datasetPath: 'scripts/eval/dataset/shadow-v1.json',
    outputDir: 'reports/eval/three-way',
    subset: 'all',
    budgetMs: 200,
    evaluationSet: 'public_dev',
    evaluator: 'local',
    generationMode: 'stub'
  };
  let hasRealFlags = false;
  let confirmBudget = false;
  let confirmDigest: string | undefined;
  for (const arg of argv) {
    if (arg.startsWith('--dataset=')) {
      options.datasetPath = arg.slice('--dataset='.length);
    } else if (arg.startsWith('--out=')) {
      options.outputDir = arg.slice('--out='.length);
    } else if (arg.startsWith('--subset=')) {
      const value = arg.slice('--subset='.length);
      if (value !== 'all' && value !== 'dev' && value !== 'test') {
        throw new Error('--subset 只支持 all、dev 或 test。');
      }
      options.subset = value;
    } else if (arg.startsWith('--budget-ms=')) {
      const value = Number(arg.slice('--budget-ms='.length));
      if (value !== 200) {
        throw new Error('--budget-ms 冻结为 200，评测脚本不能修改预算。');
      }
      options.budgetMs = value;
    } else if (arg.startsWith('--set=')) {
      const value = arg.slice('--set='.length);
      if (value !== 'public_dev' && value !== 'independent_holdout') {
        throw new Error('--set 只支持 public_dev 或 independent_holdout。');
      }
      options.evaluationSet = value;
    } else if (arg.startsWith('--evaluator=')) {
      options.evaluator = arg.slice('--evaluator='.length);
    } else if (arg.startsWith('--generation-mode=')) {
      const value = arg.slice('--generation-mode='.length);
      if (value !== 'stub' && value !== 'real') {
        throw new Error('--generation-mode 只支持 stub 或 real。');
      }
      options.generationMode = value;
    } else if (arg.startsWith('--max-calls=')) {
      const value = Number(arg.slice('--max-calls='.length));
      if (!Number.isSafeInteger(value) || value < 1) {
        throw new Error('--max-calls 需要正整数');
      }
      options.maxCalls = value;
      hasRealFlags = true;
    } else if (arg === '--confirm-budget') {
      confirmBudget = true;
      hasRealFlags = true;
    } else if (arg.startsWith('--confirm-digest=')) {
      const value = arg.slice('--confirm-digest='.length);
      if (!/^[0-9a-f]{24}$/.test(value)) throw new Error('--confirm-digest 格式无效（已脱敏）');
      confirmDigest = value;
      hasRealFlags = true;
    } else if (arg.startsWith('--dataset-digest=')) {
      const value = arg.slice('--dataset-digest='.length);
      if (!/^[0-9a-f]{64}$/.test(value)) throw new Error('--dataset-digest 需要 64 位小写 sha256');
      options.datasetDigest = value;
      hasRealFlags = true;
    } else if (arg.startsWith('--cases=')) {
      const value = Number(arg.slice('--cases='.length));
      if (!Number.isSafeInteger(value) || value < 1) throw new Error('--cases 需要正整数');
      options.cases = value;
      hasRealFlags = true;
    } else {
      throw new Error(`未知评测参数：${arg}`);
    }
  }
  if (options.generationMode !== 'real' && hasRealFlags) {
    throw new Error('离线模式不接受真机参数；请显式使用 --generation-mode=real');
  }
  if (hasRealFlags) {
    options.confirmArgs = { confirmBudget, ...(confirmDigest ? { confirmDigest } : {}) };
  }
  return options;
}
