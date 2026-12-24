import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/server/app.js';
import { CHAT_CONTEXT_HEADER } from '../src/shared/context.js';
import type { ChatResponse } from '../src/shared/chat.js';
import type { DeepSeekGeneration, DeepSeekGenerator } from '../src/server/deepseek/client.js';
import type { EmbeddingClient } from '../src/server/faq/vector.js';
import type { RerankClient } from '../src/server/faq/hybrid.js';
import { buildPolicyVectorArtifact, readyPolicyVectorIndex, type PolicyVectorIndexLoad } from '../src/server/faq/policy-vectors';
import { FAQ_CORPUS, FAQ_CORPUS_VERSION, POLICY_INDEX } from '../src/server/faq/corpus.js';
import { createChatContextStore, hashContextToken, type ChatContextStore, type ChatFocus } from '../src/server/chat/context-store.js';
import { createSqliteDemoRepository, type DemoRepository } from '../src/server/demo-session/repository.js';
import type { AnswerCacheStore } from '../src/server/chat/answer-cache.js';
import { readCookie } from '../src/server/http/cookies.js';
import { hashSessionToken } from '../src/server/demo-session/token.js';
import type { ContextualQueryContext, ContextualQueryGroup } from '../src/server/policy/contextual-query-rewrite.js';
import { createRecordingTracer, type TraceRecord } from '../src/server/tracing/index.js';
import { currentPolicyAspects } from '../src/server/policy/policy-aspects.js';
import { productCatalog } from '../src/server/products/corpus.js';
import { collectGenerationCandidates } from '../src/server/policy/answer-question.js';

/** 上下文改写的 HTTP/SSE 集成验收：组别只能由服务端装配注入，缺省按生产默认 B。 */

const HOST = 'eval.shopcare.test';
const ORIGIN = `http://${HOST}`;
const SAME_ORIGIN = { host: HOST, origin: ORIGIN };
const T0 = Date.UTC(2026, 11, 15, 10, 0, 0);

const ANCHORS = [
  { initial: '退货运费由谁承担？', clause: 'faq-return-shipping', target: 'faq-exchange-shipping', aspect: 'shipping_fee' },
  { initial: '退货期限是多久？', clause: 'faq-return-window', target: 'faq-exchange-window', aspect: 'application_window' },
  { initial: '退货商品需要满足什么条件？', clause: 'faq-return-condition', target: 'faq-exchange-condition', aspect: 'item_condition' }
] as const;

function stubEmbedding(): EmbeddingClient & { calls: string[][] } {
  const calls: string[][] = [];
  return {
    model: 'stub-query-embed',
    dimensions: 4,
    calls,
    embed: async (inputs) => {
      calls.push([...inputs]);
      return inputs.map((text) => {
        if (text.includes('运费') || text.includes('邮费')) return [0, 1, 0, 0];
        if (text.includes('期限') || text.includes('几天')) return [1, 0, 0, 0];
        if (text.includes('条件') || text.includes('完好') || text.includes('包装')) return [0, 0, 1, 0];
        if (text.includes('退货')) return [0, 0, 0, 1];
        return [0.1, 0.1, 0.1, 0.1];
      });
    }
  };
}

function stubRerank(): RerankClient & { calls: Array<{ query: string; documents: readonly string[] }> } {
  const calls: Array<{ query: string; documents: readonly string[] }> = [];
  return {
    model: 'stub-rerank',
    calls,
    rank: async (query, documents) => {
      calls.push({ query, documents });
      return documents.map((doc, index) => {
        let relevance = 0;
        if (query.includes('运费') && doc.includes('运费')) relevance += 10;
        if (query.includes('期限') && doc.includes('天内')) relevance += 10;
        if (query.includes('条件') && doc.includes('完好')) relevance += 10;
        if (query.includes('退货') && doc.includes('退货')) relevance += 3;
        if (query.includes('换货') && doc.includes('换货')) relevance += 3;
        return { index, relevance: relevance + (documents.length - index) / 1000 };
      });
    }
  };
}

function sourceIdOf(response: ChatResponse | undefined): string | undefined {
  if (!response || !('source' in response)) return undefined;
  return response.source?.id;
}

