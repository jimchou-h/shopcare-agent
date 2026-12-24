import type { EvaluateResult } from 'promptfoo';
import {
  aggregateMultiEvaluation,
  type MultiAggregateSummary,
  type MultiBaselineRunResult,
  type MultiCallCounts,
  type PolicyPlanObservation,
  type RoundResult
} from '../multi-policy.js';
import type { FrozenManifest } from './frozen-manifest.js';
import type { MultiPolicyArm, MultiPolicyPlan } from './multi-policy-fixtures.js';
import {
  readMultiPolicyMetadata,
  type MultiPolicyRunVerdict
} from './multi-policy-verdict.js';
import {
  collectSuiteRows,
  outcomeOfReport,
  printReportOutcome,
  printReportPaths,
  reportSummary,
  type ReportBaseFields,
  type ReportIdentity,
  type ReportOutcome
} from './report-core.js';

export interface MultiPolicyPromptfooReport extends ReportBaseFields {
  suite: 'multi-policy';
  outcome: ReportOutcome;
  /** 旧口径四项指标：由同次原生元数据的整轮明细聚合，不从返回题数重建分母。 */
  metrics: MultiAggregateSummary['metrics'];
  calls: MultiCallCounts;
  latencyMs: MultiAggregateSummary['latencyMs'];
  planning: MultiAggregateSummary['planning'];
  fixtureThresholdsMet: boolean;
  releaseDecision: 'hold';
  results: Array<{
    /** 计划键：multi:<caseId> / baseline:<caseId>:<q1|q2> / control:<controlId>。 */
    sampleId: string;
    arm: MultiPolicyArm;
    group: MultiPolicyArm;
    caseId?: string;
    itemId?: 'q1' | 'q2';
    controlId?: string;
    verdict: MultiPolicyRunVerdict;
    verdictSource: 'native';
    itemsPassed: number;
    itemsTotal: number;
    failureKind?: string;
    /** 以下观测只回读 metadata.shopcare；缺失时 null，保留计划分母。 */
    round: RoundResult | null;
    baseline: MultiBaselineRunResult | null;
    plan: PolicyPlanObservation | null;
    status?: string;
  }>;
}

interface MultiPolicyRowContext {
  plan: MultiPolicyPlan;
  plannedItems: number;
  base: {
    sampleId: string;
    arm: MultiPolicyArm;
    group: MultiPolicyArm;
    caseId?: string;
    itemId?: 'q1' | 'q2';
    controlId?: string;
    verdictSource: 'native';
  };
}

function multiPolicyRowContext(
  planByKey: ReadonlyMap<string, MultiPolicyPlan>,
  entry: FrozenManifest['samples'][number]
): MultiPolicyRowContext {
  const plan = planByKey.get(entry.sampleId);
  if (!plan || plan.group !== entry.group) {
    throw new Error('双问专项冻结计划与清单不一致（已脱敏）');
  }
  return {
    plan,
    plannedItems: (() => {
      if (plan.arm === 'multi') return 2;
      if (plan.arm === 'baseline') return 1;
      return 0;
    })(),
    base: {
      sampleId: entry.sampleId,
      arm: plan.arm,
      group: plan.group,
      ...(plan.caseId ? { caseId: plan.caseId } : {}),
      ...(plan.itemId ? { itemId: plan.itemId } : {}),
      ...(plan.controlId ? { controlId: plan.controlId } : {}),
      verdictSource: 'native' as const
    }
  };
}

function invalidMultiPolicyRow(
  context: MultiPolicyRowContext,
  verdict: 'not_executed' | 'execution_error',
  failureKind: string
): MultiPolicyPromptfooReport['results'][number] {
  return {
    ...context.base,
    verdict,
    itemsPassed: 0,
    itemsTotal: context.plannedItems,
    failureKind,
    round: null,
    baseline: null,
    plan: null
  };
}

/**
 * 双问专项报告：唯一逐键判定与逐项证据来自原生断言写入的 metadata.shopcare；
 * 冻结清单是唯一分母（12 个计划键），漏题或元数据损坏保留计划分母并记未执行/执行错误。
 * 四项指标、调用分类与拆分可信度复用旧脚本的 aggregateMultiEvaluation，不重新判题。
 */
