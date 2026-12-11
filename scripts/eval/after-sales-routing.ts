import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { buildApp } from '../../src/server/app.js';
import { createHandoffClassifier } from '../../src/server/chat/handoff-classifier.js';
import { loadLocalEnv } from '../../src/server/config.js';
import { createDeepSeekClient, DEFAULT_MODEL } from '../../src/server/deepseek/client.js';
import { FAQ_CORPUS_VERSION } from '../../src/server/faq/corpus.js';
import { createRecordingTracer, type TraceRecord } from '../../src/server/tracing/index.js';

const HOST = 'after-sales-eval.shopcare.test';
const headers = { host: HOST, origin: 'http://' + HOST };

const caseSchema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9-]{0,79}$/u),
  question: z.string().trim().min(1),
  capability: z.enum(['policy', 'order_query', 'handoff', 'exchange', 'address']),
  source: z.string().regex(/^faq-[a-z0-9-]+$/u).optional(),
  direct: z.boolean().optional(),
  cache: z.enum(['cold', 'warm']).optional(),
  setup: z.enum(['claim', '查订单', '我要换货']).optional()
}).strict();

const datasetSchema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9-]{0,79}$/u),
  cases: z.array(caseSchema).min(1)
}).strict().refine(({ cases }) => new Set(cases.map(({ id }) => id)).size === cases.length);

type BenchmarkCase = z.infer<typeof caseSchema>;

/** 固定合成话术。只有该对照的审核开关不同，实际模型、检索和状态准备一致。 */
const cases = [
  { id: 'cold-return', question: '退货期限是多久？', capability: 'policy', source: 'faq-return-window', cache: 'cold' },
  { id: 'cold-exchange', question: '换货期限是多久？', capability: 'policy', source: 'faq-exchange-window', cache: 'cold' },
  { id: 'no-cache', question: '退货邮费谁承担？', capability: 'policy', source: 'faq-return-shipping' },
  { id: 'warm', question: '退货期限是多久？', capability: 'policy', source: 'faq-return-window', cache: 'warm' },
  { id: 'direct', question: '退货期限是多久？', capability: 'policy', source: 'faq-return-window', direct: true },
  { id: 'registered-only', question: '签收后几天内可以申请退货？', capability: 'policy', source: 'faq-return-window' },
  { id: 'with-order', question: '这个 SC-AB12CD34EF56，退货期限是多久？', capability: 'policy', source: 'faq-return-window', cache: 'cold' },
  { id: 'dual-policy', question: '退货期限是多久？退货邮费谁承担？', capability: 'policy' },
  { id: 'active-exchange', question: '退货期限是多久？', capability: 'policy', source: 'faq-return-window', setup: '我要换货', cache: 'cold' },
  { id: 'pending-order', question: '退货期限是多久？', capability: 'policy', source: 'faq-return-window', setup: '查订单', cache: 'cold' },
  { id: 'policy-context-handoff', question: '知道退货期限了，只想找人工客服。', capability: 'handoff' },
  { id: 'natural-order', question: '能帮我看看我买的东西到哪里了？', capability: 'order_query', setup: 'claim' },
  { id: 'order-context-handoff', question: '这单 SC-AB12CD34EF56 请转人工客服处理', capability: 'handoff' },
  { id: 'order-context-query', question: '帮我看看 SC-AB12CD34EF56 这票包裹送到哪了？', capability: 'order_query', setup: 'claim' }
] satisfies readonly BenchmarkCase[];

