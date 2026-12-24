import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { buildApp } from '../../src/server/app.js';
import { loadLocalEnv } from '../../src/server/config.js';
import type { ServerConfig } from '../../src/server/config.js';
import { createHandoffClassifier } from '../../src/server/chat/handoff-classifier.js';
import {
  createDeepSeekClient,
  DEEPSEEK_ENDPOINT,
  DEFAULT_MODEL
} from '../../src/server/deepseek/client.js';
import { FAQ_CORPUS_VERSION } from '../../src/server/faq/corpus.js';
import { createSiliconFlowEmbeddings } from '../../src/server/faq/vector.js';
import { createSiliconFlowRerank } from '../../src/server/faq/hybrid.js';
import { createRecordingTracer, type TraceRecord } from '../../src/server/tracing/index.js';
import { contentDigest } from './promptfoo/manifest.js';
import {
  authorizeExternalPlan,
  createAuthorizedFetch,
  ExternalCallBudget,
  parseConfirmArgs,
  type ExternalCallPlan
} from './external-call-guard.js';

/**
 * 冻结直答问法的单独收益对照。
 *
 * 同一服务端配置、同一真实模型，只在 DIRECT_ANSWER_ENABLED 上取 on/off；
 * 输出只含聚合指标，不写问句、答复正文或逐题明细。
 */
const directSetSchema = z.object({
  version: z.string().min(1),
  corpusVersion: z.string().min(1),
  entries: z
    .array(
      z.object({
        question: z.string().min(1),
        sourceId: z.string().min(1),
        answer: z.string().min(1)
      })
    )
    .min(1)
});

const HOST = 'direct-compare.shopcare.test';
const ORIGIN = `http://${HOST}`;
const SILICONFLOW_EMBEDDING_ENDPOINT = 'https://api.siliconflow.cn/v1/embeddings';
const SILICONFLOW_RERANK_ENDPOINT = 'https://api.siliconflow.cn/v1/rerank';
const DEFAULT_EMBEDDING_MODEL = 'BAAI/bge-large-zh-v1.5';
const DEFAULT_RERANK_MODEL = 'BAAI/bge-reranker-v2-m3';

export function parseDirectAnswerArgs(argv: readonly string[]): {
  maxCalls: number;
  confirmArgs: ReturnType<typeof parseConfirmArgs>;
} {
  const maxCallsArg = argv.find((arg) => arg.startsWith('--max-calls='));
  const maxCalls = Number(maxCallsArg?.slice('--max-calls='.length));
  for (const arg of argv) {
    if (
      arg.startsWith('--max-calls=') ||
      arg === '--confirm-budget' ||
      arg.startsWith('--confirm-digest=')
    ) continue;
    throw new Error('未知参数（已脱敏）');
  }
  if (!maxCallsArg || !Number.isSafeInteger(maxCalls) || maxCalls < 1) {
    throw new Error('必须显式传入 --max-calls=<正整数> 后才能确认直答对照预算');
  }
  return { maxCalls, confirmArgs: parseConfirmArgs(argv) };
}

/**
 * 直答对照的外呼计划：冻结两条公开问法，off/on 共享额度。
 * 已知最低调用为 off 侧两题各一次分类与生成（4 次）；索引与重排再计入共享上限。
 */
export function buildDirectAnswerPlan(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  directSet: z.infer<typeof directSetSchema>
): { plan: ExternalCallPlan; confirmArgs: ReturnType<typeof parseConfirmArgs>; maxCalls: number } {
  const { maxCalls, confirmArgs } = parseDirectAnswerArgs(argv);
  const plan: ExternalCallPlan = {
    entry: 'eval:direct-answer-compare',
    suite: 'direct-answer',
    steps: ['classify', 'generate', 'embedding', 'rerank'],
    candidates: ['off', 'on'],
    providers: ['deepseek', 'siliconflow'],
    models: [
      env.DEEPSEEK_MODEL?.trim() || DEFAULT_MODEL,
      env.EMBEDDING_MODEL?.trim() || DEFAULT_EMBEDDING_MODEL,
      env.RERANK_MODEL?.trim() || DEFAULT_RERANK_MODEL
    ],
    datasetDigest: contentDigest(directSet),
    maxCalls,
    minRequiredCalls: directSet.entries.length * 2
  };
  return { plan, confirmArgs, maxCalls };
}

