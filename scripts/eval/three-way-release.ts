import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { pathToFileURL } from 'node:url';

/**
 * 独立真机三路报告的发布决策入口。
 *
 * 只消费冻结的聚合报告：严格 schema 接受枚举、分子分母、稳定原因码和耗时，
 * 不接受题集、逐题答复、引文或位置范围。本入口不切换默认策略，也不归档 Change。
 */

const metricCountSchema = z
  .object({
    numerator: z.number().int().nonnegative(),
    denominator: z.number().int().nonnegative(),
    value: z.number().min(0).max(1).nullable()
  })
  .strict()
  .refine((value) => value.numerator <= value.denominator, {
    message: '分子不能大于分母'
  });

const routeMetricsSchema = z
  .object({
    answeredAccuracy: metricCountSchema,
    hitAt5: metricCountSchema,
    noAnswerFalseAnswer: metricCountSchema,
    evidenceRetention: metricCountSchema,
    p95EndToEndMs: z.number().nonnegative(),
    upstreamFailures: z.number().int().nonnegative()
  })
  .strict();

const runSchema = z
  .object({
    datasetVersion: z.string().min(1),
    corpusVersion: z.string().min(1),
    indexFingerprint: z.string().min(1),
    codeVersion: z.string().min(1),
    evaluationSet: z.enum(['public_dev', 'independent_holdout']),
    generationMode: z.enum(['stub', 'real']),
    evaluator: z.string().min(1),
    model: z.string().min(1),
    embeddingModel: z.string().min(1).optional(),
    rerankModel: z.string().min(1).optional(),
    retrievalStrategy: z.string().min(1),
    answerChain: z.string().min(1),
    candidateBudget: z.number().int().positive(),
    configDifferences: z.array(z.string())
  })
  .strict();

export const threeWayReleaseReportSchema = z
  .object({
    schemaVersion: z.literal('1.0'),
    reportId: z.string().min(1),
    run: runSchema,
    metrics: z
      .object({
        A: routeMetricsSchema,
        B: routeMetricsSchema,
        C: routeMetricsSchema
      })
      .strict(),
    keyRegressions: z
      .object({
        total: z.number().int().nonnegative(),
        passed: z.number().int().nonnegative(),
        failures: z.array(z.string())
      })
      .strict()
      .refine((value) => value.passed <= value.total, { message: '通过数不能大于总数' }),
    newKeyErrors: z.number().int().nonnegative()
  })
  .strict();

export type ThreeWayReleaseReport = z.infer<typeof threeWayReleaseReportSchema>;

export interface ReleaseCondition {
  code: string;
  passed: boolean;
  actual: string;
  threshold: string;
}

export interface ThreeWayReleaseDecision {
  reportId?: string;
  status: 'ready' | 'not_ready' | 'not_evaluated';
  reasons: string[];
  conditions: ReleaseCondition[];
  defaultStrategy: 'rule';
}

export function parseThreeWayReleaseReport(raw: unknown) {
  return threeWayReleaseReportSchema.safeParse(raw);
}

const FAILURE_REASONS: Record<string, string> = {
  better_than_a: 'no_gain_over_a',
  not_worse_than_b: 'worse_than_b',
  hit5_threshold: 'hit5_below_threshold',
  accuracy_threshold: 'accuracy_below_threshold',
  key_regressions_passed: 'key_regression_failed',
  no_answer_false_answer: 'no_answer_false_answer',
  new_key_errors: 'new_key_errors',
  p95_within_budget: 'p95_over_budget'
};

function notEvaluated(reasons: string[]): ThreeWayReleaseDecision {
  return { status: 'not_evaluated', reasons, conditions: [], defaultStrategy: 'rule' };
}

function ratio(value: number | null): string {
  return value === null ? 'N/A' : `${(value * 100).toFixed(1)}%`;
}

