import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { EvaluateResult, EvaluateSummaryV2, EvaluateSummaryV3, EvaluateTestSuite } from 'promptfoo';
import { createHandoffClassifier } from '../../../src/server/chat/handoff-classifier.js';
import { FAQ_CORPUS_VERSION } from '../../../src/server/faq/corpus.js';
import {
  applyIntentVariant,
  compareReports,
  readComparisonFixtures,
  type ComparableReport,
  type ComparisonResult
} from './comparison.js';
import type { IntentFailureKind, IntentLabel, PolicyGroup, Verdict } from './contracts.js';
import { readFrozenPolicySamples, readIntentDataset, type FrozenPolicySample } from './dataset.js';
import { frozenManifestOf } from './frozen-manifest.js';
import { readIntentFixtures } from './intent-fixtures.js';
import { intentScoreFromProvider, type IntentProviderMetadata } from './intent-provider.js';
import { buildIntentTestSuite } from './intent-suite.js';
import { installOfflineFetchGuard } from './offline-guard.js';
import {
  contentDigest,
  INTENT_SUITE_VERSION,
  POLICY_SUITE_VERSION,
  PROMPTFOO_VERSION,
  NO_VARIANT_DIGEST,
  PROMPTFOO_SUITES,
  SCORING_VERSION,
  type PromptfooSuite
} from './manifest.js';
import { readPolicyFixtures } from './policy-fixtures.js';
import type { PolicyFailureKind, PolicyObservation } from './policy-provider.js';
import { buildPolicyTestSuite } from './policy-suite.js';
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
import { policyQualityMetrics, type PolicyQualityMetrics } from './policy-metrics.js';
import { attachSemanticSection, type UnavailableSemanticItem } from './semantic-judge.js';
import { evaluateNativeGate, type NativeGateOutcome } from './native-gate.js';
import { intentVerdictFromNative, policyVerdictFromNative, reconcilePolicyFields } from './native-verdict.js';
import {
  gradePolicyObservation,
  type PolicyCitationVerdict,
  type PolicyEndToEnd,
  type PolicyFactVerdict,
  type PolicyModelVerdict
} from './scoring.js';

export interface PromptfooCliOptions {
  suite: PromptfooSuite | 'all';
  /** 是否由调用方显式传入 --suite；真机模式以此区分缺省 all 与显式单套件。 */
  suiteExplicit: boolean;
  outDir: string;
  mode: 'fixture' | 'real';
  realArgs: RealModeArgs;
  runId?: string;
  variant?: 'base' | 'candidate';
  compare?: { basePath: string; candidatePath: string };
}

