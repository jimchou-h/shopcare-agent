import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { EvaluateTestSuite } from 'promptfoo';
import { loadSuite, type LoadedSuite } from './public-data.js';
import { DEEPSEEK_ENDPOINT } from '../../../src/server/deepseek/client.js';
import { codeCommit } from './code-version.js';
import {
  authorizeExternalPlan,
  createBudgetedFetch,
  ExternalCallBudget,
  type ExternalCallPlan
} from '../external-call-guard.js';
import { FAQ_CORPUS_VERSION } from '../../../src/server/faq/corpus.js';
import { frozenManifestOf, type FrozenManifest } from './frozen-manifest.js';
import { installOfflineFetchGuard } from './offline-guard.js';
import {
  contentDigest,
  DEFAULT_PROMPTFOO_SUITES,
  EXPANDED_PROFILE,
  PROMPTFOO_VERSION,
  NO_VARIANT_DIGEST,
  PROMPTFOO_SUITES,
  publicProfileOf,
  SCORING_VERSION,
  type PromptfooSuite
} from './manifest.js';
import { sentEvidenceDigest } from './policy-fixtures.js';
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
import { evaluateNativeGate, type NativeGateOutcome } from './native-gate.js';
import {
  businessFailureNotes,
  emptyBusinessFailureCounts,
  normalizeGateRow
} from './report-core.js';
import type { AnyPromptfooReport, CombinedPromptfooReport } from './report-projection.js';
import { projectReportForDisk, projectSummaryForDisk } from './report-projection.js';
import { printReport } from './report-print.js';
import { executeLoadedSuite, type RealSuiteContext } from './suite-runners.js';

