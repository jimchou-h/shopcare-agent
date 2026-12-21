import { createSqliteDemoRepository } from '../src/server/demo-session/repository';
import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/server/app';
import { cachedResponse, readCachedAnswer, writeCachedAnswer, type AnswerCacheStore } from '../src/server/chat/answer-cache';
import type {
  DeepSeekGeneration,
  DeepSeekGenerator,
  EvidenceCandidate
} from '../src/server/deepseek/client';
import type { IntentClassifier } from '../src/server/chat/handoff';
import { FAQ_CORPUS, FAQ_CORPUS_VERSION } from '../src/server/faq/corpus';
import type { EmbeddingClient } from '../src/server/faq/vector';
import type { RerankClient, RerankResult } from '../src/server/faq/hybrid';
import {
  createRecordingTracer,
  type SupportTracer,
  type TraceRecord
} from '../src/server/tracing';
import type { ChatResponse } from '../src/shared/chat';

const returnWindow = FAQ_CORPUS.find((entry) => entry.id === 'faq-return-window')!;
const cachedQuestion = '退货期限是多久？';

const validGeneration: DeepSeekGeneration = {
  status: 'answered',
  faqId: returnWindow.id,
  evidenceQuote: returnWindow.excerpt,
  answer: returnWindow.answer
};

function memoryStore() {
  const map = new Map<string, string>();
  const store: AnswerCacheStore = {
    get: vi.fn(async (key: string) => map.get(key)),
    set: vi.fn(async (key: string, value: string, _ttlMs: number) => {
      map.set(key, value);
    })
  };
  return { store, map };
}

function generator(): DeepSeekGenerator {
  return {
    generate: vi.fn(async (_input: { question: string; candidates: readonly EvidenceCandidate[] }) => validGeneration)
  };
}

const embeddingClient: EmbeddingClient = {
  model: 'test-embedding',
  dimensions: 4,
  embed: vi.fn(async (inputs) => inputs.map(() => [1, 0, 0, 0]))
};

const rerankClient: RerankClient = {
  model: 'test-reranker',
  rank: vi.fn(async (_query: string, documents: readonly string[]) =>
    documents.map((document: string, index: number): RerankResult => ({ index, relevance: 0.9 }))
  )
};

const classifier: IntentClassifier = {
  classify: vi.fn(async () => 'policy' as const)
};

function recording() {
  const records: TraceRecord[] = [];
  return { records, tracer: createRecordingTracer({ sink: { record: (r) => records.push(r) } }) };
}

function parseSse(body: string) {
  return body
    .split('\n\n')
    .map((block) =>
      block
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart())
        .join('\n')
        .trim()
    )
    .filter(Boolean)
    .map((data) => JSON.parse(data));
}

async function ask(
  app: Awaited<ReturnType<typeof buildApp>>,
  question: string,
  url = '/api/chat'
) {
  const response = await app.inject({ method: 'POST', url, payload: { question } });
  return {
    statusCode: response.statusCode,
    body: url.endsWith('/stream') ? (undefined as unknown as ChatResponse) : (response.json() as ChatResponse),
    raw: response.body
  };
}