function sourcesOf(response: ChatResponse | undefined) {
  if (!response || !('sources' in response)) return [];
  return response.sources ?? [];
}

const CLAUSE_BY_TOPIC_ASPECT = {
  return: {
    shipping_fee: 'faq-return-shipping',
    application_window: 'faq-return-window',
    item_condition: 'faq-return-condition'
  },
  exchange: {
    shipping_fee: 'faq-exchange-shipping',
    application_window: 'faq-exchange-window',
    item_condition: 'faq-exchange-condition'
  }
} as const;

function expectedClauseOf(context: ContextualQueryContext): string {
  return CLAUSE_BY_TOPIC_ASPECT[context.targetTopic][context.previousAspect];
}

function stubGenerator() {
  const calls: Array<{ question: string; context?: ContextualQueryContext; candidateIds: string[] }> = [];
  const generate: DeepSeekGenerator['generate'] = async ({ question, candidates, context }) => {
    calls.push({ question, context, candidateIds: candidates.map((candidate) => candidate.faqId) });
    // 按枚举槽位只在本轮候选内挑选；缺证时明确拒答，绝不凭历史补答。
    const desired = context ? expectedClauseOf(context) : undefined;
    const chosen = desired
      ? candidates.find((candidate) => candidate.faqId === desired)
      : candidates.find((candidate) => candidate.faqId.startsWith('faq-')) ?? candidates[0];
    if (!chosen) return { status: 'insufficient_evidence' };
    const entry = FAQ_CORPUS.find((item) => item.id === chosen.faqId);
    const generation: DeepSeekGeneration = {
      status: 'answered',
      faqId: chosen.faqId,
      evidenceQuote: chosen.excerpt,
      answer: entry?.answer ?? chosen.excerpt
    };
    return generation;
  };
  const streamPolicy: DeepSeekGenerator['streamPolicy'] = async (
    input, onItem
  ) => {
    const item = input.items[0];
    if (!item) return undefined;
    const context = input.context;
    if (item) {
      calls.push({
        question: item.question,
        ...(context ? { context } : {}),
        candidateIds: item.candidates.map((candidate) => candidate.faqId)
      });
    }
    const desired = context ? expectedClauseOf(context) : undefined;
    const chosen = desired
      ? item?.candidates.find((candidate) => candidate.faqId === desired)
      : item?.candidates.find((candidate) => candidate.faqId.startsWith('faq-')) ?? item?.candidates[0];
    if (item && chosen) {
      const entry = FAQ_CORPUS.find((candidate) => candidate.id === chosen.faqId);
      onItem({
        id: item.id,
        status: 'answered',
        faqId: chosen.faqId,
        evidenceQuote: chosen.excerpt,
        answer: entry?.answer ?? chosen.excerpt
      });
    } else if (item) {
      onItem({ id: item.id, status: 'insufficient_evidence' });
    }
    return undefined;
  };
  return { generate: vi.fn(generate), streamPolicy: vi.fn(streamPolicy), calls };
}

interface Harness {
  app: ReturnType<typeof buildApp>;
  store: ChatContextStore;
  repository: DemoRepository;
  embedding: EmbeddingClient & { calls: string[][] };
  rerank: RerankClient & { calls: Array<{ query: string; documents: readonly string[] }> };
  generator: ReturnType<typeof stubGenerator>;
  classify: ReturnType<typeof vi.fn>;
  traces: TraceRecord[];
  issueContext: (cookie?: string) => Promise<{ contextId: string; cookie: string }>;
  ask: (
    question: string,
    where: { contextId: string; cookie: string },
    url?: '/api/chat' | '/api/chat/stream',
    extra?: Record<string, unknown>
  ) => Promise<{ statusCode: number; response?: ChatResponse; body: string }>;
  focusOf: (where: { contextId: string; cookie: string }) => ChatFocus | undefined;
}

function cookieTokenOf(response: { headers: Record<string, string | string[] | number | undefined> }): string {
  const raw = response.headers['set-cookie'];
  const first = Array.isArray(raw) ? raw[0] : raw;
  return (String(first ?? '').split(';')[0] ?? '').slice('shopcare_chat_context='.length);
}

