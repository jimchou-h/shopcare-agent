import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/server/app';
import { DeepSeekError } from '../src/server/deepseek/client';
import { CHAT_ANSWER_STREAM_HEADER } from '../src/shared/chat-stream';
import { answerFingerprint, cacheKey, type AnswerCacheStore } from '../src/server/chat/answer-cache';
import type { AnswerCacheConfig } from '../src/server/config';
import type {
  DeepSeekGeneration,
  DeepSeekGenerator
} from '../src/server/deepseek/client';
import type { IntentClassifier } from '../src/server/chat/handoff';
import { FAQ_CORPUS, FAQ_CORPUS_VERSION } from '../src/server/faq/corpus';
import type { EmbeddingClient } from '../src/server/faq/vector';
import type { RerankClient, RerankResult } from '../src/server/faq/hybrid';
import { createRecordingTracer, type SupportTracer, type TraceRecord } from '../src/server/tracing';
import type { ChatResponse } from '../src/shared/chat';

const returnWindow = FAQ_CORPUS.find((entry) => entry.id === 'faq-return-window')!;
const config: AnswerCacheConfig = {
  enabled: true,
  url: 'redis://test',
  ttlMs: 600_000,
  timeoutMs: 50,
  namespace: 'test'
};
const fingerprint = answerFingerprint({
  strategy: 'rrf-rerank',
  answerChain: 'simplified',
  rerankEnabled: true
});

function generationFor(answer: string): DeepSeekGeneration {
  return {
    status: 'answered',
    faqId: returnWindow.id,
    evidenceQuote: returnWindow.excerpt,
    answer
  };
}

function memoryStore(seed = new Map<string, string>()) {
  const store: AnswerCacheStore = {
    get: vi.fn(async (key: string) => seed.get(key)),
    set: vi.fn(async (key: string, value: string) => {
      seed.set(key, value);
    })
  };
  return { store, seed };
}

function appWith(options: {
  store: AnswerCacheStore;
  generate: DeepSeekGenerator;
  tracer?: SupportTracer;
  cacheConfig?: AnswerCacheConfig;
}) {
  return buildApp({
    config: {
      chatMode: 'deepseek',
      deepseekApiKey: 'sk-test',
      retrievalStrategy: 'rrf-rerank',
      policyAnswerChain: 'simplified',
      rerankEnabled: true,
      databasePath: ':memory:',
      answerCache: options.cacheConfig ?? config
    },
    generate: options.generate,
    embeddingClient: {
      model: 'test-embedding',
      dimensions: 4,
      embed: vi.fn(async (inputs) => inputs.map(() => [1, 0, 0, 0]))
    } satisfies EmbeddingClient,
    rerankClient: {
      model: 'test-reranker',
      rank: vi.fn(async (_q: string, docs: readonly string[]) =>
        docs.map((_d: string, index: number): RerankResult => ({ index, relevance: 0.9 })))
    } satisfies RerankClient,
    handoffClassifier: { classify: vi.fn(async () => 'policy' as const) } satisfies IntentClassifier,
    answerCacheStore: options.store,
    ...(options.tracer ? { tracer: options.tracer } : {})
  });
}

function generator(answer: string) {
  return {
    generate: vi.fn(async () => generationFor(answer))
  };
}

async function ask(app: Awaited<ReturnType<typeof buildApp>>, question: string) {
  const response = await app.inject({ method: 'POST', url: '/api/chat', payload: { question } });
  return response.json() as ChatResponse;
}

function recording() {
  const records: TraceRecord[] = [];
  return { records, tracer: createRecordingTracer({ sink: { record: (r) => records.push(r) } }) };
}

