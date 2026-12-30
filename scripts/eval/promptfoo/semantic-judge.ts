/**
 * 7.3 裁判隔离门控。
 *
 * Promptfoo 0.120 的原生 answer-relevance 每题固定发 3 次文本 + 4 次嵌入调用，
 * context-faithfulness 每题 2 次文本调用；默认 provider 走外部供应商。
 * 因此评分默认关闭，只有显式授权评分项、文本/嵌入模型、预算与确认后才可能开启，
 * 且调用只经受控 provider + 预算守卫。本模块只负责门控、输入白名单、计数与失败分类，
 * 不实现裁判、不声称实测语义质量。
 */
/** 与 run.ts 的套件集合一致；此处独立声明避免类型环依赖。 */
export type SemanticSuite = 'intent' | 'policy';

export interface SemanticMetricDefinition {
  id: string;
  name: string;
  definition: string;
  applicable: string;
  optional: boolean;
}

/** 十项质量指标：前八项由原生断言/项目指标提供，后两项为可选语义分。 */
export const SEMANTIC_METRICS: readonly SemanticMetricDefinition[] = [
  { id: 'accuracy', name: 'Accuracy', definition: '实际分类标签正确题数 / 预定分类题数', applicable: 'intent 全部分类题', optional: false },
  { id: 'macro-f1', name: 'Macro F1', definition: '冻结九类逐类 F1 等权平均', applicable: 'intent 有标注类', optional: false },
  { id: 'hit-at-5', name: 'Hit@5', definition: '精排前五命中任一必需条款的题数 / 预定有依据题数', applicable: 'policy 有依据题', optional: false },
  { id: 'mrr-at-5', name: 'MRR@5', definition: '首次命中名次倒数按题平均，未命中为 0', applicable: 'policy 有依据题', optional: false },
  { id: 'recall-at-5', name: 'Recall@5', definition: '前五命中的不同必需 ID 数 / G 大小，按题平均', applicable: 'policy 有依据题', optional: false },
  { id: 'answer-relevance', name: 'Answer Relevance', definition: '原问与最终回答的相关性，取有效评分均值', applicable: '有据作答且具备输入的答复', optional: true },
  { id: 'context-faithfulness', name: 'Faithfulness', definition: '答复断言能否由本次实际入模证据支持', applicable: '有据作答且证据入模的答复', optional: true },
  { id: 'citation-correctness', name: '引用正确率', definition: '带出处、引文可定位且覆盖全部 G 的题数 / 应带出处题数', applicable: 'policy 有依据题', optional: false },
  { id: 'false-refusal', name: '误拒率', definition: '有依据题最终证据不足或澄清的题数 / 预定有依据题数', applicable: 'policy 有依据题', optional: false },
  { id: 'no-evidence-false-answer', name: '无依据误答率', definition: '无依据题最终给出无支持答案的题数 / 预定无依据题数', applicable: 'policy 无依据题', optional: false }
];

export interface SemanticJudgeRequest {
  metrics: string[];
  textModel: string;
  embeddingModel: string;
  maxCalls: number;
  confirmBudget: boolean;
  suites: SemanticSuite[];
  apiKey?: string;
}

export interface SemanticJudgeEnv {
  hasKey?: boolean;
  envFlag?: string;
}

export interface PrecheckResult {
  enabled: boolean;
  reason: string;
}

const METRIC_IDS = new Set(SEMANTIC_METRICS.map((metric) => metric.id));

/** 默认关闭：环境凭证或开关不能开启裁判，缺任一显式授权项都在调用前退出。 */
export function precheckSemanticJudge(
  request: SemanticJudgeRequest | undefined,
  env?: SemanticJudgeEnv
): PrecheckResult;
export function precheckSemanticJudge(request: SemanticJudgeRequest | undefined): PrecheckResult {
  if (!request) return { enabled: false, reason: 'disabled_by_default' };
  if (!Array.isArray(request.metrics) || request.metrics.length === 0) {
    return { enabled: false, reason: 'missing_metrics' };
  }
  if (request.metrics.some((metric) => !METRIC_IDS.has(metric))) {
    return { enabled: false, reason: 'unknown_metric' };
  }
  if (!request.suites || request.suites.length === 0) return { enabled: false, reason: 'missing_suite' };
  if (!request.textModel) return { enabled: false, reason: 'missing_text_model' };
  if (!request.embeddingModel) return { enabled: false, reason: 'missing_embedding_model' };
  if (!Number.isInteger(request.maxCalls) || request.maxCalls < 1) {
    return { enabled: false, reason: 'invalid_budget' };
  }
  if (!request.confirmBudget) return { enabled: false, reason: 'budget_not_confirmed' };
  return { enabled: true, reason: 'authorized' };
}

export interface JudgeInputSource {
  question: string;
  answer: string;
  evidenceTexts: string[];
  /** 以下字段是被测标注，不能进入裁判输入。 */
  expectedLabel?: string;
  keyFacts?: string[];
}

