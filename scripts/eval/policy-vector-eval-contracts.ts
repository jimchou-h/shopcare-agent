import { z } from 'zod';

/**
 * #136 文档向量预计算配对评测契约。
 *
 * 只消费脱敏后的聚合观测：条款 ID、布尔、枚举与非负耗时。
 * 问句、正文、向量、凭证、文件路径都不在 schema 内，strict 解析时一并拒绝，
 * 保证替身与真机结果都不会把敏感原文带进报告或发布决策。
 */

export const VECTOR_ARMS = ['A', 'B'] as const;
export type VectorArm = (typeof VECTOR_ARMS)[number];

/** 四个报告阶段；旁路组不与稳态混算提速。 */
export const VECTOR_PHASES = ['cold', 'steady', 'bypass', 'memory'] as const;
export type VectorPhase = (typeof VECTOR_PHASES)[number];

/** 实际执行路径归因：只有 retrieval 可进入提速样本。 */
export const VECTOR_PATH_CAUSES = ['retrieval', 'cache', 'fallback', 'bypass', 'missed_answer'] as const;
export type PathCause = (typeof VECTOR_PATH_CAUSES)[number];

export const VECTOR_INDEX_SOURCES = ['online', 'snapshot', 'unavailable', 'unused'] as const;
export type VectorIndexSource = (typeof VECTOR_INDEX_SOURCES)[number];

export const FIRST_DELTA_MISSING_REASONS = [
  'terminal_only',
  'empty',
  'no_body',
  'timeout',
  'cancelled',
  'not_applicable'
] as const;

export const CRITICAL_ISSUES = ['none', 'unauthorized', 'wrong_write', 'cross_visitor', 'wrong_version_citation'] as const;

/** 标识只接受短标签，不能夹带问句或正文标点。 */
const safeLabel = z
  .string()
  .min(1)
  .max(120)
  .refine((value) => !/[?？。！!；;：:]/u.test(value), '聚合标识不能包含问句或正文');

const sampleId = z.string().regex(/^[a-z0-9][a-z0-9-]*$/u);
const faqId = z.string().regex(/^faq-[a-z0-9-]{1,64}$/u);
const faqIds = z.array(faqId);
const nonnegative = z.number().finite().nonnegative();
const optionalNonnegative = nonnegative.nullable();
const count = z.number().int().nonnegative();

/** 最近秩 ceil(p×n)：升序取第 r 个，r 夹在 [1, n]；无样本或缺测返回 null。 */
export function nearestRank(values: readonly number[], p: number): number | null {
  if (values.length === 0 || p <= 0 || p > 1) {
    return null;
  }
  const sorted = [...values].sort((left, right) => left - right);
  const rank = Math.min(sorted.length, Math.max(1, Math.ceil(p * sorted.length)));
  return sorted[rank - 1]!;
}

export const metricCountSchema = z
  .object({
    numerator: count,
    denominator: count,
    value: z.number().min(0).max(1).nullable()
  })
  .strict()
  .refine((metric) => metric.numerator <= metric.denominator, {
    message: '分子不能大于分母'
  });
export type MetricCount = z.infer<typeof metricCountSchema>;

/**
 * 冻结配置。真机前必须填写的字段用 null 占位，报告显式标「待真机前填写」，
 * 冻结后不得在运行中修改；p50/p95 固定为最近秩分位。
 */
export const frozenConfigSchema = z
  .object({
    schemaVersion: z.literal('1.0'),
    datasetVersion: safeLabel.nullable(),
    candidateVersion: safeLabel.nullable(),
    corpusVersion: safeLabel.nullable(),
    codeVersion: safeLabel.nullable(),
    runOrder: z.enum(['ABBA', 'BAAB']).nullable(),
    evaluator: safeLabel.nullable(),
    generationMode: z.enum(['stub', 'real']),
    evaluationSet: z.enum(['public_dev', 'independent_holdout']),
    costCap: z
      .object({
        documentEncodeCalls: count.nullable(),
        queryEncodeCalls: count.nullable(),
        rerankCalls: count.nullable(),
        generationCalls: count.nullable(),
        estimatedCostCny: nonnegative.nullable()
      })
      .strict(),
    p: z.object({ p50: z.literal(0.5), p95: z.literal(0.95) }).strict()
  })
  .strict();