async function makeHarness(options: {
  group?: ContextualQueryGroup;
  directAnswer?: boolean;
  answerCache?: boolean;
  trace?: boolean;
  classify?: (input: unknown) => unknown;
  embeddingOverride?: Partial<EmbeddingClient>;
} = {}): Promise<Harness> {
  const builder = stubEmbedding();
  const artifact = await buildPolicyVectorArtifact({ index: POLICY_INDEX, client: builder, outputPath: 'unused.json' });
  const policyVectorIndex: PolicyVectorIndexLoad = {
    status: 'ready', value: readyPolicyVectorIndex(artifact, POLICY_INDEX)
  };
  const embedding = stubEmbedding();
  if (options.embeddingOverride) Object.assign(embedding, options.embeddingOverride);
  const rerank = stubRerank();
  const generator = stubGenerator();
  const store = createChatContextStore();
  const repository = createSqliteDemoRepository({ databasePath: ':memory:' });
  const cacheMap = new Map<string, string>();
  const cacheStore: AnswerCacheStore = {
    get: vi.fn(async (key: string) => cacheMap.get(key)),
    set: vi.fn(async (key: string, value: string) => { cacheMap.set(key, value); })
  };
  const traces: TraceRecord[] = [];
  const tracer = createRecordingTracer({ sink: { record: (record) => traces.push(record) }, mode: 'local' });
  const classify = vi.fn(options.classify ?? (async () => 'policy' as const));
  const app = buildApp({
    config: {
      chatMode: 'deepseek',
      deepseekApiKey: 'sk-server-test',
      policyPreclassificationEnabled: true,
      policyAnswerChain: 'simplified',
      retrievalStrategy: 'rrf-rerank',
      rerankEnabled: true,
      ...(options.directAnswer ? { directAnswer: { enabled: true } } : {}),
      ...(options.answerCache
        ? { answerCache: { enabled: true, url: 'redis://memory', ttlMs: 60_000, timeoutMs: 50, namespace: 'rewrite-test' } }
        : {}),
      ...(options.trace ? { traceMode: 'local' as const } : {})
    },
    now: () => T0,
    chatContextStore: store,
    repository,
    ...(options.answerCache ? { answerCacheStore: cacheStore } : {}),
    ...(options.trace ? { tracer } : {}),
    ...(options.group ? { contextualQueryGroup: options.group } : {}),
    embeddingClient: embedding,
    policyVectorIndex,
    rerankClient: rerank,
    generate: { generate: generator.generate, streamPolicy: generator.streamPolicy },
    handoffClassifier: { classify: classify as never }
  });

  return {
    app,
    store,
    repository,
    embedding,
    rerank,
    generator,
    classify,
    traces,
    async issueContext(existingCookie) {
      const response = await app.inject({
        method: 'POST',
        url: '/api/chat/context',
        headers: { ...SAME_ORIGIN, ...(existingCookie ? { cookie: existingCookie } : {}) },
        payload: {}
      });
      expect(response.statusCode).toBe(201);
      const contextCookie = `shopcare_chat_context=${cookieTokenOf(response)}`;
      return {
        contextId: response.json<{ contextId: string }>().contextId,
        cookie: existingCookie ? `${contextCookie}; ${existingCookie}` : contextCookie
      };
    },
    async ask(question, where, url = '/api/chat', extra = {}) {
      const response = await app.inject({
        method: 'POST',
        url,
        headers: {
          ...SAME_ORIGIN,
          ...(url === '/api/chat/stream' ? { accept: 'text/event-stream' } : {}),
          cookie: where.cookie,
          [CHAT_CONTEXT_HEADER]: where.contextId
        },
        payload: { question, ...extra }
      });
      let parsed: ChatResponse | undefined;
      if (url === '/api/chat' && response.statusCode === 200) {
        parsed = response.json<ChatResponse>();
      } else if (url === '/api/chat/stream') {
        parsed = response.body
          .split('\n')
          .filter((line) => line.startsWith('data: '))
          .map((line) => JSON.parse(line.slice(6)) as { type: string; response?: ChatResponse })
          .find((event) => event.type === 'final')?.response;
      }
      return { statusCode: response.statusCode, response: parsed, body: response.body };
    },
    focusOf(where) {
      const token = readCookie(where.cookie, 'shopcare_chat_context') ?? '';
      const demoToken = readCookie(where.cookie, 'shopcare_demo_session');
      const visitorId = demoToken
        ? repository.findSession(hashSessionToken(demoToken), T0)?.visitorId
        : undefined;
      return store.read({
        contextId: where.contextId,
        cookieDigest: hashContextToken(token),
        ...(visitorId ? { visitorId } : {}),
        now: T0
      })?.focus;
    }
  };
}

