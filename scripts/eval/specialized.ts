import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { FAQ_CORPUS_VERSION } from '../../src/server/faq/corpus.js';
import type { EvalSubset } from './contracts.js';
import { readEvaluationDataset, selectSamples } from './dataset.js';
import { runStrategyEvaluation, type StrategyEvaluation, type EvalQuestion } from './strategy-runner.js';
import { runChainComparison, type ChainComparison } from './chain-runner.js';
import { buildApp } from '../../src/server/app.js';
import type { ChatResponse } from '../../src/shared/chat.js';
import type { PolicyAnswerChain } from '../../src/server/config.js';
import type { DeepSeekGenerator } from '../../src/server/deepseek/client.js';
import { ALL_COMPARE_STRATEGIES, type CompareStrategy, type RetrievalObservation } from './strategy-types.js';
import {
  checkCoverage,
  checkGenerationSubset,
  replayGenerations,
  type GenerationOutcome
} from './generation-replay.js';
import {
  formatStrategyEvaluation, formatChainComparison
} from './report.js';

/**
 * 11.2 旧专项能力的独立可复跑入口。
 *
 * 使用公开题集、本地生成替身和实际 HTTP 入口。无向量适配器时，向量单路
 * 未执行；融合和精排由服务端回退到 BM25，仅计入降级组。
 */

export type SpecializedKind = 'strategies' | 'generation' | 'chains';

export interface SpecializedOptions {
  kind: SpecializedKind;
  subset: EvalSubset;
  outDir: string;
}

export interface SpecializedReport {
  kind: SpecializedKind;
  subset: EvalSubset;
  version: string;
  corpusVersion: string;
  planned: number;
  strategies?: StrategyEvaluation;
  chains?: ChainComparison;
  generation?: {
    outcomes: GenerationOutcome[];
    required: ReturnType<typeof checkCoverage>['required'];
    diagnosis: ReturnType<typeof checkCoverage>['diagnosis'];
  };
  differences: string[];
}

export function parseSpecializedArgs(argv: readonly string[]): SpecializedOptions {
  let kind: SpecializedKind | undefined;
  let subset: EvalSubset = 'dev';
  let outDir = 'reports/eval/specialized';
  for (const arg of argv) {
    if (arg.startsWith('--kind=')) {
      const value = arg.slice('--kind='.length);
      if (value !== 'strategies' && value !== 'generation' && value !== 'chains') throw new Error('--kind 只支持 strategies、generation 或 chains');
      kind = value;
    } else if (arg.startsWith('--subset=')) {
      const value = arg.slice('--subset='.length);
      if (value !== 'dev' && value !== 'test' && value !== 'all') throw new Error('--subset 只支持 dev、test 或 all');
      subset = value;
    } else if (arg.startsWith('--out=')) {
      outDir = arg.slice('--out='.length);
      if (!outDir) throw new Error('--out 需要目录路径');
    } else {
      throw new Error('未知参数（已脱敏）');
    }
  }
  if (!kind) throw new Error('缺少 --kind=strategies|generation|chains');
  return { kind, subset, outDir };
}