describe('重复政策单问复用近期答复（#54）', () => {
  it('带多条出处的载荷完整往返，任一出处权限失效时不复用', async () => {
    const { store } = memoryStore();
    const config = { enabled: true, url: 'redis://test', ttlMs: 600000, timeoutMs: 50, namespace: 'test' };
    const now = new Date('2026-12-05T00:00:00Z');
    const entries = FAQ_CORPUS.filter(({ id }) => id === 'faq-return-window' || id === 'faq-return-condition');
    const sources = entries.map(({ id, title, excerpt }) => ({ id, title, excerpt, version: FAQ_CORPUS_VERSION }));
    const response = {
      status: 'answered' as const, mode: 'generated' as const,
      answer: '签收之日起 7 天内可申请无理由退货，退货商品需保持完好。',
      source: sources[0]!, sources
    };
    const write = await writeCachedAnswer(cachedQuestion, response, store, config, FAQ_CORPUS_VERSION, 'test-prompt', entries, now);
    expect(write.status).toBe('stored');
    const read = (corpus: typeof entries) => readCachedAnswer(cachedQuestion, store, config, FAQ_CORPUS_VERSION, 'test-prompt', corpus, now);
    const warm = await read(entries);
    expect(warm.status === 'hit' ? cachedResponse(warm.payload) : warm).toEqual(response);
    expect(await read(entries.filter(({ id }) => id !== sources[1]?.id))).toMatchObject({
      status: 'invalid', reason: 'cache_clause_unavailable'
    });
  });

  it.each([5, 10] as const)('显式评测精排池 %i 时相同问题也独立生成，不读写日常缓存', async (rerankCandidatePool) => {
    const { store } = memoryStore();
    const generate = generator();
    const app = buildApp({
      config: {
        chatMode: 'deepseek',
        deepseekApiKey: 'sk-test',
        retrievalStrategy: 'rrf-rerank',
        policyAnswerChain: 'simplified',
        rerankEnabled: true,
        databasePath: ':memory:',
        answerCache: { enabled: true, url: 'redis://test', ttlMs: 600000, timeoutMs: 50, namespace: 'test' }
      },
      generate,
      embeddingClient,
      rerankClient,
      rerankCandidatePool,
      handoffClassifier: classifier,
      answerCacheStore: store
    });
    try {
      expect((await ask(app, cachedQuestion)).body.status).toBe('answered');
      expect((await ask(app, cachedQuestion)).body.status).toBe('answered');
      expect(generate.generate).toHaveBeenCalledTimes(2);
      expect(store.get).not.toHaveBeenCalled();
      expect(store.set).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('同文缓存命中只复用答复，反馈和诊断分别归属本轮', async () => {
    const { store, map } = memoryStore();
    const generate = generator();
    const { records, tracer } = recording();
    const repository = createSqliteDemoRepository({ databasePath: ':memory:' });
    const app = buildApp({
      config: {
        chatMode: 'deepseek', deepseekApiKey: 'sk-test',
        retrievalStrategy: 'rrf-rerank', policyAnswerChain: 'simplified', rerankEnabled: true,
        answerCache: { enabled: true, url: 'redis://test', ttlMs: 600000, timeoutMs: 50, namespace: 'test' }
      },
      repository, generate, embeddingClient, rerankClient, handoffClassifier: classifier,
      answerCacheStore: store, tracer
    });
    try {
      const init = await app.inject({ method: 'POST', url: '/api/chat/context', payload: {} });
      const cookie = String(init.headers['set-cookie']).split(';')[0]!;
      await ask(app, cachedQuestion);
      const rounds = [];
      for (const reason of ['incomplete', 'incorrect']) {
        const reply = await app.inject({
          method: 'POST', url: '/api/chat', headers: { cookie }, payload: { question: cachedQuestion }
        });
        const feedbackToken = reply.headers['x-shopcare-feedback-token'];
        const traceId = reply.headers['x-shopcare-trace-id'];
        expect(feedbackToken).toMatch(/^[a-f0-9]{64}$/);
        expect(traceId).toMatch(/^[a-f0-9]{32}$/);
        const saved = await app.inject({
          method: 'POST', url: '/api/chat/feedback', headers: { cookie }, payload: { feedbackToken, reason }
        });
        expect(saved.statusCode).toBe(200);
        expect(JSON.stringify([records, ...map.values()])).not.toContain(feedbackToken);
        rounds.push({ reason, trace_id: traceId });
      }
      expect(generate.generate).toHaveBeenCalledTimes(1);
      expect(rounds[0]!.trace_id).not.toBe(rounds[1]!.trace_id);
      expect(repository.database!.prepare('SELECT reason, trace_id FROM production_feedback ORDER BY reason').all())
        .toEqual(rounds);
    } finally {
      await app.close();
      repository.close();
    }
  });

  it('HTTP 首次生成后同一问法命中缓存，分类/召回/精排/生成调用为零', async () => {
    const { store } = memoryStore();
    const generate = generator();
    const { records, tracer } = recording();
    const app = buildApp({
      config: {
        chatMode: 'deepseek',
        deepseekApiKey: 'sk-test',
        retrievalStrategy: 'rrf-rerank',
        policyAnswerChain: 'simplified',
        rerankEnabled: true,
        databasePath: ':memory:',
        answerCache: { enabled: true, url: 'redis://test', ttlMs: 600000, timeoutMs: 50, namespace: 'test' }
      },
      generate,
      embeddingClient,
      rerankClient,
      handoffClassifier: classifier,
      answerCacheStore: store,
      tracer
    });
    try {
      const cold = await ask(app, cachedQuestion);
      expect(cold.statusCode).toBe(200);
      expect(cold.body.status).toBe('answered');
      expect(generate.generate).toHaveBeenCalledTimes(1);
      expect(store.set).toHaveBeenCalledTimes(1);
      expect(embeddingClient.embed).toHaveBeenCalled();
      expect(rerankClient.rank).toHaveBeenCalled();
      expect(classifier.classify).toHaveBeenCalled();

      const callsAfterCold = {
        generate: (generate.generate as ReturnType<typeof vi.fn>).mock.calls.length,
        embed: (embeddingClient.embed as ReturnType<typeof vi.fn>).mock.calls.length,
        rank: (rerankClient.rank as ReturnType<typeof vi.fn>).mock.calls.length,
        classify: (classifier.classify as ReturnType<typeof vi.fn>).mock.calls.length
      };
      const warm = await ask(app, cachedQuestion);
      expect(warm.statusCode).toBe(200);
      expect(warm.body).toEqual(cold.body);
      expect(generate.generate).toHaveBeenCalledTimes(callsAfterCold.generate);
      expect(embeddingClient.embed).toHaveBeenCalledTimes(callsAfterCold.embed);
      expect(rerankClient.rank).toHaveBeenCalledTimes(callsAfterCold.rank);
      expect(classifier.classify).toHaveBeenCalledTimes(callsAfterCold.classify);

      expect(records).toHaveLength(2);
      const [coldTrace, warmTrace] = records;
      expect(coldTrace?.traceId).not.toBe(warmTrace?.traceId);
      expect(coldTrace?.spans.some((s) => s.name === 'cache.lookup')).toBe(true);
      const hitSpan = warmTrace?.spans.find((s) => s.name === 'cache.lookup');
      expect(hitSpan?.attributes.decision).toBe('hit');
      expect(warmTrace?.spans.some((s) => s.name === 'generation.answer')).toBe(false);
      expect(warmTrace?.spans.some((s) => s.name === 'retrieval.candidates')).toBe(false);
      expect(warmTrace?.spans.some((s) => s.name === 'chat.intent_route')).toBe(false);
    } finally {
      await app.close();
    }
  });

  it('SSE 首次生成后跨入口命中缓存，阶段显示缓存命中且无生成阶段', async () => {
    const { store } = memoryStore();
    const generate = generator();
    const { tracer } = recording();
    const app = buildApp({
      config: {
        chatMode: 'deepseek',
        deepseekApiKey: 'sk-test',
        retrievalStrategy: 'rrf-rerank',
        policyAnswerChain: 'simplified',
        rerankEnabled: true,
        databasePath: ':memory:',
        answerCache: { enabled: true, url: 'redis://test', ttlMs: 600000, timeoutMs: 50, namespace: 'test' }
      },
      generate,
      embeddingClient,
      rerankClient,
      handoffClassifier: classifier,
      answerCacheStore: store,
      tracer
    });
    try {
      const cold = await ask(app, cachedQuestion, '/api/chat/stream');
      // 替身是模块级共享对象：暖请求前取快照，只断言增量而不是累计值。
      const beforeWarm = {
        generate: (generate.generate as ReturnType<typeof vi.fn>).mock.calls.length,
        embed: (embeddingClient.embed as ReturnType<typeof vi.fn>).mock.calls.length,
        rank: (rerankClient.rank as ReturnType<typeof vi.fn>).mock.calls.length,
        classify: (classifier.classify as ReturnType<typeof vi.fn>).mock.calls.length
      };
      const warm = await ask(app, cachedQuestion, '/api/chat/stream');
      expect(generate.generate).toHaveBeenCalledTimes(beforeWarm.generate);
      expect(embeddingClient.embed).toHaveBeenCalledTimes(beforeWarm.embed);
      expect(rerankClient.rank).toHaveBeenCalledTimes(beforeWarm.rank);
      expect(classifier.classify).toHaveBeenCalledTimes(beforeWarm.classify);
      const coldEvents = parseSse(cold.raw);
      const warmEvents = parseSse(warm.raw);
      expect(coldEvents.some((e) => e.stage === 'cache.lookup' && e.attributes.decision === 'miss')).toBe(true);
      expect(warmEvents.some((e) => e.stage === 'cache.lookup' && e.attributes.decision === 'hit')).toBe(true);
      expect(warmEvents.some((e) => e.stage === 'generation.answer')).toBe(false);
      const coldFinal = coldEvents.find((e) => e.type === 'final');
      const warmFinal = warmEvents.find((e) => e.type === 'final');
      expect(warmFinal?.response).toEqual(coldFinal?.response);
      expect(generate.generate).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });

  it('已审核直答优先：命中直答时零缓存读写', async () => {
    const { store } = memoryStore();
    const generate = generator();
    const app = buildApp({
      config: {
        chatMode: 'deepseek',
        deepseekApiKey: 'sk-test',
        retrievalStrategy: 'rrf-rerank',
        policyAnswerChain: 'simplified',
        rerankEnabled: true,
        directAnswer: { enabled: true },
        policyPreclassificationEnabled: true,
        databasePath: ':memory:',
        answerCache: { enabled: true, url: 'redis://test', ttlMs: 600000, timeoutMs: 50, namespace: 'test' }
      },
      generate,
      embeddingClient,
      rerankClient,
      handoffClassifier: classifier,
      answerCacheStore: store
    });
    try {
      const first = await ask(app, '退货期限是多久？');
      const second = await ask(app, '退货期限是多久？');
      expect(first.body.status).toBe('answered');
      expect(second.body.status).toBe('answered');
      expect(store.get).not.toHaveBeenCalled();
      expect(store.set).not.toHaveBeenCalled();
      expect(generate.generate).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });
});

it('审核问法在冷、暖、过期、载荷损坏和 Redis 故障下遵循调用预算', async () => {
  const { store, map } = memoryStore();
  const generate = generator();
  const classify = vi.fn(async () => 'policy' as const);
  let now = Date.UTC(2026, 11, 11);
  const app = buildApp({
    config: {
      chatMode: 'deepseek', deepseekApiKey: 'sk-test', retrievalStrategy: 'rule',
      policyAnswerChain: 'simplified', policyPreclassificationEnabled: true,
      databasePath: ':memory:',
      answerCache: { enabled: true, url: 'redis://test', ttlMs: 1000, timeoutMs: 20, namespace: 'test' }
    },
    now: () => now,
    generate,
    handoffClassifier: { classify },
    answerCacheStore: store
  });
  try {
    const cold = await ask(app, cachedQuestion);
    expect(cold.body).toMatchObject({ status: 'answered', source: { id: returnWindow.id } });
    expect(generate.generate).toHaveBeenCalledTimes(1);
    expect((await ask(app, cachedQuestion)).body).toEqual(cold.body);
    expect(generate.generate).toHaveBeenCalledTimes(1);

    now += 1001;
    expect((await ask(app, cachedQuestion)).body).toEqual(cold.body);
    expect(generate.generate).toHaveBeenCalledTimes(2);

    const key = [...map.keys()][0]!;
    map.set(key, '{invalid');
    expect((await ask(app, cachedQuestion)).body).toEqual(cold.body);
    vi.mocked(store.get).mockRejectedValueOnce(new Error('redis offline'));
    expect((await ask(app, cachedQuestion)).body).toEqual(cold.body);
    vi.mocked(store.get).mockImplementationOnce(() => new Promise(() => {}));
    expect((await ask(app, cachedQuestion)).body).toEqual(cold.body);
    expect(generate.generate).toHaveBeenCalledTimes(5);
    expect(classify).not.toHaveBeenCalled();
  } finally {
    await app.close();
  }
});
