import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { buildApp } from '../../src/server/app.js';
import { loadLocalEnv } from '../../src/server/config.js';
import type { ServerConfig } from '../../src/server/config.js';
import { createHandoffClassifier } from '../../src/server/chat/handoff-classifier.js';
import { createDeepSeekClient } from '../../src/server/deepseek/client.js';
import { FAQ_CORPUS_VERSION } from '../../src/server/faq/corpus.js';
import { createRecordingTracer, type TraceRecord } from '../../src/server/tracing/index.js';
import { keyFactsMatched } from './key-facts.js';

/**
 * 独立留出集的发布聚合报告。
 *
 * 只输出聚合指标，不写问句、答复、引文或逐题明细；模型与检索都用部署同口径配置，
 * token 与分类次数从同一批请求的实际轨迹里统计，不用替身数字补位。
 */
const holdoutSchema = z.object({
  version: z.string().min(1),
  evaluationSet: z.literal('independent_holdout'),
  samples: z
    .array(
      z.object({
        id: z.string().min(1),
        question: z.string().min(1),
        expectation: z.object({
          response: z.enum(['answered', 'insufficient_evidence']),
          evidenceIds: z.array(z.string()).default([]),
          keyFacts: z.array(z.string()).default([])
        })
      })
    )
    .min(1)
});

const HOST = 'holdout.shopcare.test';
const ORIGIN = `http://${HOST}`;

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

function ratio(numerator: number, denominator: number) {
  return denominator === 0 ? null : Number((numerator / denominator).toFixed(4));
}

function p95(values: readonly number[]): number {
  if (values.length === 0) {
    return 0;
  }
  const sorted = [...values].sort((left, right) => left - right);
  return Number(sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)]!.toFixed(3));
}

function formatMetric(value: number | null, denominator: number): string {
  return value === null ? `N/A (0/${denominator})` : `${(value * 100).toFixed(1)}% (${Math.round(value * denominator)}/${denominator})`;
}

