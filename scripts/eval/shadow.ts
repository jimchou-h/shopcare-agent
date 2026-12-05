import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/server/app.js';
import { FAQ_CORPUS_VERSION } from '../../src/server/faq/corpus.js';
import type { ChatResponse } from '../../src/shared/chat.js';
import type { ShadowVerdict } from '../../src/server/policy-intent/shadow.js';
import {
  shadowDatasetSchema,
  type ShadowDataset,
  type ShadowSample
} from './shadow-contracts.js';
import { formatShadowMarkdown, runShadowComparison } from './shadow-runner.js';
import { readFile } from 'node:fs/promises';

const HOST = 'shadow-eval.shopcare.test';
const ORIGIN = `http://${HOST}`;

export interface ShadowCliOptions {
  datasetPath: string;
  outputDir: string;
  subset: 'all' | 'dev' | 'test';
  budgetMs: number;
}

export function parseArgs(argv: readonly string[]): ShadowCliOptions {
  const options: ShadowCliOptions = {
    datasetPath: 'scripts/eval/dataset/shadow-v1.json',
    outputDir: 'reports/eval/shadow',
    subset: 'all',
    budgetMs: 200
  };
  for (const arg of argv) {
    if (arg.startsWith('--dataset=')) {
      options.datasetPath = arg.slice('--dataset='.length);
    } else if (arg.startsWith('--out=')) {
      options.outputDir = arg.slice('--out='.length);
    } else if (arg.startsWith('--subset=')) {
      const value = arg.slice('--subset='.length);
      if (value !== 'all' && value !== 'dev' && value !== 'test') {
        throw new Error('--subset 只支持 all、dev 或 test。');
      }
      options.subset = value;
    } else if (arg.startsWith('--budget-ms=')) {
      const value = Number(arg.slice('--budget-ms='.length));
      if (!Number.isFinite(value) || value <= 0) {
        throw new Error('--budget-ms 只支持正数。');
      }
      options.budgetMs = value;
    } else {
      throw new Error(`未知评测参数：${arg}`);
    }
  }
  return options;
}

async function loadDataset(path: string): Promise<ShadowDataset> {
  const raw: unknown = JSON.parse(await readFile(path, 'utf8'));
  const parsed = shadowDatasetSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ');
    throw new Error(`影子题集未通过契约校验：${issues}`);
  }
  return parsed.data;
}

/**
 * 评测替身只从本轮候选中逐字引用；计划调用与影子链路接收同一份候选。
 * 真实模型的复评由独立评测侧在受控实例进行，脚本默认不读取任何 Key。
 */
function createGenerator() {
  return {
    generate: async ({ candidates }: { candidates: readonly { faqId: string; excerpt: string }[] }) => {
      const first = candidates[0];
      if (!first) {
        return { status: 'insufficient_evidence' as const };
      }
      return {
        status: 'answered' as const,
        faqId: first.faqId,
        evidenceQuote: first.excerpt,
        answer: first.excerpt
      };
    }
  };
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const dataset = await loadDataset(options.datasetPath);
  let routes: Array<{
    route: Parameters<import('../../src/server/chat/retrieval-route.js').RouteObserver>[0]['route'];
    degraded: boolean;
    requested: Parameters<import('../../src/server/chat/retrieval-route.js').RouteObserver>[0]['requested'];
    candidates: string[];
    retrievalMs: number;
  }> = [];
  let verdicts: ShadowVerdict[] = [];
  const app = buildApp({
    config: {
      chatMode: 'deepseek',
      retrievalStrategy: 'rrf-rerank',
      databasePath: ':memory:'
    },
    generate: createGenerator(),
    observeRoute: (observation) => {
      routes.push({
        route: observation.route,
        degraded: observation.degraded,
        requested: observation.requested,
        candidates: [...observation.candidates],
        retrievalMs: observation.retrievalMs
      });
    },
    shadowIntent: {
      enabled: true,
      observe: (verdict) => verdicts.push(verdict)
    },
    rateLimit: { limit: 100_000, windowMs: 60_000 }
  });

  try {
    const comparison = await runShadowComparison({
      dataset,
      subset: options.subset,
      budgetMs: options.budgetMs,
      answer: async (sample: ShadowSample): Promise<import('./shadow-contracts.js').ShadowAnswer> => {
        routes = [];
        verdicts = [];
        const started = performance.now();
        const response = await app.inject({
          method: 'POST',
          url: '/api/chat',
          headers: { host: HOST, origin: ORIGIN },
          payload: { question: sample.question }
        });
        return {
          response: response.json<ChatResponse>(),
          observation: {
            route: routes[0]?.route ?? 'rrf-rerank',
            degraded: routes[0]?.degraded ?? false,
            requested: routes[0]?.requested ?? 'rrf-rerank',
            candidates: routes[0]?.candidates ?? [],
            retrievalMs: routes[0]?.retrievalMs ?? 0
          },
          shadow: verdicts[0],
          latencyMs: performance.now() - started
        };
      }
    });
    comparison.run.corpusVersion = FAQ_CORPUS_VERSION;
    comparison.run.codeVersion = process.env.GIT_SHA?.trim() || 'local';

    mkdirSync(resolve(options.outputDir), { recursive: true });
    const jsonPath = resolve(options.outputDir, 'shadow-comparison.json');
    const markdownPath = resolve(options.outputDir, 'shadow-comparison.md');
    writeFileSync(jsonPath, `${JSON.stringify(comparison, null, 2)}\n`);
    writeFileSync(markdownPath, `${formatShadowMarkdown(comparison)}\n`);
    process.stdout.write(`${formatShadowMarkdown(comparison)}\n`);
    process.stdout.write(`聚合报告：${jsonPath}\n`);
  } finally {
    await app.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`影子评测失败：${message}\n`);
    process.exitCode = 1;
  });
}