async function runCase(
  test: BenchmarkCase,
  enabled: boolean,
  apiKey: string,
  retrievalStrategy: 'bm25' | 'rrf-rerank',
  siliconFlowApiKey?: string
) {
  const base = createHandoffClassifier({ apiKey });
  const generator = createDeepSeekClient({ apiKey });
  const records: TraceRecord[] = [];
  let classification = 0;
  let generation = 0;
  const store = new Map<string, string>();
  const app = buildApp({
    config: {
      chatMode: 'deepseek',
      deepseekApiKey: apiKey,
      retrievalStrategy,
      rerankEnabled: retrievalStrategy === 'rrf-rerank',
      siliconFlowApiKey,
      databasePath: ':memory:',
      policyAnswerChain: 'simplified',
      policyPreclassificationEnabled: enabled,
      ...(test.direct ? { directAnswer: { enabled: true } } : {}),
      ...(test.cache ? {
        answerCache: { enabled: true, url: 'redis://in-memory', ttlMs: 60_000, timeoutMs: 50, namespace: 'routing-eval' }
      } : {})
    },
    tracer: createRecordingTracer({ sink: { record: (record) => records.push(record) } }),
    handoffClassifier: {
      async classify(input) {
        classification++;
        return base.classify(input);
      }
    },
    generate: {
      async generate(input) {
        generation++;
        return generator.generate(input);
      }
    },
    answerCacheStore: {
      async get(key) { return store.get(key); },
      async set(key, value) { store.set(key, value); }
    }
  });
  try {
    let cookie: string | undefined;
    if (test.setup) {
      const claimed = await app.inject({ method: 'POST', url: '/api/demo/session', headers });
      const raw = claimed.headers['set-cookie'];
      cookie = (Array.isArray(raw) ? raw[0] : raw)?.split(';')[0];
      if (!cookie) throw new Error('合成会话初始化失败。');
    }
    const ask = (question: string) => app.inject({
      method: 'POST',
      url: '/api/chat',
      headers: { ...headers, ...(cookie ? { cookie } : {}) },
      payload: { question }
    });
    if (test.setup && test.setup !== 'claim') await ask(test.setup);
    if (test.cache === 'warm') await ask(test.question);
    classification = 0;
    generation = 0;
    const started = performance.now();
    const response = await ask(test.question);
    const latencyMs = Math.round(performance.now() - started);
    const trace = records.at(-1);
    const body = response.json<{ status: string; source?: { id: string } }>();
    const reused = body.status === 'answered' && (
      trace?.attributes.mode === 'direct' ||
      trace?.spans.some((span) => span.name === 'cache.lookup' && span.attributes.decision === 'hit')
    );
    const path = reused ? 'reused'
      : trace?.spans.some((span) => span.attributes.reason === 'audited_policy_question')
        ? 'skip-classification' : 'standard';
    return {
      id: test.id,
      capability: trace?.attributes.capability,
      status: body.status,
      retrievalRoute: trace?.spans.find((span) => span.name === 'retrieval.candidates')?.attributes.actualRoute,
      correctRoute: response.statusCode < 400 &&
        trace?.attributes.capability === test.capability &&
        (test.capability !== 'handoff' || body.status === 'handoff'),
      correctSource: test.source === undefined ? null : test.source === body.source?.id,
      classification,
      generation,
      path,
      latencyMs
    };
  } finally {
    await app.close();
  }
}

type Row = Awaited<ReturnType<typeof runCase>>;

function summary(rows: Row[]) {
  const classified = rows.reduce((total, row) => total + row.classification, 0);
  const generated = rows.reduce((total, row) => total + row.generation, 0);
  const n = rows.length;
  const latency = rows.map((row) => row.latencyMs).sort((a, b) => a - b);
  const cited = rows.filter((row) => row.correctSource !== null);
  return {
    rounds: n,
    classificationCalls: classified,
    generationCalls: generated,
    callsPer100: {
      classification: Math.round(100 * classified / n),
      generation: Math.round(100 * generated / n),
      total: Math.round(100 * (classified + generated) / n)
    },
    misroutes: rows.filter((row) => !row.correctRoute).length,
    correctSources: cited.filter((row) => row.correctSource).length,
    sourceCases: cited.length,
    p95Ms: latency[Math.ceil(n * 0.95) - 1],
    actualRetrievalRoutes: [...new Set(rows.flatMap((row) => row.retrievalRoute ?? []))],
    paths: Object.fromEntries(['reused', 'skip-classification', 'standard'].map((path) => {
      const selected = rows.filter((row) => row.path === path);
      return [path, {
        rounds: selected.length,
        misroutes: selected.length === 0 ? null : selected.filter((row) => !row.correctRoute).length
      }];
    }))
  };
}

async function main() {
  const { values } = parseArgs({ options: { dataset: { type: 'string' } } });
  const dataset = values.dataset
    ? datasetSchema.parse(JSON.parse(readFileSync(resolve(values.dataset), 'utf8')))
    : { id: 'after-sales-routing-v1', cases };
  loadLocalEnv(resolve(process.cwd(), '.env'));
  const apiKey = process.env.DEEPSEEK_API_KEY?.trim();
  if (!apiKey) throw new Error('路线对照需要服务端 DEEPSEEK_API_KEY。');
  const siliconFlowApiKey = process.env.SILICONFLOW_API_KEY?.trim();
  const strategy = siliconFlowApiKey ? 'rrf-rerank' : 'bm25';
  const baseline: Row[] = [];
  const candidate: Row[] = [];
  for (const test of dataset.cases) {
    baseline.push(await runCase(test, false, apiKey, strategy, siliconFlowApiKey));
    candidate.push(await runCase(test, true, apiKey, strategy, siliconFlowApiKey));
  }
  process.stdout.write(JSON.stringify({
    dataset: dataset.id,
    corpus: FAQ_CORPUS_VERSION,
    model: DEFAULT_MODEL,
    strategy,
    baseline: summary(baseline),
    candidate: summary(candidate),
    rows: { baseline, candidate }
  }, null, 2) + '\n');
}

main().catch(() => {
  process.stderr.write('真实路线对照运行失败，请检查模型服务和本地运行环境。\n');
  process.exitCode = 1;
});