export function parsePromptfooArgs(argv: readonly string[]): PromptfooCliOptions {
  let suite: PromptfooSuite | 'all' = 'all';
  let suiteExplicit = false;
  let outDir = 'reports/eval/promptfoo';
  let mode: 'fixture' | 'real' = 'fixture';
  let runId: string | undefined;
  let variant: 'base' | 'candidate' | undefined;
  let compare: PromptfooCliOptions['compare'];
  const realArgs: RealModeArgs = {};

  for (const arg of argv) {
    if (arg.startsWith('--suite=')) {
      const value = arg.slice('--suite='.length);
      if (value !== 'all' && !(PROMPTFOO_SUITES as readonly string[]).includes(value)) {
        throw new Error('未知套件参数（已脱敏）');
      }
      suite = value as PromptfooSuite | 'all';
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
    } else if (arg.startsWith('--variant=')) {
      const value = arg.slice('--variant='.length);
      if (value !== 'base' && value !== 'candidate') throw new Error('--variant 只支持 base 或 candidate');
      variant = value;
    } else if (arg === '--compare') {
      compare = compare ?? { basePath: '', candidatePath: '' };
    } else if (arg.startsWith('--base=')) {
      compare = compare ?? { basePath: '', candidatePath: '' };
      compare.basePath = arg.slice('--base='.length);
    } else if (arg.startsWith('--candidate=')) {
      compare = compare ?? { basePath: '', candidatePath: '' };
      compare.candidatePath = arg.slice('--candidate='.length);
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

  if (mode === 'fixture' && Object.keys(realArgs).length > 0) {
    throw new Error('离线模式不接受真机参数；请显式使用 --mode=real');
  }
  if (variant && mode !== 'fixture') throw new Error('受控 variant 只允许离线模式');
  if (variant && suite !== 'intent' && suite !== 'all') throw new Error('受控 variant 当前只支持 intent 套件');
  if (compare) {
    if (mode !== 'fixture') throw new Error('对照只读本地离线结果，不接受真机模式');
    if (suite !== 'intent') throw new Error('当前受控对照只开放 intent 套件');
    if (!compare.basePath || !compare.candidatePath) throw new Error('--compare 需要 --base 与 --candidate 报告路径');
  }
  return {
    suite,
    suiteExplicit,
    outDir,
    mode,
    realArgs,
    ...(runId ? { runId } : {}),
    ...(variant ? { variant } : {}),
    ...(compare ? { compare } : {})
  };
}

function configureOffline(outputDir: string): void {
  // 在动态导入 promptfoo 之前设置，避免遥测、更新检查或结果共享产生外发。
  process.env.PROMPTFOO_DISABLE_TELEMETRY = '1';
  process.env.PROMPTFOO_DISABLE_UPDATE = '1';
  process.env.PROMPTFOO_CONFIG_DIR = resolve(outputDir, '.promptfoo');
  process.env.PROMPTFOO_CACHE_PATH = resolve(outputDir, '.cache');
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
  suiteVersion: string;
  fixtureVersion: string;
  toolVersion: string;
  scoringVersion: string;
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
  variant?: 'base' | 'candidate';
  node: string;
  planned: number;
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

function buildReport(
  summary: EvaluateSummaryV3 | EvaluateSummaryV2,
  samples: readonly { id: string; expectation: { label: IntentLabel } }[],
  identity: ReportIdentity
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
    suiteVersion: INTENT_SUITE_VERSION,
    fixtureVersion: 'intent-fixtures-v1',
    toolVersion: PROMPTFOO_VERSION,
    mode: identity.mode,
    node: process.version,
    planned: samples.length,
    summary: summarizeVerdicts(results.map((result) => result.verdict)),
    metrics,
    results
  });
}

function parsePolicyObservation(output: string): PolicyObservation | undefined {
  try {
    const raw: unknown = JSON.parse(output);
    if (!raw || typeof raw !== 'object') return undefined;
    return raw as PolicyObservation;
  } catch {
    return undefined;
  }
}

function buildPolicyReport(
  summary: EvaluateSummaryV3 | EvaluateSummaryV2,
  samples: readonly FrozenPolicySample[],
  identity: ReportIdentity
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
  const results = samples.map((sample) => {
    // 冻结清单是唯一分母：框架漏题补为未执行并保留组别，不按返回题数缩分母。
    const result = returned.get(sample.sampleId);
    if (!result) {
      groupVerdicts[sample.group].push('not_executed');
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
        observation: {
          status: 'not_executed',
          httpStatus: 0,
          quoteLocatable: false,
          generationCalls: 0,
          candidates: [],
          modelInputCandidates: [],
          outputEvents: [],
          generationObserved: false,
          modelInputObserved: false,
          validationDiagnostics: [],
          degraded: true
        } satisfies PolicyObservation
      };
    }
    const output = String(result.response?.output ?? '');
    const observation = parsePolicyObservation(output);
    const score = gradePolicyObservation(sample, observation, mode);
    // 9.1：通过与否只取原生断言；三层判定仍是业务指标，不再决定 verdict。
    const native = policyVerdictFromNative({
      nativeSuccess: result.success === true,
      projectPass: score.pass,
      projectVerdict: score.verdict,
      ...(score.failureKind ? { failureKind: score.failureKind } : {})
    });
    groupVerdicts[sample.group].push(native.verdict);
    // 10.2：原生未通过且缺输出事件时，三层字段不能全显示通过，修展示一致性。
    const fields = reconcilePolicyFields(
      { modelVerdict: score.modelVerdict, factVerdict: score.factVerdict, endToEnd: score.endToEnd },
      native.verdict,
      (observation?.outputEvents ?? []).length > 0
    );
    return {
      sampleId: sample.sampleId,
      group: sample.group,
      expected: sample.expectation,
      actual: observation
        ? `${observation.status}|出处=${observation.sourceId ?? 'none'}|生成=${observation.generationCalls}`
        : output,
      verdict: native.verdict,
      verdictSource: native.source,
      modelVerdict: fields.modelVerdict as PolicyModelVerdict,
      citationVerdict: score.citationVerdict,
      factVerdict: fields.factVerdict as PolicyFactVerdict,
      endToEnd: fields.endToEnd as PolicyEndToEnd,
      ...(native.failureKind ? { failureKind: native.failureKind } : {}),
      observation: observation ?? {
        status: 'invalid_structure',
        httpStatus: 0,
        quoteLocatable: false,
        generationCalls: 0,
        candidates: [],
        modelInputCandidates: [],
        outputEvents: [],
        generationObserved: false,
        modelInputObserved: false,
        validationDiagnostics: [],
        degraded: true,
        failure: 'invalid_structure'
      } satisfies PolicyObservation
    };
  });
  return attachSemanticSection({
    suite: 'policy' as const,
    identity,
    suiteVersion: POLICY_SUITE_VERSION,
    fixtureVersion: 'policy-fixtures-v1',
    toolVersion: PROMPTFOO_VERSION,
    mode,
    node: process.version,
    planned: samples.length,
    summary: summarizeVerdicts(results.map((result) => result.verdict)),
    groups: {
      answered: summarizeVerdicts(groupVerdicts.answered),
      no_evidence: summarizeVerdicts(groupVerdicts.no_evidence),
      diagnosis: summarizeVerdicts(groupVerdicts.diagnosis)
    },
    // 7.2：质量指标从同一批结果与冻结清单派生，不额外跑检索或请求。
    quality: policyQualityMetrics(results.map((result) => {
      const observation = result.observation as PolicyObservation;
      // 9.2：多条款覆盖与编造判定只取传输边界实际发出的输出事件，
      // 不从合并终态或主出处反推。
      const outputEvidenceIds = (observation.outputEvents ?? [])
        .filter((event) => event.status === 'answered' && !!event.faqId)
        .map((event) => event.faqId!);
      return {
        group: result.group,
        expected: result.expected,
        candidates: observation.candidates,
        modelInputCandidates: observation.modelInputCandidates,
        status: observation.status,
        ...(observation.sourceId ? { sourceId: observation.sourceId } : {}),
        outputEvidenceIds,
        ...(observation.finalSources ? { finalSources: observation.finalSources } : {}),
        emittedFabricated:
          result.group === 'no_evidence' &&
          (observation.outputEvents ?? []).some((event) => event.status === 'answered'),
        degraded: observation.degraded,
        quoteLocatable: observation.quoteLocatable,
        verdict: result.verdict,
        modelVerdict: result.modelVerdict,
        citationVerdict: result.citationVerdict,
        endToEnd: result.endToEnd,
        generationObserved: observation.generationObserved,
        modelInputObserved: observation.modelInputObserved
      };
    })),
    results
  });
}

