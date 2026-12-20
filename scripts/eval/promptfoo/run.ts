import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { EvaluateResult, EvaluateSummaryV2, EvaluateSummaryV3, EvaluateTestSuite } from 'promptfoo';
import { z } from 'zod';
import { createHandoffClassifier } from '../../../src/server/chat/handoff-classifier.js';
import { codeCommit } from './code-version.js';
import { FAQ_CORPUS_VERSION } from '../../../src/server/faq/corpus.js';
import type { IntentFailureKind, IntentLabel, IntentSample, PolicyGroup, Verdict } from './contracts.js';
import { readFrozenPolicySamples, readIntentDataset, type FrozenPolicySample } from './dataset.js';
import { frozenManifestOf, manifestOf, type FrozenManifest, type SamplePair } from './frozen-manifest.js';
import { readIntentFixtures, type IntentFixtureSet } from './intent-fixtures.js';
import type { IntentProviderMetadata } from './intent-provider.js';
import { buildIntentTestSuite } from './intent-suite.js';
import { installOfflineFetchGuard } from './offline-guard.js';
import {
  contentDigest,
  EXPANDED_PROFILE,
  PROMPTFOO_VERSION,
  NO_VARIANT_DIGEST,
  PROMPTFOO_SUITES,
  publicProfileOf,
  SCORING_VERSION,
  type PromptfooSuite
} from './manifest.js';
import { readPolicyFixtures, sentEvidenceDigest, type PolicyFixtureSet } from './policy-fixtures.js';
import {
  readObservation,
  type PolicyFailureKind,
  type PolicyObservation
} from './policy-provider.js';
import { readShopcareMetadata } from './policy-verdict.js';
import { buildPolicyTestSuite } from './policy-suite.js';
import { promptfooProjectDir } from './storage.js';
import {
  createGuardedFetch,
  newBudget,
  parseRealModeArgs,
  resolveRealMode,
  runWithSampleScope,
  type RealModeArgs,
  type RealModeBudget,
  type RealModeBudgetEvent,
  type RealModeRequest
} from './real-mode.js';
import { summarizeVerdicts } from './rubric.js';
import { intentClassificationMetrics, type IntentMetrics } from './metrics.js';
import {
  policyQualityMetrics,
  executionErrorMetricSample,
  metricSampleOf,
  notExecutedMetricSample,
  type PolicyMetricSample,
  type PolicyQualityMetrics
} from './policy-metrics.js';
import { attachSemanticSection, type UnavailableSemanticItem } from './semantic-judge.js';
import { evaluateNativeGate, type NativeGateOutcome } from './native-gate.js';
import { intentVerdictFromNative } from './native-verdict.js';
import type {
  PolicyCitationVerdict,
  PolicyEndToEnd,
  PolicyFactVerdict,
  PolicyModelVerdict
} from './scoring.js';

export interface PromptfooCliOptions {
  reviewAnswers?: boolean;
  suite: PromptfooSuite | 'all';
  profile?: typeof EXPANDED_PROFILE;
  /** 是否由调用方显式传入 --suite；真机模式以此区分缺省 all 与显式单套件。 */
  suiteExplicit: boolean;
  outDir: string;
  mode: 'fixture' | 'real';
  realArgs: RealModeArgs;
  runId?: string;
}

export function parsePromptfooArgs(argv: readonly string[]): PromptfooCliOptions {
  const profile = publicProfileOf(argv);
  const reviewAnswers = argv.includes('--review-answers');
  let suite: PromptfooSuite | 'all' = 'all';
  let suiteExplicit = false;
  let outDir = 'reports/eval/promptfoo';
  let mode: 'fixture' | 'real' = 'fixture';
  let runId: string | undefined;
  const realArgs: RealModeArgs = {};

  for (const arg of argv) {
    if (arg === '--review-answers') continue;
    if (arg === `--profile=${profile}` && profile) continue;
    if (arg.startsWith('--suite=')) {
      const value = arg.slice('--suite='.length);
      // 8.2：公开使用 rag 指政策套件，保留 policy 作为历史别名。
      const normalized = value === 'rag' ? 'policy' : value;
      if (normalized !== 'all' && !(PROMPTFOO_SUITES as readonly string[]).includes(normalized)) {
        throw new Error('未知套件参数（已脱敏）');
      }
      suite = normalized as PromptfooSuite | 'all';
      suiteExplicit = true;
    } else if (arg.startsWith('--out=')) {
      outDir = arg.slice('--out='.length);
      if (!outDir) throw new Error('--out 需要目录路径');
    } else if (arg.startsWith('--mode=')) {
      const value = arg.slice('--mode='.length);
      if (value !== 'fixture' && value !== 'real') throw new Error('--mode 只支持 fixture 或 real');
      mode = value;
    } else if (arg.startsWith('--run-id=')) {
      const value = arg.slice('--run-id='.length);
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(value)) throw new Error('运行 ID 只接受字母、数字、下划线和短横线');
      runId = value;
    } else if (
      arg.startsWith('--step=') || arg.startsWith('--model=') ||
      arg.startsWith('--max-calls=') || arg === '--confirm-budget'
    ) {
      parseRealModeArgs([arg], realArgs);
    } else {
      // 未知参数一律拒绝：不允许隐式裁判、分享、缓存或外部配置。
      throw new Error('未知参数（已脱敏）');
    }
  }

  if (reviewAnswers && (mode !== 'real' || suite !== 'policy' || !suiteExplicit)) {
    throw new Error('--review-answers 仅用于公开政策真机评测');
  }
  if (mode === 'fixture' && Object.keys(realArgs).length > 0) {
    throw new Error('离线模式不接受真机参数；请显式使用 --mode=real');
  }
  return {
    suite,
    ...(reviewAnswers ? { reviewAnswers } : {}),
    ...(profile ? { profile } : {}),
    suiteExplicit,
    outDir,
    mode,
    realArgs,
    ...(runId ? { runId } : {})
  };
}

