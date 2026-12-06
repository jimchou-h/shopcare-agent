import { mkdirSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/server/app.js';
import { loadLocalEnv } from '../../src/server/config.js';
import { inferTopic } from '../../src/server/chat/candidate-evidence.js';
import type { RetrievalObservation } from '../../src/server/chat/retrieval-route.js';
import {
  createDeepSeekClient,
  type DeepSeekGenerator
} from '../../src/server/deepseek/client.js';
import { FAQ_CORPUS, FAQ_CORPUS_VERSION } from '../../src/server/faq/corpus.js';
import type { ShadowVerdict } from '../../src/server/policy-intent/shadow.js';
import {
  createEvaluationGenerator,
  runShadowSideAnswer,
  shadowResponseFromHttp,
  SHADOW_EVAL_CONFIG
} from './shadow.js';
import {
  parseThreeWayArgs,
  threeWayDatasetSchema,
  type ThreeWayAnswer,
  type ThreeWayGenerationStatus,
  type ThreeWayRoute
} from './three-way-contracts.js';
import { formatThreeWayMarkdown, runThreeWayComparison } from './three-way-runner.js';
import { resolveThreeWayRuntime, type ThreeWayRuntime } from './three-way-runtime.js';

const HOST = 'three-way.shopcare.test';
const ORIGIN = `http://${HOST}`;
const ROUTES: readonly ThreeWayRoute[] = ['A', 'B', 'C'];

/**
 * C 的证据来源：优先原问硬过滤保护名单；规则主题词未命中导致名单为空时，
 * 只要问题仍指向政策主题，就用原问重排前五让模型结合原问与证据判断。
 * 「会员积分」这类完全跑题的问法没有政策主题，仍保持空名单不调用生成器。
 */
export function selectCSourceCandidates(
  question: string,
  observation: RetrievalObservation | undefined
): string[] {
  const observedProtection = observation?.protectedCandidateIds ?? [];
  if (observedProtection.length > 0) {
    return [...observedProtection];
  }
  return inferTopic(question, FAQ_CORPUS) ? (observation?.candidates.slice(0, 5) ?? []) : [];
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
  baseGenerator: DeepSeekGenerator | undefined
): FastifyInstance {
  return buildApp({
    config: runtime.config,
    generate: recordingGenerator(baseGenerator, (ids) => state().baselineCalls.push([...ids])),
    observeRoute: (observation) => {
      state().observation = observation;
    },
    ...(route === 'B' ? { candidateSelectionProfile: 'frozen' as const } : {}),
    ...(route === 'A'
      ? {}
      : {
          shadowIntent: {
            enabled: true,
            profile: route === 'B' ? ('frozen' as const) : ('simplified' as const),
            observe: (verdict) => {
              state().verdict = verdict;
            }
          }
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
  // 与正式服务一样优先读取仓库根目录 .env；容器环境变量仍然优先。
  loadLocalEnv(resolve(process.cwd(), '.env'));
  const options = parseThreeWayArgs(process.argv.slice(2));
  const runtime = resolveThreeWayRuntime({ generationMode: options.generationMode });
  const baseGenerator =
    runtime.reportConfig.generationMode === 'real'
      ? createDeepSeekClient({
          apiKey: runtime.config.deepseekApiKey!,
          model: runtime.model
        })
      : undefined;
  const raw: unknown = JSON.parse(await readFile(options.datasetPath, 'utf8'));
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
      createApp(route, () => states[route]!, runtime, baseGenerator)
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
        const verdict = state.verdict;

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
                state.shadowCalls.push([...ids])
              )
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
