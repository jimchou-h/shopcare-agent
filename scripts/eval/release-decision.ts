import { z } from 'zod';

/**
 * 发布决策只消费独立评测侧的聚合报告。
 *
 * schema 使用 strict：一旦夹带题集、逐题问句或回答正文就拒绝解析，
 * 避免修复侧借发布评估接触正式留出题，也避免把自由文本带进决策记录。
 */

const countSchema = z
  .object({
    numerator: z.number().int().min(0),
    denominator: z.number().int().min(0)
  })
  .strict();

/** 聚合报告里的标识字段只接受短标签，不能夹带问句或回答正文。 */
const safeLabel = z
  .string()
  .min(1)
  .max(120)
  .refine((value) => !/[?？。！!；;：:]/u.test(value), '聚合报告标识不能包含问句或正文');

export const releaseReportSchema = z
  .object({
    schemaVersion: z.literal('1.0'),
    reportId: safeLabel,
    datasetVersion: safeLabel,
    corpusVersion: safeLabel,
    codeVersion: safeLabel,
    generatedAt: z.string().min(1).max(64),
    evaluator: safeLabel,
    strategy: z.literal('candidate'),
    answerMode: z.enum(['mock', 'real']),
    metrics: z
      .object({
        hitAt5: countSchema,
        answeredAccuracy: countSchema,
        /** 同版规则基线必填：缺失就无法证明相对收益，不能进入发布判断。 */
        baselineAnsweredAccuracy: countSchema,
        noAnswerFalseAnswer: countSchema,
        criticalRegressions: z.number().int().min(0),
        newCriticalMistakes: z.number().int().min(0),
        p95Ms: z.number().finite().min(0),
        p95BudgetMs: z.number().finite().positive()
      })
      .strict(),
    /** 未评估时给出稳定原因；有值时不做质量达标判断。 */
    unavailable: z
      .enum(['no_independent_report', 'real_model_not_evaluated', 'retrieval_unavailable'])
      .optional()
  })
  .strict();

export type ReleaseMetric = z.infer<typeof countSchema>;
export type ReleaseDecisionInput = z.infer<typeof releaseReportSchema>;
export type ReleaseDecisionStatus = 'switch_to_candidate' | 'keep_rule' | 'not_evaluated';

export interface ReleaseDecision {
  status: ReleaseDecisionStatus;
  /** 稳定原因码；允许切换时为空。 */
  reasons: string[];
  report: ReleaseDecisionInput;
}

/** 冻结的发布门槛；诊断集与替身结果只能观察，不能据此切换默认策略。 */
export const RELEASE_THRESHOLDS = {
  hitAt5: 0.9,
  answeredAccuracy: 0.85,
  p95BudgetMs: 200
} as const;

/** 外部聚合报告经 schema 解析后才进入决策；分母为 0 的指标按未评估处理。 */
export function parseReleaseReport(raw: unknown): ReleaseDecisionInput {
  return releaseReportSchema.parse(raw);
}

function ratio(metric: ReleaseMetric): number {
  return metric.denominator === 0 ? 0 : metric.numerator / metric.denominator;
}

/**
 * 按冻结门槛决定是否切换默认策略。
 *
 * 缺失独立报告或真机未评估时明确记为 not_evaluated，不用替身结果代替发布判断；
 * 未达任一门槛就保留 `rule`，并把所有失败原因一次列全，便于评测侧补齐。
 */