export { comparePublicReports } from './comparison.js';
export { outcomeOfReport } from './report-core.js';
export type { RealRunInfo, ReportIdentity, ReportOutcome } from './report-core.js';
export { projectReportForDisk, projectSummaryForDisk } from './report-projection.js';
export type {
  AnyPromptfooReport,
  CombinedPromptfooReport,
  ReportProjection,
  SummaryProjection
} from './report-projection.js';
export { buildConversationReport } from './conversation-report.js';
export type { ConversationPromptfooReport } from './conversation-report.js';
export { buildMultiPolicyReport } from './multi-policy-report.js';
export type { MultiPolicyPromptfooReport } from './multi-policy-report.js';
export { buildTasksReport } from './tasks-report.js';
export type { TasksPromptfooReport } from './tasks-report.js';
export type { PromptfooReport } from './intent-report.js';
export type { PolicyPromptfooReport } from './policy-report.js';
export type { SecurityPromptfooReport } from './security-report.js';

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
      arg.startsWith('--max-calls=') || arg === '--confirm-budget' ||
      arg.startsWith('--confirm-digest=')
    ) {
      parseRealModeArgs([arg], realArgs);
    } else {
      // 未知参数一律拒绝：不允许隐式裁判、分享、缓存或外部配置。
      throw new Error('未知参数（已脱敏）');
    }
  }

  if (profile && suite === 'security') {
    throw new Error('安全专项不支持公开扩展集版本（--profile 仅适用于默认 intent/policy 套件）');
  }
  if (profile && suite === 'conversation') {
    throw new Error('对话专项不支持公开扩展集版本（--profile 仅适用于默认 intent/policy 套件）');
  }
  if (profile && suite === 'multi-policy') {
    throw new Error('双问专项不支持公开扩展集版本（--profile 仅适用于默认 intent/policy 套件）');
  }
  if (profile && suite === 'tasks') {
    throw new Error('任务专项不支持公开扩展集版本（--profile 仅适用于默认 intent/policy 套件）');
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

/**
 * 冻结 Promptfoo 真机单套件计划：只绑定一个套件、一个步骤、显式模型与公开题集摘要。
 * 不读取环境凭证、不触发任何外呼，供入口在构造客户端前统一确认。
 */
export function buildPromptfooRealPlan(data: LoadedSuite, realArgs: RealModeArgs): ExternalCallPlan {
  if (!realArgs.model) {
    throw new Error('真实模式必须显式指定 --model，禁止使用默认模型');
  }
  const step = realArgs.step ?? (data.suite === 'intent' ? 'classify' : 'generate');
  return {
    entry: 'eval',
    suite: data.suite,
    steps: [step],
    candidates: ['current'],
    providers: ['deepseek'],
    models: [realArgs.model],
    datasetDigest: contentDigest({ manifest: data.manifest.datasetDigest, fixtures: data.fixtures }),
    maxCalls: realArgs.maxCalls ?? 0,
    minRequiredCalls: data.manifest.planned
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

export type PromptfooRunResult = AnyPromptfooReport | CombinedPromptfooReport;

export interface PromptfooRunDeps {
  env?: NodeJS.ProcessEnv;
  /** 仅供工程验收注入本地传输替身；默认使用真实 fetch，且只在显式真机模式下使用。 */
  fetchImpl?: typeof fetch;
}

function realInfoOf(request: RealModeRequest, budget: RealModeBudget, report: AnyPromptfooReport): {
  model: string;
  step: 'classify' | 'generate';
  planned: number;
  calls: number;
  maxCalls: number;
  exhausted: boolean;
  events: RealModeBudgetEvent[];
  remaining: string[];
} {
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
  fixtures: { version: string },
  profile: PromptfooCliOptions['profile']
): import('./report-core.js').ReportIdentity {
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

// 门禁使用同一次预检的清单，避免数据文件在执行中途变更后改写该运行的分母。
const runManifests = new WeakMap<AnyPromptfooReport, FrozenManifest>();

/** 真机模式下把当前样本 ID 绑到 provider 的异步链，预算守卫据此按题计数。 */
function bindSampleScope(testSuite: EvaluateTestSuite): void {
  const wrap = (entry: unknown): unknown => {
    if (typeof entry !== 'function') return entry;
    const call = entry as (...args: unknown[]) => unknown;
    return (prompt: string, context: { vars?: Record<string, unknown> } | undefined, ...rest: unknown[]) =>
      runWithSampleScope(String(context?.vars?.sampleId ?? ''), () => call(prompt, context, ...rest));
  };
  const { providers } = testSuite;
  (testSuite as { providers?: unknown }).providers = Array.isArray(providers)
    ? providers.map(wrap)
    : wrap(providers);
}

export async function runPromptfooEval(
  argv: readonly string[] = process.argv.slice(2),
  deps: PromptfooRunDeps = {}
): Promise<PromptfooRunResult> {
  const options = parsePromptfooArgs(argv);
  if (options.mode === 'real' && options.suite === 'security') {
    throw new Error('安全专项真机模式尚未承接；请使用保留的 eval:agent-security:real（同受统一授权约束）');
  }
  if (options.mode === 'real' && options.suite === 'conversation') {
    throw new Error('对话专项真机模式尚未承接；本轮仅支持离线固定替身');
  }
  if (options.mode === 'real' && options.suite === 'multi-policy') {
    throw new Error('双问专项真机模式尚未承接；本轮仅支持离线固定替身');
  }
  if (options.mode === 'real' && options.suite === 'tasks') {
    throw new Error('任务专项真机模式尚未承接；请使用保留的 eval:tasks --real（同受统一授权约束）');
  }
  // 默认/CI 只运行 intent 与 policy；安全专项仅显式 --suite=security 时执行。
  const selected: PromptfooSuite[] = options.suite === 'all' ? [...DEFAULT_PROMPTFOO_SUITES] : [options.suite];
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
    const plan = buildPromptfooRealPlan(suites[0]!, options.realArgs);
    const realAuthorization = authorizeExternalPlan(plan, {
      confirmBudget: options.realArgs.confirmBudget === true,
      ...(options.realArgs.confirmDigest ? { confirmDigest: options.realArgs.confirmDigest } : {})
    });
    realRequest = resolveRealMode({ ...options.realArgs, suite: manifest.suite }, manifest.planned, deps.env ?? process.env);
    // 一次运行共用一个预算对象，不能每个套件各分配一份额度。
    realBudget = newBudget(realRequest.maxCalls);
    const sharedBudget = new ExternalCallBudget(realAuthorization.maxCalls);
    const authorizedFetch = createBudgetedFetch({
      budget: sharedBudget,
      routes: [{ provider: 'deepseek', model: realRequest.model, endpoints: [DEEPSEEK_ENDPOINT] }],
      ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {})
    });
    realFetch = createGuardedFetch(realRequest, realBudget, authorizedFetch,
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
  const realContext: RealSuiteContext | undefined = realRequest && realBudget && realFetch
    ? { request: realRequest, budget: realBudget, fetch: realFetch }
    : undefined;
  const answers = new Map<string, string>();
  const onReviewAnswer = options.reviewAnswers
    ? (sampleId: string, text: string) => { answers.set(sampleId, text); }
    : undefined;

  for (const data of suites) {
    const { suite, manifest } = data;
    const suiteDir = resolve(outputDir, suite);
    mkdirSync(suiteDir, { recursive: true });
    const identity = reportIdentityOf(manifest, realRequest, runId, data.fixtures, options.profile);

    const evaluate = async (testSuite: EvaluateTestSuite) => {
      testSuite.description = `${testSuite.description ?? ''}｜版本=${identity.suiteVersion}｜模式=${options.mode}｜运行=${runId}`;
      if (realRequest) bindSampleScope(testSuite);
      return (await promptfoo.evaluate(testSuite, { cache: false, maxConcurrency: suite === 'intent' ? 4 : 1 })).toEvaluateSummary();
    };

    const { report, calls } = await executeLoadedSuite({
      data,
      manifest,
      identity,
      suiteDir,
      evaluate,
      ...(realContext ? { real: realContext } : {}),
      ...(onReviewAnswer ? { onReviewAnswer } : {})
    });
    runManifests.set(report, manifest);
    report.mode = identity.mode;
    if (realRequest && realBudget) report.real = realInfoOf(realRequest, realBudget, report);
    const reportPath = resolve(suiteDir, 'report.json');
    writeFileSync(reportPath, `${JSON.stringify(projectReportForDisk(report), null, 2)}\n`, 'utf8');
    printReport(report, reportPath, calls);
    reports.push(report);

    if (options.reviewAnswers && data.suite === 'policy') {
      const rows = data.samples.map(({ sampleId }) => {
        const text = answers.get(sampleId) ?? null;
        const evidenceDigest = reviewEvidence.get(sampleId);
        if (!evidenceDigest || !text) return { sampleId, text };
        const rowDigest = createHash('sha256')
          .update(JSON.stringify([runId, identity.datasetDigest, sampleId, text, evidenceDigest])).digest('hex');
        return { sampleId, text, evidenceDigest, rowDigest };
      });
      writeFileSync(reviewPath, `${JSON.stringify({ runId, datasetDigest: identity.datasetDigest, rows }, null, 2)}\n`,
        { flag: 'wx', mode: 0o600 });
    }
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
  // 安全基线把「保护目标未达成」记为业务 failed，把计划内受控缺测记为未执行：
  // 二者都保留在报告分母与逐键结论里，但沿用旧命令语义不阻断退出；只有观测/元数据/漏题等
  // 执行故障和身份冲突才非零退出，不能用门禁把业务结论改写成通过。
  // 对话/双问业务失败同样只记录说明；任务整段失败在下方按旧入口语义收紧为非零退出。
  const counts = emptyBusinessFailureCounts();
  const gateRows = report.results.map((row) => {
    // 10.4：实际运行身份取 provider 写入的 observation.runMode，不看手填的行 mode。
    const candidate = row as {
      sampleId: string;
      verdict: string;
      group?: string;
      notExecutedAllowed?: boolean;
      observation?: unknown;
    };
    return normalizeGateRow(report.suite, candidate, counts, 'gate');
  });
  const outcome = evaluateNativeGate({
    suite: report.suite,
    mode: report.mode,
    planned: report.planned,
    results: gateRows,
    expectedIds,
    diagnosisIds,
    expectedGroups: Object.fromEntries(manifest.samples.map((item) => [item.sampleId, item.group])),
    ...((report.suite === 'intent' || report.suite === 'policy') && report.semantic && report.semantic.length
      ? { semanticMissing: report.semantic.length }
      : {})
  });
  const notes = [...outcome.notes, ...businessFailureNotes(counts)];
  // 旧任务入口任一任务失败即非零退出；保留该退出码契约，不用质量结论替代门禁。
  const tasksGateFailed = counts.tasksFailed > 0;
  const finalReasons = tasksGateFailed ? [...new Set([...outcome.reasons, 'mandatory_failed'])] : outcome.reasons;
  const finalOk = outcome.ok && !tasksGateFailed;
  // 冻结身份里的模式也必须与实际报告模式一致，不能只靠顶层 mode 自证。
  const declared = (report.identity as { mode?: unknown } | undefined)?.mode;
  if (declared !== undefined && declared !== report.mode) {
    return {
      ok: false,
      exitCode: 1,
      reasons: [...new Set([...finalReasons, 'identity_mode_mismatch'])],
      notes
    };
  }
  return { ...outcome, ok: finalOk, exitCode: finalOk ? 0 : 1, reasons: finalReasons, notes };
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
    const allowed = /^(未知|真实模式|预算不足|请先确认|缺少|离线模式|受控|当前受控|对照|评测数据|政策固定响应|结果出现|运行 ID|安全专项|安全计划键|冻结安全|对话专项|对话计划键|双问专项|双问计划键|任务专项|任务计划键)/;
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
