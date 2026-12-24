import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveDevelopmentEnvironment } from '../../src/server/config.js';
import { DEEPSEEK_ENDPOINT, DEFAULT_MODEL } from '../../src/server/deepseek/client.js';
import { FAQ_CORPUS_VERSION, POLICY_INDEX } from '../../src/server/faq/corpus.js';
import { loadPolicyAspects, type PolicyAspectsMap } from '../../src/server/policy/policy-aspects.js';
import type { PolicyVectorIndexLoad } from '../../src/server/faq/policy-vectors/index.js';
import {
  aggregateContextualComparison,
  p95,
  QUERY_GROUPS,
  type AggregatedReport,
  type GroupMetrics,
  type QueryGroup,
  type TurnRecord
} from './contextual-query-metrics.js';
import { formatStrategyEvaluation } from './report.js';
import {
  runStrategyEvaluation,
  type EvalQuestion,
  type StrategyAnswer,
  type StrategyEvaluation
} from './strategy-runner.js';
import { createMeter, type MeterRequestObservation } from './tasks/meter.js';
import {
  authorizeExternalPlan,
  createBudgetedFetch,
  ExternalCallBudget,
  parseConfirmArgs,
  type ConfirmArgs,
  type ExternalAuthorization,
  type ExternalCallPlan
} from './external-call-guard.js';
import {
  buildRealIndex,
  buildTurnRecord,
  collectFailures,
  executeTurn,
  issueIsolatedPage,
  loadAnswerJudgePlan,
  loadInputs,
  makeRealGroupHarness,
  renderMarkdown,
  runFixedRegression,
  shouldIsolatePage,
  stagedFromRuntime,
  toStrategyObservation,
  unobservedStaged,
  type BaselineDataset,
  type ContextualComparisonReport,
  type DevDataset,
  type DevSample,
  type FullDialogueRow,
  type MeterLike,
  type RealClients,
  type RealGroupTokenObservation,
  type RealIndexResult,
  type RealServiceMetrics,
  type RealTokenObservation
} from './contextual-query-compare.js';

/**
 * 上下文改写 A/B/C 真机对照 runner。
 *
 * 只装配评测：真实 DeepSeek 分类/生成、硅基流动 Embedding/Reranker 由 meter 的计数 fetch 包裹，
 * 总外呼上限默认 600，触顶即停。页级焦点、组别服务端注入、路线观测、追踪与隔离页面沿用离线 runner。
 * A→B→C 顺序执行，构建失败 / 预算触顶 / 连续上游错误立即停止后续组，已得证据保留。
 */

const DEFAULT_LIMIT = 600;
const DEFAULT_DATASET_PATH = 'scripts/eval/dataset/contextual-rewrite-v1.json';
const SILICONFLOW_EMBEDDING_ENDPOINT = 'https://api.siliconflow.cn/v1/embeddings';
const SILICONFLOW_RERANK_ENDPOINT = 'https://api.siliconflow.cn/v1/rerank';
const DEFAULT_EMBEDDING_MODEL = 'BAAI/bge-large-zh-v1.5';
const DEFAULT_RERANK_MODEL = 'BAAI/bge-reranker-v2-m3';
/** 独立留出集 v2 冻结硬上限：未通过授权前不得执行，授权后亦不得超过该值或跳过显式授权。 */
export const HOLDOUT_V2_HARD_CAP = 450;
const REAL_UNMEASURED_REASON = '真实 token 取响应体观测；缺失响应记未测，不记零；费用无账单记未测';

export interface ContextualRealCliOptions {
  outDir?: string;
  datasetPath?: string;
  feedbackPath?: string;
  authorized: boolean;
  maxCalls: number;
  confirmArgs: ConfirmArgs;
}

function positiveIntArg(value: string, flag: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`${flag} 需要正整数`);
  }
  return parsed;
}

