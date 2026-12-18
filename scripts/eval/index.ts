import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { readEvaluationDataset, selectSamples } from './dataset.js';
import {
  writeReports,
  formatMarkdown,
  writeStrategyComparison,
  writeStrategyEvaluation,
  writeChainComparison
} from './report.js';
import { compareStrategies } from './strategy-compare.js';
import { ALL_ANSWER_CHAINS, runChainComparison } from './chain-runner.js';
import {
  ALL_COMPARE_STRATEGIES,
  type CompareStrategy
} from './strategy-types.js';
import { runEvaluation } from './runner.js';
import { runStrategyEvaluation, type EvalQuestion } from './strategy-runner.js';
import { buildApp } from '../../src/server/app.js';
import { createSiliconFlowEmbeddings } from '../../src/server/faq/vector.js';
import { createSiliconFlowRerank } from '../../src/server/faq/hybrid.js';
import type { DeepSeekGenerator } from '../../src/server/deepseek/client.js';
import { FAQ_CORPUS_VERSION } from '../../src/server/faq/corpus.js';
import type { ChatResponse } from '../../src/shared/chat.js';
import type { PolicyAnswerChain } from '../../src/server/config.js';
import type { EvalMode, EvalSubset } from './contracts.js';

/** 策略对照走实际问答入口所需的同源请求头，避免被跨源校验拦截。 */
const STRATEGY_EVAL_HOST = 'eval.shopcare.test';
const STRATEGY_EVAL_ORIGIN = `http://${STRATEGY_EVAL_HOST}`;

export { evaluationDatasetSchema } from './contracts.js';
export type {
  EvalMode,
  EvalSubset,
  EvalRun,
  EvalOptions,
  SampleResult,
  EvaluationDataset
} from './contracts.js';
export { DEFAULT_DATASET_PATH, readEvaluationDataset, selectSamples } from './dataset.js';
export { runEvaluation } from './runner.js';
export { writeReports, formatMarkdown, writeStrategyComparison } from './report.js';
export { compareStrategies } from './strategy-compare.js';
export type { StrategyComparison, CompareStrategy } from './strategy-compare.js';

interface CliOptions {
  subset: EvalSubset;
  modes: EvalMode[];
  outputDir: string;
  datasetPath?: string;
  strategies?: CompareStrategy[];
  chains?: PolicyAnswerChain[];
}

export function parseArgs(argv: readonly string[]): CliOptions {
  let subset: EvalSubset = 'all';
  let modes: EvalMode[] = ['preset', 'mock'];
  let outputDir = 'reports/eval';
  let datasetPath: string | undefined;
  let strategies: CompareStrategy[] | undefined;
  let chains: PolicyAnswerChain[] | undefined;
  let real = false;

  for (const arg of argv) {
    if (arg === '--real') {
      real = true;
    } else if (arg.startsWith('--subset=')) {
      const value = arg.slice('--subset='.length);
      if (value !== 'all' && value !== 'dev' && value !== 'test') {
        throw new Error('--subset 只支持 all、dev 或 test。');
      }
      subset = value;
    } else if (arg.startsWith('--modes=')) {
      const values = arg.slice('--modes='.length).split(',').filter(Boolean);
      if (values.length === 0 || values.some((value) => value !== 'preset' && value !== 'mock' && value !== 'real')) {
        throw new Error('--modes 只支持 preset、mock、real 的逗号分隔组合。');
      }
      modes = [...new Set(values)] as EvalMode[];
    } else if (arg.startsWith('--out=')) {
      outputDir = arg.slice('--out='.length);
    } else if (arg.startsWith('--dataset=')) {
      datasetPath = arg.slice('--dataset='.length);
    } else if (arg.startsWith('--strategies=')) {
      const raw = arg.slice('--strategies='.length);
      const values = raw.split(',').map((value) => value.trim()).filter(Boolean);
      const selected: readonly CompareStrategy[] =
        raw.trim() === 'all' ? ALL_COMPARE_STRATEGIES : (values as CompareStrategy[]);
      if (
        selected.length === 0 ||
        selected.some((value) => !ALL_COMPARE_STRATEGIES.includes(value))
      ) {
        throw new Error(
          '--strategies 只支持 rule、bm25、vector、rrf、rrf-rerank 的逗号分隔组合，或 all。'
        );
      }
      strategies = [...new Set(selected)];
    } else if (arg.startsWith('--chains=')) {
      const values = arg
        .slice('--chains='.length)
        .split(',')
        .map((value) => value.trim())
        .filter(Boolean) as PolicyAnswerChain[];
      if (values.length === 0 || values.some((value) => !ALL_ANSWER_CHAINS.includes(value))) {
        throw new Error('--chains 只支持 legacy、rewrite、candidate 的逗号分隔组合。');
      }
      chains = [...new Set(values)];
    } else {
      throw new Error(`未知评测参数：${arg}`);
    }
  }

  if (real && !modes.includes('real')) {
    modes = [...modes, 'real'];
  }

  return { subset, modes, outputDir, datasetPath, strategies, chains };
}

