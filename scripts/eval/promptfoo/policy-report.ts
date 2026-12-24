import type { EvaluateResult } from 'promptfoo';
import type { PolicyGroup, Verdict } from './contracts.js';
import type { FrozenPolicySample } from './dataset.js';
import type { FrozenManifest } from './frozen-manifest.js';
import { summarizeVerdicts } from './rubric.js';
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
import {
  policyQualityMetrics,
  executionErrorMetricSample,
  metricSampleOf,
  notExecutedMetricSample,
  type PolicyMetricSample,
  type PolicyQualityMetrics
} from './policy-metrics.js';
import {
  readObservation,
  type PolicyFailureKind,
  type PolicyObservation
} from './policy-provider.js';
import { readShopcareMetadata } from './policy-verdict.js';
import type {
  PolicyCitationVerdict,
  PolicyEndToEnd,
  PolicyFactVerdict,
  PolicyModelVerdict
} from './scoring.js';

export interface PolicyPromptfooReport extends ReportBaseFields {
  suite: 'policy';
  outcome: ReportOutcome;
  groups: Record<PolicyGroup, ReturnType<typeof summarizeVerdicts>>;
  quality?: PolicyQualityMetrics;
  semantic?: UnavailableSemanticItem[];
  semanticUnavailableReason?: string;
  results: Array<{
    sampleId: string;
    group: PolicyGroup;
    expected: {
      response: string;
      evidenceIds: string[];
      keyFacts: string[];
    };
    actual: string;
    verdict: Verdict;
    /** 判定来源恒为 Promptfoo 原生断言，便于核对无第二份逐题判分。 */
    verdictSource?: 'native';
    /** 三层判分：模型表现、服务端引用校验、端到端结果互不代替。 */
    modelVerdict: PolicyModelVerdict;
    citationVerdict: PolicyCitationVerdict;
    factVerdict: PolicyFactVerdict;
    endToEnd: PolicyEndToEnd;
    failureKind?: PolicyFailureKind;
    observation: PolicyObservation;
  }>;
}

/** 缺业务断言元数据时用于报告的占位观测：只含展示字段，不参与任何判定。 */
function emptyObservation(failure?: PolicyFailureKind): PolicyObservation {
  return {
    status: failure ?? 'invalid_structure',
    httpStatus: 0,
    quoteLocatable: false,
    generationCalls: 0,
    candidates: [],
    modelInputCandidates: [],
    outputEvents: [],
    finalSourcesTraceable: false,
    generationObserved: false,
    modelInputObserved: false,
    validationDiagnostics: [],
    degraded: true,
    ...(failure ? { failure } : {})
  };
}

interface PolicyRowContext {
  sample: FrozenPolicySample;
}

function policyRowBase(sample: FrozenPolicySample) {
  return {
    sampleId: sample.sampleId,
    group: sample.group,
    expected: sample.expectation
  };
}

function evaluatePolicyResult(
  sample: FrozenPolicySample,
  result: EvaluateResult,
  mode: 'fixture' | 'real',
  metricSamples: PolicyMetricSample[]
): PolicyPromptfooReport['results'][number] {
  const output = String(result.response?.output ?? '');
  const observation = readObservation(output);
  const metadata = readShopcareMetadata(result, sample.sampleId, {
    mode,
    observedMode: observation?.runMode
  });
  if (!metadata) {
    // 元数据缺失、重复、非法或与原生断言矛盾：记执行错误，禁止重算通过。
    metricSamples.push(executionErrorMetricSample(sample));
    return {
      ...policyRowBase(sample),
      actual: observation
        ? `${observation.status}|出处=${observation.sourceId ?? 'none'}|生成=${observation.generationCalls}`
        : 'INVALID_ASSERTION_METADATA',
      verdict: 'execution_error' as Verdict,
      verdictSource: 'native' as const,
      modelVerdict: 'execution_error' as PolicyModelVerdict,
      citationVerdict: 'not_observed' as PolicyCitationVerdict,
      factVerdict: 'not_applicable' as PolicyFactVerdict,
      endToEnd: 'execution_error' as PolicyEndToEnd,
      failureKind: 'invalid_structure' as PolicyFailureKind,
      observation: observation ?? emptyObservation('invalid_structure')
    };
  }
  metricSamples.push(metricSampleOf(sample, metadata, observation));
  return {
    ...policyRowBase(sample),
    actual: observation
      ? `${observation.status}|出处=${observation.sourceId ?? 'none'}|生成=${observation.generationCalls}`
      : metadata.verdict,
    verdict: metadata.verdict,
    verdictSource: 'native' as const,
    modelVerdict: metadata.modelVerdict as PolicyModelVerdict,
    citationVerdict: metadata.citationVerdict as PolicyCitationVerdict,
    factVerdict: metadata.factVerdict as PolicyFactVerdict,
    endToEnd: metadata.endToEnd as PolicyEndToEnd,
    ...(metadata.failureKind ? { failureKind: metadata.failureKind } : {}),
    observation: observation ?? emptyObservation()
  };
}

