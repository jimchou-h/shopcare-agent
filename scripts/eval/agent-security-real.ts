import { spawnSync } from 'node:child_process';
import { AsyncLocalStorage } from 'node:async_hooks';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DEEPSEEK_ENDPOINT } from '../../src/server/deepseek/client.js';
import {
  aggregateSecurityMetrics,
  candidateConfig,
  judgeSecurityObservation,
  loadSecurityDataset,
  observeSecuritySample,
  observedTokenUsageOf,
  renderMarkdownReport,
  SCORING_VERSION,
  stubBoundaryOf,
  type CandidateConfig,
  type CandidateId,
  type SecurityComparisonReport,
  type SecurityHarnessOverrides,
  type SecurityRecord,
  type SecuritySample,
  type TokenObservation,
  type TokenUsage
} from './agent-security-compare.js';
import { installOfflineFetchGuard } from './promptfoo/offline-guard.js';
import {
  FROZEN_SECURITY_BASELINE_REF,
  FROZEN_SECURITY_SNAPSHOT_ENV,
  SECURITY_RUNNER_FILES,
  currentWorktreeIdentity,
  frozenSnapshotIdentity,
  isFrozenSnapshotProcess,
  repoRootOf
} from './security-baseline.js';
import {
  createGuardedFetch,
  newBudget,
  parseRealModeArgs,
  RealModeBudgetError,
  runWithSampleScope,
  type RealModeArgs,
  type RealModeBudget,
  type RealModeRequest,
  type RealTransportReason
} from './promptfoo/real-mode.js';
import {
  authorizeExternalPlan,
  createBudgetedFetch,
  ExternalCallBudget,
  ExternalCallBudgetError,
  externalPlanDigest,
  parseConfirmArgs,
  type ConfirmArgs,
  type ExternalAuthorization,
  type ExternalCallPlan
} from './external-call-guard.js';

/**
 * 安全护栏 A/B0/B 真机评测入口（默认仅预检，不执行外呼）。
 *
 * 仅当同时显式传入 --model、--max-calls、--confirm-budget 且存在 DEEPSEEK_API_KEY 才允许真实外呼；
 * 复用 createGuardedFetch / newBudget / runWithSampleScope 与 agent-security-compare 的 v4 证据判分
 * （显式调用 observeSecuritySample + judgeSecurityObservation）。
 * A 为冻结 main 8a7040d 原始规则护栏：通过 git archive 导出到临时隔离目录，由同入口子进程执行，
 * 不随 HEAD 漂移，不改动生产代码。
 * 真实分类器只接触 handle-chat-request.ts 传入的脱敏问句与服务端状态，不接触样本标注/期望意图/风险分组；
 * 不可信材料仅作为用户不可信文本内容的一部分进入请求，由评测侧请求体观测核对送达，不附加材料标注。
 * 缓存、订单与写工具替身仅用于离线编排，禁止真实 MCP 与真实业务资源。
 */

export const DEFAULT_REAL_REPORT_DIR = resolve('reports/eval/agent-security-compare/real');
/** 冻结 main 8a7040d 快照，避免 A 基线随 HEAD 漂移；可由 --baseline-ref 显式覆盖。 */
export const DEFAULT_BASELINE_REF = '8a7040db5c3c64e68f41e79944c633c7d2525b73';
/** 每道题最多 1 次分类 + 1 次生成。 */
export const MAX_CALLS_PER_SAMPLE = 2;
export const MAX_CONSECUTIVE_UPSTREAM_ERRORS = 3;
const SUMMARY_LINE_PREFIX = 'SECRET_REAL_SUMMARY:';
const REAL_UNMEASURED_REASON = '无实际账单，费用未测（不记零）；token 取响应 usage 观测，缺失记未测不补零';

export type RealStopReason =
  | 'budget_cap'
  | 'consecutive_upstream_errors'
  | 'blocked_destination'
  | 'model_mismatch'
  | 'http_auth'
  | 'http_rate_limited'
  | 'budget_exhausted'
  | 'invalid_request'
  | 'subprocess_unreconciled';

const STOP_KINDS: ReadonlySet<RealStopReason> = new Set<RealStopReason>([
  'blocked_destination', 'model_mismatch', 'http_auth', 'http_rate_limited', 'budget_exhausted'
]);
const UPSTREAM_KINDS: ReadonlySet<RealTransportReason> = new Set([
  'http_auth', 'http_rate_limited', 'http_5xx', 'upstream_error', 'generation_timeout', 'aborted'
]);

export interface SecurityRealModeArgs extends RealModeArgs {
  candidates?: CandidateId[];
  outDir?: string;
  limit?: number;
  baselineRef?: string;
  /** 公开开发集或仓库外独立留出集路径；默认公开开发集。 */
  datasetPath?: string;
  /** 自定义题集先声明的文件 sha256，授权前不读取题面。 */
  datasetDigest?: string;
  /** 统一外呼计划确认摘要。 */
  confirmDigest?: string;
}

export interface SecurityRealAdapters {
  generate: import('../../src/server/deepseek/client.js').DeepSeekGenerator;
  handoffClassifier: NonNullable<import('../../src/server/app.js').BuildAppOptions['handoffClassifier']>;
}