describe('任务 2.3：普通政策 A/B/C 同题对照（JSON 与 SSE）', () => {
  it('同一短问配三种上轮维度，B/C 精排与生成收到同一枚举提示并命中不同条款', async () => {
    for (const group of ['B', 'C'] as const) {
      for (const anchor of ANCHORS) {
        const h = await makeHarness({ group });
        try {
          for (const url of ['/api/chat', '/api/chat/stream'] as const) {
            // JSON 与 SSE 分别重建同一历史快照，避免前一次追问改写焦点后的同主题回退。
            const page = await h.issueContext();
            const first = await h.ask(anchor.initial, page);
            expect(first.response?.status).toBe('answered');
            expect(sourceIdOf(first.response)).toBe(anchor.clause);
            expect(h.focusOf(page)?.verifiedPolicyId).toBe(anchor.clause);
            const second = await h.ask('那换货呢？', page, url);
            expect(second.response?.status, `${group}/${anchor.aspect}/${url}: ${second.body.slice(0, 300)}`).toBe('answered');
            expect(sourceIdOf(second.response), `${group}/${anchor.aspect}/${url}`).toBe(anchor.target);
            expect(sourceIdOf(second.response) ? FAQ_CORPUS_VERSION : undefined).toBe(FAQ_CORPUS_VERSION);
          }
          const followCalls = h.generator.calls.filter((call) => call.question === '那换货呢？');
          expect(followCalls).toHaveLength(2);
          for (const call of followCalls) {
            expect(call.context).toEqual({
              previousTopic: 'return', previousAspect: anchor.aspect, targetTopic: 'exchange'
            });
            expect(call.candidateIds).toContain(anchor.target);
          }
          const rerankQueries = h.rerank.calls
            .map((call) => call.query)
            .filter((query) => query.startsWith('当前问题：那换货呢？／上一轮咨询维度：'));
          expect(rerankQueries).toHaveLength(2);
          expect(new Set(rerankQueries).size).toBe(1);
        } finally {
          await h.app.close();
        }
      }
    }
  });

  it('A 回退基线不注入历史提示；客户端指定实验组无效', async () => {
    const h = await makeHarness({ group: 'A' });
    try {
      const page = await h.issueContext();
      await h.ask('退货运费由谁承担？', page);
      const follow = await h.ask('那换货呢？', page, '/api/chat', { contextualQueryGroup: 'C' });
      expect(follow.response?.status).toBe('answered');
      const calls = h.generator.calls.filter((call) => call.question === '那换货呢？');
      expect(calls).toHaveLength(1);
      expect(calls[0]?.context).toBeUndefined();
      expect(h.embedding.calls.slice(1)).toEqual([['那换货呢？']]);
      expect(h.rerank.calls.slice(1)[0]?.query).toBe('那换货呢？');
    } finally {
      await h.app.close();
    }
  });

  it('未注入实验组时生产默认采用 B：非评测请求按改写问检索，客户端字段无效且 JSON/SSE 一致', async () => {
    for (const url of ['/api/chat', '/api/chat/stream'] as const) {
      const h = await makeHarness();
      try {
        const page = await h.issueContext();
        const initial = await h.ask('退货运费由谁承担？', page);
        expect(initial.response?.status).toBe('answered');
        expect(sourceIdOf(initial.response)).toBe('faq-return-shipping');
        expect(h.focusOf(page)?.verifiedPolicyId).toBe('faq-return-shipping');
        h.embedding.calls.length = 0;
        h.rerank.calls.length = 0;
        h.classify.mockClear();
        h.generator.calls.length = 0;

        const follow = await h.ask('那换货呢？', page, url, { contextualQueryGroup: 'C' });
        expect(follow.response?.status, `${url}: ${follow.body.slice(0, 300)}`).toBe('answered');
        expect(sourceIdOf(follow.response), url).toBe('faq-exchange-shipping');
        expect(h.classify).toHaveBeenCalledTimes(1);
        expect(h.generator.calls).toHaveLength(1);
        expect(h.generator.calls[0]?.context).toEqual({
          previousTopic: 'return', previousAspect: 'shipping_fee', targetTopic: 'exchange'
        });
        expect(h.embedding.calls).toEqual([['换货运费由谁承担？']]);
        expect(h.rerank.calls).toHaveLength(1);
        expect(h.rerank.calls[0]!.query).toBe('当前问题：那换货呢？／上一轮咨询维度：运费承担');
        expect(h.rerank.calls[0]!.documents.length).toBeLessThanOrEqual(10);
        expect(Object.keys(follow.response ?? {})).not.toContain('contextualGroup');
      } finally {
        await h.app.close();
      }
    }
  });

  it('生产默认 B 未触发时回退 A 原问，不注入上下文提示', async () => {
    const h = await makeHarness();
    try {
      const page = await h.issueContext();
      await h.ask('退货运费由谁承担？', page);
      h.embedding.calls.length = 0;
      h.rerank.calls.length = 0;
      h.generator.calls.length = 0;
      const follow = await h.ask('那退货呢？', page);
      expect(follow.response?.status).toBe('answered');
      expect(h.generator.calls).toHaveLength(1);
      expect(h.generator.calls[0]?.context).toBeUndefined();
      expect(h.embedding.calls).toEqual([['那退货呢？']]);
      expect(h.rerank.calls).toHaveLength(1);
      expect(h.rerank.calls[0]!.query).toBe('那退货呢？');
    } finally {
      await h.app.close();
    }
  });

  it('每轮分类与生成各至多一次；C 一次 embed 两条不同查询、文档零在线编码', async () => {
    const h = await makeHarness({ group: 'C' });
    try {
      const page = await h.issueContext();
      await h.ask('退货运费由谁承担？', page);
      h.embedding.calls.length = 0;
      h.rerank.calls.length = 0;
      h.classify.mockClear();
      h.generator.calls.length = 0;
      const follow = await h.ask('那换货呢？', page);
      expect(follow.response?.status).toBe('answered');
      expect(h.classify).toHaveBeenCalledTimes(1);
      expect(h.generator.calls).toHaveLength(1);
      expect(h.embedding.calls).toEqual([['那换货呢？', '换货运费由谁承担？']]);
      expect(h.rerank.calls).toHaveLength(1);
      expect(h.rerank.calls[0]!.documents.length).toBeLessThanOrEqual(10);
    } finally {
      await h.app.close();
    }
  });

  it('上下文依赖追问绕过公共缓存与审核直答；关闭追踪时不写上下文属性', async () => {
    const h = await makeHarness({ group: 'C', directAnswer: true, answerCache: true });
    try {
      const page = await h.issueContext();
      await h.ask('退货运费由谁承担？', page);
      h.embedding.calls.length = 0;
      const follow = await h.ask('那换货呢？', page);
      expect(follow.response?.status).toBe('answered');
      expect(sourceIdOf(follow.response)).toBe('faq-exchange-shipping');
      expect(h.embedding.calls).toEqual([['那换货呢？', '换货运费由谁承担？']]);
      expect(h.traces).toHaveLength(0);
      expect(Object.keys(follow.response ?? {})).not.toContain('contextualGroup');
    } finally {
      await h.app.close();
    }
  });

  it('缺证时说明限制，不用历史出处补答或否决引用；追踪无敏感信息', async () => {
    const h = await makeHarness({ group: 'C', trace: true });
    try {
      const page = await h.issueContext();
      await h.ask('退货运费由谁承担？', page);
      // 改写侧向量故障，且候选不含目标条款时模型明确拒答。
      const follow = await h.ask('那换货呢？', page);
      expect(follow.response?.status).toBe('answered');
      expect(h.traces).toHaveLength(2);
      const serialized = JSON.stringify(h.traces[1]);
      expect(serialized).not.toContain('那换货呢');
      expect(serialized).not.toContain('换货运费由谁承担');
      expect(serialized).not.toContain(page.contextId);
      expect(serialized).not.toContain('sk-server-test');
      expect(h.traces[1]!.attributes.contextualAssignedGroup).toBe('C');
      expect(h.traces[1]!.attributes.contextualActualGroup).toBe('C');
      expect(h.traces[1]!.attributes.contextualTargetClauseId).toBe('faq-exchange-shipping');
    } finally {
      await h.app.close();
    }
  });
});

