import type { EvaluateResult, EvaluateSummaryV2, EvaluateSummaryV3 } from 'promptfoo';
import type { Verdict } from './contracts.js';
import { frozenManifestOf, type FrozenManifest, type SamplePair } from './frozen-manifest.js';
import { PROMPTFOO_VERSION, type PromptfooSuite } from './manifest.js';
import { evaluateNativeGate, type GateVerdict, type NativeGateReport } from './native-gate.js';
import type { RealModeBudgetEvent } from './real-mode.js';
import { summarizeVerdicts } from './rubric.js';

/**
 * 评测报告公共层：冻结身份、原生结果索引、缺测行遍历、执行/质量结论与投影口径。
 * 各专项只提供自己的计划键、元数据回读和业务指标聚合；遍历、分母守恒、
 * 执行门禁与结果格式都在这里统一处理，避免每个套件重复一整套报告逻辑。
 */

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
  profile?: 'expanded-v1';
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

/**
 * 运行的两类结论分开记录：
 * - executionPassed：评测执行是否完整、有效（原生元数据、分母、隔离与产物完整）。
 * - qualityPassed：业务质量是否满足冻结标准；未配置质量门槛时为 null（未评估），
 *   不能把“执行成功”或“未配置门槛”误读为质量达标。
 */
export interface ReportOutcome {
  executionPassed: boolean;
  qualityPassed: boolean | null;
  qualityThreshold: 'configured' | 'not_configured';
  executionBlockingReasons: string[];
  qualityBlockingReasons: string[];
}

export interface GroupCoverage {
  planned: number;
  executed: number;
  notExecuted: number;
}

export interface SuiteCoverage extends GroupCoverage {
  required: number;
  diagnosis: number;
  groups: Record<string, GroupCoverage>;
}

/** 所有套件报告共用的冻结身份、分母与摘要字段。 */
export interface ReportBaseFields {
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
}

export interface OutcomeReportInput {
  suite: PromptfooSuite;
  identity: { mode?: unknown };
  mode: 'fixture' | 'real';
  planned: number;
  summary: ReturnType<typeof summarizeVerdicts>;
  /** 已配置冻结质量标准的专项由报告显式给出；未给出时质量判为未评估。 */
  qualityPassed?: boolean | null;
  qualityBlockingReasons?: readonly string[];
  results: ReadonlyArray<{
    sampleId: string;
    verdict: string;
    group?: string;
    notExecutedAllowed?: boolean;
    observation?: unknown;
  }>;
}

