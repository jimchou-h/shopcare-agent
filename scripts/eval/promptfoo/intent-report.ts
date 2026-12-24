import type { EvaluateResult } from 'promptfoo';
import type { IntentFailureKind, IntentLabel, Verdict } from './contracts.js';
import type { FrozenManifest } from './frozen-manifest.js';
import type { IntentProviderMetadata } from './intent-provider.js';
import { attachSemanticSection, type UnavailableSemanticItem } from './semantic-judge.js';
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
import { intentClassificationMetrics, type IntentMetrics } from './metrics.js';
import { intentVerdictFromNative } from './native-verdict.js';

export interface IntentSampleRef {
  id: string;
  expectation: { label: IntentLabel };
}

export interface PromptfooReport extends ReportBaseFields {
  suite: 'intent';
  outcome: ReportOutcome;
  metrics?: IntentMetrics;
  semantic?: UnavailableSemanticItem[];
  semanticUnavailableReason?: string;
  results: Array<{
    sampleId: string;
    expected: IntentLabel;
    actual: string;
    verdict: Verdict;
    failureKind?: IntentFailureKind;
  }>;
}

interface IntentRowContext {
  sample: IntentSampleRef;
}

function evaluateIntentResult(
  sample: IntentSampleRef,
  result: EvaluateResult
): PromptfooReport['results'][number] {
  const actual = String(result.response?.output ?? '');
  const metadata = (result.response?.metadata ?? {}) as IntentProviderMetadata;
  // 9.1：原生 success 是唯一逐题判定来源；完整性检查由 native-verdict 统一处理
  // ——零调用即使原生命中正确标签也不能通过。
  const nativeVerdict = intentVerdictFromNative({
    nativeSuccess: result.success === true,
    calls: metadata.calls ?? 0,
    ...(metadata.failureKind ? { failureKind: metadata.failureKind } : {})
  });
  return {
    sampleId: sample.id,
    expected: sample.expectation.label,
    actual,
    verdict: nativeVerdict.verdict,
    ...(nativeVerdict.failureKind ? { failureKind: nativeVerdict.failureKind } : {})
  };
}

export function buildReport(
  summary: Parameters<typeof collectSuiteRows>[0]['summary'],
  samples: ReadonlyArray<IntentSampleRef>,
  identity: ReportIdentity,
  manifest: FrozenManifest
): PromptfooReport {
  const byId = new Map(samples.map((sample) => [sample.id, sample]));
  const { returned, verdicts, results } = collectSuiteRows<
    PromptfooReport['results'][number], IntentRowContext
  >({
    summary,
    manifest,
    suite: 'intent',
    context: (entry) => {
      const sample = byId.get(entry.sampleId);
      if (!sample) throw new Error('冻结意图样本与清单不一致（已脱敏）');
      return { sample };
    },
    // 冻结清单是唯一分母：框架漏题补为未执行，绝不按返回题数缩分母。
    missing: (_entry, context) => ({
      sampleId: context.sample.id,
      expected: context.sample.expectation.label,
      actual: 'NOT_EXECUTED',
      verdict: 'not_executed' as Verdict
    }),
    evaluate: (_entry, result, context) => evaluateIntentResult(context.sample, result)
  });
  // Accuracy 与九类 Macro F1 从同一次原生结果派生，不重跑请求、不另存逐题判分。
  const metrics = intentClassificationMetrics(
    results.map((result) => ({
      expected: result.expected,
      actual: result.actual,
      success: result.verdict === 'passed'
    }))
  );
  const withSemantic = attachSemanticSection({
    suite: 'intent' as const,
    ...reportSummary(identity, manifest, returned, verdicts),
    metrics,
    results
  });
  return { ...withSemantic, outcome: outcomeOfReport(withSemantic, manifest) };
}

export function printIntentReport(
  report: PromptfooReport,
  reportPath: string,
  callEntries: number
): void {
  printReportOutcome(report);
  if (report.identity.profile && report.coverage) {
    const { planned, executed, required, diagnosis, notExecuted } = report.coverage;
    process.stdout.write(`覆盖：执行 ${executed}/${planned}，必测 ${required}，诊断 ${diagnosis}，缺测 ${notExecuted}\n`);
  }
  for (const result of report.results) {
    process.stdout.write(
      `${result.sampleId}\t${JSON.stringify(result.expected)}\t实际 ${result.actual}\t${result.verdict}` +
        `${result.failureKind ? `\t${result.failureKind}` : ''}\n`
    );
  }
  if (report.metrics) {
    const { accuracy, macroF1 } = report.metrics;
    process.stdout.write(
      `Accuracy ${accuracy.numerator}/${accuracy.denominator}（${accuracy.value === null ? 'N/A' : `${(accuracy.value * 100).toFixed(1)}%`}）；` +
        `Macro F1 ${macroF1.value === null ? 'N/A' : macroF1.value.toFixed(4)}` +
        `（有标注 ${macroF1.classesWithSamples.length} 类，缺 ${macroF1.missingClasses.length} 类）\n`
    );
  }
  if (report.semantic && report.semantic.length > 0) {
    const summary = report.semantic.map((item) =>
      `${item.name} N/A（预定 ${item.planned ?? '未统计'}，有效 ${item.valid}，未评 ${item.unevaluated ?? '未统计'}）`).join('；');
    process.stdout.write(`可选语义分：${summary}\n`);
  }
  printReportPaths(reportPath, callEntries);
}