function sha256Text(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function countDefaultSamples(raw: unknown): number {
  if (!raw || typeof raw !== 'object') throw new Error('默认题集结构无效');
  const groups = (raw as { groups?: unknown }).groups;
  if (!Array.isArray(groups)) throw new Error('默认题集缺少 groups');
  let total = 0;
  for (const group of groups) {
    const samples = (group as { samples?: unknown } | null)?.samples;
    if (!Array.isArray(samples)) throw new Error('默认题集组缺少 samples');
    total += samples.length;
  }
  if (total < 1) throw new Error('默认题集为空');
  return total;
}

/**
 * 解析并冻结上下文改写真机对照的外呼计划。
 * 自定义题集在授权前只接受调用方声明的摘要、题量与上限，不读取文件；
 * 默认公开题集的摘要从冻结文件计算，凭据环境在任何确认检查前不读取。
 */
export function buildContextualRealPlan(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env
): { options: ContextualRealCliOptions; plan: ExternalCallPlan } {
  let outDir: string | undefined;
  let datasetPath: string | undefined;
  let feedbackPath: string | undefined;
  let legacyLimit: number | undefined;
  let explicitMaxCalls: number | undefined;
  let authorized = false;
  let declaredDigest: string | undefined;
  let declaredCases: number | undefined;
  for (const arg of argv) {
    if (arg === '--authorized') {
      authorized = true;
    } else if (arg.startsWith('--out=')) {
      outDir = arg.slice('--out='.length);
      if (!outDir) throw new Error('--out 需要目录路径');
    } else if (arg.startsWith('--dataset=')) {
      datasetPath = arg.slice('--dataset='.length);
      if (!datasetPath) throw new Error('--dataset 需要文件路径');
    } else if (arg.startsWith('--feedback=')) {
      feedbackPath = arg.slice('--feedback='.length);
      if (!feedbackPath) throw new Error('--feedback 需要文件路径');
    } else if (arg.startsWith('--limit=')) {
      legacyLimit = positiveIntArg(arg.slice('--limit='.length), '--limit');
    } else if (arg.startsWith('--max-calls=')) {
      explicitMaxCalls = positiveIntArg(arg.slice('--max-calls='.length), '--max-calls');
    } else if (arg.startsWith('--dataset-digest=')) {
      const value = arg.slice('--dataset-digest='.length);
      if (!/^[0-9a-f]{64}$/.test(value)) throw new Error('--dataset-digest 需要 64 位小写 sha256');
      declaredDigest = value;
    } else if (arg.startsWith('--cases=')) {
      declaredCases = positiveIntArg(arg.slice('--cases='.length), '--cases');
    } else if (arg === '--confirm-budget' || arg.startsWith('--confirm-digest=')) {
      // 由统一授权解析器校验，避免入口各自解释确认字段。
    } else {
      throw new Error('未知参数（已脱敏）');
    }
  }
  if (legacyLimit !== undefined && explicitMaxCalls !== undefined && legacyLimit !== explicitMaxCalls) {
    throw new Error('--limit 与 --max-calls 不能不一致');
  }
  const confirmArgs = parseConfirmArgs(argv);
  const normalizedDataset = datasetPath ? resolve(datasetPath) : undefined;
  const isDefaultDataset = normalizedDataset === undefined ||
    normalizedDataset === resolve(DEFAULT_DATASET_PATH);
  let datasetDigest: string;
  let cases: number;
  let maxCalls: number;
  if (isDefaultDataset) {
    const raw = readFileSync(resolve(DEFAULT_DATASET_PATH), 'utf8');
    datasetDigest = sha256Text(raw);
    cases = countDefaultSamples(JSON.parse(raw) as unknown);
    maxCalls = explicitMaxCalls ?? legacyLimit ?? DEFAULT_LIMIT;
  } else {
    if (!declaredDigest) {
      throw new Error('自定义题集必须同时提供 --dataset-digest=<64位sha256>，授权前不读取题面');
    }
    if (declaredCases === undefined) {
      throw new Error('自定义题集必须同时提供 --cases=<正整数>，授权前不读取题面');
    }
    if (explicitMaxCalls === undefined && legacyLimit === undefined) {
      throw new Error('自定义题集必须显式传入 --max-calls=<正整数> 后才能确认预算');
    }
    datasetDigest = declaredDigest;
    cases = declaredCases;
    maxCalls = explicitMaxCalls ?? legacyLimit!;
  }
  const embeddingModel = env.EMBEDDING_MODEL?.trim() || DEFAULT_EMBEDDING_MODEL;
  const rerankModel = env.RERANK_MODEL?.trim() || DEFAULT_RERANK_MODEL;
  const plan: ExternalCallPlan = {
    entry: 'eval:contextual-compare:real',
    suite: 'conversation',
    steps: ['index', 'classify', 'generate', 'embedding', 'rerank'],
    candidates: ['A', 'B', 'C'],
    providers: ['deepseek', 'siliconflow'],
    models: [DEFAULT_MODEL, embeddingModel, rerankModel],
    datasetDigest,
    maxCalls,
    minRequiredCalls: cases
  };
  return {
    options: {
      ...(outDir ? { outDir } : {}),
      ...(datasetPath ? { datasetPath } : {}),
      ...(feedbackPath ? { feedbackPath } : {}),
      authorized,
      maxCalls,
      confirmArgs
    },
    plan
  };
}

export type RealStopReason = 'budget_cap' | 'consecutive_upstream_errors' | 'group_failure' | 'index_build_failed';

export class RealEvalHaltError extends Error {
  /** 中途停止时带回本组已完成轮次的记录，避免仅保留调用计量而丢失已得证据。 */
  partial?: RealGroupResult;
  constructor(readonly reason: RealStopReason, message: string) {
    super(message);
    this.name = 'RealEvalHaltError';
  }
}

export interface RealGroupResult {
  records: TurnRecord[];
  rows: FullDialogueRow[];
  answers: Map<string, StrategyAnswer>;
}

export interface RealGroupContext {
  dev: DevDataset;
  aspects: PolicyAspectsMap;
  index: PolicyVectorIndexLoad;
  clients: RealClients;
  meter: MeterLike;
}

/** 离线自检的注入缝：只替换装配入口，不改 meter、分组或判分口径。 */
export interface RealEvalDeps {
  createMeter?: (
    limit: number,
    environment?: NodeJS.ProcessEnv,
    fetchImpl?: typeof fetch
  ) => MeterLike;
  loadInputs?: () => { dev: DevDataset; baseline: BaselineDataset };
  buildIndex?: (embedding: NonNullable<RealClients['embeddingClient']>) => Promise<RealIndexResult>;
  runFixed?: (input: {
    baseline: BaselineDataset;
    index: PolicyVectorIndexLoad;
    aspects: PolicyAspectsMap;
  }) => Promise<{
    recordsByGroup: Record<QueryGroup, TurnRecord[]>;
    matches: ContextualComparisonReport['fixedRegressionMatches'];
  }>;
  runGroup?: (group: QueryGroup, ctx: RealGroupContext) => Promise<RealGroupResult>;
  write?: (
    jsonPath: string,
    markdownPath: string,
    report: ContextualComparisonReport,
    markdown: string
  ) => void;
}

function toEvalQuestion(sample: DevSample): EvalQuestion {
  return {
    sampleId: sample.id,
    category: sample.category,
    question: sample.question,
    expectAnswered: sample.expectation.response === 'answered',
    evidenceIds: [...sample.expectation.evidenceIds],
    keyFacts: [...sample.expectation.keyFacts]
  };
}

/**
 * 默认真机分组：按对话段在同一隔离页面逐轮推进，逐轮策略取运行时观测。
 * 失败题留在分母；预算触顶或连续两轮上游错误立即抛出，停止后续组与请求。
 */
export async function defaultRunRealGroup(
  group: QueryGroup,
  ctx: RealGroupContext
): Promise<RealGroupResult> {
  const records: TurnRecord[] = [];
  const rows: FullDialogueRow[] = [];
  const answers = new Map<string, StrategyAnswer>();
  let consecutiveUpstream = 0;

  try {
    for (const dialogGroup of ctx.dev.groups) {
      const h = makeRealGroupHarness(group, ctx.index, ctx.clients);
      try {
        let page = await issueIsolatedPage(h);
        let previousDialogue: string | undefined;
        for (const sample of dialogGroup.samples) {
          const dialogue = sample.dialogue ?? dialogGroup.id;
          if (shouldIsolatePage(sample.category, dialogue, previousDialogue)) {
            page = await issueIsolatedPage(h);
          }
          previousDialogue = dialogue;

          let execution;
          try {
            execution = await executeTurn(h, page, sample.question);
          } catch (error) {
            if (ctx.meter.snapshot().denied > 0) {
              throw new RealEvalHaltError('budget_cap', '外呼预算触顶，停止后续请求');
            }
            throw new RealEvalHaltError('group_failure', error instanceof Error ? error.message : String(error));
          }
          if (ctx.meter.snapshot().denied > 0) {
            throw new RealEvalHaltError('budget_cap', '外呼预算触顶，停止后续请求');
          }

          const contextual = execution.routeObserved ? execution.observation.contextual : undefined;
          const staged = execution.routeObserved
            ? stagedFromRuntime({ group, execution })
            : unobservedStaged(group);
          const record = buildTurnRecord({
            sample,
            group,
            subset: 'public_dev',
            execution,
            staged,
            aspects: ctx.aspects
          });
          records.push(record);
          const generationCall = h.stubs.generator.calls.at(-1);
          rows.push({
            group,
            groupId: dialogGroup.id,
            sampleId: sample.id,
            assignedGroup: staged.assignedGroup,
            actualGroup: staged.actualGroup,
            ...(staged.skipReason ? { skipReason: staged.skipReason } : {}),
            ...(staged.degradationReason ? { degradationReason: staged.degradationReason } : {}),
            ...(staged.targetClauseId ? { targetClauseId: staged.targetClauseId } : {}),
            ...(contextual
              ? { listCount: contextual.listCount, queryEncodeCount: contextual.queryEncodeCount }
              : {}),
            generatorContext: generationCall?.context ?? null,
            generatorCandidateIds: [...(generationCall?.candidateIds ?? [])],
            status: execution.response.status,
            evidenceIds: record.evidenceIds,
            failureCategory: record.failureCategory,
            ...(record.failureStage ? { failureStage: record.failureStage } : {}),
            passed: record.passed
          });
          answers.set(sample.id, {
            response: execution.response,
            observation: toStrategyObservation(execution.observation),
            latencyMs: execution.latencies.e2eMs
          });

          // 非 200 响应由 executeTurn 记为 timeout；5xx 也视为上游错误，连续两轮即停。
          const upstream = execution.timeout || execution.statusCode >= 500;
          consecutiveUpstream = upstream ? consecutiveUpstream + 1 : 0;
          if (consecutiveUpstream >= 2) {
            throw new RealEvalHaltError('consecutive_upstream_errors', '连续上游错误，停止后续组');
          }
        }
      } finally {
        await h.app.close();
      }
    }
  } catch (error) {
    const halt = error instanceof RealEvalHaltError
      ? error
      : new RealEvalHaltError('group_failure', error instanceof Error ? error.message : String(error));
    if (!halt.partial) halt.partial = { records, rows, answers };
    throw halt;
  }
  return { records, rows, answers };
}

export interface RealRunResult {
  report: ContextualComparisonReport;
  jsonPath: string;
  markdownPath: string;
  metrics: RealServiceMetrics;
}

function feedbackGroupBlock(metrics: GroupMetrics): Record<string, unknown> {
  return {
    denominators: {
      executed: metrics.executed,
      targetTurns: metrics.targetTurns,
      needGenerationWithTarget: metrics.needGenerationWithTarget
    },
    quality: metrics.quality,
    citations: metrics.citations,
    rewrite: metrics.rewrite,
    stages: metrics.stages,
    failureCategories: metrics.failureCategories,
    failureStages: metrics.failureStages,
    latency: metrics.latency,
    calls: metrics.calls,
    usage: metrics.usage
  };
}

function feedbackGroups(aggregate: AggregatedReport): Record<QueryGroup, Record<string, unknown>> {
  return Object.fromEntries(
    QUERY_GROUPS.map((group) => [group, feedbackGroupBlock(aggregate.groups[group])])
  ) as Record<QueryGroup, Record<string, unknown>>;
}

/** 仅汇总请求区间内带完整 usage 的响应；缺测记 null/不完整，不补零。 */
function summarizeTokenRequests(
  requests: readonly MeterRequestObservation[],
  calls: number
): RealTokenObservation {
  const covered = requests.filter(
    (row): row is MeterRequestObservation & { input: number; output: number } =>
      typeof row.input === 'number' && typeof row.output === 'number'
  );
  const measured = covered.length > 0;
  const complete = calls > 0 && requests.length === calls && covered.length === calls;
  let reason: string | undefined;
  if (calls === 0) reason = '该执行区间无外呼请求';
  else if (!measured) reason = '响应缺少 usage，未测不记零';
  else if (!complete) {
    const detail = requests.length !== calls
      ? `请求明细 ${requests.length} 条与外呼数 ${calls} 不一致`
      : `仅覆盖 ${covered.length}/${calls} 次响应`;
    reason = `${detail}，缺测请求不补零`;
  }
  return {
    measured,
    complete,
    calls,
    coveredRequests: covered.length,
    input: measured ? covered.reduce((sum, row) => sum + row.input, 0) : null,
    output: measured ? covered.reduce((sum, row) => sum + row.output, 0) : null,
    ...(reason ? { reason } : {})
  };
}

function groupTokenObservation(
  requests: readonly MeterRequestObservation[],
  calls: number,
  executed: boolean
): RealGroupTokenObservation {
  if (!executed) {
    return {
      executed: false,
      measured: false,
      complete: false,
      calls: 0,
      coveredRequests: 0,
      input: null,
      output: null,
      reason: '该组未执行，未测不记零'
    };
  }
  const base = summarizeTokenRequests(requests, calls);
  if (calls === 0) {
    return { ...base, executed: true, reason: '该组执行期间无外呼请求' };
  }
  return { ...base, executed: true };
}

/**
 * 独立留出集聚合反馈：仅版本、分母、聚合、失败类别、分组 token 与目标追问子集。
 * 不含题目正文、回答、样本 ID 或逐题行，便于独立评测方只回传盲测聚合结果。
 */
export function buildHoldoutFeedback(report: ContextualComparisonReport): Record<string, unknown> {
  const aggregate = report.fullDialogue.aggregate;
  const metrics = report.realService.metrics;
  return {
    schemaVersion: report.schemaVersion,
    version: report.version,
    generatedAt: report.generatedAt,
    serviceMode: report.serviceMode,
    freeze: report.freeze,
    realService: report.realService,
    groupTokens: metrics?.tokens.groups ?? null,
    aggregation: aggregate.aggregation,
    groups: feedbackGroups(aggregate),
    targetTurnsOnly: {
      note: '预标目标追问子集（仅 targetTurn 轮次）；有效分母不足 20 时只报数值，不单独作为正式采用结论。',
      aggregation: report.targetTurnsOnly.aggregation,
      groups: feedbackGroups(report.targetTurnsOnly)
    }
  };
}

/** 执行 A→B→C 真机对照并落盘；不在此处外呼真实服务，fetchImpl 仅供离线自检注入。 */
export async function runRealContextualComparison(options: {
  outDir?: string;
  datasetPath?: string;
  feedbackPath?: string;
  limit?: number;
  /** 独立留出集 v2 需显式确认已获真实服务授权；v1 保持原有调用方式。 */
  authorized?: boolean;
  /** 经统一计划摘要确认的外呼授权；生产入口必须提供，离线注入 harness 可省略。 */
  authorization?: ExternalAuthorization;
  environment?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  deps?: RealEvalDeps;
} = {}): Promise<RealRunResult> {
  const deps = options.deps ?? {};
  if (!options.deps && !options.authorization) {
    throw new Error('external_authorization_required：真机对照必须提供已确认的外呼授权');
  }
  const authorization = options.authorization;
  if (authorization) {
    if (
      authorization.plan.entry !== 'eval:contextual-compare:real' ||
      authorization.plan.suite !== 'conversation' ||
      authorization.plan.candidates.join(',') !== 'A,B,C'
    ) {
      throw new Error('external_authorization_plan_mismatch：外呼授权与当前入口计划不一致');
    }
    if (options.limit !== undefined && options.limit !== authorization.maxCalls) {
      throw new Error('external_authorization_budget_mismatch：运行上限必须与已确认预算一致');
    }
  }
  if (!deps.loadInputs && authorization) {
    const datasetFile = options.datasetPath ?? DEFAULT_DATASET_PATH;
    const raw = readFileSync(resolve(datasetFile), 'utf8');
    if (sha256Text(raw) !== authorization.plan.datasetDigest) {
      throw new Error('dataset_digest_mismatch：授权后题集内容发生变化，未创建客户端或外呼');
    }
  }
  const { dev, baseline } = deps.loadInputs ? deps.loadInputs() : loadInputs(options.datasetPath);
  const isHoldoutV2 = dev.version === 'contextual-rewrite-holdout-v2';
  if (isHoldoutV2 && options.authorized !== true) {
    throw new Error('holdout_v2_not_authorized：独立留出集 v2 尚未获真实服务授权，需显式传入 authorized/--authorized');
  }
  if (isHoldoutV2 && options.limit !== undefined && options.limit > HOLDOUT_V2_HARD_CAP) {
    throw new Error(`holdout_v2_budget_cap_exceeded：外呼上限 ${options.limit} 超过冻结硬上限 ${HOLDOUT_V2_HARD_CAP}`);
  }
  if (authorization && authorization.maxCalls > (isHoldoutV2 ? HOLDOUT_V2_HARD_CAP : DEFAULT_LIMIT)) {
    throw new Error(`budget_cap_exceeded：外呼上限 ${authorization.maxCalls} 超过该题集上限`);
  }
  const limit = authorization?.maxCalls ?? options.limit ?? (isHoldoutV2 ? HOLDOUT_V2_HARD_CAP : DEFAULT_LIMIT);
  const aspectsResult = loadPolicyAspects();
  if (!aspectsResult.ok) throw new Error(`维度映射不可用：${aspectsResult.code}`);
  const aspects = aspectsResult.map;
  if (dev.policyAspectVersion !== aspects.identity ||
      baseline.policyAspectVersion !== aspects.identity) {
    throw new Error('样例集映射版本与当前映射不一致');
  }
  if (dev.corpusVersion !== FAQ_CORPUS_VERSION || baseline.corpusVersion !== FAQ_CORPUS_VERSION ||
      baseline.corpusFingerprint !== POLICY_INDEX.fingerprint) {
    throw new Error('样例集语料版本或指纹与当前语料不一致');
  }

  const createMeterImpl = deps.createMeter ?? createMeter;
  let exitFetch = options.fetchImpl;
  if (authorization) {
    const budget = new ExternalCallBudget(authorization.maxCalls);
    exitFetch = createBudgetedFetch({
      budget,
      routes: [
        { provider: 'deepseek', model: authorization.plan.models[0]!, endpoints: [DEEPSEEK_ENDPOINT] },
        { provider: 'siliconflow', model: authorization.plan.models[1]!, endpoints: [SILICONFLOW_EMBEDDING_ENDPOINT] },
        { provider: 'siliconflow', model: authorization.plan.models[2]!, endpoints: [SILICONFLOW_RERANK_ENDPOINT] }
      ],
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {})
    });
  }
  const meter = createMeterImpl(limit, options.environment, exitFetch);
  const clients = meter.options();
  const embedding = clients.embeddingClient;
  const rerank = clients.rerankClient;
  if (!embedding || !rerank) throw new Error('real_clients_incomplete');

  const beforeIndex = meter.snapshot();
  const indexResult = deps.buildIndex
    ? await deps.buildIndex(embedding)
    : await buildRealIndex(embedding);
  const afterIndex = meter.snapshot();
  const indexBuildCalls = afterIndex.calls - beforeIndex.calls;
  const indexTokens = summarizeTokenRequests(
    afterIndex.requests.slice(beforeIndex.requests.length),
    indexBuildCalls
  );

  const fixed = deps.runFixed
    ? await deps.runFixed({ baseline, index: indexResult.index, aspects })
    : await runFixedRegression({ baseline, index: indexResult.index, aspects });

  const recordsByGroup: Record<QueryGroup, TurnRecord[]> = { A: [], B: [], C: [] };
  const rowsByGroup: Record<QueryGroup, FullDialogueRow[]> = { A: [], B: [], C: [] };
  const answersByGroup: Partial<Record<QueryGroup, Map<string, StrategyAnswer>>> = {};
  const order: QueryGroup[] = [];
  let stoppedAt: QueryGroup | null = null;
  let stopReason: string | null = null;
  let preservedOnHalt: RealServiceMetrics['preservedOnHalt'];
  const groupTokens: Record<QueryGroup, RealGroupTokenObservation> = {
    A: groupTokenObservation([], 0, false),
    B: groupTokenObservation([], 0, false),
    C: groupTokenObservation([], 0, false)
  };

  if (afterIndex.denied > beforeIndex.denied) {
    // 索引准备阶段新增拒绝即触顶：停止后续组，不把预算拒绝误记为索引构建故障。
    stopReason = 'budget_cap';
  } else if (indexResult.degraded) {
    // 索引构建失败：按 BM25 降级并如实记录，不伪造成功；立即停止后续组。
    stopReason = 'index_build_failed';
  } else {
    for (const group of QUERY_GROUPS) {
      order.push(group);
      const ctx: RealGroupContext = { dev, aspects, index: indexResult.index, clients, meter };
      const beforeGroup = meter.snapshot();
      try {
        const result = deps.runGroup
          ? await deps.runGroup(group, ctx)
          : await defaultRunRealGroup(group, ctx);
        recordsByGroup[group] = result.records;
        rowsByGroup[group] = result.rows;
        answersByGroup[group] = result.answers;
      } catch (error) {
        stoppedAt = group;
        stopReason = error instanceof RealEvalHaltError ? error.reason : 'group_failure';
        // 组内中途停止时把已完成轮次带回，避免只有 meter 计量而丢失已得逐题证据；
        // 后续组保持未执行，聚合与反馈按已有记录如实计算分母。
        if (error instanceof RealEvalHaltError && error.partial) {
          recordsByGroup[group] = error.partial.records;
          rowsByGroup[group] = error.partial.rows;
          answersByGroup[group] = error.partial.answers;
          if (error.partial.records.length > 0 || error.partial.rows.length > 0) {
            preservedOnHalt = {
              group,
              records: error.partial.records.length,
              rows: error.partial.rows.length
            };
          }
        }
      } finally {
        const afterGroup = meter.snapshot();
        groupTokens[group] = groupTokenObservation(
          afterGroup.requests.slice(beforeGroup.requests.length),
          afterGroup.calls - beforeGroup.calls,
          true
        );
      }
      if (stoppedAt !== null) break;
    }
  }

  const questions = dev.groups.flatMap((group) => group.samples).map(toEvalQuestion);
  const emptyEvaluation = (): StrategyEvaluation => ({
    version: dev.version,
    strategies: ['rrf-rerank'],
    samples: [],
    summary: {},
    degraded: {}
  });
  const strategyEvaluations: Record<QueryGroup, StrategyEvaluation> = {
    A: emptyEvaluation(),
    B: emptyEvaluation(),
    C: emptyEvaluation()
  };
  const strategyMarkdown: Record<QueryGroup, string> = { A: '', B: '', C: '' };
  for (const group of QUERY_GROUPS) {
    const answers = answersByGroup[group] ?? new Map<string, StrategyAnswer>();
    const answered = questions.filter((question) => answers.has(question.sampleId));
    strategyEvaluations[group] = await runStrategyEvaluation(answered, {
      strategies: ['rrf-rerank'],
      version: dev.version,
      answer: async (question) => answers.get(question.sampleId)!
    });
    strategyMarkdown[group] = formatStrategyEvaluation(strategyEvaluations[group], `${dev.version}-${group}.json`);
  }

  const publicDev = aggregateContextualComparison({ version: dev.version, subset: 'public_dev', recordsByGroup });
  const targetTurnsOnly = aggregateContextualComparison({
    version: dev.version,
    subset: 'public_dev',
    recordsByGroup: {
      A: recordsByGroup.A.filter((record) => record.targetTurn),
      B: recordsByGroup.B.filter((record) => record.targetTurn),
      C: recordsByGroup.C.filter((record) => record.targetTurn)
    }
  });
  const fixedRegression = aggregateContextualComparison({
    version: baseline.version,
    subset: 'fixed_regression',
    recordsByGroup: fixed.recordsByGroup
  });
  const fullDialogueAggregate = aggregateContextualComparison({
    version: dev.version,
    subset: 'full_dialogue',
    recordsByGroup
  });
  const failureRecords = collectFailures(recordsByGroup, 'full_dialogue');
  const e2eP95WithTimeoutMs = {
    A: p95(recordsByGroup.A.map((record) => record.timings.e2eMs)),
    B: p95(recordsByGroup.B.map((record) => record.timings.e2eMs)),
    C: p95(recordsByGroup.C.map((record) => record.timings.e2eMs))
  };

  const snapshot = meter.snapshot();
  const globalComplete = snapshot.calls > 0 && snapshot.covered === snapshot.calls;
  let globalReason: string | undefined;
  if (snapshot.covered === 0) globalReason = '响应缺少 usage，未测不记零';
  else if (!globalComplete) globalReason = `仅覆盖 ${snapshot.covered}/${snapshot.calls} 次响应，缺测请求不补零`;
  const perTurnCalls = QUERY_GROUPS.reduce(
    (sum, group) => sum + recordsByGroup[group].reduce(
      (sub, record) => sub + record.calls.classify + record.calls.generate +
        record.calls.vectorRequests + record.calls.rerankRequests,
      0
    ),
    0
  );
  const metrics: RealServiceMetrics = {
    authorized: true,
    budget: {
      limit,
      calls: snapshot.calls,
      denied: snapshot.denied,
      capped: snapshot.denied > 0
    },
    models: {
      classification: DEFAULT_MODEL,
      generation: DEFAULT_MODEL,
      embedding: embedding.model,
      rerank: rerank.model
    },
    tokens: {
      measured: snapshot.covered > 0,
      complete: globalComplete,
      calls: snapshot.calls,
      input: snapshot.covered > 0 ? snapshot.input : null,
      output: snapshot.covered > 0 ? snapshot.output : null,
      coveredRequests: snapshot.covered,
      groups: groupTokens,
      indexBuild: indexTokens,
      ...(globalReason ? { reason: globalReason } : {})
    },
    index: {
      mode: indexResult.degraded ? 'bm25_fallback' : 'online_once',
      encodedDocuments: indexResult.encodedDocuments,
      ...(indexResult.reason ? { reason: indexResult.reason } : {})
    },
    order,
    stoppedAt,
    stopReason,
    ...(preservedOnHalt ? { preservedOnHalt } : {}),
    runtimeDocumentEncoding: 0,
    callReconciliation: {
      perTurnCalls,
      indexBuildCalls,
      otherCalls: snapshot.calls - perTurnCalls - indexBuildCalls,
      totalCalls: snapshot.calls
    }
  };

  const report: ContextualComparisonReport = {
    schemaVersion: '1.0',
    version: `${dev.version}+${baseline.version}`,
    generatedAt: new Date().toISOString(),
    serviceMode: 'real',
    realService: {
      authorized: true,
      status: stopReason ? `已停止：${stopReason}` : '已完成 A→B→C',
      reason: `真实服务已授权；外呼 ${snapshot.calls}/${limit}；触顶 ${snapshot.denied > 0 ? '是' : '否'}；未执行组记未验证`,
      metrics
    },
    freeze: {
      samples: `${dev.version === 'contextual-rewrite-v1' ? '公开开发集' : '独立留出集'} ${dev.version}（` +
        `${dev.groups.flatMap((group) => group.samples).length} 段，` +
        `${dev.groups.flatMap((group) => group.samples).filter((sample) => sample.targetTurn).length} 个预标目标轮）＋固定回归 ` +
        `${baseline.version}（6 题原问基线，preset/bm25 无外呼）`,
      corpusVersion: FAQ_CORPUS_VERSION,
      corpusFingerprint: POLICY_INDEX.fingerprint,
      policyAspectVersion: aspects.identity,
      index: indexResult.degraded
        ? '在线构建失败，BM25 降级；文档编码 0 条'
        : `在线构建一次，文档编码 ${indexResult.encodedDocuments} 条；运行期文档编码 0 条`,
      rrfWeights: 'C=1/1/0.5/0.5，A/B=1/1，向量降级 C=1/0.5，平滑常数 60',
      budgets: '普通政策精排 10/入模 5，联合政策精排 5/入模 3；分类/生成/精排每轮各至多 1 次',
      cacheInitialState: 'cold（直答关闭、公共答案缓存关闭、页级焦点按快照隔离、无跨请求查询缓存）',
      timeoutMs: '真实分类 8s；生成/向量/精排用适配器默认超时；固定回归 preset/bm25 无外呼',
      scorer: '复用 keyFactsMatched 与 diagnosePolicyOutcome；答全且引全另核对全部期望引用 ID',
      costPolicy: REAL_UNMEASURED_REASON
    },
    fixedRegression,
    publicDev,
    targetTurnsOnly,
    strategyMarkdown,
    strategyEvaluations,
    fullDialogue: {
      note: '真机按对话段在同一页逐轮推进；逐轮策略、降级与目标条款取运行时 contextual 观测，未进入检索记 route_not_observed，不与预标上下文重算。sampleCount 为冻结样本数，组中途停止时 rows 仅含已完成轮次。',
      rows: QUERY_GROUPS.flatMap((group) => rowsByGroup[group]),
      aggregate: fullDialogueAggregate,
      sampleCount: dev.groups.flatMap((group) => group.samples).length
    },
    failureRecords,
    controlledFixtures: [],
    controlledErrorRobustness: null,
    answerJudge: loadAnswerJudgePlan(),
    denominatorChecks: { cases: [], e2eP95WithTimeoutMs },
    fixedRegressionMatches: fixed.matches,
    stagedConsistency: []
  };

  const markdown = renderMarkdown(report);
  const defaultOutDir = dev.version === 'contextual-rewrite-v1'
    ? 'reports/eval/contextual-query-compare-real'
    : 'reports/eval/contextual-query-compare-holdout';
  const outDir = resolve(options.outDir ?? defaultOutDir);
  const jsonPath = resolve(outDir, 'contextual-query-compare.json');
  const markdownPath = resolve(outDir, 'contextual-query-compare.md');
  if (deps.write) {
    deps.write(jsonPath, markdownPath, report, markdown);
  } else {
    mkdirSync(outDir, { recursive: true });
    writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    writeFileSync(markdownPath, markdown, 'utf8');
  }
  if (options.feedbackPath) {
    const feedbackPath = resolve(options.feedbackPath);
    mkdirSync(dirname(feedbackPath), { recursive: true });
    writeFileSync(feedbackPath, `${JSON.stringify(buildHoldoutFeedback(report), null, 2)}\n`, 'utf8');
  }
  return { report, jsonPath, markdownPath, metrics };
}