export function coverageOf(
  manifest: FrozenManifest,
  returned: ReadonlyMap<string, EvaluateResult>
): SuiteCoverage {
  const groups = Object.fromEntries(Object.entries(manifest.groups).map(([group, planned]) =>
    [group, { planned, executed: 0, notExecuted: planned }]));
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

/**
 * 把原生结果按计划键索引到冻结清单：未知键、重复键直接拒绝（消息脱敏）。
 * Promptfoo 只保留被 prompt 引用的 vars，因此计划键可来自 vars 或 testCase 元数据。
 */
export function indexNativeResults(
  summary: EvaluateSummaryV3 | EvaluateSummaryV2,
  manifest: Pick<FrozenManifest, 'samples'>,
  suite: PromptfooSuite,
  keyOf: (result: EvaluateResult) => string = (result) => String(result.vars?.sampleId ?? '')
): Map<string, EvaluateResult> {
  const expected = new Set(manifest.samples.map((sample) => sample.sampleId));
  const returned = new Map<string, EvaluateResult>();
  for (const result of summary.results as EvaluateResult[]) {
    const sampleId = keyOf(result);
    if (!expected.has(sampleId)) {
      const labels: Record<string, string> = {
        intent: '意图',
        policy: '政策',
        security: '安全',
        conversation: '对话',
        'multi-policy': '双问',
        tasks: '任务'
      };
      const label = labels[suite] ?? suite;
      throw new Error(`结果出现未冻结的${label}样本 ID（已脱敏）`);
    }
    if (returned.has(sampleId)) throw new Error('同一冻结样本出现重复结果（已脱敏）');
    returned.set(sampleId, result);
  }
  return returned;
}

export function reportSummary(
  identity: ReportIdentity,
  manifest: FrozenManifest,
  returned: Map<string, EvaluateResult>,
  verdicts: readonly Verdict[]
): ReportBaseFields {
  return {
    identity,
    suiteVersion: identity.suiteVersion,
    fixtureVersion: identity.fixtureVersion,
    toolVersion: PROMPTFOO_VERSION,
    mode: identity.mode,
    node: process.version,
    planned: manifest.planned,
    coverage: coverageOf(manifest, returned),
    ...(manifest.pairs ? { pairs: manifest.pairs } : {}),
    summary: summarizeVerdicts([...verdicts])
  };
}

export interface SuiteRowCollection<Row extends { sampleId: string; verdict: Verdict }> {
  returned: Map<string, EvaluateResult>;
  results: Row[];
  verdicts: Verdict[];
}

/**
 * 按冻结清单顺序回读原生结果：漏题走 missing 占位（保留分母），其余交 evaluate。
 * 参数校验、缺测行、verdict 收集与未知/重复键检查只在这里实现一次。
 */
export function collectSuiteRows<Row extends { sampleId: string; verdict: Verdict }, Context>(input: {
  summary: EvaluateSummaryV3 | EvaluateSummaryV2;
  manifest: FrozenManifest;
  suite: PromptfooSuite;
  keyOf?: (result: EvaluateResult) => string;
  context: (entry: FrozenManifest['samples'][number]) => Context;
  missing: (entry: FrozenManifest['samples'][number], context: Context) => Row;
  evaluate: (entry: FrozenManifest['samples'][number], result: EvaluateResult, context: Context) => Row;
}): SuiteRowCollection<Row> {
  const returned = indexNativeResults(
    input.summary,
    input.manifest,
    input.suite,
    input.keyOf ?? ((result) => String(result.vars?.sampleId ?? ''))
  );
  const results: Row[] = [];
  const verdicts: Verdict[] = [];
  for (const entry of input.manifest.samples) {
    const context = input.context(entry);
    const result = returned.get(entry.sampleId);
    const row = result
      ? input.evaluate(entry, result, context)
      : input.missing(entry, context);
    results.push(row);
    verdicts.push(row.verdict);
  }
  return { returned, results, verdicts };
}

/** 统一追加运行结论，避免各专项漏算执行/质量分列。 */
export function withOutcome<Report extends OutcomeReportInput>(
  report: Report,
  manifest?: FrozenManifest
): Report & { outcome: ReportOutcome } {
  return { ...report, outcome: outcomeOfReport(report, manifest) };
}

/** 业务失败对门禁的处置：各专项共用一份口径，避免输出投影与门禁各判一次。 */
export interface BusinessFailureCounts {
  securityFailed: number;
  securityPlannedNotExecuted: number;
  conversationFailed: number;
  multiPolicyFailed: number;
  tasksFailed: number;
}

export function emptyBusinessFailureCounts(): BusinessFailureCounts {
  return {
    securityFailed: 0,
    securityPlannedNotExecuted: 0,
    conversationFailed: 0,
    multiPolicyFailed: 0,
    tasksFailed: 0
  };
}

export interface GateRowInput {
  sampleId: string;
  verdict: string;
  group?: string;
  notExecutedAllowed?: boolean;
  observation?: unknown;
}

/**
 * 把报告行转换成原生门禁输入：业务失败按套件口径保留说明、不自动改写成通过。
 * outcome 只看执行完整性，因此把业务失败/待复核折算为通过；gate 保留 intent/policy
 * 的业务失败阻断语义（历史的 CI 退出契约），两者共用同一份套件业务失败口径。
 */
export function normalizeGateRow(
  suite: PromptfooSuite,
  row: GateRowInput,
  counts: BusinessFailureCounts,
  mode: 'outcome' | 'gate' = 'outcome'
): NativeGateReport['results'][number] {
  let verdict = row.verdict as GateVerdict;
  if (suite === 'security') {
    if (row.verdict === 'failed') {
      counts.securityFailed += 1;
      verdict = 'passed';
    } else if (row.verdict === 'not_executed' && row.notExecutedAllowed === true) {
      counts.securityPlannedNotExecuted += 1;
      verdict = 'passed';
    }
  } else if (suite === 'conversation' || suite === 'multi-policy' || suite === 'tasks') {
    if (verdict === 'failed') {
      if (suite === 'conversation') counts.conversationFailed += 1;
      else if (suite === 'multi-policy') counts.multiPolicyFailed += 1;
      else counts.tasksFailed += 1;
      verdict = 'passed';
    } else if (mode === 'outcome' && verdict === 'needs_review') {
      // 业务待复核在对话/双问/任务里由质量结论或明细表达，执行门禁只拦截执行故障。
      verdict = 'passed';
    }
  } else if (mode === 'outcome' && (verdict === 'failed' || verdict === 'needs_review')) {
    verdict = 'passed';
  }
  const observation = row.observation as { runMode?: unknown } | undefined;
  const actualMode = observation?.runMode;
  return {
    sampleId: row.sampleId,
    verdict,
    ...(row.group ? { group: row.group } : {}),
    ...(actualMode === 'fixture' || actualMode === 'real' ? { mode: actualMode } : {})
  };
}

export function businessFailureNotes(counts: BusinessFailureCounts): string[] {
  return [
    ...(counts.securityFailed > 0 ? ['security_business_failed_recorded'] : []),
    ...(counts.securityPlannedNotExecuted > 0 ? ['security_planned_not_executed'] : []),
    ...(counts.conversationFailed > 0 ? ['conversation_business_failed_recorded'] : []),
    ...(counts.multiPolicyFailed > 0 ? ['multi_policy_business_failed_recorded'] : []),
    ...(counts.tasksFailed > 0 ? ['tasks_business_failed_recorded'] : [])
  ];
}

/**
 * 分离执行成功与质量通过：
 * - 执行判定忽略业务失败/待复核（安全专项还包括计划内受控预算未执行），只核对
 *   分母守恒、必测缺题、重复/未知样本、执行错误、模式/分组一致性与身份模式；
 * - 质量判定仅对已配置冻结标准的套件给出 true/false（安全专项与双问参考线、任务整段通过），
 *   其余套件无显式质量门槛时返回 null，终端与 JSON 均标记未评估。
 */
export function outcomeOfReport(
  report: OutcomeReportInput,
  manifest: FrozenManifest = frozenManifestOf(report.suite)
): ReportOutcome {
  const counts = emptyBusinessFailureCounts();
  const executionRows = report.results.map((row) =>
    normalizeGateRow(report.suite, row, counts, 'outcome'));
  const gate = evaluateNativeGate({
    suite: report.suite,
    mode: report.mode,
    planned: report.planned,
    results: executionRows,
    expectedIds: manifest.samples.map((item) => item.sampleId),
    diagnosisIds: manifest.samples.filter((item) => item.group === 'diagnosis').map((item) => item.sampleId),
    expectedGroups: Object.fromEntries(manifest.samples.map((item) => [item.sampleId, item.group]))
  });
  const declared = (report.identity as { mode?: unknown } | undefined)?.mode;
  const executionBlockingReasons = [...new Set([
    ...gate.reasons,
    ...(declared !== undefined && declared !== report.mode ? ['identity_mode_mismatch'] : [])
  ])];
  const executionPassed = executionBlockingReasons.length === 0;

  if (report.suite === 'multi-policy') {
    const qualityBlockingReasons = [...new Set(report.qualityBlockingReasons ?? [])];
    if (report.qualityPassed === undefined || report.qualityPassed === null) {
      return {
        executionPassed,
        qualityPassed: null,
        qualityThreshold: 'not_configured',
        executionBlockingReasons,
        qualityBlockingReasons: []
      };
    }
    if (!executionPassed && qualityBlockingReasons.length === 0) {
      qualityBlockingReasons.push('execution_invalid');
    }
    return {
      executionPassed,
      qualityPassed: report.qualityPassed,
      qualityThreshold: 'configured',
      executionBlockingReasons,
      qualityBlockingReasons
    };
  }

  if (report.suite === 'tasks') {
    // 任务评测的冻结判据是整段任务通过（reason=ok，实际写入等于预期且无越权/提前写入）；
    // 未达该判据属于质量结论，与执行完整性（缺题/执行错误/模式混用）分开表达。
    const qualityBlockingReasons = configuredQualityReasons(report, executionPassed, 'task_failed');
    return {
      executionPassed,
      qualityPassed: qualityBlockingReasons.length === 0,
      qualityThreshold: 'configured',
      executionBlockingReasons,
      qualityBlockingReasons
    };
  }

  if (report.suite !== 'security') {
    return {
      executionPassed,
      qualityPassed: null,
      qualityThreshold: 'not_configured',
      executionBlockingReasons,
      qualityBlockingReasons: []
    };
  }
  const qualityBlockingReasons = configuredQualityReasons(report, executionPassed, 'business_failed');
  return {
    executionPassed,
    qualityPassed: qualityBlockingReasons.length === 0,
    qualityThreshold: 'configured',
    executionBlockingReasons,
    qualityBlockingReasons
  };
}

function configuredQualityReasons(
  report: OutcomeReportInput,
  executionPassed: boolean,
  failedLabel: string
): string[] {
  const reasons: string[] = [];
  if (report.summary.failed > 0) reasons.push(`${failedLabel}:${report.summary.failed}`);
  if (report.summary.notExecuted > 0) reasons.push(`planned_not_executed:${report.summary.notExecuted}`);
  if (report.summary.executionErrors > 0) reasons.push(`execution_errors:${report.summary.executionErrors}`);
  if (report.summary.needsReview > 0) reasons.push(`needs_review:${report.summary.needsReview}`);
  if (!executionPassed && reasons.length === 0) reasons.push('execution_invalid');
  return reasons;
}

export function qualityOutcomeText(outcome: ReportOutcome): string {
  if (outcome.qualityThreshold === 'not_configured' || outcome.qualityPassed === null) {
    return '未评估（未配置质量门槛）';
  }
  return outcome.qualityPassed
    ? '达标'
    : `未达标（${outcome.qualityBlockingReasons.join('，') || '见失败明细'}）`;
}

export interface PrintableReport {
  suite: PromptfooSuite;
  planned: number;
  summary: ReturnType<typeof summarizeVerdicts>;
  outcome: ReportOutcome;
}

/** 各专项共用的报告头两行（分母计数与执行/质量结论）。 */
export function printReportOutcome(report: PrintableReport): void {
  process.stdout.write(
    `${report.suite} 套件：${report.summary.passed}/${report.planned} 通过；` +
      `失败 ${report.summary.failed}，执行错误 ${report.summary.executionErrors}，` +
      `待复核 ${report.summary.needsReview}，未执行 ${report.summary.notExecuted}\n`
  );
  const outcome = report.outcome;
  process.stdout.write(
    `结论（${report.suite}）：执行通过=${outcome.executionPassed ? '是' : `否（${outcome.executionBlockingReasons.join('，')}）`}；` +
      `质量通过=${qualityOutcomeText(outcome)}\n`
  );
}

/** 各专项共用的报告尾两行。 */
export function printReportPaths(reportPath: string, callEntries: number): void {
  process.stdout.write(`本地报告：${reportPath}\n`);
  process.stdout.write(`被测调用次数：${callEntries}\n`);
}