describe('缓存隔离与自动失效（#55）', () => {
  it('熔断 AC6：降级答复不创建公共缓存，既有命中不占用精排探测', async () => {
    const { store, seed } = memoryStore();
    const { records, tracer } = recording();
    const generate = generator(returnWindow.answer);
    let rerankDown = false;
    const provider = vi.fn<typeof fetch>(async (_url, request) => {
      if (rerankDown) return new Response(null, { status: 503 });
      const { documents } = JSON.parse(String(request?.body)) as { documents: string[] };
      return Response.json({ results: documents.map((_entry, index) => ({ index, relevance_score: 1 })) });
    });
    vi.stubGlobal('fetch', provider);
    const app = buildApp({
      config: {
        chatMode: 'deepseek',
        deepseekApiKey: 'test-model-key',
        retrievalStrategy: 'rrf-rerank',
        policyAnswerChain: 'simplified',
        rerankEnabled: true,
        databasePath: ':memory:',
        answerCache: config,
        siliconFlowApiKey: 'test-retrieval-key'
      },
      serviceCircuit: { now: () => 0 },
      generate,
      embeddingClient: { model: 'test-embedding', dimensions: 4, embed: async (inputs) => inputs.map(() => [1, 0, 0, 0]) },
      handoffClassifier: { classify: async () => 'policy' },
      answerCacheStore: store,
      tracer
    });
    const question = '退货期限是多久？';
    try {
      expect(await ask(app, question)).toMatchObject({ status: 'answered', source: { id: returnWindow.id } });
      expect(store.set).toHaveBeenCalledTimes(1);
      const warmed = [...seed.entries()];
      seed.clear();
      rerankDown = true;
      for (let i = 0; i < 4; i += 1) {
        expect(await ask(app, question)).toMatchObject({ status: 'answered', source: { id: returnWindow.id } });
      }
      expect(provider).toHaveBeenCalledTimes(4);
      expect(store.set).toHaveBeenCalledTimes(1);
      expect(generate.generate).toHaveBeenCalledTimes(5);
      expect(records.at(-1)?.spans).toEqual(expect.arrayContaining([expect.objectContaining({
        name: 'cache.lookup', attributes: { decision: 'skip', reason: 'cache_dependency_degraded' }
      })]));
      for (const [key, payload] of warmed) seed.set(key, payload);
      expect(await ask(app, question)).toMatchObject({ status: 'answered', source: { id: returnWindow.id } });
      expect(records.at(-1)?.spans.some((span) => span.name === 'dependency.circuit')).toBe(false);
      expect(provider).toHaveBeenCalledTimes(4);
      expect(generate.generate).toHaveBeenCalledTimes(5);
    } finally {
      await app.close();
      vi.unstubAllGlobals();
    }
  });

  it.each(['timeout', 'invalid-citation'] as const)('生成%s不写缓存', async (failure) => {
    const { store } = memoryStore();
    const generate = { generate: vi.fn(async () => {
      if (failure === 'timeout') throw new DeepSeekError('timeout');
      return { status: 'answered' as const, faqId: 'not-in-corpus', evidenceQuote: '无效', answer: '无效' };
    }) };
    const app = appWith({ store, generate });
    try {
      const response = await app.inject({ method: 'POST', url: '/api/chat', payload: { question: '退货期限是多久？' } });
      expect(response.json().status).toBe(failure === 'timeout' ? 'upstream_error' : 'insufficient_evidence');
      expect(generate.generate).toHaveBeenCalledTimes(1);
      expect(store.set).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });
  it.each(['timeout', 'invalid-citation'] as const)('SSE 生成%s终态且不写缓存', async (failure) => {
    const { store } = memoryStore();
    const generate = { generate: vi.fn(async () => {
      if (failure === 'timeout') throw new DeepSeekError('timeout');
      return { status: 'answered' as const, faqId: 'not-in-corpus', evidenceQuote: '无效', answer: '无效' };
    }) };
    const app = appWith({ store, generate });
    try {
      const response = await app.inject({ method: 'POST', url: '/api/chat/stream', headers: { accept: 'text/event-stream', [CHAT_ANSWER_STREAM_HEADER]: '1' }, payload: { question: '退货期限是多久？' } });
      const events = response.body.split('\n').filter((line) => line.startsWith('data:')).map((line) => JSON.parse(line.slice(5)));
      expect(events.filter((event) => event.type === 'final' || event.type === 'error')).toHaveLength(1);
      expect(events.at(-1)).toMatchObject(failure === 'timeout'
        ? { type: 'error', error: { status: 'upstream_error' } }
        : { type: 'final', response: { status: 'insufficient_evidence' } });
      expect(events.map((event) => (event.type === 'stage' ? `${event.stage}:${event.status}` : event.type))).toEqual([
        'chat.guardrail:running', 'chat.guardrail:completed', 'cache.lookup:running', 'cache.lookup:completed',
        'chat.intent_route:running', 'chat.intent_route:completed', 'chat.route:running',
        'retrieval.candidates:running', 'retrieval.rerank:running', 'evidence.selection:running',
        'retrieval.candidates:completed', 'retrieval.rerank:completed', 'evidence.selection:completed',
        'shadow.decision:running', 'shadow.decision:completed', 'generation.answer:running',
        ...(failure === 'timeout'
          ? ['generation.answer:failed']
          : ['generation.answer:completed', 'evidence.decision:completed', 'cache.lookup:completed']),
        'chat.route:completed', failure === 'timeout' ? 'error' : 'final'
      ]);
      expect(events.find((event) => event.stage === 'generation.answer' && event.status !== 'running')?.attributes.generationReasonCode)
        .toBe(failure === 'timeout' ? 'upstream_error' : 'citation_validation_failed');
      expect(store.get).toHaveBeenCalledTimes(1);
      expect(generate.generate).toHaveBeenCalledTimes(1);
      expect(store.set).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });
  it('SSE 预算拒绝时无生成及缓存写入并只发一次错误终态', async () => {
    const { store } = memoryStore();
    const provider = vi.fn<typeof fetch>(async () => Response.json({ choices: [{ message: { content: JSON.stringify({ intent: 'clarify' }) } }] }));
    vi.stubGlobal('fetch', provider);
    const app = buildApp({
      config: { chatMode: 'deepseek', deepseekApiKey: 'test-key', demoAccess: 'restricted', databasePath: ':memory:', modelBudget: { maxConcurrent: 1, dailyCalls: 1 }, answerCache: config },
      answerCacheStore: store
    });
    try {
      const payload = { question: '签收后几天内可以申请换货？' };
      expect((await app.inject({ method: 'POST', url: '/api/chat', payload })).statusCode).toBe(200);
      const response = await app.inject({ method: 'POST', url: '/api/chat/stream', headers: { accept: 'text/event-stream', [CHAT_ANSWER_STREAM_HEADER]: '1' }, payload });
      const events = response.body.split('\n').filter((line) => line.startsWith('data:')).map((line) => JSON.parse(line.slice(5)));
      expect(events.filter((event) => event.type === 'final' || event.type === 'error')).toHaveLength(1);
      expect(events.at(-1)).toMatchObject({ type: 'error', error: { status: 'rate_limited' } });
      expect(events.some((event) => event.stage === 'generation.answer')).toBe(false);
      expect(provider).toHaveBeenCalledTimes(1);
      expect(store.get).not.toHaveBeenCalled();
      expect(store.set).not.toHaveBeenCalled();
    } finally { await app.close(); vi.unstubAllGlobals(); }
  });
  it('旧缓存的正文仍按当前政策脱敏契约核对', async () => {
    const question = '退货期限是多久？';
    const cachedAddress = '示例路88号';
    const source = {
      id: returnWindow.id, title: returnWindow.title, excerpt: returnWindow.excerpt, version: FAQ_CORPUS_VERSION
    };
    const { store } = memoryStore(new Map([[
      cacheKey(question, config, FAQ_CORPUS_VERSION, fingerprint),
      JSON.stringify({
        schema: 1,
answer: `示例地址 ${cachedAddress}。`,
source,
        corpusVersion: FAQ_CORPUS_VERSION,
fingerprint,
expiresAt: Date.now() + 60_000
      })
    ]]));
    const gen = generator(returnWindow.answer);
    const app = appWith({ store, generate: gen });
    try {
      const answer = await ask(app, question);
      expect(answer).toMatchObject({ status: 'answered', answer: returnWindow.answer, source });
      expect(gen.generate).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(answer)).not.toContain(cachedAddress);
    } finally {
      await app.close();
    }
  });

  it('不同登记问法互不命中，键按完整问法区分', async () => {
    const { store } = memoryStore();
    const gen = generator(returnWindow.answer);
    const app = appWith({ store, generate: gen });
    try {
      const first = await ask(app, '退货期限是多久？');
      await ask(app, '退货邮费谁承担？');
      expect(first.status).toBe('answered');
      // 第二条虽是登记问法，但键不同，不能复用第一条正文。
      expect(gen.generate).toHaveBeenCalledTimes(2);
      // 替身固定返回退货期限条款，运费问题按当前证据流程给结果；这里只关心键隔离。
      const keys = (store.get as ReturnType<typeof vi.fn>).mock.calls.map((call) => call[0]);
      expect(keys).toHaveLength(2);
      expect(keys[0]).not.toBe(keys[1]);
    } finally {
      await app.close();
    }
  });

  it('数字、否定与条件的改写问法不复用登记问法的缓存', () => {
    // 改写问法没有登记项时由正向确认直接绕过；键函数本身也保留完整问法差异。
    const variants = ['退货期限是三十天吗？', '退货期限不是七天吗？', '签收后退货期限是多久？'];
    const keys = variants.map((question) => cacheKey(question, config, FAQ_CORPUS_VERSION, fingerprint));
    expect(new Set(keys).size).toBe(variants.length);
    expect(keys).not.toContain(cacheKey('退货期限是多久？', config, FAQ_CORPUS_VERSION, fingerprint));
  });

  it('语料版本、回答配置与 TTL 变化后按当前链路重新生成', async () => {
    // 用不同指纹构造旧条目，读侧按当前指纹查不到，即按 C 链路重算。
    const seed = new Map<string, string>();
    const staleKey = cacheKey('退货期限是多久？', config, FAQ_CORPUS_VERSION, 'old-fingerprint');
    const stalePayload = {
      schema: 1,
      answer: '旧答复',
      source: { id: returnWindow.id, title: returnWindow.title, excerpt: returnWindow.excerpt, version: FAQ_CORPUS_VERSION },
      corpusVersion: FAQ_CORPUS_VERSION,
      fingerprint: 'old-fingerprint',
      expiresAt: Date.now() + 600_000
    };
    seed.set(staleKey, JSON.stringify(stalePayload));
    const { store } = memoryStore(seed);
    const gen = generator(returnWindow.answer);
    const app = appWith({ store, generate: gen });
    try {
      const answer = await ask(app, '退货期限是多久？');
      expect(answer.status).toBe('answered');
      expect(gen.generate).toHaveBeenCalledTimes(1);
      expect(answer.status === 'answered' && answer.answer).not.toBe('旧答复');
    } finally {
      await app.close();
    }
  });

  it('带明确日期或依赖上下文的问法绕过缓存', async () => {
    const { store } = memoryStore();
    const gen = generator(returnWindow.answer);
    const app = appWith({ store, generate: gen });
    try {
      await ask(app, '2026年12月1日签收后还能退货吗？');
      await ask(app, '它多久能到？');
    } finally {
      await app.close();
    }
    expect(store.get).not.toHaveBeenCalled();
    expect(store.set).not.toHaveBeenCalled();
  });

  it('查单、办理、转人工与个人信息问法零缓存读写', async () => {
    const { store } = memoryStore();
    const gen = generator(returnWindow.answer);
    const app = appWith({ store, generate: gen });
    try {
      await ask(app, '查订单 SC-ABCDEFGHJKLM');
      await ask(app, '我要换货');
      await ask(app, '帮我转人工');
      await ask(app, '我的手机号是 13812345678，退货期限是多久？');
    } finally {
      await app.close();
    }
    expect(store.get).not.toHaveBeenCalled();
    expect(store.set).not.toHaveBeenCalled();
  });

  it('未成功的答复不写入缓存，重复请求仍按当前状态处理', async () => {
    const { store } = memoryStore();
    const gen: DeepSeekGenerator = {
      generate: vi.fn(async () => ({
        status: 'insufficient_evidence' as const,
        reason: 'policy_detail_not_specified' as const
      }))
    };
    const app = appWith({ store, generate: gen });
    try {
      const first = await ask(app, '退货期限是多久？');
      const second = await ask(app, '退货期限是多久？');
      expect(first.status).toBe('insufficient_evidence');
      expect(second.status).toBe('insufficient_evidence');
      expect(store.set).not.toHaveBeenCalled();
      expect(gen.generate).toHaveBeenCalledTimes(2);
    } finally {
      await app.close();
    }
  });

  it('个案描述不因语义相近进入公共缓存，跨会话也不命中', async () => {
    const { store } = memoryStore();
    const gen = generator(returnWindow.answer);
    const caseQuestion = '我的商品已经拆封了，还能申请换货吗？';
    const app = appWith({ store, generate: gen });
    try {
      const first = await ask(app, caseQuestion);
      const second = await ask(app, caseQuestion);
      // 个案问法没有登记项：两次都走 C，公共缓存既不读也不写。
      expect(second).toEqual(first);
      expect(store.get).not.toHaveBeenCalled();
      expect(store.set).not.toHaveBeenCalled();
      expect(gen.generate).toHaveBeenCalledTimes(2);
    } finally {
      await app.close();
    }
  });

  it('语料登记的完整公开问法仍可缓存，正向确认不误伤', async () => {
    const { store } = memoryStore();
    const gen = generator(returnWindow.answer);
    const app = appWith({ store, generate: gen });
    try {
      const first = await ask(app, '退货期限是多久？');
      const second = await ask(app, '退货期限是多久？');
      expect(second).toEqual(first);
      expect(store.set).toHaveBeenCalledTimes(1);
      expect(gen.generate).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });

  it('手机号前缀、分隔格式与上下文指代绕过缓存', async () => {
    const { store } = memoryStore();
    const gen = generator(returnWindow.answer);
    const app = appWith({ store, generate: gen });
    try {
      await ask(app, '+8613812345678 退货期限是多久？');
      await ask(app, 'Tel13812345678 退货期限是多久？');
      await ask(app, '+86 138 1234 5678 退货期限是多久？');
      await ask(app, '退货政策和之前说的有什么区别？');
      await ask(app, '按上面说的退货期限是多久？');
      await ask(app, '七天内退货怎么申请？');
    } finally {
      await app.close();
    }
    expect(store.get).not.toHaveBeenCalled();
    expect(store.set).not.toHaveBeenCalled();
  });

  it('未登记的改写问法绕过缓存，不会因为语义相近复用正文', async () => {
    const { store } = memoryStore();
    const gen = generator(returnWindow.answer);
    const app = appWith({ store, generate: gen });
    try {
      await ask(app, '退货期限是多久？');
      await ask(app, '退货期限这个怎么算？');
      expect(gen.generate).toHaveBeenCalledTimes(2);
      expect(store.get).toHaveBeenCalledTimes(1);
      expect(store.set).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });

  it('缓存未连接记为 cache_unavailable，不算普通未命中', async () => {
    const disconnected: AnswerCacheStore = {
      isReady: () => false,
      get: vi.fn(async () => undefined),
      set: vi.fn(async () => undefined)
    };
    const { records, tracer } = recording();
    const app = appWith({ store: disconnected, generate: generator(returnWindow.answer), tracer });
    try {
      expect((await ask(app, '退货期限是多久？')).status).toBe('answered');
    } finally {
      await app.close();
    }
    const lookup = records[0]?.spans.find((s) => s.name === 'cache.lookup');
    expect(lookup?.attributes.decision).toBe('error');
    expect(lookup?.attributes.reason).toBe('cache_unavailable');
    expect(disconnected.get).not.toHaveBeenCalled();
  });

  it('读超时与读故障分别记录，避免把缓存故障算成未命中', async () => {
    const slowStore: AnswerCacheStore = {
      get: vi.fn(async () => {
        await new Promise((resolve) => setTimeout(resolve, 120));
        return undefined;
      }),
      set: vi.fn(async () => undefined)
    };
    const { records, tracer } = recording();
    const app = appWith({
      store: slowStore,
      generate: generator(returnWindow.answer),
      tracer,
      cacheConfig: { ...config, timeoutMs: 20 }
    });
    try {
      const answer = await ask(app, '退货期限是多久？');
      expect(answer.status).toBe('answered');
    } finally {
      await app.close();
    }
    const reasons = records[0]?.spans
      .filter((s) => s.name === 'cache.lookup')
      .map((s) => s.attributes.reason);
    expect(reasons).toContain('cache_read_timeout');
    expect(reasons).not.toContain('cache_miss');

    const failingStore: AnswerCacheStore = {
      get: vi.fn(async () => {
        throw new Error('redis down');
      }),
      set: vi.fn(async () => undefined)
    };
    const fault = recording();
    const app2 = appWith({ store: failingStore, generate: generator(returnWindow.answer), tracer: fault.tracer });
    try {
      expect((await ask(app2, '退货期限是多久？')).status).toBe('answered');
    } finally {
      await app2.close();
    }
    expect(fault.records[0]?.spans.some((s) => s.attributes.reason === 'cache_read_failed')).toBe(true);
  });

  it('写超时单独记录，不谎报已存储', async () => {
    const slowStore: AnswerCacheStore = {
      get: vi.fn(async () => undefined),
      set: vi.fn(async () => {
        await new Promise((resolve) => setTimeout(resolve, 120));
      })
    };
    const { records, tracer } = recording();
    const app = appWith({
      store: slowStore,
      generate: generator(returnWindow.answer),
      tracer,
      cacheConfig: { ...config, timeoutMs: 20 }
    });
    try {
      expect((await ask(app, '退货期限是多久？')).status).toBe('answered');
    } finally {
      await app.close();
    }
    expect(records[0]?.spans.some((s) => s.attributes.reason === 'cache_write_timeout')).toBe(true);
  });

  it('无效载荷按未命中处理且追踪不出现问句、键、值或连接地址', async () => {
    const seed = new Map<string, string>();
    seed.set(
      cacheKey('退货期限是多久？', config, FAQ_CORPUS_VERSION, fingerprint),
      JSON.stringify({ schema: 1, answer: '伪造答复', source: {}, corpusVersion: FAQ_CORPUS_VERSION, fingerprint, expiresAt: Date.now() + 600_000 })
    );
    const { store } = memoryStore(seed);
    const { records, tracer } = recording();
    const gen = generator(returnWindow.answer);
    const app = appWith({ store, generate: gen, tracer });
    try {
      const answer = await ask(app, '退货期限是多久？');
      expect(answer.status).toBe('answered');
      expect(answer.status === 'answered' && answer.answer).toBe(returnWindow.answer);
      expect(gen.generate).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
    const serialized = JSON.stringify(records);
    expect(serialized).not.toContain('退货期限是多久？');
    expect(serialized).not.toContain('redis://test');
    expect(serialized).not.toContain('伪造答复');
    expect(serialized).not.toContain('shopcare:answer:');
    expect(records[0]?.spans.some((s) => s.attributes.reason === 'cache_invalid_payload')).toBe(true);
  });
});