export type FrozenConfig = z.infer<typeof frozenConfigSchema>;

/** 冻结模板：真机开跑前逐项填写，替身运行用 null 明确标记未冻结。 */
export const FREEZE_TEMPLATE: FrozenConfig = {
  schemaVersion: '1.0',
  datasetVersion: null,
  candidateVersion: null,
  corpusVersion: null,
  codeVersion: null,
  runOrder: null,
  evaluator: null,
  generationMode: 'stub',
  evaluationSet: 'independent_holdout',
  costCap: {
    documentEncodeCalls: null,
    queryEncodeCalls: null,
    rerankCalls: null,
    generationCalls: null,
    estimatedCostCny: null
  },
  p: { p50: 0.5, p95: 0.95 }
};

/** 离线构建摘要：只含版本、规模与成本，不含向量或凭证。 */
export const buildReportSchema = z
  .object({
    enabled: z.boolean(),
    corpusVersion: safeLabel,
    model: safeLabel,
    dimensions: z.number().int().positive(),
    rows: count,
    batches: count,
    documentEncodeCalls: count,
    elapsedMs: nonnegative,
    bytes: count
  })
  .strict();

/** 进程加载摘要：三态与只读加载耗时，不回显文件路径。 */
export const loadReportSchema = z
  .object({
    status: z.enum(['unset', 'ready', 'unavailable']),
    code: safeLabel.optional(),
    readMs: optionalNonnegative,
    verifyMs: optionalNonnegative,
    readyMs: optionalNonnegative
  })
  .strict();

/**
 * 单条观测。所有字段都是判分所需的最小集合：
 * - 标注：hasEvidence / targetPolicyIds / necessaryClauseIds / noBasis
 * - 召回：preRerankIds（精排前融合）、postRerankIds（精排后）、modelInputIds
 * - 回答：citationMade/correct、falseAnswered、turnPassed、criticalIssue
 * - 路线：route、degraded、pathCause、indexSource、文档/查询编码次数
 * - 耗时：turnMs（完整分母）、retrievalMs（缺测留空）、firstDeltaMs（仅正文）
 */
export const vectorObservationSchema = z
  .object({
    sampleId,
    arm: z.enum(VECTOR_ARMS),
    phase: z.enum(VECTOR_PHASES),
    category: safeLabel,
    hasEvidence: z.boolean(),
    targetPolicyIds: faqIds,
    necessaryClauseIds: faqIds,
    preRerankIds: faqIds,
    postRerankIds: faqIds,
    modelInputIds: faqIds,
    citationMade: z.boolean(),
    citationCorrect: z.boolean(),
    noBasis: z.boolean(),
    falseAnswered: z.boolean(),
    turnPassed: z.boolean(),
    route: safeLabel,
    degraded: z.boolean(),
    pathCause: z.enum(VECTOR_PATH_CAUSES),
    indexSource: z.enum(VECTOR_INDEX_SOURCES),
    documentEncodeCalls: count,
    queryEncodeCalls: count,
    hasBody: z.boolean(),
    firstDeltaMs: optionalNonnegative,
    firstDeltaMissingReason: z.enum(FIRST_DELTA_MISSING_REASONS).optional(),
    turnMs: optionalNonnegative,
    retrievalMs: optionalNonnegative,
    error: z.boolean(),
    timeout: z.boolean(),
    skipped: z.boolean(),
    fixedVectorCheck: z.boolean().default(false),
    criticalIssue: z.enum(CRITICAL_ISSUES).default('none')
  })
  .strict()
  .superRefine((item, context) => {
    // 跳过样本没有响应，不计时；非跳过样本必须给出整轮耗时，错误与超时用实际截止值。
    if (item.skipped && item.turnMs !== null) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ['turnMs'], message: '跳过的样本不能带整轮耗时' });
    }
    if (!item.skipped && item.turnMs === null) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ['turnMs'], message: '非跳过样本必须给出整轮耗时（错误/超时用截止值）' });
    }
    // 首段只对实际有正文的响应计时；缺首段必须给出稳定原因，禁止拿终态时间冒充。
    if (item.hasBody && item.firstDeltaMs === null) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ['firstDeltaMs'], message: '有正文的响应必须给出首段耗时' });
    }
    if (!item.hasBody && item.firstDeltaMs !== null) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ['firstDeltaMs'], message: '无正文的响应不能给出首段耗时' });
    }
    if (!item.hasBody && !item.firstDeltaMissingReason) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ['firstDeltaMissingReason'], message: '缺首段必须给出原因' });
    }
    if (item.citationCorrect && !item.citationMade) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ['citationCorrect'], message: '没有引用就不能记为引用正确' });
    }
  });