export function buildMultiPolicyReport(
  summary: Parameters<typeof collectSuiteRows>[0]['summary'],
  plans: readonly MultiPolicyPlan[],
  identity: ReportIdentity,
  manifest: FrozenManifest
): MultiPolicyPromptfooReport {
  const planByKey = new Map(plans.map((plan) => [plan.key, plan]));
  const { returned, verdicts, results } = collectSuiteRows<
    MultiPolicyPromptfooReport['results'][number], MultiPolicyRowContext
  >({
    summary,
    manifest,
    suite: 'multi-policy',
    keyOf: (result: EvaluateResult) =>
      String((result.metadata as { planKey?: unknown } | undefined)?.planKey ?? ''),
    context: (entry) => multiPolicyRowContext(planByKey, entry),
    missing: (_entry, context) => invalidMultiPolicyRow(context, 'not_executed', 'result_missing'),
    evaluate: (_entry, result, context) => {
      const { plan } = context;
      const metadata = readMultiPolicyMetadata(result, context.base.sampleId);
      const matchesPlan = metadata !== undefined && (
        (metadata.arm === 'multi' && plan.arm === 'multi' && metadata.caseId === plan.caseId) ||
        (metadata.arm === 'baseline' && plan.arm === 'baseline' &&
          metadata.caseId === plan.caseId && metadata.itemId === plan.itemId) ||
        (metadata.arm === 'control' && plan.arm === 'control' && metadata.controlId === plan.controlId)
      );
      if (!metadata || !matchesPlan) {
        return invalidMultiPolicyRow(context, 'execution_error', 'invalid_assertion_metadata');
      }
      const round = metadata.arm === 'multi' ? metadata.round : null;
      const baseline = metadata.arm === 'baseline' ? metadata.baseline : null;
      const planObservation = metadata.arm === 'multi' || metadata.arm === 'control' ? metadata.plan : null;
      const status = metadata.arm === 'control' ? metadata.status ?? undefined : undefined;
      // 各执行臂各自必需的观测：整轮要轮次与计划，单问要基线观测，控制要计划与状态。
      // 单问基线没有计划观测，不能沿用整轮/控制的条件误判为缺观测。
      let missingObservation: boolean;
      if (metadata.arm === 'multi') {
        missingObservation = !round || !planObservation;
      } else if (metadata.arm === 'baseline') {
        missingObservation = !baseline;
      } else {
        missingObservation = !planObservation || status === undefined;
      }
      // schema 保证执行错误分支证据为空；若仍缺少观测，按执行错误保留分母。
      if (metadata.verdict === 'execution_error' || missingObservation) {
        return invalidMultiPolicyRow(context, 'execution_error', 'invalid_observation');
      }
      let failureKind: string | undefined;
      if (!metadata.passed) {
        if (metadata.arm === 'multi') {
          failureKind = 'round_failed';
        } else if (metadata.arm === 'baseline') {
          failureKind = 'single_failed';
        } else {
          failureKind = 'control_failed';
        }
      }
      return {
        ...context.base,
        verdict: metadata.verdict,
        itemsPassed: metadata.itemsPassed,
        itemsTotal: metadata.itemsTotal,
        ...(failureKind ? { failureKind } : {}),
        round,
        baseline,
        plan: planObservation,
        ...(status !== undefined ? { status } : {})
      };
    }
  });

  const rounds = results.flatMap((row) => (row.arm === 'multi' && row.round ? [row.round] : []));
  const baselines = results.flatMap((row) => (row.arm === 'baseline' && row.baseline ? [row.baseline] : []));
  const observations: PolicyPlanObservation[] = results.flatMap((row) => {
    if ((row.arm === 'multi' || row.arm === 'control') && row.plan) return [row.plan];
    return [];
  });
  // 调用次数从已核对的同次证据派生：整轮一次多问分类与一次共享/回退生成，单问基线各一次。
  const calls: MultiCallCounts = {
    multiClassifyCalls: rounds.length,
    multiGenerationCalls: rounds.filter((round) => round.outcome === 'multi_policy').length,
    fallbackGenerationCalls: rounds.filter((round) => round.outcome !== 'multi_policy').length,
    singleClassifyCalls: baselines.length,
    singleGenerationCalls: baselines.length
  };
  const aggregate = aggregateMultiEvaluation({
    rounds,
    calls,
    observations,
    singleLatencies: baselines.map((baseline) => baseline.latencyMs)
  });
  const qualityBlockingReasons: string[] = [];
  if (!aggregate.fixtureThresholdsMet) {
    const numeric = (metric: { value: string }): number => {
      return metric.value === 'N/A' ? 0 : Number(metric.value);
    };
    if (!(numeric(aggregate.metrics.itemCitationAccuracy) >= 0.9)) {
      qualityBlockingReasons.push('item_citation_accuracy_below_0.9');
    }
    if (!(numeric(aggregate.metrics.roundPassRate) >= 0.8)) {
      qualityBlockingReasons.push('round_pass_rate_below_0.8');
    }
    if (!(numeric(aggregate.metrics.noAnswerFalseAnswerRate) <= 0.05)) {
      qualityBlockingReasons.push('no_answer_false_answer_rate_above_0.05');
    }
  }
  const report = {
    suite: 'multi-policy' as const,
    ...reportSummary(identity, manifest, returned, verdicts),
    ...aggregate,
    results
  };
  return {
    ...report,
    outcome: outcomeOfReport({
      ...report,
      qualityPassed: aggregate.fixtureThresholdsMet,
      qualityBlockingReasons
    }, manifest)
  };
}

export function multiPolicyCallEntries(report: MultiPolicyPromptfooReport): number {
  return report.calls.multiClassifyCalls + report.calls.multiGenerationCalls +
    report.calls.fallbackGenerationCalls + report.calls.singleClassifyCalls +
    report.calls.singleGenerationCalls;
}

export function printMultiPolicyReport(
  report: MultiPolicyPromptfooReport,
  reportPath: string,
  callEntries: number
): void {
  printReportOutcome(report);
  const frac = (metric: { numerator: number; denominator: number; value: string }): string =>
    `${metric.numerator}/${metric.denominator}（${metric.value}）`;
  process.stdout.write(
    `[multi-policy] 整轮通过率 ${frac(report.metrics.roundPassRate)}；` +
      `子项引用正确率 ${frac(report.metrics.itemCitationAccuracy)}；` +
      `无答案误答率 ${frac(report.metrics.noAnswerFalseAnswerRate)}；` +
      `入模证据保留率 ${frac(report.metrics.evidenceRetention)}；` +
      `调用 分类 整轮=${report.calls.multiClassifyCalls} 单问=${report.calls.singleClassifyCalls} ` +
      `生成 整轮=${report.calls.multiGenerationCalls} 回退=${report.calls.fallbackGenerationCalls} ` +
      `单问=${report.calls.singleGenerationCalls}；` +
      `固定替身参考线=${report.fixtureThresholdsMet ? '达标' : '未达标'}，` +
      `发布决定=${report.releaseDecision}\n`
  );
  printReportPaths(reportPath, callEntries);
}