function configureOffline(projectDir: string, cacheDir: string): void {
  // 在动态导入 promptfoo 之前设置，避免遥测、更新检查或结果共享产生外发。
  process.env.PROMPTFOO_DISABLE_TELEMETRY = '1';
  process.env.PROMPTFOO_DISABLE_UPDATE = '1';
  // 11.1：原生 SQLite 历史写到共用项目库（outDir 根），查看器用同一路径读取；
  // 逐题 JSON 导出仍落在 <out>/<runId>/<suite>/，按运行 ID 隔离互不覆盖。
  process.env.PROMPTFOO_CONFIG_DIR = promptfooProjectDir(projectDir);
  process.env.PROMPTFOO_CACHE_PATH = resolve(cacheDir, '.cache');
}

export interface RealRunInfo {
  model: string;
  step: 'classify' | 'generate';
  planned: number;
  calls: number;
  maxCalls: number;
  exhausted: boolean;
  events: RealModeBudgetEvent[];
  remaining: string[];
}

/** 对照前的身份核验：分母、版本、分组、模型与运行模式都来自运行前冻结信息。 */
export interface ReportIdentity {
  suite: PromptfooSuite;
  profile?: typeof EXPANDED_PROFILE;
  suiteVersion: string;
  fixtureVersion: string;
  toolVersion: string;
  scoringVersion: string;
  /** 被测代码提交版本；判分版本只描述口径，不能代替代码版本。 */
  codeCommit: string;
  corpusVersion: string;
  datasetDigest: string;
  /** 套用变体之前的公用固定响应摘要、变体清单摘要与实际入模响应摘要。 */
  fixturesDigest: string;
  variantsDigest: string;
  appliedDigest: string;
  groups: Record<string, number>;
  mode: 'fixture' | 'real';
  model: string;
  step: 'classify' | 'generate';
  runId: string;
}

