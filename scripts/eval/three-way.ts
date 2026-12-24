import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/server/app.js';
import { loadLocalEnv } from '../../src/server/config.js';
import type { RetrievalObservation } from '../../src/server/chat/retrieval-route.js';
import {
  createDeepSeekClient,
  DEEPSEEK_ENDPOINT,
  DEFAULT_MODEL,
  type DeepSeekGenerator
} from '../../src/server/deepseek/client.js';
import { createSiliconFlowEmbeddings, type EmbeddingClient } from '../../src/server/faq/vector.js';
import { createSiliconFlowRerank, type RerankClient } from '../../src/server/faq/hybrid.js';
import { FAQ_CORPUS_VERSION } from '../../src/server/faq/corpus.js';
import { parseThreeWayArgs, threeWayDatasetSchema, type ThreeWayAnswer, type ThreeWayCliOptions, type ThreeWayGenerationStatus, type ThreeWayRoute } from './three-way-contracts.js';
import {
  authorizeExternalPlan,
  createBudgetedFetch,
  ExternalCallBudget,
  type ConfirmArgs,
  type ExternalCallPlan
} from './external-call-guard.js';
import { createShadowIntentObserver, type ShadowVerdict } from './policy-intent-shadow.js';
import { FROZEN_POLICY_CANDIDATE_SELECTION } from './frozen-policy-candidates.js';
import {
  createEvaluationGenerator,
  runShadowSideAnswer,
  shadowResponseFromHttp,
  SHADOW_EVAL_CONFIG
} from './shadow.js';
import { formatThreeWayMarkdown, runThreeWayComparison } from './three-way-runner.js';
import { resolveThreeWayRuntime, type ThreeWayRuntime } from './three-way-runtime.js';

const HOST = 'three-way.shopcare.test';
const ORIGIN = `http://${HOST}`;
const ROUTES: readonly ThreeWayRoute[] = ['A', 'B', 'C'];
const DEFAULT_DATASET_PATH = 'scripts/eval/dataset/shadow-v1.json';
const SILICONFLOW_EMBEDDING_ENDPOINT = 'https://api.siliconflow.cn/v1/embeddings';
const SILICONFLOW_RERANK_ENDPOINT = 'https://api.siliconflow.cn/v1/rerank';
const DEFAULT_EMBEDDING_MODEL = 'BAAI/bge-large-zh-v1.5';
const DEFAULT_RERANK_MODEL = 'BAAI/bge-reranker-v2-m3';