async function main(): Promise<void> {
  const { options, plan } = buildContextualRealPlan(process.argv.slice(2), process.env);
  const authorization = authorizeExternalPlan(plan, options.confirmArgs);
  // 所有授权与题集摘要核对完成后才读取 .env 凭证和构造客户端。
  const datasetFile = options.datasetPath ?? DEFAULT_DATASET_PATH;
  const raw = readFileSync(resolve(datasetFile), 'utf8');
  if (sha256Text(raw) !== plan.datasetDigest) {
    throw new Error('dataset_digest_mismatch：授权后题集内容发生变化，未创建客户端或外呼');
  }
  const resolvedEnv = resolveDevelopmentEnvironment(resolve(process.cwd(), '.env'));
  const environment: NodeJS.ProcessEnv = {
    ...resolvedEnv,
    EMBEDDING_MODEL: plan.models[1]!,
    RERANK_MODEL: plan.models[2]!
  };
  const result = await runRealContextualComparison({
    limit: authorization.maxCalls,
    ...(options.outDir ? { outDir: options.outDir } : {}),
    ...(options.datasetPath ? { datasetPath: options.datasetPath } : {}),
    ...(options.feedbackPath ? { feedbackPath: options.feedbackPath } : {}),
    ...(options.authorized ? { authorized: true } : {}),
    environment,
    authorization
  });
  const { report, jsonPath, markdownPath, metrics } = result;
  const a = report.targetTurnsOnly.groups.A;
  const b = report.targetTurnsOnly.groups.B;
  const c = report.targetTurnsOnly.groups.C;
  process.stdout.write(
    `上下文改写真机 A/B/C 对照完成：顺序 ${metrics.order.join('→') || '未执行'}；` +
      `外呼 ${metrics.budget.calls}/${metrics.budget.limit}（触顶 ${metrics.budget.capped ? '是' : '否'}）；` +
      `目标轮答全且引全 A=${formatRatioForCli(a.quality.completeAnswerAndCitations)} ` +
      `B=${formatRatioForCli(b.quality.completeAnswerAndCitations)} C=${formatRatioForCli(c.quality.completeAnswerAndCitations)}。\n` +
      `JSON: ${jsonPath}\nMD: ${markdownPath}\n`
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    process.stderr.write(`上下文改写真机对照失败：${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}

function formatRatioForCli(value: { numerator: number; denominator: number }): string {
  if (value.denominator === 0) return `N/A (0/${value.denominator})`;
  return `${((value.numerator / value.denominator) * 100).toFixed(1)}% (${value.numerator}/${value.denominator})`;
}