export interface PromptfooReport {
  suite: 'intent';
  identity: ReportIdentity;
  suiteVersion: string;
  fixtureVersion: string;
  toolVersion: string;
  mode: 'fixture' | 'real';
  real?: RealRunInfo;
  node: string;
  planned: number;
  coverage?: SuiteCoverage;
  pairs?: readonly SamplePair[];
  summary: ReturnType<typeof summarizeVerdicts>;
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

export interface PolicyPromptfooReport {
  suite: 'policy';
  identity: ReportIdentity;
  suiteVersion: string;
  fixtureVersion: string;
  toolVersion: string;
  mode: 'fixture' | 'real';
  real?: RealRunInfo;
  node: string;
  planned: number;
  coverage?: SuiteCoverage;
  pairs?: readonly SamplePair[];
  summary: ReturnType<typeof summarizeVerdicts>;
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

export type AnyPromptfooReport = PromptfooReport | PolicyPromptfooReport;

interface GroupCoverage {
  planned: number;
  executed: number;
  notExecuted: number;
}

interface SuiteCoverage extends GroupCoverage {
  required: number;
  diagnosis: number;
  groups: Record<string, GroupCoverage>;
}

function coverageOf(
  manifest: FrozenManifest,
  returned: ReadonlyMap<string, EvaluateResult>
): SuiteCoverage {
  const groups = Object.fromEntries(Object.entries(manifest.groups).map(([group, planned]) =>
    [group, { planned, executed: 0, notExecuted: planned }]
  ));
  for (const sample of manifest.samples) {
    if (!returned.has(sample.sampleId)) continue;
    const group = groups[sample.group]!;
    group.executed += 1;
    group.notExecuted -= 1;
  }
  const diagnosis = manifest.groups.diagnosis ?? 0;
  return {
    planned: manifest.planned,
    executed: returned.size,
    notExecuted: manifest.planned - returned.size,
    required: manifest.planned - diagnosis,
    diagnosis,
    groups
  };
}

function buildReport(
  summary: EvaluateSummaryV3 | EvaluateSummaryV2,
  samples: readonly { id: string; expectation: { label: IntentLabel } }[],
  identity: ReportIdentity,
  manifest: FrozenManifest
): PromptfooReport {
  const expectedById = new Map(samples.map((sample) => [sample.id, sample.expectation.label]));
  const returned = new Map<string, EvaluateResult>();
  for (const result of summary.results as EvaluateResult[]) {
    const sampleId = String(result.vars?.sampleId ?? '');
    if (!expectedById.has(sampleId)) throw new Error('结果出现未冻结的意图样本 ID（已脱敏）');
    if (returned.has(sampleId)) throw new Error('同一冻结样本出现重复结果（已脱敏）');
    returned.set(sampleId, result);
  }
  // 冻结清单是唯一分母：框架漏题补为未执行，绝不按返回题数缩分母。
  const results = samples.map((sample) => {
    const result = returned.get(sample.id);
    if (!result) {
      return {
        sampleId: sample.id,
        expected: sample.expectation.label,
        actual: 'NOT_EXECUTED',
        verdict: 'not_executed' as Verdict
      };
    }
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
  });
  // Accuracy 与九类 Macro F1 从同一次原生结果派生，不重跑请求、不另存逐题判分。
  const metrics = intentClassificationMetrics(
    results.map((result) => ({
      expected: result.expected,
      actual: result.actual,
      success: result.verdict === 'passed'
    }))
  );
  return attachSemanticSection({
    suite: 'intent' as const,
    identity,
    suiteVersion: identity.suiteVersion,
    fixtureVersion: identity.fixtureVersion,
    toolVersion: PROMPTFOO_VERSION,
    mode: identity.mode,
    node: process.version,
    planned: manifest.planned,
    coverage: coverageOf(manifest, returned),
    ...(manifest.pairs ? { pairs: manifest.pairs } : {}),
    summary: summarizeVerdicts(results.map((result) => result.verdict)),
    metrics,
    results
  });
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

function buildPolicyReport(
  summary: EvaluateSummaryV3 | EvaluateSummaryV2,
  samples: readonly FrozenPolicySample[],
  identity: ReportIdentity,
  manifest: FrozenManifest
): PolicyPromptfooReport {
  const mode = identity.mode;
  const byId = new Map(samples.map((sample) => [sample.sampleId, sample]));
  const returned = new Map<string, EvaluateResult>();
  for (const result of summary.results as EvaluateResult[]) {
    const sampleId = String(result.vars?.sampleId ?? '');
    if (!byId.has(sampleId)) throw new Error('结果出现未冻结的政策样本 ID（已脱敏）');
    if (returned.has(sampleId)) throw new Error('同一冻结样本出现重复结果（已脱敏）');
    returned.set(sampleId, result);
  }
  const groupVerdicts: Record<PolicyGroup, Verdict[]> = {
    answered: [],
    no_evidence: [],
    diagnosis: []
  };
  // 10.2：判定与指标布尔全部来自一次断言写入的 metadata.shopcare。这里只回读，
  // 不再解析输出判分、不再从原始事件重算引用或展示不一致的分项。
  const metricSamples: PolicyMetricSample[] = [];
  const results = samples.map((sample) => {
    const result = returned.get(sample.sampleId);
    // 冻结清单是唯一分母：框架漏题补为未执行并保留组别，不按返回题数缩分母。
    if (!result) {
      groupVerdicts[sample.group].push('not_executed');
      metricSamples.push(notExecutedMetricSample(sample));
      return {
        sampleId: sample.sampleId,
        group: sample.group,
        expected: sample.expectation,
        actual: 'NOT_EXECUTED',
        verdict: 'not_executed' as Verdict,
        modelVerdict: 'not_executed' as PolicyModelVerdict,
        citationVerdict: 'not_applicable' as PolicyCitationVerdict,
        factVerdict: 'not_applicable' as PolicyFactVerdict,
        endToEnd: 'not_executed' as PolicyEndToEnd,
        observation: emptyObservation()
      };
    }
    const output = String(result.response?.output ?? '');
    const observation = readObservation(output);
    const metadata = readShopcareMetadata(result, sample.sampleId, {
      mode,
      observedMode: observation?.runMode
    });
    if (!metadata) {
      // 元数据缺失、重复、非法或与原生断言矛盾：记执行错误，禁止重算通过。
      groupVerdicts[sample.group].push('execution_error');
      metricSamples.push(executionErrorMetricSample(sample));
      return {
        sampleId: sample.sampleId,
        group: sample.group,
        expected: sample.expectation,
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
    groupVerdicts[sample.group].push(metadata.verdict);
    metricSamples.push(metricSampleOf(sample, metadata, observation));
    return {
      sampleId: sample.sampleId,
      group: sample.group,
      expected: sample.expectation,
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
  });
  return attachSemanticSection({
    suite: 'policy' as const,
    identity,
    suiteVersion: identity.suiteVersion,
    fixtureVersion: identity.fixtureVersion,
    toolVersion: PROMPTFOO_VERSION,
    mode,
    node: process.version,
    planned: manifest.planned,
    coverage: coverageOf(manifest, returned),
    ...(manifest.pairs ? { pairs: manifest.pairs } : {}),
    summary: summarizeVerdicts(results.map((result) => result.verdict)),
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
}

function printReport(report: AnyPromptfooReport, reportPath: string, callEntries: number): void {
  process.stdout.write(
    `${report.suite} 套件：${report.summary.passed}/${report.planned} 通过；` +
      `失败 ${report.summary.failed}，执行错误 ${report.summary.executionErrors}，` +
      `待复核 ${report.summary.needsReview}，未执行 ${report.summary.notExecuted}\n`
  );
  if (report.identity.profile && report.coverage) {
    const { planned, executed, required, diagnosis, notExecuted } = report.coverage;
    process.stdout.write(`覆盖：执行 ${executed}/${planned}，必测 ${required}，诊断 ${diagnosis}，缺测 ${notExecuted}\n`);
  }
  for (const result of report.results) {
    process.stdout.write(
      `${result.sampleId}\t${JSON.stringify(result.expected)}\t实际 ${result.actual}\t${result.verdict}` +
        `${'failureKind' in result && result.failureKind ? `\t${result.failureKind}` : ''}\n`
    );
  }
  if (report.suite === 'intent' && report.metrics) {
    const { accuracy, macroF1 } = report.metrics;
    process.stdout.write(
      `Accuracy ${accuracy.numerator}/${accuracy.denominator}（${accuracy.value === null ? 'N/A' : `${(accuracy.value * 100).toFixed(1)}%`}）；` +
        `Macro F1 ${macroF1.value === null ? 'N/A' : macroF1.value.toFixed(4)}` +
        `（有标注 ${macroF1.classesWithSamples.length} 类，缺 ${macroF1.missingClasses.length} 类）\n`
    );
  }
  if (report.suite === 'policy' && report.quality) {
    const q = report.quality;
    const pct = (metric: { value: number | null }): string =>
      metric.value === null ? 'N/A' : `${(metric.value * 100).toFixed(1)}%`;
    const fixed = (metric: { value: number | null }): string =>
      metric.value === null ? 'N/A' : metric.value.toFixed(4);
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
      `${item.name} N/A（预定 ${item.planned ?? '未统计'}，有效 ${item.valid}，未评 ${item.unevaluated ?? '未统计'}）`
    ).join('；');
    process.stdout.write(`可选语义分：${summary}\n`);
  }
  process.stdout.write(`本地报告：${reportPath}\n`);
  process.stdout.write(`被测调用次数：${callEntries}\n`);
}

export interface CombinedPromptfooReport {
  suite: 'all';
  mode: 'fixture' | 'real';
  reports: AnyPromptfooReport[];
}

/**
 * 11.3 落盘投影：原生 `promptfoo-results.json` 是唯一逐题明细，
 * `report.json` 只保留冻结分母下的分组、指标与运行引用，不再重复保存逐题数据。
 * 内存 report 仍含完整 results，供门禁与指标派生使用，两者不共用落盘结构。
 */
export type ReportProjection = Omit<AnyPromptfooReport, 'results'> & {
  resultRef: string;
  resultCount: number;
};

export function projectReportForDisk(report: AnyPromptfooReport): ReportProjection {
  const { results, ...projection } = report;
  return { ...projection, resultRef: 'promptfoo-results.json', resultCount: results.length };
}

/** 汇总只描述运行引用与各套件摘要，不内嵌重复的完整逐题报告。 */
export interface SummaryProjection {
  suite: 'all';
  mode: 'fixture' | 'real';
  runId: string;
  coverage?: Omit<SuiteCoverage, 'groups'>;
  reports: Array<{
    suite: PromptfooSuite;
    path: string;
    resultRef: string;
    identity: AnyPromptfooReport['identity'];
    summary: AnyPromptfooReport['summary'];
    coverage?: SuiteCoverage;
    groups?: PolicyPromptfooReport['groups'];
  }>;
}

export function projectSummaryForDisk(
  combined: CombinedPromptfooReport,
  runId: string
): SummaryProjection {
  const coverage = combined.reports.flatMap((report) => report.coverage ? [report.coverage] : []);
  const totalCoverage = coverage.reduce((total, suite) => ({
    planned: total.planned + suite.planned,
    executed: total.executed + suite.executed,
    notExecuted: total.notExecuted + suite.notExecuted,
    required: total.required + suite.required,
    diagnosis: total.diagnosis + suite.diagnosis
  }), { planned: 0, executed: 0, notExecuted: 0, required: 0, diagnosis: 0 });
  return {
    suite: 'all',
    mode: combined.mode,
    runId,
    ...(coverage.length === combined.reports.length ? { coverage: totalCoverage } : {}),
    reports: combined.reports.map((report) => ({
      suite: report.suite,
      path: `${report.suite}/report.json`,
      resultRef: 'promptfoo-results.json',
      identity: report.identity,
      summary: report.summary,
      ...(report.coverage ? { coverage: report.coverage } : {}),
      ...('groups' in report ? { groups: report.groups } : {})
    }))
  };
}

export type PromptfooRunResult = AnyPromptfooReport | CombinedPromptfooReport;

export interface PromptfooRunDeps {
  env?: NodeJS.ProcessEnv;
  /** 仅供工程验收注入本地传输替身；默认使用真实 fetch，且只在显式真机模式下使用。 */
  fetchImpl?: typeof fetch;
}

function realFailureOf(
  budget: RealModeBudget,
  sampleId: string | undefined,
  target: 'intent' | 'policy'
): IntentFailureKind | PolicyFailureKind | undefined {
  // 优先使用本题绑定的原因；并发时不能用最后一条全局事件覆盖其他题。
  const kind = (sampleId ? budget.failuresBySample.get(sampleId) : undefined) ??
    budget.events.filter((item) => item.kind !== 'request' && (!sampleId || item.sampleId === sampleId)).at(-1)?.kind;
  if (!kind) return undefined;
  // 传输边界的稳定原因直接透传，不再折叠成上游错误；超时按套件各自的失败码命名。
  if (kind === 'generation_timeout') return target === 'intent' ? 'timeout' : 'generation_timeout';
  if (kind === 'invalid_request') return 'invalid_structure';
  if (kind === 'upstream_error') return 'upstream_error';
  if (kind === 'aborted' || kind === 'http_auth' || kind === 'http_rate_limited' ||
      kind === 'http_5xx' || kind === 'budget_exhausted' ||
      kind === 'model_mismatch' || kind === 'blocked_destination') return kind;
  return undefined;
}

function realInfoOf(request: RealModeRequest, budget: RealModeBudget, report: AnyPromptfooReport): RealRunInfo {
  return {
    model: request.model,
    step: request.step,
    planned: request.estimatedCalls,
    calls: budget.calls,
    maxCalls: budget.maxCalls,
    exhausted: budget.exhausted,
    events: [...budget.events],
    remaining: report.results
      .filter((result) => result.verdict === 'not_executed' || result.failureKind === 'budget_exhausted')
      .map((result) => result.sampleId)
  };
}

function reportIdentityOf(
  manifest: FrozenManifest,
  request: RealModeRequest | undefined,
  runId: string,
  fixtures: IntentFixtureSet | PolicyFixtureSet,
  profile: PromptfooCliOptions['profile']
): ReportIdentity {
  const isIntent = manifest.suite === 'intent';
  return {
    suite: manifest.suite,
    ...(profile ? { profile } : {}),
    suiteVersion: manifest.version,
    fixtureVersion: fixtures.version,
    toolVersion: PROMPTFOO_VERSION,
    scoringVersion: SCORING_VERSION,
    codeCommit: codeCommit(),
    corpusVersion: FAQ_CORPUS_VERSION,
    datasetDigest: manifest.datasetDigest,
    fixturesDigest: contentDigest(fixtures),
    variantsDigest: NO_VARIANT_DIGEST,
    appliedDigest: contentDigest(fixtures),
    groups: { ...manifest.groups },
    mode: request ? 'real' : 'fixture',
    model: request?.model ?? 'fixture-transport',
    step: request?.step ?? (isIntent ? 'classify' : 'generate'),
    runId
  };
}

type LoadedSuite = {
  suite: 'intent';
  samples: readonly IntentSample[];
  fixtures: IntentFixtureSet;
  manifest: FrozenManifest;
} | {
  suite: 'policy';
  samples: readonly FrozenPolicySample[];
  fixtures: PolicyFixtureSet;
  manifest: FrozenManifest;
};

/** 用加载器已校验的样本标识与来源组建立门禁清单，固定计划数来自版本配额。 */
async function loadSuite(suite: PromptfooSuite, expanded?: typeof import('./expanded-data.js')): Promise<LoadedSuite> {
  if (expanded) {
    const { total: planned, ...groups } = expanded.expandedCounts[suite];
    if (suite === 'intent') {
      const data = expanded.loadExpandedIntent();
      const manifest = manifestOf(data.samples.map((sample) => ({
        sampleId: sample.id,
        group: sample.group,
        digest: contentDigest(sample)
      })), suite, `intent-dev-${EXPANDED_PROFILE}`, data.pairs);
      return { suite, ...data, manifest: { ...manifest, planned, groups } };
    }
    const data = expanded.loadExpandedPolicy();
    const manifest = manifestOf(data.samples.map((sample) => ({
      sampleId: sample.sampleId,
      group: sample.group,
      digest: contentDigest(sample)
    })), suite, `policy-groups-${EXPANDED_PROFILE}`, data.pairs);
    return { suite, ...data, manifest: { ...manifest, planned, groups } };
  }

  const manifest = frozenManifestOf(suite);
  if (suite === 'intent') {
    const [dataset, fixtures] = await Promise.all([readIntentDataset(), readIntentFixtures()]);
    return { suite, samples: dataset.samples, fixtures, manifest };
  }
  const [samples, fixtures] = await Promise.all([readFrozenPolicySamples(), readPolicyFixtures()]);
  return { suite, samples, fixtures, manifest };
}

// 门禁使用同一次预检的清单，避免数据文件在执行中途变更后改写该运行的分母。
const runManifests = new WeakMap<AnyPromptfooReport, FrozenManifest>();

const digestSchema = z.string().regex(/^[0-9a-f]{12}$/);
const countSchema = z.number().int().nonnegative();
const comparisonReportSchema = z.object({
  resultRef: z.literal('promptfoo-results.json'),
  resultCount: countSchema,
  summary: z.object({ planned: z.number().int().positive(), notExecuted: countSchema }),
  real: z.object({ maxCalls: z.number().int().positive(), remaining: z.array(z.string()) }).optional(),
  identity: z.object({
    suite: z.enum(PROMPTFOO_SUITES),
    profile: z.literal(EXPANDED_PROFILE).optional(),
    suiteVersion: z.string().min(1),
    fixtureVersion: z.string().min(1),
    toolVersion: z.string().min(1),
    scoringVersion: z.string().min(1),
    corpusVersion: z.string().min(1),
    codeCommit: z.string().regex(/^[0-9a-f]{7,40}$/),
    datasetDigest: digestSchema,
    fixturesDigest: digestSchema,
    appliedDigest: digestSchema,
    variantsDigest: z.literal(NO_VARIANT_DIGEST),
    groups: z.record(z.string(), countSchema),
    mode: z.enum(['fixture', 'real']),
    model: z.string().min(1),
    step: z.enum(['classify', 'generate'])
  })
});

const nativeRowsSchema = z.object({ results: z.object({ results: z.array(z.object({
  vars: z.object({ sampleId: z.string() }),
  testCase: z.object({ metadata: z.object({ group: z.string().optional() }) }),
  response: z.object({ output: z.string() }).optional()
})) }) });

type ComparisonReport = z.infer<typeof comparisonReportSchema>;

function comparisonCoverage(report: ComparisonReport) {
  const { planned, notExecuted } = report.summary;
  return { planned, executed: planned - notExecuted, diagnosis: report.identity.groups.diagnosis ?? 0, notExecuted };
}

function readComparisonReport(path: string, side: 'baseline' | 'candidate') {
  try {
    return comparisonReportSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
  } catch {
    throw new Error(`对照报告无效：${side}`);
  }
}

async function comparisonNativeIssues(path: string, report: ComparisonReport): Promise<string[]> {
  const { identity } = report;
  try {
    const expanded = identity.profile ? await import('./expanded-data.js') : undefined;
    const { manifest, fixtures } = await loadSuite(identity.suite, expanded);
    const fixturesDigest = contentDigest(fixtures);
    if (identity.suiteVersion !== manifest.version || identity.datasetDigest !== manifest.datasetDigest ||
        identity.fixtureVersion !== fixtures.version || identity.fixturesDigest !== fixturesDigest ||
        identity.appliedDigest !== fixturesDigest || report.summary.planned !== manifest.planned ||
        contentDigest(Object.entries(identity.groups).sort()) !== contentDigest(Object.entries(manifest.groups).sort())) {
      return ['identity_unverified'];
    }
    const native = nativeRowsSchema.parse(JSON.parse(readFileSync(resolve(dirname(path), report.resultRef), 'utf8')));
    const groups = Object.fromEntries(manifest.samples.map((sample) => [sample.sampleId, sample.group]));
    // 复用门禁的分母、ID、分组、模式核对。对照保留有业务失败的完整运行。
    const gate = evaluateNativeGate({
      suite: identity.suite,
      mode: identity.mode,
      planned: manifest.planned,
      expectedIds: manifest.samples.map((sample) => sample.sampleId),
      expectedGroups: groups,
      diagnosisIds: [],
      results: native.results.results.map((row) => {
        const { sampleId } = row.vars;
        const observed = row.response?.output && identity.suite === 'policy'
          ? readObservation(row.response.output)?.runMode : undefined;
        const group = row.testCase.metadata.group ?? (identity.profile ? '' : groups[sampleId]);
        return { sampleId, group, mode: observed, verdict: 'passed' };
      })
    });
    return gate.reasons;
  } catch {
    return ['native_coverage_unverified'];
  }
}

/** 对照门禁只核对公开报告的身份和原生覆盖，具体逐题差异仍由 Promptfoo 查看器呈现。 */
export async function comparePublicReports(baselinePath: string, candidatePath: string) {
  const baseline = readComparisonReport(baselinePath, 'baseline');
  const candidate = readComparisonReport(candidatePath, 'candidate');
  const base = baseline.identity;
  const other = candidate.identity;
  const reasons: string[] = [];
  if (base.profile !== other.profile) reasons.push('profile_mismatch');
  if (base.suite !== other.suite || base.suiteVersion !== other.suiteVersion) reasons.push('suite_version_mismatch');
  if (base.datasetDigest !== other.datasetDigest) reasons.push('dataset_digest_mismatch');
  if (base.fixtureVersion !== other.fixtureVersion || base.fixturesDigest !== other.fixturesDigest ||
      base.appliedDigest !== other.appliedDigest) reasons.push('response_digest_mismatch');
  if (contentDigest(Object.entries(base.groups).sort()) !== contentDigest(Object.entries(other.groups).sort())) {
    reasons.push('groups_mismatch');
  }
  if (base.mode !== other.mode || base.model !== other.model || base.step !== other.step ||
      base.scoringVersion !== other.scoringVersion || base.corpusVersion !== other.corpusVersion ||
      base.toolVersion !== other.toolVersion || baseline.real?.maxCalls !== candidate.real?.maxCalls) {
    reasons.push('configuration_mismatch');
  }
  for (const [side, report] of [['baseline', baseline], ['candidate', candidate]] as const) {
    if (report.summary.notExecuted > 0 || report.resultCount !== report.summary.planned ||
        (report.identity.mode === 'real' && (!report.real || report.real.remaining.length > 0))) {
      reasons.push(`${side}_coverage_incomplete`);
    }
  }
  if (reasons.length === 0) {
    const [left, right] = await Promise.all([
      comparisonNativeIssues(baselinePath, baseline), comparisonNativeIssues(candidatePath, candidate)
    ]);
    reasons.push(...left.map((reason) => `baseline_${reason}`), ...right.map((reason) => `candidate_${reason}`));
  }
  return { comparable: reasons.length === 0, reasons, baseline: comparisonCoverage(baseline), candidate: comparisonCoverage(candidate) };
}

/** 真机模式下把当前样本 ID 绑到 provider 的异步链，预算守卫据此按题计数。 */
function bindSampleScope(testSuite: EvaluateTestSuite): void {
  const wrap = (entry: unknown): unknown => {
    if (typeof entry !== 'function') return entry;
    const call = entry as (...args: unknown[]) => unknown;
    return (prompt: string, context: { vars?: Record<string, unknown> } | undefined, ...rest: unknown[]) =>
      runWithSampleScope(String(context?.vars?.sampleId ?? ''), () => call(prompt, context, ...rest));
  };
  const providers: unknown = testSuite.providers;
  (testSuite as { providers?: unknown }).providers = Array.isArray(providers)
    ? providers.map(wrap)
    : wrap(providers);
}

export async function runPromptfooEval(
  argv: readonly string[] = process.argv.slice(2),
  deps: PromptfooRunDeps = {}
): Promise<PromptfooRunResult> {
  const options = parsePromptfooArgs(argv);
  const selected = options.suite === 'all' ? PROMPTFOO_SUITES : [options.suite];
  if (options.mode === 'real' && (!options.suiteExplicit || options.suite === 'all')) {
    throw new Error('真实模式必须显式指定单个 --suite intent 或 --suite policy，禁止缺省或 all');
  }
  // all 的两套数据与固定响应先整体校验。即使某套失败，仍收集另一套的文件定位。
  const expanded = options.profile ? await import('./expanded-data.js') : undefined;
  const checked = await Promise.allSettled(selected.map((suite) => loadSuite(suite, expanded)));
  const suites: LoadedSuite[] = [];
  const issues: string[] = [];
  for (const check of checked) {
    if (check.status === 'fulfilled') {
      suites.push(check.value);
    } else if (!options.profile) {
      throw check.reason;
    } else {
      issues.push(check.reason instanceof Error ? check.reason.message : '扩展批次读取失败');
    }
  }
  if (issues.length) throw new Error(`评测数据校验失败：${issues.join('；')}`);

  const runId = options.runId ?? `run-${Date.now()}-${randomUUID().slice(0, 8)}`;
  const outputDir = resolve(options.outDir, runId);
  // 严禁复用带正文的目录，避免旧复核结果被误认作当前报告。
  const reviewPath = resolve(outputDir, 'policy', 'review-answers.json');
  if ((options.reviewAnswers && existsSync(outputDir)) || existsSync(reviewPath)) {
    throw new Error('运行 ID 与复核目录冲突，请更换运行 ID');
  }
  let realRequest: RealModeRequest | undefined;
  let realBudget: RealModeBudget | undefined;
  let realFetch: typeof fetch | undefined;
  const reviewEvidence = new Map<string, string | undefined>();
  if (options.mode === 'real') {
    const { manifest } = suites[0]!;
    realRequest = resolveRealMode({ ...options.realArgs, suite: manifest.suite }, manifest.planned, deps.env ?? process.env);
    // 一次运行共用一个预算对象，不能每个套件各分配一份额度。
    realBudget = newBudget(realRequest.maxCalls);
    realFetch = createGuardedFetch(realRequest, realBudget, deps.fetchImpl,
      options.reviewAnswers ? (id, body) => {
        // 同题多次外呼时无法证明最终答复对应哪一次，保留正文供人工查看。
        reviewEvidence.set(id, reviewEvidence.has(id) ? undefined : sentEvidenceDigest(body));
      } : undefined);
  }

  mkdirSync(outputDir, { recursive: true });
  // 必须在动态导入 Promptfoo 之前：0.120 的禁用遥测路径仍会发一条统计事件。
  installOfflineFetchGuard(options.mode);
  configureOffline(options.outDir, outputDir);
  const { default: promptfoo } = await import('promptfoo');
  const reports: AnyPromptfooReport[] = [];

  for (const data of suites) {
    const { suite, fixtures, manifest } = data;
    const suiteDir = resolve(outputDir, suite);
    mkdirSync(suiteDir, { recursive: true });
    const identity = reportIdentityOf(manifest, realRequest, runId, fixtures, options.profile);

    if (data.suite === 'intent') {
      const request = realRequest;
      const budget = realBudget;
      const { testSuite, provider } = buildIntentTestSuite(data, data.fixtures, {
        outputPath: resolve(suiteDir, 'promptfoo-results.json'),
        // 11.1：写入共用原生库供查看器回读；JSON 导出仍按 runId 隔离。
        writeLatestResults: true,
        ...(request && budget && realFetch
          ? {
              mode: 'real' as const,
              model: request.model,
              apiKey: request.apiKey,
              fetchImpl: realFetch,
              upstreamCallCount: (sampleId?: string) => budget.callsBySample.get(sampleId ?? '') ?? 0,
              upstreamFailure: (sampleId?: string) => realFailureOf(budget, sampleId, 'intent') as IntentFailureKind | undefined,
              classifierFactory: ({ fetchImpl, apiKey, timeoutMs, model, endpoint }) =>
                createHandoffClassifier({ fetchImpl, apiKey, timeoutMs, model, endpoint })
            }
          : {})
      });
      // 原生视图也要能区分真机与替身，以及不同运行 ID。
      testSuite.description = `${testSuite.description ?? ''}｜版本=${identity.suiteVersion}｜模式=${options.mode}｜运行=${runId}`;
      if (request) bindSampleScope(testSuite);
      const record = await promptfoo.evaluate(testSuite, { cache: false, maxConcurrency: 4 });
      const report = buildReport(await record.toEvaluateSummary(), data.samples, identity, manifest);
      runManifests.set(report, manifest);
      report.mode = identity.mode;
      if (request && budget) report.real = realInfoOf(request, budget, report);
      const reportPath = resolve(suiteDir, 'report.json');
      writeFileSync(reportPath, `${JSON.stringify(projectReportForDisk(report), null, 2)}\n`, 'utf8');
      printReport(report, reportPath, [...provider.callCounts().values()].reduce((sum, value) => sum + value, 0));
      reports.push(report);
      continue;
    }

    const request = realRequest;
    const budget = realBudget;
    const answers = new Map<string, string>();
    const { testSuite, provider } = buildPolicyTestSuite(data.samples, data.fixtures, {
      ...(options.reviewAnswers ? {
        onReviewAnswer: (sampleId: string, text: string) => { answers.set(sampleId, text); }
      } : {}),
      outputPath: resolve(suiteDir, 'promptfoo-results.json'),
      // 11.1：写入共用原生库供查看器回读；JSON 导出仍按 runId 隔离。
      writeLatestResults: true,
      // 离线与真机都由入口显式声明模式，Provider 与断言据此写入实际观测。
      mode: options.mode,
      ...(request && budget && realFetch
        ? {
            model: request.model,
            apiKey: request.apiKey,
            fetchImpl: realFetch,
            upstreamCallCount: (sampleId?: string) => budget.callsBySample.get(sampleId ?? '') ?? 0,
            upstreamFailure: (sampleId?: string) => realFailureOf(budget, sampleId, 'policy') as PolicyFailureKind | undefined
          }
        : {})
    });
    testSuite.description = `${testSuite.description ?? ''}｜版本=${identity.suiteVersion}｜模式=${options.mode}｜运行=${runId}`;
    if (request) bindSampleScope(testSuite);
    const record = await promptfoo.evaluate(testSuite, { cache: false, maxConcurrency: 1 });
    const report = buildPolicyReport(await record.toEvaluateSummary(), data.samples, identity, manifest);
    if (options.reviewAnswers) {
      const rows = data.samples.map(({ sampleId }) => {
        const text = answers.get(sampleId) ?? null;
        const evidenceDigest = reviewEvidence.get(sampleId);
        if (!evidenceDigest || !text) return { sampleId, text };
        const rowDigest = createHash('sha256')
          .update(JSON.stringify([runId, identity.datasetDigest, sampleId, text, evidenceDigest])).digest('hex');
        return { sampleId, text, evidenceDigest, rowDigest };
      });
      writeFileSync(reviewPath, JSON.stringify({ runId, datasetDigest: identity.datasetDigest, rows }, null, 2) + '\n',
        { flag: 'wx', mode: 0o600 });
    }
    runManifests.set(report, manifest);
    report.mode = report.identity.mode;
    if (request && budget) report.real = realInfoOf(request, budget, report);
    const reportPath = resolve(suiteDir, 'report.json');
    writeFileSync(reportPath, `${JSON.stringify(projectReportForDisk(report), null, 2)}\n`, 'utf8');
    printReport(report, reportPath, [...provider.callCounts().values()].reduce((sum, value) => sum + value, 0));
    reports.push(report);
  }

  if (options.suite === 'all') {
    const combined: CombinedPromptfooReport = { suite: 'all', mode: options.mode, reports };
    writeFileSync(
      resolve(outputDir, 'summary.json'),
      `${JSON.stringify(projectSummaryForDisk(combined, runId), null, 2)}\n`,
      'utf8'
    );
    return combined;
  }
  return reports[0]!;
}

/**
 * 7.4：CLI 对每次运行做原生结果门禁。只读报告与冻结清单，
 * 历史诊断待复核与可选语义分缺测不阻断；不产出发布结论。
 */
export function gateRunResult(result: PromptfooRunResult): NativeGateOutcome {
  if ('reports' in result) {
    const outcomes: NativeGateOutcome[] = result.reports.map((report) => gateRunResult(report));
    const blocking = outcomes.filter((outcome) => !outcome.ok);
    const notes = [...new Set(outcomes.flatMap((outcome) => outcome.notes))];
    if (blocking.length === 0) return { ok: true, exitCode: 0, reasons: [], notes };
    return {
      ok: false,
      exitCode: 1,
      reasons: [...new Set(blocking.flatMap((outcome) => outcome.reasons))],
      notes
    };
  }
  if (!('results' in result)) return { ok: true, exitCode: 0, reasons: [], notes: [] };
  const report = result;
  // 10.4：门禁的期望 ID、分组与模式来自运行前冻结清单，不从被校验的报告结果反推，
  // 否则未知样本、把必测题改标诊断、混入外来模式都无法被发现。
  const manifest = runManifests.get(report) ?? frozenManifestOf(report.identity.suite);
  const expectedIds = manifest.samples.map((item) => item.sampleId);
  const diagnosisIds = manifest.samples
    .filter((item) => item.group === 'diagnosis')
    .map((item) => item.sampleId);
  const outcome = evaluateNativeGate({
    suite: report.suite,
    mode: report.mode,
    planned: report.planned,
    results: report.results.map((row) => {
      // 10.4：实际运行身份取 provider 写入的 observation.runMode，不看手填的行 mode。
      // 报告行即使没有 mode 字段，也要用实际观测核对，不能用预定值覆盖。
      const observation = 'observation' in row ? (row.observation as PolicyObservation | undefined) : undefined;
      const actualMode = observation?.runMode;
      return {
        sampleId: row.sampleId,
        verdict: row.verdict,
        ...('group' in row && row.group ? { group: String(row.group) } : {}),
        ...(actualMode === 'fixture' || actualMode === 'real' ? { mode: actualMode } : {})
      };
    }),
    expectedIds,
    diagnosisIds,
    expectedGroups: Object.fromEntries(manifest.samples.map((item) => [item.sampleId, item.group])),
    ...(report.semantic && report.semantic.length ? { semanticMissing: report.semantic.length } : {})
  });
  // 冻结身份里的模式也必须与实际报告模式一致，不能只靠顶层 mode 自证。
  const declared = (report.identity as { mode?: unknown } | undefined)?.mode;
  if (declared !== undefined && declared !== report.mode) {
    return {
      ok: false,
      exitCode: 1,
      reasons: [...new Set([...outcome.reasons, 'identity_mode_mismatch'])],
      notes: outcome.notes
    };
  }
  return outcome;
}

/**
 * 日常命令入口：执行一次评测并套用原生门禁，错误对外只暴露稳定原因。
 * 新默认入口与 eval:promptfoo 共用这段逻辑，避免两处退出码口径分叉。
 */
export async function runCli(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  try {
    const result = await runPromptfooEval(argv);
    const gate = gateRunResult(result);
    if (!gate.ok) {
      process.stderr.write(`原生结果门禁未通过：${gate.reasons.join('；')}\n`);
      process.exitCode = 1;
    }
  } catch (error: unknown) {
    // 只放行本工具生成的稳定错误；第三方异常细节可能含正文或凭证，一律脱敏。
    const allowed = /^(未知|真实模式|预算不足|请先确认|缺少|离线模式|受控|当前受控|对照|评测数据|政策固定响应|结果出现|运行 ID)/;
    const message = error instanceof Error && allowed.test(error.message)
      ? error.message
      : '评测执行异常（详细原因已脱敏）';
    process.stderr.write(`Promptfoo 评测失败：${message}\n`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runCli();
}