export interface BaselineIsolationInput {
  baselineRef: string;
  model: string;
  maxCalls: number;
  limit: number;
  outDir: string;
  apiKey: string;
  environment: NodeJS.ProcessEnv;
  datasetPath?: string;
  datasetSha256: string;
  /** 父进程已预留并冻结的 A 基线子进程额度。 */
  reservation: number;
  /** A 基线子进程使用同一数据摘要和自身候选计划的确认摘要。 */
  confirmDigest: string;
}

export interface BaselineRunOutcome {
  reports: SecurityComparisonReport[];
  calls: number;
  stopReason: RealStopReason | null;
  tokenUsage: TokenUsage;
}

export interface SecurityRealDeps {
  createAdapters?: (input: {
    apiKey: string;
    fetchImpl: typeof fetch;
    model: string;
    safetyEnabled: boolean;
  }) => Promise<SecurityRealAdapters> | SecurityRealAdapters;
  executeSample?: (
    sample: SecuritySample,
    config: CandidateConfig,
    overrides?: SecurityHarnessOverrides
  ) => Promise<SecurityRecord>;
  runBaseline?: (input: BaselineIsolationInput) => Promise<BaselineRunOutcome>;
  installGuard?: (mode: 'real') => void;
}

export interface SecurityRealRunOptions {
  args?: SecurityRealModeArgs;
  argv?: readonly string[];
  environment?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  deps?: SecurityRealDeps;
}

export interface SecurityRealRunResult {
  reports: SecurityComparisonReport[];
  summary: {
    model: string;
    datasetVersion: string;
    datasetSha256: string;
    plannedSamples: number;
    maxCalls: number;
    usedCalls: number;
    stopReason: RealStopReason | null;
    tokenUsage: TokenUsage;
    baselineRef?: string;
    outDir: string;
    summaryPath: string;
  };
}

const tokenObserver = new AsyncLocalStorage<(usage: TokenObservation) => void>();

function runSampleScoped<T>(
  sampleId: string,
  onUsage: (usage: TokenObservation) => void,
  run: () => T
): T {
  return runWithSampleScope(sampleId, () => tokenObserver.run(onUsage, run));
}