/** 8.2 兼容回退入口：旧参数仍按旧语义执行，由新入口显式调用。 */
export async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const run = await runEvaluation({
    subset: options.subset,
    modes: options.modes,
    datasetPath: options.datasetPath,
    ...(options.modes.includes('real') ? { deepseekApiKey: process.env.DEEPSEEK_API_KEY } : {})
  });
  const paths = writeReports(run, resolve(options.outputDir));

  process.stdout.write(`${formatMarkdown(run)}\n`);
  process.stdout.write(`逐题结果：${paths.json}\n`);
  process.stdout.write(`摘要报告：${paths.markdown}\n`);
  if (paths.traces) {
    process.stdout.write(`脱敏轨迹：${paths.traces}\n`);
  }

  if (options.strategies) {
    const dataset = await readEvaluationDataset(options.datasetPath);
    const questions: EvalQuestion[] = dataset.samples
      .filter((sample) => selectSamples([sample], options.subset).length > 0)
      .filter(
        (sample): sample is Extract<typeof sample, { kind: 'policy' }> =>
          sample.kind === 'policy'
      )
      .map((sample) => ({
        sampleId: sample.id,
        category: sample.category,
        question: sample.question,
        expectAnswered: sample.expectation.response === 'answered',
        evidenceIds: [...sample.expectation.evidenceIds],
        keyFacts: [...sample.expectation.keyFacts]
      }));

    const apiKey = process.env.SILICONFLOW_API_KEY?.trim();
    const apps = new Map<CompareStrategy, FastifyInstance>();
    const observations = new Map<CompareStrategy, Array<{ route: string; degraded: boolean; requested: string; reason?: string; candidates: string[]; retrievalMs: number }>>();
    // 无 Key 不跳过 vector/rrf：仍走实际问答入口，由 observer 如实记录降级路线，
    // 这样报告能区分"完整双路"与"BM25 单路降级"，而不是把降级当成未执行或成功。
    const unavailable: Partial<Record<CompareStrategy, string>> = {};

    for (const strategy of options.strategies) {
      const routes: Array<{ route: string; degraded: boolean; requested: string; reason?: string; candidates: string[]; retrievalMs: number }> = [];
      observations.set(strategy, routes);
      apps.set(
        strategy,
        buildApp({
          config: {
            chatMode: 'preset',
            retrievalStrategy: strategy,
            // 策略对照与默认评测一致使用内存 SQLite，不创建或读取外部数据库文件。
            databasePath: ':memory:',
            ...(apiKey ? { siliconFlowApiKey: apiKey } : {}),
            ...(strategy === 'rrf-rerank' ? { rerankEnabled: true } : {})
          },
          embeddingClient: apiKey ? createSiliconFlowEmbeddings({ apiKey }) : undefined,
          rerankClient:
            apiKey && strategy === 'rrf-rerank'
              ? createSiliconFlowRerank({ apiKey })
              : undefined,
          observeRoute: (observation) => {
            routes.push({
              route: observation.route,
              degraded: observation.degraded,
              requested: observation.requested,
              candidates: observation.candidates,
              retrievalMs: observation.retrievalMs,
              ...(observation.reason ? { reason: observation.reason } : {})
            });
          },
          rateLimit: { limit: 100_000, windowMs: 60_000 }
        })
      );
    }

    try {
      const evaluation = await runStrategyEvaluation(questions, {
        strategies: options.strategies,
        unavailable,
        version: FAQ_CORPUS_VERSION,
        answer: async (question, strategy) => {
          const app = apps.get(strategy);
          if (!app) {
            throw new Error(`策略 ${strategy} 未初始化，无法执行对照。`);
          }
          const started = performance.now();
          const response = await app.inject({
            method: 'POST',
            url: '/api/chat',
            headers: { host: STRATEGY_EVAL_HOST, origin: STRATEGY_EVAL_ORIGIN },
            payload: { question: question.question }
          });
          const latencyMs = performance.now() - started;
          const routes = observations.get(strategy) ?? [];
          const observation = routes.shift() ?? {
            route: strategy,
            degraded: false,
            requested: strategy,
            candidates: [],
            retrievalMs: 0
          };
          return {
            response: response.json<ChatResponse>(),
            observation: observation as never,
            latencyMs
          };
        }
      });
      const paths = writeStrategyEvaluation(evaluation, resolve(options.outputDir));
      process.stdout.write(`策略对照：${paths.markdown}\n`);
    } finally {
      for (const app of apps.values()) {
        await app.close();
      }
    }
  }

  if (options.chains) {
    // 三组对照必须在同一回答模式执行：用可控替身回答，观察证据判定与引用校验差异。
    const dataset = await readEvaluationDataset(options.datasetPath);
    const questions: EvalQuestion[] = dataset.samples
      .filter((sample) => selectSamples([sample], options.subset).length > 0)
      .filter(
        (sample): sample is Extract<typeof sample, { kind: 'policy' }> =>
          sample.kind === 'policy'
      )
      .map((sample) => ({
        sampleId: sample.id,
        category: sample.category,
        question: sample.question,
        expectAnswered: sample.expectation.response === 'answered',
        evidenceIds: [...sample.expectation.evidenceIds],
        keyFacts: [...sample.expectation.keyFacts]
      }));
    const chainStrategies: CompareStrategy[] = options.strategies ?? ['rrf-rerank'];
    const apiKey = process.env.SILICONFLOW_API_KEY?.trim();
    const generate: DeepSeekGenerator = {
      generate: async ({ candidates }) => {
        // 替身只从本轮候选中选择并逐字引用，不编造候选外政策；
        // 三组接到相同候选时行为一致，差异只来自证据链路与门禁。
        const first = candidates[0];
        if (!first) {
          return { status: 'insufficient_evidence' };
        }
        return {
          status: 'answered',
          faqId: first.faqId,
          evidenceQuote: first.excerpt,
          answer: first.excerpt
        };
      }
    };
    const apps = new Map<string, FastifyInstance>();
    const observations = new Map<string, Array<{
      route: string;
      degraded: boolean;
      requested: string;
      answerChain?: string;
      candidates: string[];
      retrievalMs: number;
    }>>();

    for (const chain of options.chains) {
      for (const strategy of chainStrategies) {
        const key = `${chain}:${strategy}`;
        const routes: Array<{
          route: string;
          degraded: boolean;
          requested: string;
          answerChain?: string;
          candidates: string[];
          retrievalMs: number;
        }> = [];
        observations.set(key, routes);
        apps.set(
          key,
          buildApp({
            config: {
              chatMode: 'deepseek',
              retrievalStrategy: strategy,
              policyAnswerChain: chain,
              databasePath: ':memory:',
              ...(apiKey ? { siliconFlowApiKey: apiKey } : {}),
              ...(strategy === 'rrf-rerank' ? { rerankEnabled: true } : {})
            },
            generate,
            embeddingClient: apiKey ? createSiliconFlowEmbeddings({ apiKey }) : undefined,
            rerankClient:
              apiKey && strategy === 'rrf-rerank'
                ? createSiliconFlowRerank({ apiKey })
                : undefined,
            observeRoute: (observation) => {
              routes.push({
                route: observation.route,
                degraded: observation.degraded,
                requested: observation.requested,
                ...(observation.answerChain ? { answerChain: observation.answerChain } : {}),
                candidates: observation.candidates,
                retrievalMs: observation.retrievalMs
              });
            },
            rateLimit: { limit: 100_000, windowMs: 60_000 }
          })
        );
      }
    }

    try {
      const comparison = await runChainComparison(questions, {
        strategies: chainStrategies,
        chains: options.chains,
        version: FAQ_CORPUS_VERSION,
        answer: async (question, strategy, chain) => {
          const key = `${chain}:${strategy}`;
          const app = apps.get(key);
          if (!app) {
            throw new Error(`回答链路 ${key} 未初始化，无法执行对照。`);
          }
          const started = performance.now();
          const response = await app.inject({
            method: 'POST',
            url: '/api/chat',
            headers: { host: STRATEGY_EVAL_HOST, origin: STRATEGY_EVAL_ORIGIN },
            payload: { question: question.question }
          });
          const latencyMs = performance.now() - started;
          const observation = (observations.get(key) ?? []).shift() ?? {
            route: strategy,
            degraded: false,
            requested: strategy,
            answerChain: chain,
            candidates: [],
            retrievalMs: 0
          };
          return {
            response: response.json<ChatResponse>(),
            observation: observation as never,
            latencyMs
          };
        }
      });
      const paths = writeChainComparison(comparison, resolve(options.outputDir));
      process.stdout.write(`回答链路对照：${paths.markdown}\n`);
    } finally {
      for (const app of apps.values()) {
        await app.close();
      }
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`评测失败：${message}\n`);
    process.exitCode = 1;
  });
}