function sha256Text(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function countThreeWaySamples(raw: unknown): number {
  if (!raw || typeof raw !== 'object') throw new Error('三路题集结构无效');
  const samples = (raw as { samples?: unknown }).samples;
  if (!Array.isArray(samples) || samples.length === 0) throw new Error('三路题集缺少样本');
  return samples.length;
}

/**
 * 冻结三路真机对照的外呼计划。自定义题集在授权前只接受声明摘要与题量，不读取正文；
 * 默认公开题集摘要从冻结文件计算；模型标识取自当前进程环境，加载 .env 后须与计划一致。
 */
export function buildThreeWayRealPlan(
  options: ThreeWayCliOptions,
  env: NodeJS.ProcessEnv = process.env
): { plan: ExternalCallPlan; confirmArgs: ConfirmArgs } {
  if (options.generationMode !== 'real') {
    throw new Error('只有 --generation-mode=real 才需要外呼计划');
  }
  if (!options.maxCalls || !Number.isSafeInteger(options.maxCalls) || options.maxCalls < 1) {
    throw new Error('真实模式必须显式传入 --max-calls=<正整数> 后再确认预算');
  }
  const isDefault = resolve(options.datasetPath) === resolve(DEFAULT_DATASET_PATH);
  let datasetDigest: string;
  let cases: number;
  if (isDefault) {
    const raw = readFileSync(resolve(DEFAULT_DATASET_PATH), 'utf8');
    datasetDigest = sha256Text(raw);
    cases = countThreeWaySamples(JSON.parse(raw) as unknown);
  } else {
    if (!options.datasetDigest) {
      throw new Error('自定义题集必须同时提供 --dataset-digest=<64位sha256>，授权前不读取题面');
    }
    if (options.cases === undefined) {
      throw new Error('自定义题集必须同时提供 --cases=<正整数>，授权前不读取题面');
    }
    datasetDigest = options.datasetDigest;
    cases = options.cases;
  }
  const model = env.DEEPSEEK_MODEL?.trim() || DEFAULT_MODEL;
  const embeddingModel = env.EMBEDDING_MODEL?.trim() || DEFAULT_EMBEDDING_MODEL;
  const rerankModel = env.RERANK_MODEL?.trim() || DEFAULT_RERANK_MODEL;
  return {
    plan: {
      entry: 'eval:three-way',
      suite: 'three-way',
      steps: ['embedding', 'rerank', 'generate'],
      candidates: ['A', 'B', 'C'],
      providers: ['deepseek', 'siliconflow'],
      models: [model, embeddingModel, rerankModel],
      datasetDigest,
      maxCalls: options.maxCalls,
      minRequiredCalls: cases
    },
    confirmArgs: options.confirmArgs ?? { confirmBudget: false }
  };
}

/**
 * C 的证据来源：只消费原问经可核验字段硬过滤后的候选。
 *
 * 软规则（字面主题词、字面支撑）只决定正式答复是否澄清，不删这份名单：
 * 规则没命中仍有硬过滤候选时，交给模型结合原问与证据判断；权限、版本、
 * 索引或日期不满足时条款已被硬过滤剔除，不会从重排前五重新进入 C。
 */
export function selectCSourceCandidates(
  _question: string,
  observation: RetrievalObservation | undefined
): string[] {
  return [...(observation?.hardFilteredCandidateIds ?? [])];
}

interface RouteState {
  observation?: RetrievalObservation;
  verdict?: ShadowVerdict;
  baselineCalls: string[][];
  shadowCalls: string[][];
}

function freshState(): RouteState {
  return { baselineCalls: [], shadowCalls: [] };
}

function recordingGenerator(
  generator: DeepSeekGenerator | undefined,
  onCall: (ids: readonly string[]) => void
): DeepSeekGenerator {
  if (!generator) {
    return createEvaluationGenerator(onCall);
  }
  return {
    generate: async (input) => {
      onCall(input.candidates.map((candidate) => candidate.faqId));
      return generator.generate(input);
    }
  };
}

function createApp(
  route: ThreeWayRoute,
  state: () => RouteState,
  runtime: ThreeWayRuntime,
  baseGenerator: DeepSeekGenerator | undefined,
  clients: { embeddingClient?: EmbeddingClient; rerankClient?: RerankClient }
): FastifyInstance {
  return buildApp({
    config: runtime.config,
    generate: recordingGenerator(baseGenerator, (ids) => state().baselineCalls.push([...ids])),
    ...(clients.embeddingClient ? { embeddingClient: clients.embeddingClient } : {}),
    ...(clients.rerankClient ? { rerankClient: clients.rerankClient } : {}),
    observeRoute: (observation) => {
      state().observation = observation;
    },
    ...(route === 'B' ? { candidateSelection: FROZEN_POLICY_CANDIDATE_SELECTION } : {}),
    ...(route === 'A'
      ? {}
      : {
          observePolicyCandidates: createShadowIntentObserver({
            enabled: true,
            profile: route === 'B' ? ('frozen' as const) : ('simplified' as const),
            observe: (verdict) => {
              state().verdict = verdict;
            }
          })
        }),
    rateLimit: { limit: 100_000, windowMs: 60_000 }
  });
}

function generationStatus(
  response: ThreeWayAnswer['response'],
  fallbackStatus: ThreeWayGenerationStatus = 'refused'
): ThreeWayGenerationStatus {
  if (response.status === 'error') {
    return 'error';
  }
  if (response.status === 'answered') {
    return response.mode === 'fallback' ? 'fallback' : 'generated';
  }
  return fallbackStatus;
}

async function main(): Promise<void> {
  const options = parseThreeWayArgs(process.argv.slice(2));
  let authorization: ReturnType<typeof authorizeExternalPlan> | undefined;
  let realPlan: ReturnType<typeof buildThreeWayRealPlan>['plan'] | undefined;
  if (options.generationMode === 'real') {
    const built = buildThreeWayRealPlan(options, process.env);
    realPlan = built.plan;
    authorization = authorizeExternalPlan(built.plan, built.confirmArgs);
  }
  // 与正式服务一样优先读取仓库根目录 .env；容器环境变量仍然优先。
  loadLocalEnv(resolve(process.cwd(), '.env'));
  const runtime = resolveThreeWayRuntime({ generationMode: options.generationMode });
  const raw: unknown = JSON.parse(await readFile(options.datasetPath, 'utf8'));
  if (realPlan) {
    const datasetFile = readFileSync(resolve(options.datasetPath), 'utf8');
    if (sha256Text(datasetFile) !== realPlan.datasetDigest) {
      throw new Error('dataset_digest_mismatch：授权后题集内容发生变化，未创建客户端或外呼');
    }
    if (
      runtime.reportConfig.model !== realPlan.models[0] ||
      runtime.reportConfig.embeddingModel !== realPlan.models[1] ||
      runtime.reportConfig.rerankModel !== realPlan.models[2]
    ) {
      throw new Error('三路真机配置与已确认计划不一致（模型或检索模型在授权后变化）');
    }
  }
  const budget = authorization ? new ExternalCallBudget(authorization.maxCalls) : undefined;
  const sharedFetch = budget
    ? createBudgetedFetch({
        budget,
        routes: [
          { provider: 'deepseek', model: runtime.model, endpoints: [DEEPSEEK_ENDPOINT] },
          {
            provider: 'siliconflow',
            model: runtime.reportConfig.embeddingModel!,
            endpoints: [SILICONFLOW_EMBEDDING_ENDPOINT]
          },
          {
            provider: 'siliconflow',
            model: runtime.reportConfig.rerankModel!,
            endpoints: [SILICONFLOW_RERANK_ENDPOINT]
          }
        ]
      })
    : undefined;
  const baseGenerator =
    runtime.reportConfig.generationMode === 'real'
      ? createDeepSeekClient({
          apiKey: runtime.config.deepseekApiKey!,
          model: runtime.model,
          fetchImpl: sharedFetch
        })
      : undefined;
  const embeddingClient =
    runtime.reportConfig.generationMode === 'real' && runtime.config.siliconFlowApiKey
      ? createSiliconFlowEmbeddings({
          apiKey: runtime.config.siliconFlowApiKey,
          model: runtime.reportConfig.embeddingModel!,
          fetchImpl: sharedFetch
        })
      : undefined;
  const rerankClient =
    runtime.reportConfig.generationMode === 'real' && runtime.config.siliconFlowApiKey
      ? createSiliconFlowRerank({
          apiKey: runtime.config.siliconFlowApiKey,
          model: runtime.reportConfig.rerankModel!,
          fetchImpl: sharedFetch
        })
      : undefined;
  const parsed = threeWayDatasetSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ');
    throw new Error(`三路题集未通过契约校验：${issues}`);
  }
  const dataset = parsed.data;
  const states = Object.fromEntries(ROUTES.map((route) => [route, freshState()])) as Record<
    ThreeWayRoute,
    RouteState
  >;
  const apps = Object.fromEntries(
    ROUTES.map((route) => [
      route,
      createApp(route, () => states[route]!, runtime, baseGenerator, { embeddingClient, rerankClient })
    ])
  ) as Record<ThreeWayRoute, FastifyInstance>;

  try {
    // 每条路线都用同一道题预热，预热不计入 P95。
    for (const route of ROUTES) {
      await apps[route].inject({
        method: 'POST',
        url: '/api/chat',
        headers: { host: HOST, origin: ORIGIN },
        payload: { question: dataset.samples[0]!.question }
      });
    }

    const comparison = await runThreeWayComparison({
      dataset,
      subset: options.subset,
      budgetMs: options.budgetMs,
      warmupRequests: 1,
      config: {
        ...runtime.reportConfig,
        datasetVersion: dataset.version,
        corpusVersion: FAQ_CORPUS_VERSION,
        codeVersion: process.env.GIT_SHA?.trim() || 'local',
        evaluator: options.evaluator,
        evaluationSet: options.evaluationSet
      },
      answer: async (sample, route): Promise<ThreeWayAnswer> => {
        const state = freshState();
        states[route] = state;
        const started = performance.now();
        let baselineResponse: ThreeWayAnswer['response'];
        try {
          const response = await apps[route].inject({
            method: 'POST',
            url: '/api/chat',
            headers: { host: HOST, origin: ORIGIN },
            payload: { question: sample.question }
          });
          baselineResponse = shadowResponseFromHttp(response.statusCode, response.json());
        } catch {
          baselineResponse = { status: 'error', message: 'HTTP 请求失败。' };
        }
        const baselineHttpLatencyMs = performance.now() - started;

        let finalResponse = baselineResponse;
        let strategyLatencyMs = baselineHttpLatencyMs;
        const baselineModelInputCandidateIds = state.baselineCalls[0] ?? [];
        let modelInputCandidateIds =
          route === 'A' ? baselineModelInputCandidateIds : [];
        const protectedCandidateIds =
          route === 'B'
            ? (state.observation?.candidates.slice(0, 5) ?? [])
            : selectCSourceCandidates(sample.question, state.observation);
        let upstreamError = route === 'A' && baselineResponse.status === 'error';
        const { verdict } = state;

        if (route !== 'A') {
          const shadowStarted = performance.now();
          try {
            const shadowSide = await runShadowSideAnswer({
              question: sample.question,
              verdict,
              profile: route === 'B' ? 'frozen' : 'simplified',
              // C 保护名单取原问重排经硬过滤的前五，不能因 HTTP 侧恰好没调用生成器而丢失证据。
              ...(route === 'C' ? { protectedCandidateIds } : {}),
              baselineResponse,
              generate: recordingGenerator(baseGenerator, (ids) =>
                state.shadowCalls.push([...ids]))
            });
            finalResponse = shadowSide.response;
            // 影子侧的真实入模名单优先；没调用生成器时保持空数组，不能沿用 HTTP 候选。
            modelInputCandidateIds = shadowSide.modelInputCandidateIds;
            upstreamError = finalResponse.status === 'error';
          } catch {
            finalResponse = { status: 'error', message: '影子侧生成失败。' };
            upstreamError = true;
          }
          strategyLatencyMs = performance.now() - shadowStarted;
        }

        const observation: RetrievalObservation = state.observation ?? {
          requested: SHADOW_EVAL_CONFIG.retrievalStrategy,
          route: 'rule',
          degraded: true,
          reason: 'observation_missing',
          candidates: [],
          retrievalMs: 0
        };
        return {
          response: finalResponse,
          observation,
          latencyMs: strategyLatencyMs,
          baselineHttpLatencyMs,
          ...(route !== 'A'
            ? {
                strategyRetrievalMs: state.observation?.retrievalMs ?? 0,
                strategyRerankMs: state.observation?.rerankMs ?? 0
              }
            : {}),
          modelInputCandidateIds,
          ...(protectedCandidateIds.length > 0 ? { protectedCandidateIds } : {}),
          generationStatus: generationStatus(
            finalResponse,
            route !== 'A' && state.shadowCalls.length === 0 ? 'not_called' : 'refused'
          ),
          upstreamError,
          ...(verdict?.reasonCode
            ? { reasonCode: verdict.reasonCode }
            : state.observation?.reason
              ? { reasonCode: state.observation.reason }
              : {}),
          ...(verdict ? { verdict } : {})
        };
      }
    });

    mkdirSync(resolve(options.outputDir), { recursive: true });
    const jsonPath = resolve(options.outputDir, 'three-way-comparison.json');
    const markdownPath = resolve(options.outputDir, 'three-way-comparison.md');
    writeFileSync(jsonPath, `${JSON.stringify(comparison, null, 2)}\n`);
    writeFileSync(markdownPath, `${formatThreeWayMarkdown(comparison)}\n`);
    process.stdout.write(`${formatThreeWayMarkdown(comparison)}\n`);
    process.stdout.write(`聚合报告：${jsonPath}\n`);
  } finally {
    await Promise.all(ROUTES.map((route) => apps[route].close()));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`三路评测失败：${message}\n`);
    process.exitCode = 1;
  });
}