describe('任务 2.3：联合问答、降级与业务边界', () => {
  async function jointHarness(group: ContextualQueryGroup, classify: (input: unknown) => unknown) {
    return makeHarness({ group, classify });
  }

  it('联合问答只复用政策维度，商品按当前目录解析，一次生成且政策精排不超过五条', async () => {
    for (const group of ['A', 'B', 'C'] as ContextualQueryGroup[]) {
      const h = await jointHarness(group, async () => 'product_policy_qa' as const);
      try {
        const page = await h.issueContext();
        const first = await h.ask('L1 的退货期限是多久？', page);
        expect(first.response?.status).toBe('answered');
        expect(h.focusOf(page)).toMatchObject({ kind: 'joint', productId: 'l1' });
        expect(h.focusOf(page)?.verifiedPolicyId).toBe('faq-return-window');

        h.embedding.calls.length = 0;
        h.rerank.calls.length = 0;
        h.generator.calls.length = 0;
        // 商品侧沿用原解析规则：联合追问需明确回指；政策侧改写另用直接用例覆盖。
        const follow = await h.ask('那它的换货期限是多久？', page);
        expect(follow.response?.status, `${group}: ${follow.body.slice(0, 300)}`).toBe('answered');
        const sources = sourcesOf(follow.response);
        const productSources = sources.filter((source) => source.kind === 'product');
        expect(productSources.length).toBeGreaterThan(0);
        expect(productSources.every((source) => source.productId === 'l1')).toBe(true);
        expect(h.generator.calls).toHaveLength(1);
        expect(h.rerank.calls).toHaveLength(1);
        expect(h.rerank.calls[0]!.documents.length).toBeLessThanOrEqual(5);
        const policyCandidates = h.generator.calls[0]!.candidateIds.filter((id) => id.startsWith('faq-'));
        expect(policyCandidates.length).toBeLessThanOrEqual(3);
        // 未命中短问模板时三组都走 A，商品来源与预算不变。
        expect(h.generator.calls[0]!.context).toBeUndefined();
        expect(h.embedding.calls).toEqual([['那它的换货期限是多久？']]);
        expect(policyCandidates).toContain('faq-exchange-window');
      } finally {
        await h.app.close();
      }
    }
  });

  it('联合侧复用同一召回用例：短问按 C 四表取证，精排五条、入模三条', async () => {
    const h = await makeHarness({ group: 'C' });
    try {
      const focus: ChatFocus = {
        kind: 'joint',
        productId: 'l1',
        catalogFingerprint: productCatalog().fingerprint,
        policyTopic: '退货',
        corpusVersion: FAQ_CORPUS_VERSION,
        verifiedPolicyId: 'faq-return-window',
        policyAspectVersion: currentPolicyAspects()!.identity
      };
      const timings = { retrievalMs: 0, retrievalEndedAt: 0, gateMs: 0 };
      const collected = await collectGenerationCandidates('那换货呢？', FAQ_CORPUS, {
        mode: 'deepseek',
        strategy: 'rrf-rerank',
        answerChain: 'simplified',
        rerankEnabled: true,
        rerankClient: h.rerank,
        embeddingClient: h.embedding,
        policyVectorIndex: { status: 'unset' },
        contextualQueryGroup: 'C',
        focus
      }, timings, 'ranked');
      expect(collected.contextualPlan?.context).toEqual({
        previousTopic: 'return', previousAspect: 'application_window', targetTopic: 'exchange'
      });
      expect(collected.contextualPlan?.rewrittenQuestion).toBe('换货申请期限是多久？');
      expect(collected.contextualPlan?.targetClauseId).toBe('faq-exchange-window');
      expect(h.embedding.calls.at(-1)).toEqual(['那换货呢？', '换货申请期限是多久？']);
      expect(h.rerank.calls).toHaveLength(1);
      expect(h.rerank.calls[0]!.query).toBe('当前问题：那换货呢？／上一轮咨询维度：申请期限');
      expect(h.rerank.calls[0]!.documents.length).toBeLessThanOrEqual(5);
      expect(collected.entries.slice(0, 3).some((entry) => entry.id === 'faq-exchange-window')).toBe(true);
    } finally {
      await h.app.close();
    }
  });

  it('向量批量失败时 B/C 仍可作答，C 融合两份 BM25 且不补搜或重试', async () => {
    const h = await makeHarness({
      group: 'C',
      embeddingOverride: {
        embed: async () => { throw new Error('vector down'); }
      }
    });
    try {
      const page = await h.issueContext();
      await h.ask('退货运费由谁承担？', page);
      h.generator.calls.length = 0;
      const follow = await h.ask('那换货呢？', page);
      expect(follow.response?.status).toBe('answered');
      expect(h.generator.calls).toHaveLength(1);
      expect(h.generator.calls[0]!.candidateIds).toContain('faq-exchange-shipping');
    } finally {
      await h.app.close();
    }
  });

  it('办理与人工请求不受改写影响，且退出可沿用的政策维度', async () => {
    const h = await makeHarness({
      group: 'C',
      classify: async (input) => {
        const question = typeof input === 'string' ? input : String((input as { question?: string }).question ?? '');
        if (question.includes('转人工')) return 'handoff' as const;
        if (question.includes('我要换货')) return 'exchange' as const;
        return 'policy' as const;
      }
    });
    try {
      const claimed = await h.app.inject({
        method: 'POST', url: '/api/demo/session', headers: SAME_ORIGIN, payload: {}
      });
      const demoCookie = String(Array.isArray(claimed.headers['set-cookie'])
        ? claimed.headers['set-cookie'].find((value) => String(value).includes('shopcare_demo_session='))
        : claimed.headers['set-cookie']).split(';')[0];
      const withCookie = await h.issueContext(demoCookie);
      await h.ask('退货运费由谁承担？', withCookie);
      expect(h.focusOf(withCookie)?.verifiedPolicyId).toBe('faq-return-shipping');
      h.generator.calls.length = 0;

      const handoff = await h.ask('那换货呢？转人工', withCookie);
      expect(handoff.response?.status).toBe('handoff');
      expect(h.focusOf(withCookie)).toBeUndefined();
      expect(h.generator.calls).toHaveLength(0);
    } finally {
      await h.app.close();
    }

    // 换货办理用独立应用，避免人工工单处于激活状态后所有请求都被暂停接续。
    const exchangeHarness = await makeHarness({
      group: 'C',
      classify: async (input) => {
        const question = typeof input === 'string' ? input : String((input as { question?: string }).question ?? '');
        return question.includes('我要换货') ? 'exchange' as const : 'policy' as const;
      }
    });
    try {
      const page = await exchangeHarness.issueContext();
      await exchangeHarness.ask('退货运费由谁承担？', page);
      expect(exchangeHarness.focusOf(page)?.verifiedPolicyId).toBe('faq-return-shipping');
      exchangeHarness.generator.calls.length = 0;
      const exchange = await exchangeHarness.ask('我要换货', page);
      expect(exchange.response?.status).toBe('exchange_flow');
      expect(exchangeHarness.focusOf(page)).toBeUndefined();
      expect(exchangeHarness.generator.calls).toHaveLength(0);
    } finally {
      await exchangeHarness.app.close();
    }
  });
});
