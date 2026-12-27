import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { buildApp } from '../../src/server/app.js';
import { createHandoffClassifier } from '../../src/server/chat/handoff-classifier.js';
import { loadLocalEnv } from '../../src/server/config.js';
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

const HOST = 'after-sales-eval.shopcare.test';
const headers = { host: HOST, origin: `http://${HOST}` };
const SILICONFLOW_EMBEDDING_ENDPOINT = 'https://api.siliconflow.cn/v1/embeddings';
const SILICONFLOW_RERANK_ENDPOINT = 'https://api.siliconflow.cn/v1/rerank';
const DEFAULT_EMBEDDING_MODEL = 'BAAI/bge-large-zh-v1.5';
const DEFAULT_RERANK_MODEL = 'BAAI/bge-reranker-v2-m3';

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

interface AuthorizedFetches {
  deepseekFetch: typeof fetch;
  embeddingFetch: typeof fetch;
  rerankFetch: typeof fetch;
}

async function runCase(
  test: BenchmarkCase,
  enabled: boolean,
  apiKey: string,
  retrievalStrategy: 'bm25' | 'rrf-rerank',
  siliconFlowApiKey: string | undefined,
  fetches: AuthorizedFetches
) {
  const base = createHandoffClassifier({
    apiKey,
    model: DEFAULT_MODEL,
    fetchImpl: fetches.deepseekFetch
  });
  const generator = createDeepSeekClient({
    apiKey,
    model: DEFAULT_MODEL,
    fetchImpl: fetches.deepseekFetch
  });
  const records: TraceRecord[] = [];
  let classification = 0;
  let generation = 0;
  const store = new Map<string, string>();
  const embeddingClient = siliconFlowApiKey
    ? createSiliconFlowEmbeddings({
        apiKey: siliconFlowApiKey,
        model: DEFAULT_EMBEDDING_MODEL,
        fetchImpl: fetches.embeddingFetch
      })
    : undefined;
  const rerankClient = siliconFlowApiKey
    ? createSiliconFlowRerank({
        apiKey: siliconFlowApiKey,
        model: DEFAULT_RERANK_MODEL,
        fetchImpl: fetches.rerankFetch
      })
    : undefined;
  const app = buildApp({
    ...(embeddingClient ? { embeddingClient } : {}),
    ...(rerankClient ? { rerankClient } : {}),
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
    let path: 'reused' | 'skip-classification' | 'standard' = 'standard';
    if (reused) path = 'reused';
    else if (trace?.spans.some((span) => span.attributes.reason === 'audited_policy_question')) {
      path = 'skip-classification';
    }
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

/** 授权先于 .env、自定义题集读取和客户端构造；自定义题集只按摘要读取。 */
export function buildAfterSalesRoutingPlan(argv: readonly string[]): {
  plan: ExternalCallPlan;
  confirmArgs: ReturnType<typeof parseConfirmArgs>;
  datasetPath?: string;
  datasetDigest?: string;
} {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      dataset: { type: 'string' },
      'dataset-digest': { type: 'string' },
      cases: { type: 'string' },
      'max-calls': { type: 'string' },
      'confirm-budget': { type: 'boolean' },
      'confirm-digest': { type: 'string' }
    },
    strict: true,
    allowPositionals: false
  });
  const confirmArgs = parseConfirmArgs(argv);
  const maxArg = argv.find((arg) => arg.startsWith('--max-calls='));
  const maxCalls = Number(maxArg?.slice('--max-calls='.length));
  if (!maxArg || !Number.isSafeInteger(maxCalls) || maxCalls < 1) {
    throw new Error('必须显式传入 --max-calls=<正整数> 后才能确认售后路由对照预算');
  }
  const plannedCases = values.cases === undefined ? cases.length : Number(values.cases);
  if (!Number.isSafeInteger(plannedCases) || plannedCases < 1) {
    throw new Error('--cases 需要正整数');
  }
  if (values.dataset !== undefined) {
    if (values.cases === undefined) {
      throw new Error('自定义数据集需显式提供 --cases=<数量>，以便在读取题面前冻结最低预算');
    }
    if (!values['dataset-digest'] || !/^[0-9a-f]{64}$/.test(values['dataset-digest'])) {
      throw new Error('自定义数据集需先提供 --dataset-digest=<sha256>，授权通过后才读取题集');
    }
  } else if (values['dataset-digest'] !== undefined) {
    throw new Error('默认合成题集不接受 --dataset-digest');
  }
  const plan: ExternalCallPlan = {
    entry: 'eval:after-sales-routing',
    suite: 'after-sales-routing',
    steps: ['classify', 'generate', 'embedding', 'rerank'],
    candidates: ['baseline', 'candidate'],
    providers: ['deepseek', 'siliconflow'],
    models: [DEFAULT_MODEL, DEFAULT_EMBEDDING_MODEL, DEFAULT_RERANK_MODEL],
    // 自定义题集只以调用方声明的摘要入计划；读取并校验真实文件发生在授权之后。
    datasetDigest: values['dataset-digest'] ?? contentDigest(cases),
    maxCalls,
    minRequiredCalls: plannedCases * 2
  };
  return {
    plan,
    confirmArgs,
    ...(values.dataset !== undefined ? { datasetPath: values.dataset } : {}),
    ...(values['dataset-digest'] !== undefined ? { datasetDigest: values['dataset-digest'] } : {})
  };
}