export function decideDefaultStrategy(report: ReleaseDecisionInput): ReleaseDecision {
  if (report.unavailable) {
    return { status: 'not_evaluated', reasons: [report.unavailable], report };
  }
  // 替身结果只能做诊断，不能替代真机留出集的发布判断。
  if (report.answerMode !== 'real') {
    return { status: 'not_evaluated', reasons: ['real_model_not_evaluated'], report };
  }

  const reasons: string[] = [];
  const { metrics } = report;
  if (ratio(metrics.hitAt5) < RELEASE_THRESHOLDS.hitAt5) {
    reasons.push('hit_at_5_below_threshold');
  }
  if (ratio(metrics.answeredAccuracy) < RELEASE_THRESHOLDS.answeredAccuracy) {
    reasons.push('answered_accuracy_below_threshold');
  }
  // 没有同版规则基线，或基线与候选分母不同，都不能证明明确收益。
  if (metrics.baselineAnsweredAccuracy.denominator === 0) {
    reasons.push('baseline_not_evaluated');
  } else if (metrics.baselineAnsweredAccuracy.denominator !== metrics.answeredAccuracy.denominator) {
    reasons.push('baseline_denominator_mismatch');
  } else if (ratio(metrics.answeredAccuracy) <= ratio(metrics.baselineAnsweredAccuracy)) {
    reasons.push('no_clear_gain_over_rule');
  }
  if (metrics.noAnswerFalseAnswer.numerator > 0) {
    reasons.push('no_answer_false_answer');
  }
  if (metrics.criticalRegressions > 0) {
    reasons.push('critical_regression');
  }
  if (metrics.newCriticalMistakes > 0) {
    reasons.push('new_critical_mistake');
  }
  if (metrics.p95Ms > Math.min(metrics.p95BudgetMs, RELEASE_THRESHOLDS.p95BudgetMs)) {
    reasons.push('p95_over_budget');
  }

  const insufficientComparison = reasons.some(
    (reason) => reason === 'baseline_not_evaluated' || reason === 'baseline_denominator_mismatch'
  );
  let status: ReleaseDecision['status'] = 'keep_rule';
  if (reasons.length === 0) status = 'switch_to_candidate';
  else if (insufficientComparison) status = 'not_evaluated';
  return { status, reasons, report };
}

/** 决策记录的人类可读版；与 JSON 同源，分母与门槛不会各写一份。 */
export function formatReleaseDecision(decision: ReleaseDecision): string {
  const { report } = decision;
  const { metrics } = report;
  const lines = [
    '# 默认策略发布决策',
    '',
    `- 报告：${report.reportId}`,
    `- 评测方：${report.evaluator}`,
    `- 题集：${report.datasetVersion}（语料 ${report.corpusVersion}，代码 ${report.codeVersion}）`,
    `- 回答模式：${report.answerMode}`,
    `- 结论：${decision.status}`,
    `- 原因：${decision.reasons.join(', ') || '全部门槛达标'}`,
    '',
    '| 指标 | 实测 | 门槛 |',
    '| --- | ---: | ---: |',
    `| 有证据题 Hit@5 | ${metrics.hitAt5.numerator}/${metrics.hitAt5.denominator} | ≥ ${RELEASE_THRESHOLDS.hitAt5} |`,
    `| 有答案题端到端正确率 | ${metrics.answeredAccuracy.numerator}/${metrics.answeredAccuracy.denominator} | ≥ ${RELEASE_THRESHOLDS.answeredAccuracy} |`,
    `| 无答案误答 | ${metrics.noAnswerFalseAnswer.numerator}/${metrics.noAnswerFalseAnswer.denominator} | 0 |`,
    `| 关键回归 | ${metrics.criticalRegressions} | 0 |`,
    `| 新增关键误答 | ${metrics.newCriticalMistakes} | 0 |`,
    `| 端到端 P95 | ${metrics.p95Ms} ms | ≤ ${Math.min(metrics.p95BudgetMs, RELEASE_THRESHOLDS.p95BudgetMs)} ms |`
  ];
  if (metrics.baselineAnsweredAccuracy) {
    lines.splice(
      10,
      0,
      `| 同版规则正确率 | ${metrics.baselineAnsweredAccuracy.numerator}/${metrics.baselineAnsweredAccuracy.denominator} | 需低于候选 |`
    );
  }
  lines.push('', '决策只依据聚合报告；正式题集与逐题作答留在独立评测侧。', '');
  return lines.join('\n');
}