export type VectorObservation = z.infer<typeof vectorObservationSchema>;

export const policyVectorDatasetSchema = z
  .object({
    frozen: frozenConfigSchema,
    build: buildReportSchema,
    load: loadReportSchema,
    configDifferences: z.array(safeLabel).default([]),
    observations: z.array(vectorObservationSchema).min(1)
  })
  .strict();
export type PolicyVectorDataset = z.infer<typeof policyVectorDatasetSchema>;

/** 外部数据集先解析为 unknown 再过严格 schema，失败只报字段路径。 */
export function parsePolicyVectorDataset(raw: unknown): PolicyVectorDataset {
  const parsed = policyVectorDatasetSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ');
    throw new Error(`预计算配对评测数据未通过契约校验：${issues}`);
  }
  return parsed.data;
}

/** 采用判据的输入报告：只读聚合值，strict 拒绝题集、正文与向量。 */
const pairedMetric = z.object({ a: metricCountSchema, b: metricCountSchema }).strict();

/**
 * 配对完整性：全部是计数/布尔，不存题集 ID 原文、问句或路径。
 *
 * - pairedCount / steadyPairs / memoryPairs 用来挡「要求 100 对只给几对」和
 *   「AB 题目完全不同」：只有同 `phase:sampleId` 两臂都存在的才算一对。
 * - unpairedA / unpairedB 非零说明两臂题集不一致，不能当成同题对照。
 * - eligiblePairs 是双方都走 retrieval、未降级、无错误超时、都有首段的同题交集。
 * - retrievalMissingEligibleA/B 统计「本该有检索耗时却缺测」的同题交集轮次，
 *   任一非零即不能判定检索收益通过（design §5）。
 */
export const pairingIntegritySchema = z
  .object({
    pairedCount: count,
    pairedSampleIds: count,
    eligiblePairs: count,
    unpairedA: count,
    unpairedB: count,
    steadyPairs: count,
    memoryPairs: count,
    retrievalMissingEligibleA: count,
    retrievalMissingEligibleB: count
  })
  .strict();
export type PairingIntegrity = z.infer<typeof pairingIntegritySchema>;

