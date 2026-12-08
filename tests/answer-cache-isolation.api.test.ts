import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/server/app';
import { answerFingerprint, cacheKey, type AnswerCacheStore } from '../src/server/chat/answer-cache';
import type { AnswerCacheConfig } from '../src/server/config';
import type {
  DeepSeekGeneration,
  DeepSeekGenerator,
  EvidenceCandidate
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
    set: vi.fn(async (key: string, value: string, _ttlMs: number) => {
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
        docs.map((_d: string, index: number): RerankResult => ({ index, relevance: 0.9 }))
      )
    } satisfies RerankClient,
    handoffClassifier: { classify: vi.fn(async () => 'policy' as const) } satisfies IntentClassifier,
    answerCacheStore: options.store,
    ...(options.tracer ? { tracer: options.tracer } : {})
  });
}

function generator(answer: string) {
  return {
    generate: vi.fn(async (_input: { question: string; candidates: readonly EvidenceCandidate[] }) =>
      generationFor(answer)
    )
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
  it('相邻问法互不命中，数字、否定与附加条件改变键', async () => {
    const { store } = memoryStore();
    const first = generator(returnWindow.answer);
    const second = generator('顾客自签收商品之日起 30 天内可以申请无理由退货。');
    const app = appWith({ store, generate: first });
    try {
      await ask(app, '退货期限是多久？');
      expect(first.generate).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
    const app2 = appWith({ store, generate: second });
    try {
      await ask(app2, '退货期限是多久呢？');
      expect(second.generate).toHaveBeenCalledTimes(1);
      expect(store.get).toHaveBeenCalledTimes(2);
      // 不同问法各查一次键，互不复用上一条正文。
      const keys = (store.get as ReturnType<typeof vi.fn>).mock.calls.map((call) => call[0]);
      expect(keys[0]).not.toBe(keys[1]);
    } finally {
      await app2.close();
    }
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

  it('句中弱指示词不误伤正常政策单问，仍可命中缓存', async () => {
    const { store } = memoryStore();
    const gen = generator(returnWindow.answer);
    const app = appWith({ store, generate: gen });
    try {
      const first = await ask(app, '退货期限这个怎么算？');
      const second = await ask(app, '退货期限这个怎么算？');
      expect(second).toEqual(first);
      expect(store.set).toHaveBeenCalledTimes(1);
      expect(gen.generate).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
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