/** 运行专项对照；返回可断言的报告，并把 JSON/Markdown 写到 outDir。 */
export async function runSpecialized(options: SpecializedOptions): Promise<SpecializedReport> {
  const dataset = await readEvaluationDataset();
  const samples = selectSamples(dataset.samples, options.subset);
  const differences: string[] = [];
  let report: SpecializedReport['strategies'];
  let chains: SpecializedReport['chains'];
  let generation: SpecializedReport['generation'];
  const questions: EvalQuestion[] = samples.filter((sample) => sample.kind === 'policy').map((sample) => ({
    sampleId: sample.id, category: sample.category, question: sample.question,
    expectAnswered: sample.expectation.response === 'answered',
    evidenceIds: [...sample.expectation.evidenceIds], keyFacts: [...sample.expectation.keyFacts]
  }));
  if (options.kind === 'strategies' || options.kind === 'chains') {
    // 各组复用自己的内存应用。评测器顺序发题，每次只消费当前请求的实际路线。
    const apps = new Map<string, { app: ReturnType<typeof buildApp>; routes: RetrievalObservation[] }>();
    // 三条链路共用同一替身，固定引用首条候选，避免生成波动影响对照。
    const generate: DeepSeekGenerator = {
      generate: async ({ candidates }) => {
        const first = candidates[0];
        return first
          ? { status: 'answered', faqId: first.faqId, evidenceQuote: first.excerpt, answer: first.excerpt }
          : { status: 'insufficient_evidence' };
      }
    };
    const answer = async (question: EvalQuestion, strategy: CompareStrategy, chain?: PolicyAnswerChain) => {
      const key = `${chain ?? 'preset'}:${strategy}`;
      let group = apps.get(key);
      if (!group) {
        const routes: RetrievalObservation[] = [];
        const app = buildApp({
          config: {
            chatMode: chain ? 'deepseek' : 'preset',
            retrievalStrategy: strategy,
            ...(chain ? { policyAnswerChain: chain } : {}),
            databasePath: ':memory:',
            rerankEnabled: strategy === 'rrf-rerank'
          },
          ...(chain ? { generate } : {}),
          observeRoute: (observation) => routes.push(observation),
          rateLimit: { limit: 100_000, windowMs: 60_000 }
        });
        group = { app, routes };
        apps.set(key, group);
      }
      const { app, routes } = group;
      routes.length = 0;
      const started = performance.now();
      const response = await app.inject({
        method: 'POST',
        url: '/api/chat',
        headers: { host: 'eval.shopcare.test', origin: 'http://eval.shopcare.test' },
        payload: { question: question.question }
      });
      const observation = routes.shift();
      if (!observation) throw new Error(`未观测到检索路线：${question.sampleId}`);
      return { response: response.json<ChatResponse>(), observation, latencyMs: performance.now() - started };
    };
    try {
      if (options.kind === 'strategies') {
        report = await runStrategyEvaluation(questions, {
          strategies: ALL_COMPARE_STRATEGIES,
          version: FAQ_CORPUS_VERSION,
          unavailable: { vector: '未配置向量适配器' },
          answer
        });
        for (const [strategy, reason] of Object.entries(report.degraded)) {
          differences.push(`${strategy}: 未执行（${reason}）`);
        }
      } else {
        chains = await runChainComparison(questions, { strategies: ['rrf-rerank'], version: FAQ_CORPUS_VERSION, answer });
      }
    } finally {
      for (const { app } of apps.values()) await app.close();
    }
  } else {
    const outcomes = await replayGenerations(options.subset);
    const coverage = checkGenerationSubset(outcomes, samples);
    generation = {
      outcomes,
      required: coverage.required,
      diagnosis: coverage.diagnosis
    };
    coverage.required.failures.forEach((line) => differences.push(line));
    coverage.diagnosis.observed.forEach((line) => differences.push(`诊断 ${line}`));
  }

  const result: SpecializedReport = {
    kind: options.kind,
    subset: options.subset,
    version: dataset.version,
    corpusVersion: FAQ_CORPUS_VERSION,
    planned: options.kind === 'generation' ? samples.filter((sample) => sample.kind === 'generation').length : questions.length,
    ...(report ? { strategies: report } : {}),
    ...(chains ? { chains } : {}),
    ...(generation ? { generation } : {}),
    differences
  };
  mkdirSync(options.outDir, { recursive: true });
  const base = `${options.kind}-${options.subset}`;
  const jsonFile = `${base}.json`;
  writeFileSync(resolve(options.outDir, jsonFile), `${JSON.stringify(result, null, 2)}\n`, 'utf8');
  const header = `- 数据集版本：${dataset.version}\n\n`;
  let markdown: string;
  if (report) markdown = header + formatStrategyEvaluation(report, jsonFile);
  else if (chains) markdown = header + formatChainComparison(chains, jsonFile);
  else markdown = renderGenerationMarkdown(result);
  writeFileSync(resolve(options.outDir, `${base}.md`), `${markdown}\n`, 'utf8');
  return result;
}

function renderGenerationMarkdown(report: SpecializedReport): string {
  const generation = report.generation;
  if (!generation) return `# ${report.kind} ${report.subset}\n`;
  const lines = [
    `# 生成样本专项回放（${report.subset}）`,
    '',
    `- 数据集版本：${report.version}；语料版本：${report.corpusVersion}`,
    `- 必测：${generation.required.passed}/${generation.required.total} 通过`,
    ...generation.required.failures.map((failure) => `- 必测失败：${failure}`),
    `- 诊断样本：${generation.diagnosis.observed.join('，') || '无'}`,
    '',
    '| 样本 ID | 子集 | 状态 | 引用 | 结论 |',
    '| --- | --- | --- | --- | --- |'
  ];
  for (const row of generation.outcomes) {
    lines.push(`| ${row.sampleId} | ${row.subset} | ${row.status} | ${row.evidenceId ?? '无'} | ${row.passed ? '通过' : row.failures.join('；')} |`);
  }
  return lines.join('\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const options = parseSpecializedArgs(process.argv.slice(2));
    const result = await runSpecialized(options);
    const failed = result.generation && (result.generation.required.passed !== result.generation.required.total || result.generation.required.failures.length > 0);
    process.stdout.write(
      `专项 ${result.kind}（${result.subset}）：预定 ${result.planned}${result.generation ? `；必测 ${result.generation.required.passed}/${result.generation.required.total}` : ''}\n`
    );
    for (const failure of result.generation?.required.failures ?? []) process.stderr.write(`${failure}\n`);
    if (failed) process.exitCode = 1;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`专项评测失败：${message}\n`);
    process.exitCode = 1;
  }
}