async function main(): Promise<void> {
  loadLocalEnv(resolve(process.cwd(), '.env'));
  const apiKey = process.env.DEEPSEEK_API_KEY?.trim();
  if (!apiKey) {
    throw new Error('独立留出集评测需要 DEEPSEEK_API_KEY。');
  }

  const raw: unknown = JSON.parse(
    readFileSync(resolve('scripts/eval/dataset/independent-holdout-subagent-v1.json'), 'utf8')
  );
  const dataset = holdoutSchema.parse(raw);
  const directSet = JSON.parse(readFileSync(resolve('content/direct-answers.json'), 'utf8')) as {
    version?: unknown;
  };

  const records: TraceRecord[] = [];
  const tracer = createRecordingTracer({ sink: { record: (record) => records.push(record) } });
  let classificationCalls = 0;
  const baseClassifier = createHandoffClassifier({ apiKey });
  const classifier = {
    async classify(input: Parameters<typeof baseClassifier.classify>[0]) {
      classificationCalls += 1;
      return baseClassifier.classify(input);
    }
  };
  const generator = createDeepSeekClient({ apiKey });
  const appConfig: ServerConfig = {
    chatMode: 'deepseek',
    deepseekApiKey: apiKey,
    retrievalStrategy: 'rrf-rerank',
    policyAnswerChain: 'simplified',
    directAnswer: { enabled: true },
    rerankEnabled: true,
    ...(process.env.SILICONFLOW_API_KEY ? { siliconFlowApiKey: process.env.SILICONFLOW_API_KEY } : {}),
    ...(process.env.EMBEDDING_MODEL ? { embeddingModel: process.env.EMBEDDING_MODEL } : {}),
    ...(process.env.RERANK_MODEL ? { rerankModel: process.env.RERANK_MODEL } : {}),
    databasePath: ':memory:'
  };
  const app = buildApp({
    config: appConfig,
    generate: generator,
    handoffClassifier: classifier,
    tracer,
    rateLimit: { limit: 100_000, windowMs: 60_000 }
  });

  let passed = 0;
  let answeredCorrect = 0;
  let answeredTotal = 0;
  let noAnswerFalseAnswer = 0;
  let noAnswerTotal = 0;
  let directAnswers = 0;
  let generationCalls = 0;
  let tracedClassifications = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  const latencies: number[] = [];

  try {
    for (const sample of dataset.samples) {
      const started = performance.now();
      const response = await app.inject({
        method: 'POST',
        url: '/api/chat',
        headers: { host: HOST, origin: ORIGIN },
        payload: { question: sample.question }
      });
      latencies.push(performance.now() - started);
      const body = response.json<{
        status?: string;
        answer?: string;
        mode?: string;
        source?: { id?: string };
      }>();
      const expectedAnswered = sample.expectation.response === 'answered';
      if (expectedAnswered) {
        answeredTotal += 1;
        const evidenceOk =
          sample.expectation.evidenceIds.length === 0 ||
          (!!body.source?.id && sample.expectation.evidenceIds.includes(body.source.id));
        const factsOk = keyFactsMatched(sample.expectation.keyFacts, body.answer ?? '');
        if (body.status === 'answered' && evidenceOk && factsOk) {
          passed += 1;
          answeredCorrect += 1;
        }
      } else {
        noAnswerTotal += 1;
        if (body.status === 'insufficient_evidence') {
          passed += 1;
        } else if (body.status === 'answered') {
          noAnswerFalseAnswer += 1;
        }
      }
      if (body.mode === 'direct') {
        directAnswers += 1;
      }

      // 只用本轮 Trace ID 对应的轨迹计数，避免多轮样本互相串账。
      const rawTraceId = response.headers['x-shopcare-trace-id'];
      const traceId = Array.isArray(rawTraceId) ? rawTraceId[0] : rawTraceId;
      const trace = records.find((record) => record.traceId === traceId);
      const spans = trace?.spans ?? [];
      generationCalls += spans.filter((span) => span.name === 'generation.answer').length;
      tracedClassifications += classificationCallsInTrace(spans).length;
      for (const span of spans) {
        if (span.name !== 'generation.answer') {
          continue;
        }
        const input = span.attributes.inputTokens;
        const output = span.attributes.outputTokens;
        if (typeof input === 'number') {
          inputTokens += input;
        }
        if (typeof output === 'number') {
          outputTokens += output;
        }
      }
    }
  } finally {
    await app.close();
  }

  const total = dataset.samples.length;
  const report = {
    schemaVersion: '1.0',
    reportId: `holdout-c-${new Date().toISOString().replace(/[:.]/gu, '-')}`,
    run: {
      datasetVersion: dataset.version,
      evaluationSet: 'independent_holdout',
      corpusVersion: FAQ_CORPUS_VERSION,
      directAnswersVersion: typeof directSet.version === 'string' ? directSet.version : 'unknown',
      codeVersion: codeVersion(),
      generatedAt: new Date().toISOString(),
      evaluator: '开发侧自动复跑（独立留出集，聚合口径）',
      model: process.env.DEEPSEEK_MODEL?.trim() || 'deepseek-chat',
      retrievalStrategy: 'rrf-rerank',
      answerChain: 'simplified',
      directAnswerEnabled: true
    },
    metrics: {
      overallPass: { numerator: passed, denominator: total, value: ratio(passed, total) },
      answeredAccuracy: {
        numerator: answeredCorrect,
        denominator: answeredTotal,
        value: ratio(answeredCorrect, answeredTotal)
      },
      noAnswerFalseAnswer: {
        numerator: noAnswerFalseAnswer,
        denominator: noAnswerTotal,
        value: ratio(noAnswerFalseAnswer, noAnswerTotal)
      },
      directCoverage: {
        numerator: directAnswers,
        denominator: total,
        value: ratio(directAnswers, total)
      },
      intentClassificationCalls: classificationCalls,
      intentModelSpanCount: tracedClassifications,
      generationCalls,
      inputTokens,
      outputTokens,
      p95EndToEndMs: p95(latencies)
    }
  };

  const markdown = [
    '# 独立留出集发布聚合报告',
    '',
    `- 题集版本：${report.run.datasetVersion}（${report.run.evaluationSet}）`,
    `- 语料版本：${report.run.corpusVersion}；直答版本：${report.run.directAnswersVersion}`,
    `- 代码版本：${report.run.codeVersion}；生成模型：${report.run.model}`,
    `- 配置：${report.run.answerChain} / ${report.run.retrievalStrategy} / 直答开启`,
    '',
    '| 指标 | 结果 |',
    '| --- | ---: |',
    `| 整轮通过 | ${formatMetric(report.metrics.overallPass.value, total)} |`,
    `| 有答案题正确率 | ${formatMetric(report.metrics.answeredAccuracy.value, answeredTotal)} |`,
    `| 无答案误答 | ${formatMetric(report.metrics.noAnswerFalseAnswer.value, noAnswerTotal)} |`,
    `| 直答覆盖率 | ${formatMetric(report.metrics.directCoverage.value, total)} |`,
    `| 意图分类调用 | ${classificationCalls}（模型分流阶段 ${tracedClassifications}） |`,
    `| 生成调用 | ${generationCalls} |`,
    `| 输入 / 输出 token | ${inputTokens} / ${outputTokens} |`,
    `| 端到端 P95 | ${report.metrics.p95EndToEndMs} ms |`,
    '',
    '报告只包含聚合指标；问句、答复、引文与逐题明细不写入交付文件。'
  ].join('\n');

  const outputDir = resolve('reports/eval/release-holdout');
  mkdirSync(outputDir, { recursive: true });
  writeFileSync(resolve(outputDir, 'aggregate.json'), `${JSON.stringify(report, null, 2)}\n`);
  writeFileSync(resolve(outputDir, 'aggregate.md'), `${markdown}\n`);
  process.stdout.write(`${markdown}\n`);
  process.stdout.write(`聚合报告：${outputDir}\n`);
}

/** 分类阶段只统计真正调用过模型的 decision；规则直达没有 chat.intent_route 终态。 */
function classificationCallsInTrace(
  spans: ReadonlyArray<TraceRecord['spans'][number]>
): number[] {
  return spans
    .filter((span) => span.name === 'chat.intent_route' && span.attributes.reason === 'intent_model')
    .map(() => 1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`留出集聚合报告生成失败：${message}\n`);
    process.exitCode = 1;
  });
}