export interface JudgeInputs {
  question: string;
  answer: string;
  context: string[];
}

/** 裁判只看公开脱敏题干、最终回答与本次实际入模证据；期望标注不进入。 */
export function buildJudgeInputs(source: JudgeInputSource): JudgeInputs {
  return {
    question: source.question,
    answer: source.answer,
    context: [...source.evidenceTexts]
  };
}

export interface BudgetEvent {
  sampleId: string;
  count: number;
}

/** 整次运行共用的硬上限；按样本计数，到额后拒绝后续调用。 */
export class SemanticBudget {
  private readonly counts = new Map<string, number>();
  private totalCalls = 0;

  constructor(private readonly limit: number) {}

  consume(sampleId: string): boolean {
    if (this.totalCalls >= this.limit) return false;
    this.totalCalls += 1;
    this.counts.set(sampleId, (this.counts.get(sampleId) ?? 0) + 1);
    return true;
  }

  exhausted(): boolean {
    return this.totalCalls >= this.limit;
  }

  bySample(sampleId: string): number {
    return this.counts.get(sampleId) ?? 0;
  }

  total(): number {
    return this.totalCalls;
  }

  events(): BudgetEvent[] {
    return [...this.counts.entries()].map(([sampleId, count]) => ({ sampleId, count }));
  }
}

export const JUDGE_FAILURE_CODES = [
  'judge_auth', 'judge_rate_limited', 'judge_http_5xx', 'judge_timeout',
  'judge_aborted', 'judge_invalid', 'budget_exhausted'
] as const;
export type JudgeFailureCode = (typeof JUDGE_FAILURE_CODES)[number];

interface FailureLike {
  status?: number;
  name?: string;
  message?: string;
  error?: unknown;
  response?: unknown;
  cause?: unknown;
}

/**
 * 裁判边界失败码：状态优先，其次超时/中止，最后按结构非法。
 * 9.3：错误库常把 HTTP 状态包在 error/response/cause 里，直接读顶层 status
 * 会把 401/429 与 503 都归为 5xx 或结构非法，必须逐层探测。
 */
function statusOf(error: FailureLike, depth = 0): number | undefined {
  if (depth > 3) return undefined;
  if (typeof error.status === 'number') return error.status;
  for (const nested of [error.error, error.response, error.cause]) {
    if (nested && typeof nested === 'object') {
      const found = statusOf(nested as FailureLike, depth + 1);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

export function classifyJudgeFailure(error: FailureLike): JudgeFailureCode {
  const status = statusOf(error);
  if (status === 401) return 'judge_auth';
  if (status === 429) return 'judge_rate_limited';
  if (typeof status === 'number' && status >= 500) return 'judge_http_5xx';
  if (error.name === 'TimeoutError') return 'judge_timeout';
  if (error.name === 'AbortError') return 'judge_aborted';
  return 'judge_invalid';
}

export interface UnavailableSemanticItem {
  id: string;
  name: string;
  definition: string;
  applicable: string;
  score: null;
  /** 预定应评题数；无适用题或未统计时为 null。 */
  planned: number | null;
  /** 得到有效评分的题数；默认关闭时为 0。 */
  valid: number;
  /** 未评分题数；等于 planned - valid，未统计时为 null。 */
  unevaluated: number | null;
  reason: string;
}

/**
 * 关闭或缺测时只列两项可选语义分的缺测说明。
 * 9.3：其余八项由 Accuracy/Macro F1 与检索业务指标各自提供，
 * 不因语义评分关闭而记 N/A，避免把已计算的指标误报为缺测。
 */
export function semanticUnavailableSection(
  precheck: PrecheckResult,
  plannedByMetric: Readonly<Record<string, number>> = {}
): UnavailableSemanticItem[] {
  const reason = precheck.enabled ? 'scoring_not_run' : precheck.reason;
  return SEMANTIC_METRICS.filter((metric) => metric.optional).map((metric) => {
    const planned = plannedByMetric[metric.id] ?? null;
    return {
      id: metric.id,
      name: metric.name,
      definition: metric.definition,
      applicable: metric.applicable,
      score: null,
      planned,
      valid: 0,
      unevaluated: planned === null ? null : planned,
      reason
    };
  });
}

/**
 * 默认路径：报告附两项可选语义分的 N/A 段并声明未授权语义评分；
 * 其余八项由各自的原生断言与业务指标提供，不在此重复记缺测。
 * 不接裁判 provider、不改逐题结果，避免在没有独立授权时用默认供应商外发或落原文。
 */
export function attachSemanticSection<T extends object>(
  report: T,
  plannedByMetric: Readonly<Record<string, number>> = {}
): T & {
  semantic: UnavailableSemanticItem[];
  semanticUnavailableReason: string;
} {
  const precheck = precheckSemanticJudge(undefined, {});
  return {
    ...report,
    semantic: semanticUnavailableSection(precheck, plannedByMetric),
    semanticUnavailableReason: `disabled_by_default: 未授权原生语义评分；${precheck.reason}`
  };
}