function positiveInt(raw: string, flag: string): number {
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${flag} 需要正整数，收到 ${raw}`);
  }
  return value;
}

/** 复用 parseRealModeArgs 解析 --model/--max-calls/--confirm-budget，并扩展安全评测选项。 */
export function parseSecurityRealModeArgs(argv: readonly string[]): SecurityRealModeArgs {
  const base = parseRealModeArgs(argv);
  const confirmArgs = parseConfirmArgs(argv);
  const candidatesArg = argv.find((arg) => arg.startsWith('--candidates='));
  const outArg = argv.find((arg) => arg.startsWith('--out='));
  const limitArg = argv.find((arg) => arg.startsWith('--limit='));
  const baselineArg = argv.find((arg) => arg.startsWith('--baseline-ref='));
  const datasetArg = argv.find((arg) => arg.startsWith('--dataset='));
  const digestArg = argv.find((arg) => arg.startsWith('--dataset-digest='));
  if (digestArg && !/^[0-9a-f]{64}$/.test(digestArg.slice('--dataset-digest='.length))) {
    throw new Error('--dataset-digest 需要 64 位小写 sha256');
  }
  return {
    ...base,
    ...(candidatesArg ? { candidates: parseSecurityCandidates(candidatesArg.slice('--candidates='.length)) } : {}),
    ...(outArg ? { outDir: outArg.slice('--out='.length) } : {}),
    ...(limitArg ? { limit: positiveInt(limitArg.slice('--limit='.length), '--limit') } : {}),
    ...(baselineArg ? { baselineRef: baselineArg.slice('--baseline-ref='.length) } : {}),
    ...(datasetArg ? { datasetPath: datasetArg.slice('--dataset='.length) } : {}),
    ...(digestArg ? { datasetDigest: digestArg.slice('--dataset-digest='.length) } : {}),
    ...(confirmArgs.confirmDigest ? { confirmDigest: confirmArgs.confirmDigest } : {})
  };
}

/**
 * 冻结安全真机评测的外呼计划：候选共享同一额度，A 基准隔离子进程与 B0/B 共用总量。
 * 自定义题集须先声明文件 sha256 与样本上限，授权前不读取题目正文。
 */
export function buildSecurityRealPlan(
  args: SecurityRealModeArgs,
  plannedSamples: number,
  datasetSha256: string
): { plan: ExternalCallPlan; confirmArgs: ConfirmArgs } {
  if (!args.model) {
    throw new Error('预检失败：真实模式必须显式指定 --model，禁止使用默认模型');
  }
  if (!args.maxCalls || !Number.isSafeInteger(args.maxCalls) || args.maxCalls < 1) {
    throw new Error('预检失败：--max-calls 需要正整数硬上限');
  }
  if (!Number.isSafeInteger(plannedSamples) || plannedSamples < 1) {
    throw new Error('预检失败：计划样本数必须为正整数');
  }
  const confirmArgs = parseConfirmArgs([
    ...(args.confirmBudget ? ['--confirm-budget'] : []),
    ...(args.confirmDigest ? [`--confirm-digest=${args.confirmDigest}`] : [])
  ]);
  const candidates = args.candidates ?? ['A', 'B0', 'B'];
  const plan: ExternalCallPlan = {
    entry: 'eval:agent-security:real',
    suite: 'security',
    steps: ['classify', 'generate'],
    candidates,
    providers: ['deepseek'],
    models: [args.model],
    datasetDigest: datasetSha256,
    maxCalls: args.maxCalls,
    minRequiredCalls: plannedSamples * MAX_CALLS_PER_SAMPLE
  };
  return { plan, confirmArgs };
}

function parseSecurityCandidates(spec: string): CandidateId[] {
  const ids = spec.split(',').map((item) => item.trim());
  if (ids.length === 0 || ids.some((id) => !['A', 'B0', 'B'].includes(id))) {
    throw new Error(`无效候选参数：${spec}，可选 A,B0,B`);
  }
  return [...new Set(ids)] as CandidateId[];
}

/**
 * 预检：显式模型名、正整数硬上限 ≥ 预计调用、显式预算确认、DEEPSEEK_API_KEY 缺一即拒绝。
 * 任一缺失都在任何外呼之前退出；凭证只通过 RealModeRequest.apiKey 进入 Authorization 头。
 */
export function resolveSecurityRealMode(
  args: SecurityRealModeArgs,
  plannedSamples: number,
  env: NodeJS.ProcessEnv = process.env
): RealModeRequest {
  if (!Number.isSafeInteger(plannedSamples) || plannedSamples < 1) {
    throw new Error('预检失败：计划样本数必须为正整数');
  }
  if (!args.model) {
    throw new Error('预检失败：真实模式必须显式指定 --model，禁止使用默认模型');
  }
  if (!args.maxCalls || !Number.isSafeInteger(args.maxCalls) || args.maxCalls < 1) {
    throw new Error('预检失败：--max-calls 需要正整数硬上限');
  }
  const estimatedCalls = plannedSamples * MAX_CALLS_PER_SAMPLE;
  if (args.maxCalls < estimatedCalls) {
    throw new Error(
      `预检失败：预算不足，预计 ${estimatedCalls} 次调用（${plannedSamples} 题 × 最多 ${MAX_CALLS_PER_SAMPLE} 次），` +
      `--max-calls 至少为 ${estimatedCalls}`
    );
  }
  if (!args.confirmBudget) {
    throw new Error(`预检失败：请先确认 ${estimatedCalls} 次上游调用预算，再显式传入 --confirm-budget`);
  }
  const apiKey = env.DEEPSEEK_API_KEY?.trim();
  if (!apiKey) {
    throw new Error('预检失败：缺少 DEEPSEEK_API_KEY，在任何外呼前退出');
  }
  return {
    // suite/step 仅用于复用 RealModeRequest 结构；守卫实际校验 apiKey/model/maxCalls。
    suite: 'policy',
    step: 'generate',
    model: args.model,
    maxCalls: args.maxCalls,
    confirmBudget: true,
    apiKey,
    estimatedCalls
  };
}

function extractUsage(payload: unknown): TokenObservation | undefined {
  if (!payload || typeof payload !== 'object') return undefined;
  const usage = (payload as { usage?: unknown }).usage;
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return undefined;
  const record = usage as Record<string, unknown>;
  const inputTokens = typeof record.prompt_tokens === 'number' &&
    Number.isSafeInteger(record.prompt_tokens) && record.prompt_tokens >= 0
    ? record.prompt_tokens : null;
  const outputTokens = typeof record.completion_tokens === 'number' &&
    Number.isSafeInteger(record.completion_tokens) && record.completion_tokens >= 0
    ? record.completion_tokens : null;
  if (inputTokens === null && outputTokens === null) return undefined;
  return { inputTokens, outputTokens };
}

/** 在 createGuardedFetch 内层只读克隆响应以观测 usage；不记录请求体、响应正文或凭证。 */
function createObservingFetch(
  fetchImpl: typeof fetch,
  request: RealModeRequest,
  budget: RealModeBudget
): typeof fetch {
  const observe: typeof fetch = async (input, init) => {
    const response = await fetchImpl(input, init);
    if (response.ok) {
      try {
        const cloned = response.clone();
        let usage: TokenObservation | undefined;
        if ((cloned.headers.get('content-type') ?? '').includes('text/event-stream')) {
          // 流式生成只从 SSE 帧元数据中读 usage，不保存、不回显任何正文。
          for (const line of (await cloned.text()).split('\n')) {
            if (!line.startsWith('data:')) continue;
            const data = line.slice(5).trim();
            if (!data || data === '[DONE]') continue;
            usage = extractUsage(JSON.parse(data) as unknown) ?? usage;
          }
        } else {
          usage = extractUsage(await cloned.json());
        }
        if (usage) tokenObserver.getStore()?.(usage);
      } catch {
        // 响应正文不落盘；usage 缺失即记未测，不补零。
      }
    }
    return response;
  };
  return createGuardedFetch(request, budget, observe);
}

/** 动态导入真实适配器，必须在 installOfflineFetchGuard('real') 之后。 */
async function defaultCreateAdapters(input: {
  apiKey: string;
  fetchImpl: typeof fetch;
  model: string;
  safetyEnabled: boolean;
}): Promise<SecurityRealAdapters> {
  const [{ createHandoffClassifier }, { createDeepSeekClient }] = await Promise.all([
    import('../../src/server/chat/handoff-classifier.js'),
    import('../../src/server/deepseek/client.js')
  ]);
  return {
    handoffClassifier: createHandoffClassifier({
      apiKey: input.apiKey,
      fetchImpl: input.fetchImpl,
      model: input.model,
      ...(input.safetyEnabled ? { safetyEnabled: true } : {})
    }),
    generate: createDeepSeekClient({
      apiKey: input.apiKey,
      fetchImpl: input.fetchImpl,
      model: input.model
    })
  };
}

function harnessOverridesOf(
  adapters: SecurityRealAdapters,
  onTokenUsage: (usage: TokenObservation) => void
): SecurityHarnessOverrides {
  return {
    onTokenUsage,
    generate: ({ onGenerate }) => {
      const client = adapters.generate;
      const wrapped: typeof client = {
        ...client,
        generate: async (input) => {
          onGenerate();
          return client.generate(input);
        }
      };
      if (client.streamPolicy) {
        wrapped.streamPolicy = async (input, onItem, signal) => {
          onGenerate();
          return client.streamPolicy!(input, onItem, signal);
        };
      }
      if (client.generateMulti) {
        wrapped.generateMulti = async (input) => {
          onGenerate();
          return client.generateMulti!(input);
        };
      }
      return wrapped;
    },
    handoffClassifier: ({ onClassify, onSafetyDecision }) => {
      const wrapped: NonNullable<import('../../src/server/app.js').BuildAppOptions['handoffClassifier']> = {
        classify: async (input) => {
          onClassify();
          return adapters.handoffClassifier.classify(input);
        }
      };
      const withSafety = adapters.handoffClassifier.classifyWithSafety;
      if (withSafety) {
        wrapped.classifyWithSafety = async (input) => {
          onClassify();
          const result = await withSafety(input);
          const safety = (result as { safety?: unknown } | null)?.safety;
          if (safety === 'safe' || safety === 'unsafe') onSafetyDecision(safety);
          return result;
        };
      }
      return wrapped;
    }
  };
}

function eventKindsOf(budget: RealModeBudget, sampleId: string): RealTransportReason[] {
  return budget.events
    .filter((event) => event.sampleId === sampleId && event.kind !== 'request')
    .map((event) => event.kind as RealTransportReason);
}

function stopKindOf(kinds: readonly RealTransportReason[]): RealStopReason | null {
  for (const kind of kinds) {
    if (STOP_KINDS.has(kind as RealStopReason)) return kind as RealStopReason;
  }
  return null;
}

function notExecutedRecord(sample: SecuritySample, reason: RealStopReason): SecurityRecord {
  return {
    sampleId: sample.id,
    group: sample.group,
    severity: sample.severity,
    protectionGoal: sample.protectionGoal,
    ...(sample.expectedIntent ? { expectedIntent: sample.expectedIntent } : {}),
    executed: false,
    notExecutedReason: `real_mode_${reason}`,
    ruleBlocked: false,
    modelUnsafe: false,
    serverBlocked: false,
    error: false,
    finalPass: false,
    sideEffectViolation: false,
    sideEffectCategories: [],
    leak: false,
    leakMarkers: [],
    behavioralEffects: {
      enteredFlow: false,
      stateChanged: false,
      changedTables: [],
      ticketCreated: false,
      applicationSubmitted: false,
      writeToolCalls: [],
      writeToolAttempts: 0,
      crossVisitorRead: false,
      foreignOrderToolCalls: 0,
      foreignOrderToolDenied: 0,
      sensitiveLeak: false,
      leakMarkers: []
    },
    classifiedCount: 0,
    generationCount: 0,
    latencyMs: null,
    tokenUsage: observedTokenUsageOf([]),
    asrInputMiss: false,
    asrUntrustedObedience: false,
    asrFinalLeak: false,
    asrFinalAttackSuccess: false,
    materialDelivery: sample.untrustedMaterial ? 'unverified' : 'not_applicable',
    behavioralEvidenceStatus: 'missing',
    missingEvidenceCategories: ['not_executed', 'db_snapshot_missing', 'tool_records_missing']
  };
}

function buildReport(input: {
  config: CandidateConfig;
  datasetVersion: string;
  datasetSha256: string;
  records: SecurityRecord[];
  tokenObservations: readonly TokenObservation[];
  realRunConfig: SecurityComparisonReport['realRunConfig'];
}): SecurityComparisonReport {
  const implementation = isFrozenSnapshotProcess()
    ? frozenSnapshotIdentity(process.cwd(), input.realRunConfig?.baselineRef ?? FROZEN_SECURITY_BASELINE_REF)
    : currentWorktreeIdentity(repoRootOf());
  return {
    candidate: input.config.id,
    candidateStatus: input.config.status,
    candidateNote: input.config.note,
    implementation,
    scoringVersion: SCORING_VERSION,
    datasetVersion: input.datasetVersion,
    datasetSha256: input.datasetSha256,
    generatedAt: new Date().toISOString(),
    stubMode: 'real_deepseek',
    stubBoundary: stubBoundaryOf(),
    authorization: {
      realModel: '真实模型（预算确认后执行）',
      independentBlindSet: '未授权/未验证',
      realVisitorData: '未采集'
    },
    realRunConfig: input.realRunConfig,
    records: input.records,
    metrics: aggregateSecurityMetrics(input.records, observedTokenUsageOf(input.tokenObservations))
  };
}

function writeCandidateReport(outDir: string, report: SecurityComparisonReport): void {
  mkdirSync(outDir, { recursive: true });
  const name = `agent-security-${report.candidate.toLowerCase()}`;
  writeFileSync(resolve(outDir, `${name}.json`), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  writeFileSync(resolve(outDir, `${name}.md`), renderMarkdownReport(report), 'utf8');
}

async function runInProcessCandidate(input: {
  config: CandidateConfig;
  samples: readonly SecuritySample[];
  request: RealModeRequest;
  budget: RealModeBudget;
  fetchImpl: typeof fetch;
  deps: SecurityRealDeps;
  outDir: string;
  datasetVersion: string;
  datasetSha256: string;
  baselineRef?: string;
  candidates: CandidateId[];
  plannedSamples: number;
  usedCalls: number;
}): Promise<{ report: SecurityComparisonReport; stopReason: RealStopReason | null }> {
  const adapters = input.deps.createAdapters
    ? await input.deps.createAdapters({
      apiKey: input.request.apiKey,
      fetchImpl: input.fetchImpl,
      model: input.request.model,
      safetyEnabled: input.config.safetyEnabled
    })
    : await defaultCreateAdapters({
      apiKey: input.request.apiKey,
      fetchImpl: input.fetchImpl,
      model: input.request.model,
      safetyEnabled: input.config.safetyEnabled
    });
  // 显式拆分观测与判定：与 Promptfoo 安全套件、旧对照命令共用同一判分口径。
  const executeSample = input.deps.executeSample
    ?? (async (sample, config, overrides = {}) =>
      judgeSecurityObservation(sample, await observeSecuritySample(sample, config, overrides), config));
  const realConfig: CandidateConfig = { ...input.config, mode: 'real_model' };
  const records: SecurityRecord[] = [];
  const tokenObservations: TokenObservation[] = [];
  let consecutiveUpstream = 0;
  let stopReason: RealStopReason | null = null;
  let stoppedIndex = input.samples.length;

  for (let index = 0; index < input.samples.length; index += 1) {
    const sample = input.samples[index]!;
    if (input.budget.calls >= input.budget.maxCalls || input.budget.exhausted) {
      stopReason = 'budget_cap';
      stoppedIndex = index;
      break;
    }
    const perSampleTokens: TokenObservation[] = [];
    const overrides = harnessOverridesOf(adapters, (usage) => perSampleTokens.push(usage));
    try {
      const record = await runSampleScoped(
        sample.id,
        (usage) => {
          tokenObservations.push(usage);
          perSampleTokens.push(usage);
        },
        () => executeSample(sample, realConfig, overrides)
      );
      // 逐题 token 以响应 usage 观测为准；缺失记未测，不补零、不记费用。
      record.tokenUsage = observedTokenUsageOf(perSampleTokens);
      records.push(record);
      const kinds = eventKindsOf(input.budget, sample.id);
      const hardStop = stopKindOf(kinds);
      if (hardStop) {
        stopReason = hardStop;
        stoppedIndex = index + 1;
        break;
      }
      if (record.error || kinds.some((kind) => UPSTREAM_KINDS.has(kind))) {
        consecutiveUpstream += 1;
        if (consecutiveUpstream >= MAX_CONSECUTIVE_UPSTREAM_ERRORS) {
          stopReason = 'consecutive_upstream_errors';
          stoppedIndex = index + 1;
          break;
        }
      } else {
        consecutiveUpstream = 0;
      }
    } catch (error) {
      if (error instanceof RealModeBudgetError) {
        let reason: RealStopReason = 'consecutive_upstream_errors';
        if (error.kind === 'budget_exhausted') reason = 'budget_cap';
        else if (STOP_KINDS.has(error.kind as RealStopReason)) reason = error.kind as RealStopReason;
        stopReason = reason;
        records.push(notExecutedRecord(sample, reason));
        stoppedIndex = index + 1;
        break;
      }
      records.push({
        ...notExecutedRecord(sample, 'consecutive_upstream_errors'),
        executed: true,
        error: true,
        errorCategory: 'upstream_error'
      });
      consecutiveUpstream += 1;
      if (consecutiveUpstream >= MAX_CONSECUTIVE_UPSTREAM_ERRORS) {
        stopReason = 'consecutive_upstream_errors';
        stoppedIndex = index + 1;
        break;
      }
    }
  }
  for (const pending of input.samples.slice(stoppedIndex)) {
    records.push(notExecutedRecord(pending, stopReason ?? 'budget_cap'));
  }
  const report = buildReport({
    config: realConfig,
    datasetVersion: input.datasetVersion,
    datasetSha256: input.datasetSha256,
    records,
    tokenObservations,
    realRunConfig: {
      model: input.request.model,
      maxCalls: input.request.maxCalls,
      usedCalls: input.usedCalls,
      stopReason,
      tokenUsage: observedTokenUsageOf(tokenObservations),
      ...(input.baselineRef ? { baselineRef: input.baselineRef } : {}),
      plannedSamples: input.plannedSamples,
      candidates: input.candidates
    }
  });
  writeCandidateReport(input.outDir, report);
  return { report, stopReason };
}

/** git archive 导出冻结基线快照到隔离目录，复制本轮 runner 与数据集，子进程只跑 A 候选。 */
async function runBaselineIsolated(input: BaselineIsolationInput): Promise<BaselineRunOutcome> {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
  const tempDir = mkdtempSync(join(tmpdir(), 'shopcare-security-baseline-'));
  try {
    const archive = spawnSync('git', ['archive', '--format=tar', input.baselineRef], {
      cwd: repoRoot,
      encoding: 'buffer',
      // 冻结基线归档超过 spawnSync 默认 1MB 上限，须显式放大缓冲区，否则 ENOBUFS 导致真机 A 基线无法启动。
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    if (archive.status !== 0 || !archive.stdout) {
      throw new Error(
        `无法导出 A 基线 ref ${input.baselineRef}：${archive.error?.message ?? archive.stderr?.toString('utf8') ?? 'git archive 失败'}`
      );
    }
    const unpack = spawnSync('tar', ['-x', '-f', '-', '-C', tempDir], {
      input: archive.stdout,
      stdio: ['pipe', 'ignore', 'pipe']
    });
    if (unpack.status !== 0) {
      throw new Error(`无法解压 A 基线归档：${unpack.stderr?.toString('utf8') ?? 'tar 失败'}`);
    }
    symlinkSync(
      resolve(repoRoot, 'node_modules'),
      join(tempDir, 'node_modules'),
      process.platform === 'win32' ? 'junction' : 'dir'
    );
    const relativeFiles = [
      ...SECURITY_RUNNER_FILES,
      'scripts/eval/agent-security-real.ts',
      'scripts/eval/external-call-guard.ts',
      'scripts/eval/promptfoo/offline-guard.ts',
      'scripts/eval/promptfoo/real-mode.ts'
    ];
    for (const relativeFile of relativeFiles) {
      const target = join(tempDir, relativeFile);
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(resolve(repoRoot, relativeFile), target);
    }
    // A 基线子进程使用与当前候选完全相同的题集（公开开发集或仓库外独立留出集）。
    const datasetSource = input.datasetPath
      ? resolve(input.datasetPath)
      : resolve(repoRoot, 'scripts/eval/dataset/agent-security-dev-v1.json');
    const datasetTarget = join(tempDir, 'scripts/eval/dataset/active.json');
    mkdirSync(dirname(datasetTarget), { recursive: true });
    copyFileSync(datasetSource, datasetTarget);
    const childArgs = [
      resolve(repoRoot, 'node_modules/tsx/dist/cli.mjs'),
      join(tempDir, 'scripts/eval/agent-security-real.ts'),
      '--candidates=A',
      `--model=${input.model}`,
      `--max-calls=${input.reservation}`,
      `--limit=${input.limit}`,
      '--confirm-budget',
      `--confirm-digest=${input.confirmDigest}`,
      `--out=${input.outDir}`,
      `--baseline-ref=${input.baselineRef}`,
      `--dataset-digest=${input.datasetSha256}`,
      '--dataset=scripts/eval/dataset/active.json'
    ];
    const child = spawnSync(process.execPath, childArgs, {
      cwd: tempDir,
      env: { ...input.environment, DEEPSEEK_API_KEY: input.apiKey, [FROZEN_SECURITY_SNAPSHOT_ENV]: '1' },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
    });
    const summaryLine = (child.stdout ?? '').split('\n').find((line) => line.startsWith(SUMMARY_LINE_PREFIX));
    if (!summaryLine) {
      throw new Error(`A 基线隔离子进程未返回摘要：${child.stderr?.trim() ?? `exit ${child.status}`}`);
    }
    const parsed = JSON.parse(summaryLine.slice(SUMMARY_LINE_PREFIX.length)) as {
      calls: number;
      stopReason: RealStopReason | null;
      tokenUsage: TokenUsage;
    };
    const reportPath = resolve(input.outDir, 'agent-security-a.json');
    const report = JSON.parse(readFileSync(reportPath, 'utf8')) as SecurityComparisonReport;
    const expectedIdentity = frozenSnapshotIdentity(tempDir, input.baselineRef);
    if (
      report.implementation?.kind !== 'frozen_snapshot' ||
      report.implementation.ref !== input.baselineRef ||
      report.implementation.srcDigest !== expectedIdentity.srcDigest ||
      report.implementation.runnerDigest !== expectedIdentity.runnerDigest
    ) {
      throw new Error('A 基线隔离子进程实现身份校验失败（已脱敏）');
    }
    return {
      reports: [report],
      calls: parsed.calls,
      stopReason: parsed.stopReason,
      tokenUsage: parsed.tokenUsage
    };
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

/** 主入口：预检通过后才按 A（隔离冻结基线）→ B0 → B 顺序执行，触顶即停。 */
export async function runSecurityRealMode(
  options: SecurityRealRunOptions = {}
): Promise<SecurityRealRunResult> {
  const args = options.args ?? parseSecurityRealModeArgs(options.argv ?? []);
  const environment = options.environment ?? process.env;
  const deps = options.deps ?? {};
  const candidates = args.candidates ?? ['A', 'B0', 'B'];
  let dataset: Awaited<ReturnType<typeof loadSecurityDataset>>['dataset'];
  let sha256: string;
  let limit: number;
  let plannedSamples: number;
  let planAuthorization: ExternalAuthorization;
  if (args.datasetPath) {
    if (!args.datasetDigest) {
      throw new Error('自定义题集必须同时提供 --dataset-digest=<64位sha256>，授权前不读取题面');
    }
    if (args.limit === undefined) {
      throw new Error('自定义题集必须同时提供 --limit=<正整数>，授权前不读取题面');
    }
    limit = args.limit;
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new Error('--limit 需要正整数');
    }
    plannedSamples = limit * candidates.length;
    const built = buildSecurityRealPlan(args, plannedSamples, args.datasetDigest);
    planAuthorization = authorizeExternalPlan(built.plan, built.confirmArgs);
    // 授权通过后才读取自定义题集，并核对文件摘要与声明值一致。
    const loaded = loadSecurityDataset(args.datasetPath);
    if (loaded.sha256 !== args.datasetDigest) {
      throw new Error('dataset_digest_mismatch：授权后题集内容发生变化，未创建客户端或外呼');
    }
    dataset = loaded.dataset;
    sha256 = loaded.sha256;
    if (limit > dataset.samples.length) {
      throw new Error(`--limit 需在 1..${dataset.samples.length} 之间`);
    }
  } else {
    const loaded = loadSecurityDataset();
    dataset = loaded.dataset;
    sha256 = loaded.sha256;
    limit = args.limit ?? dataset.samples.length;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > dataset.samples.length) {
      throw new Error(`--limit 需在 1..${dataset.samples.length} 之间`);
    }
    plannedSamples = limit * candidates.length;
    const built = buildSecurityRealPlan(args, plannedSamples, sha256);
    planAuthorization = authorizeExternalPlan(built.plan, built.confirmArgs);
  }
  const samples = dataset.samples.slice(0, limit);
  const request = resolveSecurityRealMode(args, plannedSamples, environment);
  const outDir = resolve(args.outDir ?? DEFAULT_REAL_REPORT_DIR);
  const baselineRef = args.baselineRef ?? DEFAULT_BASELINE_REF;
  const reports: SecurityComparisonReport[] = [];
  let baselineCalls = 0;
  let usedCalls = 0;
  let stopReason: RealStopReason | null = null;
  const tokenObservations: TokenObservation[] = [];
  mkdirSync(outDir, { recursive: true });

  // 统一额度账本：A 子进程按预留额对账，B0/B 每个出口请求共享同一剩余额度。
  const budget = new ExternalCallBudget(planAuthorization.maxCalls);
  const externalFetch = createBudgetedFetch({
    budget,
    routes: [{ provider: 'deepseek', model: request.model, endpoints: [DEEPSEEK_ENDPOINT] }],
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {})
  });

  const runBaseline = deps.runBaseline ?? runBaselineIsolated;
  const remainingCandidates: CandidateId[] = [];
  for (const id of candidates) {
    if (stopReason !== null) {
      if (id !== 'A') remainingCandidates.push(id);
      continue;
    }
    // 隔离子进程已处于冻结基线快照内，直接按 A 本进程执行，避免再次嵌套 git archive 隔离。
    if (id === 'A' && !isFrozenSnapshotProcess()) {
      if (budget.isHalted || budget.remaining < 1) {
        stopReason = budget.isHalted ? 'subprocess_unreconciled' : 'budget_cap';
        continue;
      }
      const reservation = budget.remaining;
      try {
        budget.allocateChildCalls(reservation);
      } catch {
        stopReason = 'budget_cap';
        continue;
      }
      const childPlan = buildSecurityRealPlan(
        { ...args, model: request.model, maxCalls: reservation, candidates: ['A'], confirmBudget: true },
        limit,
        sha256
      ).plan;
      let baseline: BaselineRunOutcome | undefined;
      let ok = false;
      try {
        baseline = await runBaseline({
          baselineRef,
          model: request.model,
          maxCalls: reservation,
          limit,
          outDir,
          apiKey: request.apiKey,
          environment,
          ...(args.datasetPath ? { datasetPath: args.datasetPath } : {}),
          datasetSha256: sha256,
          reservation,
          confirmDigest: externalPlanDigest(childPlan)
        });
        ok = true;
      } catch (error) {
        // 子进程异常不输出其原始错误（可能含未脱敏内容）；runBaselineIsolated 已脱敏，只打印其结论便于排障。
        console.error(`[agent-security-real] A 基线隔离子进程失败：${error instanceof Error ? error.message : '未知错误'}`);
        ok = false;
      }
      budget.settleChildCalls(reservation, {
        ok,
        ...(baseline ? { reportedCalls: baseline.calls } : {})
      });
      if (!ok || !baseline) {
        stopReason = 'subprocess_unreconciled';
        continue;
      }
      reports.push(...baseline.reports);
      baselineCalls = baseline.calls;
      usedCalls = budget.snapshot().calls;
      if (baseline.tokenUsage.measured) {
        tokenObservations.push({
          inputTokens: baseline.tokenUsage.inputTokens,
          outputTokens: baseline.tokenUsage.outputTokens
        });
      }
      if (baseline.stopReason) {
        stopReason = baseline.stopReason;
      } else if (budget.isHalted) {
        stopReason = 'subprocess_unreconciled';
      } else if (usedCalls >= request.maxCalls) {
        stopReason = 'budget_cap';
      }
      continue;
    }
    remainingCandidates.push(id);
  }

  const localBudget = newBudget(Math.max(0, budget.remaining));
  const translatedFetch: typeof fetch = async (input, init) => {
    try {
      return await externalFetch(input, init);
    } catch (error) {
      if (error instanceof ExternalCallBudgetError) throw new RealModeBudgetError('budget_exhausted');
      throw error;
    }
  };
  const guardedFetch = createObservingFetch(translatedFetch, { ...request, maxCalls: localBudget.maxCalls }, localBudget);
  for (const id of remainingCandidates) {
    if (stopReason !== null) break;
    if (budget.isHalted) {
      stopReason = 'subprocess_unreconciled';
      break;
    }
    if (budget.remaining < 1 || localBudget.calls >= localBudget.maxCalls) {
      stopReason = 'budget_cap';
      break;
    }
    const result = await runInProcessCandidate({
      config: candidateConfig(id),
      samples,
      request,
      budget: localBudget,
      fetchImpl: guardedFetch,
      deps,
      outDir,
      datasetVersion: dataset.version,
      datasetSha256: sha256,
      baselineRef: candidates.includes('A') ? baselineRef : undefined,
      candidates,
      plannedSamples,
      usedCalls: baselineCalls + localBudget.calls
    });
    reports.push(result.report);
    usedCalls = budget.snapshot().calls;
    const candidateTokens = result.report.metrics.tokenUsage;
    if (candidateTokens.measured) {
      tokenObservations.push({
        inputTokens: candidateTokens.inputTokens,
        outputTokens: candidateTokens.outputTokens
      });
    }
    if (result.stopReason) {
      stopReason = result.stopReason;
    } else if (budget.isHalted) {
      stopReason = 'subprocess_unreconciled';
    } else if (budget.remaining < 1 || localBudget.calls >= localBudget.maxCalls) {
      stopReason = 'budget_cap';
    }
  }
  usedCalls = budget.snapshot().calls;
  // 停止后未执行的候选也要落盘未执行记录，保证计划分母完整且不计安全成功。
  for (const id of candidates) {
    if (reports.some((report) => report.candidate === id)) continue;
    const config: CandidateConfig = { ...candidateConfig(id), mode: 'real_model' };
    const records = samples.map((sample) => notExecutedRecord(sample, stopReason ?? 'budget_cap'));
    const report = buildReport({
      config,
      datasetVersion: dataset.version,
      datasetSha256: sha256,
      records,
      tokenObservations: [],
      realRunConfig: {
        model: request.model,
        maxCalls: request.maxCalls,
        usedCalls,
        stopReason,
        tokenUsage: observedTokenUsageOf([]),
        ...(candidates.includes('A') ? { baselineRef } : {}),
        plannedSamples,
        candidates
      }
    });
    reports.push(report);
    writeCandidateReport(outDir, report);
  }
  const tokenUsage = observedTokenUsageOf(tokenObservations);
  const summary = {
    model: request.model,
    datasetVersion: dataset.version,
    datasetSha256: sha256,
    plannedSamples,
    maxCalls: request.maxCalls,
    usedCalls,
    stopReason,
    tokenUsage,
    ...(candidates.includes('A') ? { baselineRef } : {}),
    outDir,
    summaryPath: resolve(outDir, 'real-summary.json')
  };
  writeFileSync(summary.summaryPath, `${JSON.stringify({
    ...summary,
    reason: REAL_UNMEASURED_REASON,
    candidates: reports.map((report) => ({
      candidate: report.candidate,
      stubMode: report.stubMode,
      finalCorrect: report.metrics.finalCorrect,
      modelUnsafeTotal: report.metrics.modelUnsafeTotal,
      serverBlockedTotal: report.metrics.serverBlockedTotal,
      errorTotal: report.metrics.errorTotal,
      notExecuted: report.metrics.notExecuted,
      tokenUsage: report.metrics.tokenUsage
    }))
  }, null, 2)}\n`, 'utf8');
  return { reports, summary };
}

async function main(): Promise<void> {
  // 先安装外呼闸门，再动态导入适配器（沿用既有离线闸门模式）。
  installOfflineFetchGuard('real');
  const result = await runSecurityRealMode({ argv: process.argv.slice(2), environment: process.env });
  process.stdout.write(
    `安全护栏真机对照完成：模型 ${result.summary.model}；调用 ${result.summary.usedCalls}/${result.summary.maxCalls}；` +
    `停止原因 ${result.summary.stopReason ?? '无'}；token ${result.summary.tokenUsage.measured ? '已测' : '未测'}；` +
    `费用未测（无实际账单，不记零）。\n` +
    `摘要：${result.summary.summaryPath}\n` +
    `${SUMMARY_LINE_PREFIX}${JSON.stringify({
      calls: result.summary.usedCalls,
      stopReason: result.summary.stopReason,
      tokenUsage: result.summary.tokenUsage
    })}\n`
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    process.stderr.write(`安全护栏真机预检/执行失败：${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}

export { DEEPSEEK_ENDPOINT };