function printReport(report: AnyPromptfooReport, reportPath: string, callEntries: number): void {
  process.stdout.write(
    `${report.suite} 套件：${report.summary.passed}/${report.planned} 通过；` +
      `失败 ${report.summary.failed}，执行错误 ${report.summary.executionErrors}，` +
      `待复核 ${report.summary.needsReview}，未执行 ${report.summary.notExecuted}\n`
  );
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
  process.stdout.write(`本地报告：${reportPath}\n`);
  process.stdout.write(`被测调用次数：${callEntries}\n`);
}

export interface CombinedPromptfooReport {
  suite: 'all';
  mode: 'fixture' | 'real';
  reports: AnyPromptfooReport[];
}

export type PromptfooRunResult = AnyPromptfooReport | CombinedPromptfooReport | ComparisonResult;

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
  suite: PromptfooSuite,
  request: RealModeRequest | undefined,
  runId: string,
  fixtures: { base: unknown; variants?: unknown; applied: unknown }
): ReportIdentity {
  const manifest = frozenManifestOf(suite);
  const isIntent = suite === 'intent';
  return {
    suite,
    suiteVersion: manifest.version,
    fixtureVersion: isIntent ? 'intent-fixtures-v1' : 'policy-fixtures-v1',
    toolVersion: PROMPTFOO_VERSION,
    scoringVersion: SCORING_VERSION,
    corpusVersion: FAQ_CORPUS_VERSION,
    datasetDigest: manifest.datasetDigest,
    fixturesDigest: contentDigest(fixtures.base),
    variantsDigest: fixtures.variants === undefined ? NO_VARIANT_DIGEST : contentDigest(fixtures.variants),
    appliedDigest: contentDigest(fixtures.applied),
    groups: { ...manifest.groups },
    mode: request ? 'real' : 'fixture',
    model: request?.model ?? 'fixture-transport',
    step: request?.step ?? (isIntent ? 'classify' : 'generate'),
    runId
  };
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
  const runId = options.runId ?? `run-${Date.now()}-${randomUUID().slice(0, 8)}`;
  const outputDir = resolve(options.outDir, runId);
  mkdirSync(outputDir, { recursive: true });
  // 必须在动态导入 Promptfoo 之前：0.120 的禁用遥测路径仍会发一条统计事件。
  installOfflineFetchGuard(options.mode);
  configureOffline(outputDir);

  if (options.compare) {
    const readReport = (path: string): ComparableReport => {
      try {
        return JSON.parse(readFileSync(resolve(path), 'utf8')) as ComparableReport;
      } catch {
        throw new Error('对照报告无法解析（已脱敏）');
      }
    };
    const result = compareReports(readReport(options.compare.basePath), readReport(options.compare.candidatePath));
    const comparisonPath = resolve(outputDir, 'comparison.json');
    writeFileSync(comparisonPath, `${JSON.stringify(result, null, 2)}\n`, 'utf8');
    process.stdout.write(
      `对照${result.comparable ? '可比' : '不可比'}：${result.transitions
        .map((item) => `${item.sampleId}=${item.transition}`)
        .join('，')}\n本地对照：${comparisonPath}\n${result.disclosure}\n`
    );
    if (!result.comparable) throw new Error(`对照不可比：${result.reasons.join('；')}`);
    return result;
  }

  // 4.1：真实模式的套件选择必须在展开套件和导入框架之前确认；缺省或 all 一律零调用退出。
  let realRequest: RealModeRequest | undefined;
  let realBudget: RealModeBudget | undefined;
  let realFetch: typeof fetch | undefined;
  if (options.mode === 'real') {
    if (!options.suiteExplicit || options.suite === 'all') {
      throw new Error('真实模式必须显式指定单个 --suite intent 或 --suite policy，禁止缺省或 all');
    }
    const planned = options.suite === 'intent'
      ? (await readIntentDataset()).samples.length
      : (await readFrozenPolicySamples()).length;
    realRequest = resolveRealMode({ ...options.realArgs, suite: options.suite }, planned, deps.env ?? process.env);
    // 一次运行共用一个预算对象，不能每个套件各分配一份额度。
    realBudget = newBudget(realRequest.maxCalls);
    realFetch = createGuardedFetch(realRequest, realBudget, deps.fetchImpl);
  }

  const { default: promptfoo } = await import('promptfoo');
  const variantFixtures = options.variant ? await readComparisonFixtures() : undefined;
  const suites: PromptfooSuite[] = options.suite === 'all' ? [...PROMPTFOO_SUITES] : [options.suite];
  const reports: AnyPromptfooReport[] = [];

  for (const suite of suites) {
    const suiteDir = resolve(outputDir, options.variant ? `${options.variant}/${suite}` : suite);
    mkdirSync(suiteDir, { recursive: true });

    if (suite === 'intent') {
      const dataset = await readIntentDataset();
      const baseFixtures = await readIntentFixtures();
      const fixtures = options.variant && variantFixtures
        ? applyIntentVariant(baseFixtures, dataset, variantFixtures, options.variant)
        : baseFixtures;
      const request = realRequest;
      const budget = realBudget;
      const { testSuite, provider } = buildIntentTestSuite(dataset, fixtures, {
        outputPath: resolve(suiteDir, 'promptfoo-results.json'),
        writeLatestResults: !!options.variant,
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
      testSuite.description = `${testSuite.description ?? ''}｜模式=${options.mode}｜运行=${runId}${options.variant ? `｜变体=${options.variant}` : ''}`;
      if (request) bindSampleScope(testSuite);
      const record = await promptfoo.evaluate(testSuite, { cache: false, maxConcurrency: 4 });
      const identity = reportIdentityOf('intent', request, runId, {
        base: baseFixtures,
        ...(variantFixtures ? { variants: variantFixtures } : {}),
        applied: fixtures
      });
      const report = buildReport(await record.toEvaluateSummary(), dataset.samples, identity);
      report.mode = identity.mode;
      if (request && budget) report.real = realInfoOf(request, budget, report);
      if (options.variant) report.variant = options.variant;
      const reportPath = resolve(suiteDir, 'report.json');
      writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
      printReport(report, reportPath, [...provider.callCounts().values()].reduce((sum, value) => sum + value, 0));
      reports.push(report);
      continue;
    }

    const samples = await readFrozenPolicySamples();
    const fixtures = await readPolicyFixtures();
    const request = realRequest;
    const budget = realBudget;
    const { testSuite, provider } = buildPolicyTestSuite(samples, fixtures, {
      outputPath: resolve(suiteDir, 'promptfoo-results.json'),
      ...(request && budget && realFetch
        ? {
            mode: 'real' as const,
            model: request.model,
            apiKey: request.apiKey,
            fetchImpl: realFetch,
            upstreamCallCount: (sampleId?: string) => budget.callsBySample.get(sampleId ?? '') ?? 0,
            upstreamFailure: (sampleId?: string) => realFailureOf(budget, sampleId, 'policy') as PolicyFailureKind | undefined
          }
        : {})
    });
    testSuite.description = `${testSuite.description ?? ''}｜模式=${options.mode}｜运行=${runId}${options.variant ? `｜变体=${options.variant}` : ''}`;
    if (request) bindSampleScope(testSuite);
    const record = await promptfoo.evaluate(testSuite, { cache: false, maxConcurrency: 1 });
    const identity = reportIdentityOf('policy', request, runId, {
      base: fixtures,
      applied: fixtures
    });
    const report = buildPolicyReport(await record.toEvaluateSummary(), samples, identity);
    report.mode = report.identity.mode;
    if (request && budget) report.real = realInfoOf(request, budget, report);
    const reportPath = resolve(suiteDir, 'report.json');
    writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    printReport(report, reportPath, [...provider.callCounts().values()].reduce((sum, value) => sum + value, 0));
    reports.push(report);
  }

  if (options.suite === 'all') {
    const combined: CombinedPromptfooReport = { suite: 'all', mode: options.mode, reports };
    writeFileSync(
      resolve(outputDir, 'summary.json'),
      `${JSON.stringify(combined, null, 2)}\n`,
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
  const manifest = frozenManifestOf(report.identity.suite);
  const expectedIds = manifest.samples.map((item) => item.sampleId);
  const diagnosisIds = manifest.samples
    .filter((item) => item.group === 'diagnosis')
    .map((item) => item.sampleId);
  return evaluateNativeGate({
    suite: report.suite,
    mode: report.mode,
    planned: report.planned,
    results: report.results.map((row) => ({
      sampleId: row.sampleId,
      verdict: row.verdict,
      ...('group' in row && row.group ? { group: String(row.group) } : {}),
      ...('mode' in row && row.mode ? { mode: row.mode as 'fixture' | 'real' } : {})
    })),
    expectedIds,
    diagnosisIds,
    ...(report.semantic && report.semantic.length ? { semanticMissing: report.semantic.length } : {})
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runPromptfooEval()
    .then((result) => {
      const gate = gateRunResult(result);
      if (!gate.ok) {
        process.stderr.write(`原生结果门禁未通过：${gate.reasons.join('；')}\n`);
        process.exitCode = 1;
      }
    })
    .catch((error: unknown) => {
    // 只放行本工具生成的稳定错误；第三方异常细节可能含正文或凭证，一律脱敏。
    const allowed = /^(未知|真实模式|预算不足|请先确认|缺少|离线模式|受控|当前受控|对照|评测数据|政策固定响应|结果出现|运行 ID)/;
    const message = error instanceof Error && allowed.test(error.message)
      ? error.message
      : '评测执行异常（详细原因已脱敏）';
    process.stderr.write(`Promptfoo 评测失败：${message}\n`);
    process.exitCode = 1;
  });
}