export function decideThreeWayRelease(input: ThreeWayReleaseReport | undefined): ThreeWayReleaseDecision {
  if (!input) {
    return notEvaluated(['missing_report']);
  }
  const parsed = parseThreeWayReleaseReport(input);
  if (!parsed.success) {
    return notEvaluated(['invalid_report']);
  }
  const report = parsed.data;
  const notEvaluatedReasons: string[] = [];
  if (report.run.evaluationSet !== 'independent_holdout') {
    notEvaluatedReasons.push('not_independent_holdout');
  }
  if (report.run.generationMode !== 'real') {
    notEvaluatedReasons.push('stub_generation');
  }
  if (report.run.configDifferences.length > 0) {
    notEvaluatedReasons.push('config_mismatch');
  }
  const requiredCounts = [
    report.metrics.A.answeredAccuracy,
    report.metrics.A.hitAt5,
    report.metrics.A.noAnswerFalseAnswer,
    report.metrics.B.answeredAccuracy,
    report.metrics.B.hitAt5,
    report.metrics.B.noAnswerFalseAnswer,
    report.metrics.C.answeredAccuracy,
    report.metrics.C.hitAt5,
    report.metrics.C.noAnswerFalseAnswer,
    report.metrics.C.evidenceRetention
  ];
  if (requiredCounts.some((value) => value.denominator === 0 || value.value === null)) {
    notEvaluatedReasons.push('incomplete_metrics');
  }
  if (notEvaluatedReasons.length > 0) {
    return { ...notEvaluated(notEvaluatedReasons), reportId: report.reportId };
  }

  const { A, B, C } = report.metrics;
  const conditions: ReleaseCondition[] = [
    {
      code: 'better_than_a',
      passed: C.answeredAccuracy.value! > A.answeredAccuracy.value!,
      actual: `${ratio(C.answeredAccuracy.value)} vs A ${ratio(A.answeredAccuracy.value)}`,
      threshold: 'C > A'
    },
    {
      code: 'not_worse_than_b',
      passed: C.answeredAccuracy.value! >= B.answeredAccuracy.value!,
      actual: `${ratio(C.answeredAccuracy.value)} vs B ${ratio(B.answeredAccuracy.value)}`,
      threshold: 'C >= B'
    },
    {
      code: 'hit5_threshold',
      passed: C.hitAt5.value! >= 0.9,
      actual: ratio(C.hitAt5.value),
      threshold: '>= 90%'
    },
    {
      code: 'accuracy_threshold',
      passed: C.answeredAccuracy.value! >= 0.85,
      actual: ratio(C.answeredAccuracy.value),
      threshold: '>= 85%'
    },
    {
      code: 'key_regressions_passed',
      passed: report.keyRegressions.passed === report.keyRegressions.total && report.keyRegressions.failures.length === 0,
      actual: `${report.keyRegressions.passed}/${report.keyRegressions.total}`,
      threshold: '全部通过'
    },
    {
      code: 'no_answer_false_answer',
      passed: C.noAnswerFalseAnswer.numerator === 0,
      actual: String(C.noAnswerFalseAnswer.numerator),
      threshold: '0'
    },
    {
      code: 'new_key_errors',
      passed: report.newKeyErrors === 0,
      actual: String(report.newKeyErrors),
      threshold: '0'
    },
    {
      code: 'p95_within_budget',
      passed: C.p95EndToEndMs <= 200,
      actual: `${C.p95EndToEndMs} ms`,
      threshold: '<= 200 ms'
    }
  ];
  const reasons = conditions
    .filter((condition) => !condition.passed)
    .map((condition) => FAILURE_REASONS[condition.code] ?? condition.code);

  return {
    reportId: report.reportId,
    status: reasons.length === 0 ? 'ready' : 'not_ready',
    reasons,
    conditions,
    defaultStrategy: 'rule'
  };
}

export function formatThreeWayReleaseDecision(decision: ThreeWayReleaseDecision): string {
  const lines = [
    '# 独立真机三路发布决策',
    '',
    `- 报告：${decision.reportId ?? '未提供'}`,
    `- 结论：${decision.status}`,
    `- 默认策略：${decision.defaultStrategy}`,
    `- 原因码：${decision.reasons.length === 0 ? '无' : decision.reasons.join(', ')}`
  ];
  if (decision.conditions.length > 0) {
    lines.push('', '| 条件 | 结果 | 实测 | 门槛 |', '| --- | --- | --- | --- |');
    for (const condition of decision.conditions) {
      lines.push(
        `| ${condition.code} | ${condition.passed ? '通过' : '未通过'} | ${condition.actual} | ${condition.threshold} |`
      );
    }
  }
  return lines.join('\n');
}

export interface ThreeWayReleaseCliOptions {
  reportPath: string;
}

export function parseThreeWayReleaseArgs(argv: readonly string[]): ThreeWayReleaseCliOptions {
  let reportPath: string | undefined;
  for (const arg of argv) {
    if (!arg.startsWith('--report=')) {
      throw new Error(`未知评测参数：${arg}`);
    }
    reportPath = arg.slice('--report='.length);
  }
  if (!reportPath) {
    throw new Error('必须显式提供 --report=<聚合报告路径>。');
  }
  return { reportPath };
}

async function main(): Promise<void> {
  const options = parseThreeWayReleaseArgs(process.argv.slice(2));
  const raw: unknown = JSON.parse(await readFile(options.reportPath, 'utf8'));
  const decision = decideThreeWayRelease(raw as ThreeWayReleaseReport | undefined);
  process.stdout.write(`${formatThreeWayReleaseDecision(decision)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`发布决策失败：${message}\n`);
    process.exitCode = 1;
  });
}