export function buildPolicyReport(
  summary: Parameters<typeof collectSuiteRows>[0]['summary'],
  samples: readonly FrozenPolicySample[],
  identity: ReportIdentity,
  manifest: FrozenManifest
): PolicyPromptfooReport {
  const { mode } = identity;
  const byId = new Map(samples.map((sample) => [sample.sampleId, sample]));
  // 10.2：判定与指标布尔全部来自一次断言写入的 metadata.shopcare。这里只回读，
  // 不再解析输出判分、不再从原始事件重算引用或展示不一致的分项。
  const metricSamples: PolicyMetricSample[] = [];
  const { returned, verdicts, results } = collectSuiteRows<
    PolicyPromptfooReport['results'][number], PolicyRowContext
  >({
    summary,
    manifest,
    suite: 'policy',
    context: (entry) => {
      const sample = byId.get(entry.sampleId);
      if (!sample) throw new Error('冻结政策样本与清单不一致（已脱敏）');
      return { sample };
    },
    // 冻结清单是唯一分母：框架漏题补为未执行并保留组别，不按返回题数缩分母。
    missing: (_entry, context) => {
      const { sample } = context;
      metricSamples.push(notExecutedMetricSample(sample));
      return {
        ...policyRowBase(sample),
        actual: 'NOT_EXECUTED',
        verdict: 'not_executed' as Verdict,
        modelVerdict: 'not_executed' as PolicyModelVerdict,
        citationVerdict: 'not_applicable' as PolicyCitationVerdict,
        factVerdict: 'not_applicable' as PolicyFactVerdict,
        endToEnd: 'not_executed' as PolicyEndToEnd,
        observation: emptyObservation()
      };
    },
    evaluate: (_entry, result, context) =>
      evaluatePolicyResult(context.sample, result, mode, metricSamples)
  });

  const groupVerdicts: Record<PolicyGroup, Verdict[]> = {
    answered: [],
    no_evidence: [],
    diagnosis: []
  };
  for (const result of results) groupVerdicts[result.group].push(result.verdict);

  const withSemantic = attachSemanticSection({
    suite: 'policy' as const,
    ...reportSummary(identity, manifest, returned, verdicts),
    groups: {
      answered: summarizeVerdicts(groupVerdicts.answered),
      no_evidence: summarizeVerdicts(groupVerdicts.no_evidence),
      diagnosis: summarizeVerdicts(groupVerdicts.diagnosis)
    },
    // 质量指标从同一批判定布尔与冻结清单派生，不重新判题、不重跑检索。
    quality: policyQualityMetrics(metricSamples),
    results
  }, {
    // 两项可选语义分只适用于有据作答的 answered 题；关闭时按冻结分母记录预定/有效/未评。
    'answer-relevance': samples.filter((sample) => sample.group === 'answered').length,
    'context-faithfulness': samples.filter((sample) => sample.group === 'answered').length
  });
  return { ...withSemantic, outcome: outcomeOfReport(withSemantic, manifest) };
}

export function printPolicyReport(
  report: PolicyPromptfooReport,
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
  if (report.quality) {
    const q = report.quality;
    const pct = (metric: { value: number | null }): string =>
      (metric.value === null ? 'N/A' : `${(metric.value * 100).toFixed(1)}%`);
    const fixed = (metric: { value: number | null }): string =>
      (metric.value === null ? 'N/A' : metric.value.toFixed(4));
    process.stdout.write(
      `Hit@5 ${pct(q.hitAt5)}；MRR@5 ${fixed(q.mrrAt5)}；Recall@5 ${pct(q.recallAt5)}；` +
        `引用正确率 ${pct(q.citationCorrectness)}；误拒率 ${pct(q.falseRefusal)}；` +
        `无依据误答率 ${pct(q.noEvidenceFalseAnswer)}（诊断排除 ${q.diagnosisExcluded}，` +
        `缺排名 ${q.missingRanking}）\n`
    );
  }
  // 11.3：两项可选语义分默认关闭，终端与 JSON 一致展示 N/A 及预定/有效/未评数量。
  if (report.semantic && report.semantic.length > 0) {
    const summary = report.semantic.map((item) =>
      `${item.name} N/A（预定 ${item.planned ?? '未统计'}，有效 ${item.valid}，未评 ${item.unevaluated ?? '未统计'}）`).join('；');
    process.stdout.write(`可选语义分：${summary}\n`);
  }
  printReportPaths(reportPath, callEntries);
}