export interface AfterSalesRoutingDeps {
  /** 测试注入的环境；提供时不读取 .env。 */
  env?: NodeJS.ProcessEnv;
  /** 测试注入的受控底层传输；只用于授权、端点与额度校验之后的真实发送。 */
  fetchImpl?: typeof fetch;
  stdout?: (text: string) => void;
}

/**
 * 执行原参数售后路由对照。授权与计划摘要校验先于 .env/凭证读取、自定义题集读取和客户端构造；
 * 两侧共用同一预算账本与授权出口，输出只含路线、调用计数和聚合，不写问句正文。
 */
export async function runAfterSalesRouting(
  argv: readonly string[],
  deps: AfterSalesRoutingDeps = {}
) {
  const authorizedPlan = buildAfterSalesRoutingPlan(argv);
  const authorization = authorizeExternalPlan(authorizedPlan.plan, authorizedPlan.confirmArgs);
  const budget = new ExternalCallBudget(authorization.maxCalls);
  const env = deps.env ?? (() => {
    // 与正式服务一样优先读取仓库根目录 .env；容器环境变量仍然优先。
    loadLocalEnv(resolve(process.cwd(), '.env'));
    return process.env;
  })();
  let dataset: z.infer<typeof datasetSchema> = { id: 'after-sales-routing-v1', cases };
  if (authorizedPlan.datasetPath) {
    const raw = readFileSync(resolve(authorizedPlan.datasetPath));
    const actual = createHash('sha256').update(raw).digest('hex');
    if (actual !== authorizedPlan.datasetDigest) {
      throw new Error('数据集摘要与授权计划不一致，未发出任何请求');
    }
    dataset = datasetSchema.parse(JSON.parse(raw.toString('utf8')));
  }
  const apiKey = env.DEEPSEEK_API_KEY?.trim();
  if (!apiKey) throw new Error('路线对照需要服务端 DEEPSEEK_API_KEY。');
  const siliconFlowApiKey = env.SILICONFLOW_API_KEY?.trim();
  const strategy = siliconFlowApiKey ? 'rrf-rerank' : 'bm25';
  const upstream = deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {};
  const deepseekFetch = createAuthorizedFetch({
    budget,
    provider: 'deepseek',
    model: DEFAULT_MODEL,
    endpoints: [DEEPSEEK_ENDPOINT],
    ...upstream
  });
  const embeddingFetch = createAuthorizedFetch({
    budget,
    provider: 'siliconflow',
    model: DEFAULT_EMBEDDING_MODEL,
    endpoints: [SILICONFLOW_EMBEDDING_ENDPOINT],
    ...upstream
  });
  const rerankFetch = createAuthorizedFetch({
    budget,
    provider: 'siliconflow',
    model: DEFAULT_RERANK_MODEL,
    endpoints: [SILICONFLOW_RERANK_ENDPOINT],
    ...upstream
  });
  const fetches: AuthorizedFetches = { deepseekFetch, embeddingFetch, rerankFetch };
  const baseline: Row[] = [];
  const candidate: Row[] = [];
  for (const test of dataset.cases) {
    baseline.push(await runCase(test, false, apiKey, strategy, siliconFlowApiKey, fetches));
    candidate.push(await runCase(test, true, apiKey, strategy, siliconFlowApiKey, fetches));
  }
  const forDigest = {
    dataset: dataset.id,
    corpus: FAQ_CORPUS_VERSION,
    model: DEFAULT_MODEL,
    strategy,
    baseline: summary(baseline),
    candidate: summary(candidate),
    rows: { baseline, candidate }
  };
  const write = deps.stdout ?? ((text: string) => { process.stdout.write(text); });
  write(`${JSON.stringify(forDigest, null, 2)}\n`);
  return forDigest;
}

async function main() {
  await runAfterSalesRouting(process.argv.slice(2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : '真实路线对照运行失败，请检查模型服务和本地运行环境。';
    process.stderr.write(`真实路线对照失败：${message}\n`);
    process.exitCode = 1;
  });
}