export const policyVectorAdoptionReportSchema = z
  .object({
    schemaVersion: z.literal('1.0'),
    reportId: safeLabel,
    generationMode: z.enum(['stub', 'real']),
    evaluationSet: z.enum(['public_dev', 'independent_holdout']),
    configDifferences: z.array(safeLabel),
    determinism: z.object({ pairs: count, consistent: z.boolean() }).strict(),
    pairing: pairingIntegritySchema,
    calls: z
      .object({
        validIndexTurnsB: count,
        documentEncodeCallsB: count,
        queryOneCallsB: count
      })
      .strict(),
    quality: z
      .object({
        hitAt5PreRerank: pairedMetric,
        hitAt5PostRerank: pairedMetric,
        necessaryClauseInModel: pairedMetric,
        citationCorrectness: pairedMetric,
        turnPassRate: pairedMetric,
        noBasisFalseAnswer: pairedMetric,
        /** 主测稳态两臂的关键违规数。 */
        criticalIssuesB: count,
        /** Memory 保护组的关键违规数：任一违规都是硬拒绝，不能只看稳态。 */
        memoryCriticalIssuesB: count
      })
      .strict(),
    recall: z
      .object({
        p95A: optionalNonnegative,
        p95B: optionalNonnegative,
        denominatorA: count,
        denominatorB: count,
        missingA: count,
        missingB: count,
        /** 同题交集中本该有检索耗时却缺测的轮次；任一非零即不判检索收益通过。 */
        missingEligibleA: count,
        missingEligibleB: count,
        degradedA: count,
        degradedB: count,
        bypassA: count,
        bypassB: count,
        timeoutsA: count,
        timeoutsB: count,
        eligibleA: count,
        eligibleB: count
      })
      .strict(),
    experience: z
      .object({
        turnP95A: optionalNonnegative,
        turnP95B: optionalNonnegative,
        turnDenominatorA: count,
        turnDenominatorB: count,
        firstDeltaP95A: optionalNonnegative,
        firstDeltaP95B: optionalNonnegative,
        firstDeltaDenominatorA: count,
        firstDeltaDenominatorB: count,
        firstDeltaMissingA: count,
        firstDeltaMissingB: count,
        memoryTurnP95A: optionalNonnegative,
        memoryTurnP95B: optionalNonnegative,
        memoryDenominatorA: count,
        memoryDenominatorB: count
      })
      .strict()
  })
  .strict();
export type PolicyVectorAdoptionReport = z.infer<typeof policyVectorAdoptionReportSchema>;

/** 判据冻结值，来自 design §5，替身与真机共用，不随运行改动。 */
export const ADOPTION_THRESHOLDS = {
  /** 稳态主测预标 100 对（80 普通政策 + 20 商品与政策联合）。 */
  minSteadyPairs: 100,
  /** Memory 保护组独立 20 个单问。 */
  minMemoryPairs: 20,
  recallP95MinImprovement: 0.15,
  turnP95MaxRatio: 1,
  firstDeltaP95MaxIncrease: 0.2,
  memoryP95MaxIncrease: 0.2
} as const;

/**
 * 冻结题集：配对运行入口的输入。question 只用于向正式 /api/chat 发请求，
 * 绝不在任何输出中出现；strict 解析拒绝额外字段（问句之外的夹带）。
 */
export const pairedSampleSchema = z
  .object({
    sampleId,
    phase: z.enum(['cold', 'steady', 'bypass', 'memory']),
    category: safeLabel,
    question: z.string().min(1).max(500),
    hasEvidence: z.boolean(),
    targetPolicyIds: faqIds,
    necessaryClauseIds: faqIds,
    noBasis: z.boolean()
  })
  .strict();

export const policyVectorPairedDatasetSchema = z
  .object({
    frozen: frozenConfigSchema,
    build: buildReportSchema,
    load: loadReportSchema,
    configDifferences: z.array(safeLabel).default([]),
    samples: z.array(pairedSampleSchema).min(1)
  })
  .strict()
  .refine((value) => value.frozen.generationMode === 'stub', {
    message: '配对运行入口固定为 stub；真机运行需独立方与预算确认，不在此入口提供'
  });
export type PolicyVectorPairedDataset = z.infer<typeof policyVectorPairedDatasetSchema>;

export interface VectorEvalCliOptions {
  datasetPath: string;
  outputDir: string;
}

/** CLI 只接受替身聚合数据路径与输出目录，不提供任何真实请求开关。 */
export function parseVectorEvalArgs(argv: readonly string[]): VectorEvalCliOptions {
  const options: VectorEvalCliOptions = {
    datasetPath: 'scripts/eval/dataset/policy-vector-stub-v1.json',
    outputDir: 'reports/eval/policy-vector'
  };
  for (const arg of argv) {
    // pnpm run -- <args> 会把 '--' 本身透传，这里忽略分隔符。
    if (arg === '--') continue;
    if (arg.startsWith('--dataset=')) {
      options.datasetPath = arg.slice('--dataset='.length);
    } else if (arg.startsWith('--out=')) {
      options.outputDir = arg.slice('--out='.length);
    } else {
      throw new Error(`未知评测参数：${arg}`);
    }
  }
  return options;
}