function codeVersion(): string {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim();
  } catch {
    return 'unknown';
  }
}

function p95(values: readonly number[]): number {
  if (values.length === 0) {
    return 0;
  }
  const sorted = [...values].sort((left, right) => left - right);
  return Number(sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)]!.toFixed(3));
}

export interface DirectAnswerCompareDeps {
  /** 测试注入的环境；提供时不读取 .env。 */
  env?: NodeJS.ProcessEnv;
  /** 测试注入的受控底层传输；只用于授权、端点与额度校验之后的真实发送。 */
  fetchImpl?: typeof fetch;
  /** 输出目录；默认沿用历史报告位置。 */
  outDir?: string;
  stdout?: (text: string) => void;
}

/**
 * 执行冻结直答问法的 on/off 对照。参数、计划摘要和预算确认先于 .env/凭证读取；
 * 两侧共享同一授权出口和额度账本，输出只含聚合指标与脱敏轨迹计数。
 */
export async function runDirectAnswerCompare(
  argv: readonly string[],
  deps: DirectAnswerCompareDeps = {}
): Promise<{ report: Record<string, unknown>; markdown: string; outputDir: string }> {
  // 参数与最低额度先于读取 .env 和构造任何客户端；未获显式确认时零外呼退出。
  parseDirectAnswerArgs(argv);
  const directSet = directSetSchema.parse(
    JSON.parse(readFileSync(resolve('content/direct-answers.json'), 'utf8'))
  );
  const { plan, confirmArgs } = buildDirectAnswerPlan(argv, deps.env ?? process.env, directSet);
  const authorization = authorizeExternalPlan(plan, confirmArgs);
  const env = deps.env ?? (() => {
    loadLocalEnv(resolve(process.cwd(), '.env'));
    return process.env;
  })();
  const runtimeModels = [
    env.DEEPSEEK_MODEL?.trim() || DEFAULT_MODEL,
    env.EMBEDDING_MODEL?.trim() || DEFAULT_EMBEDDING_MODEL,
    env.RERANK_MODEL?.trim() || DEFAULT_RERANK_MODEL
  ];
  if (
    runtimeModels[0] !== plan.models[0] ||
    runtimeModels[1] !== plan.models[1] ||
    runtimeModels[2] !== plan.models[2]
  ) {
    throw new Error('直答对照模型与已确认计划不一致（授权后环境发生变化）');
  }
  const budget = new ExternalCallBudget(authorization.maxCalls);
  const apiKey = env.DEEPSEEK_API_KEY?.trim();
  if (!apiKey) {
    throw new Error('直答收益对照需要 DEEPSEEK_API_KEY。');
  }
  const deepseekModel = plan.models[0]!;
  const vectorModel = plan.models[1]!;
  const rerankModel = plan.models[2]!;
  const upstream = deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {};
  const deepseekFetch = createAuthorizedFetch({
    budget,
    provider: 'deepseek',
    model: deepseekModel,
    endpoints: [DEEPSEEK_ENDPOINT],
    ...upstream
  });
  const siliconFlowApiKey = env.SILICONFLOW_API_KEY?.trim();
  const embeddingFetch = createAuthorizedFetch({
    budget,
    provider: 'siliconflow',
    model: vectorModel,
    endpoints: [SILICONFLOW_EMBEDDING_ENDPOINT],
    ...upstream
  });
  const rerankFetch = createAuthorizedFetch({
    budget,
    provider: 'siliconflow',
    model: rerankModel,
    endpoints: [SILICONFLOW_RERANK_ENDPOINT],
    ...upstream
  });

  interface VariantResult {
    directHits: number;
    generationCalls: number;
    classificationCalls: number;
    inputTokens: number;
    outputTokens: number;
    frozenAnswers: number;
    sameSource: number;
    latencies: number[];
  }
  const emptyResult = (): VariantResult => ({
    directHits: 0,
    generationCalls: 0,
    classificationCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    frozenAnswers: 0,
    sameSource: 0,
    latencies: []
  });
  const results: Record<'off' | 'on', VariantResult> = { off: emptyResult(), on: emptyResult() };

  for (const variant of ['off', 'on'] as const) {
    const records: TraceRecord[] = [];
    const tracer = createRecordingTracer({ sink: { record: (record) => records.push(record) } });
    const baseGenerator = createDeepSeekClient({
      apiKey,
      model: deepseekModel,
      fetchImpl: deepseekFetch
    });
    const generator = {
      async generate(input: Parameters<typeof baseGenerator.generate>[0]) {
        results[variant]!.generationCalls += 1;
        return baseGenerator.generate(input);
      }
    };
    const classifier = createHandoffClassifier({
      apiKey,
      model: deepseekModel,
      fetchImpl: deepseekFetch
    });
    const appConfig: ServerConfig = {
      chatMode: 'deepseek',
      deepseekApiKey: apiKey,
      retrievalStrategy: 'rrf-rerank',
      policyAnswerChain: 'simplified',
      rerankEnabled: true,
      ...(variant === 'on' ? { directAnswer: { enabled: true } } : {}),
      ...(siliconFlowApiKey ? { siliconFlowApiKey } : {}),
      embeddingModel: vectorModel,
      rerankModel,
      databasePath: ':memory:'
    };
    const embeddingClient = siliconFlowApiKey
      ? createSiliconFlowEmbeddings({
          apiKey: siliconFlowApiKey,
          model: vectorModel,
          fetchImpl: embeddingFetch
        })
      : undefined;
    const rerankClient = siliconFlowApiKey
      ? createSiliconFlowRerank({
          apiKey: siliconFlowApiKey,
          model: rerankModel,
          fetchImpl: rerankFetch
        })
      : undefined;
    const app = buildApp({
      config: appConfig,
      generate: generator,
      handoffClassifier: {
        async classify(input: Parameters<typeof classifier.classify>[0]) {
          results[variant]!.classificationCalls += 1;
          return classifier.classify(input);
        }
      },
      ...(embeddingClient ? { embeddingClient } : {}),
      ...(rerankClient ? { rerankClient } : {}),
      tracer,
      rateLimit: { limit: 100_000, windowMs: 60_000 }
    });
    try {
      for (const entry of directSet.entries) {
        const started = performance.now();
        const response = await app.inject({
          method: 'POST',
          url: '/api/chat',
          headers: { host: HOST, origin: ORIGIN },
          payload: { question: entry.question }
        });
        results[variant]!.latencies.push(performance.now() - started);
        const body = response.json<{ status?: string; answer?: string; mode?: string; source?: { id?: string } }>();
        if (body.mode === 'direct') {
          results[variant]!.directHits += 1;
        }
        if (body.answer === entry.answer) {
          results[variant]!.frozenAnswers += 1;
        }
        if (body.source?.id === entry.sourceId) {
          results[variant]!.sameSource += 1;
        }
        const rawTraceId = response.headers['x-shopcare-trace-id'];
        const traceId = Array.isArray(rawTraceId) ? rawTraceId[0] : rawTraceId;
        const spans = records.find((record) => record.traceId === traceId)?.spans ?? [];
        for (const span of spans) {
          if (span.name !== 'generation.answer') {
            continue;
          }
          if (typeof span.attributes.inputTokens === 'number') {
            results[variant]!.inputTokens += span.attributes.inputTokens;
          }
          if (typeof span.attributes.outputTokens === 'number') {
            results[variant]!.outputTokens += span.attributes.outputTokens;
          }
        }
      }
    } finally {
      await app.close();
    }
  }

  const total = directSet.entries.length;
  const report = {
    schemaVersion: '1.0',
    reportId: `direct-answer-compare-${new Date().toISOString().replace(/[:.]/gu, '-')}`,
    run: {
      directAnswersVersion: directSet.version,
      corpusVersion: FAQ_CORPUS_VERSION,
      codeVersion: codeVersion(),
      generatedAt: new Date().toISOString(),
      evaluator: '开发侧自动复跑（冻结问法 on/off 对照）',
      model: deepseekModel,
      answerChain: 'simplified',
      retrievalStrategy: 'rrf-rerank'
    },
    metrics: {
      off: {
        questions: total,
        directHits: results.off.directHits,
        generationCalls: results.off.generationCalls,
        classificationCalls: results.off.classificationCalls,
        inputTokens: results.off.inputTokens,
        outputTokens: results.off.outputTokens,
        frozenAnswers: results.off.frozenAnswers,
        sameSource: results.off.sameSource,
        p95EndToEndMs: p95(results.off.latencies)
      },
      on: {
        questions: total,
        directHits: results.on.directHits,
        generationCalls: results.on.generationCalls,
        classificationCalls: results.on.classificationCalls,
        inputTokens: results.on.inputTokens,
        outputTokens: results.on.outputTokens,
        frozenAnswers: results.on.frozenAnswers,
        sameSource: results.on.sameSource,
        p95EndToEndMs: p95(results.on.latencies)
      }
    }
  };

  const { off } = report.metrics;
  const { on } = report.metrics;
  const markdown = [
    '# 冻结直答问法收益对照',
    '',
    `- 直答版本：${report.run.directAnswersVersion}；语料版本：${report.run.corpusVersion}；代码版本：${report.run.codeVersion}`,
    `- 配置：${report.run.answerChain} / ${report.run.retrievalStrategy} / 真实模型 ${report.run.model}`,
    '',
    '| 指标 | 直答关闭 | 直答开启 |',
    '| --- | ---: | ---: |',
    `| 冻结问法数 | ${off.questions} | ${on.questions} |`,
    `| 直答命中 | ${off.directHits} | ${on.directHits} |`,
    `| 生成调用 | ${off.generationCalls} | ${on.generationCalls} |`,
    `| 意图分类调用 | ${off.classificationCalls} | ${on.classificationCalls} |`,
    `| 输入 / 输出 token | ${off.inputTokens} / ${off.outputTokens} | ${on.inputTokens} / ${on.outputTokens} |`,
    `| 返回冻结答复 | ${off.frozenAnswers} | ${on.frozenAnswers} |`,
    `| 出处一致 | ${off.sameSource} | ${on.sameSource} |`,
    `| 端到端 P95 | ${off.p95EndToEndMs} ms | ${on.p95EndToEndMs} ms |`,
    '',
    '只包含聚合指标；问句、答复正文与逐题明细不写入交付文件。'
  ].join('\n');

  const outputDir = resolve(deps.outDir ?? 'reports/eval/direct-answer-compare');
  mkdirSync(outputDir, { recursive: true });
  writeFileSync(resolve(outputDir, 'aggregate.json'), `${JSON.stringify(report, null, 2)}\n`);
  writeFileSync(resolve(outputDir, 'aggregate.md'), `${markdown}\n`);
  const write = deps.stdout ?? ((text: string) => { process.stdout.write(text); });
  write(`${markdown}\n`);
  write(`对照报告：${outputDir}\n`);
  return { report, markdown, outputDir };
}

async function main(): Promise<void> {
  await runDirectAnswerCompare(process.argv.slice(2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`直答收益对照失败：${message}\n`);
    process.exitCode = 1;
  });
}
