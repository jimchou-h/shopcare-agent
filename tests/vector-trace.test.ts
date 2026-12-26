import { describe, expect, it } from 'vitest';
import { ALLOWED_ATTRIBUTE_KEYS, sanitizeAttributes } from '../src/server/tracing/attributes';
import { buildApp, type BuildAppOptions } from '../src/server/app';
import type { AnswerCacheConfig, ServerConfig } from '../src/server/config';
import { POLICY_INDEX } from '../src/server/faq/corpus';
import { buildPolicyVectorArtifact } from '../src/server/faq/policy-vectors/build';
import type { PolicyVectorArtifact } from '../src/server/faq/policy-vectors/types';
import {
  createOnlinePolicyVectorRuntime,
  type OnlinePolicyVectorRuntime
} from '../src/server/faq/policy-vectors/online';
import { readyPolicyVectorIndex } from '../src/server/faq/policy-vectors/runtime';
import {
  type VectorStore
} from '../src/server/faq/policy-vectors/store';
import type { EmbeddingClient } from '../src/server/faq/vector';
import type { RetrievalObservation } from '../src/server/chat/retrieval-route';
import type { IntentClassifier } from '../src/server/chat/handoff';
import type { DeepSeekGenerator } from '../src/server/deepseek/client';
import type { AnswerCacheStore } from '../src/server/chat/answer-cache';
import {
  createRecordingTracer,
  type TraceRecord,
  type TraceSpanRecord
} from '../src/server/tracing';
import { createFixtureMilvusStore } from '../scripts/eval/vector-strict';

const HEADERS = { host: 'vector-trace.test', origin: 'http://vector-trace.test' };
const QUESTION = '换货期限是多久？';

function keywordEmbedding(): EmbeddingClient & { calls: string[][] } {
  const calls: string[][] = [];
  return {
    model: 'vector-trace-stub',
    dimensions: 4,
    calls,
    embed: async (inputs) => {
      calls.push([...inputs]);
      return inputs.map((text) => {
        if (text.includes('期限') || text.includes('几天')) return [1, 0, 0, 0];
        if (text.includes('运费') || text.includes('邮费')) return [0, 1, 0, 0];
        if (text.includes('退货')) return [0, 0, 1, 0];
        return [0, 0, 0, 1];
      });
    }
  };
}

const TARGET: NonNullable<ServerConfig['milvusVector']> = {
  address: 'http://127.0.0.1:19530',
  database: 'shopcare_policy',
  alias: 'shopcare_policy_vectors',
  collectionPrefix: 'shopcare_policy_',
  timeoutMs: 400,
  index: { type: 'FLAT', metricType: 'COSINE' },
  username: 'shopcare_vector_reader',
  password: 'reader-secret-123456'
};

interface Fixture {
  readonly embedding: EmbeddingClient & { calls: string[][] };
  readonly artifact: PolicyVectorArtifact;
  readonly target: NonNullable<ServerConfig['milvusVector']>;
}

async function fixture(): Promise<Fixture> {
  const embedding = keywordEmbedding();
  const artifact = await buildPolicyVectorArtifact({
    index: POLICY_INDEX,
    client: embedding,
    outputPath: 'unused.json'
  });
  embedding.calls.length = 0;
  return { embedding, artifact, target: TARGET };
}

function fixedGenerator(): DeepSeekGenerator {
  return {
    generate: async ({ candidates }) => {
      const target = candidates.find((candidate) => candidate.faqId === 'faq-exchange-window') ?? candidates[0];
      if (!target) return { status: 'insufficient_evidence' };
      return {
        status: 'answered',
        faqId: target.faqId,
        evidenceQuote: target.excerpt.slice(0, 20),
        answer: '换货期限固定答复。'
      };
    }
  };
}

function classifier(): IntentClassifier {
  return { classify: async () => 'policy' };
}

interface RecordingStore {
  readonly store: VectorStore;
  readonly searches: Array<{ physicalName: string; topK: number }>;
  readonly inspects: { count: number };
}

function recordingFixtureStore(
  data: Fixture,
  outcome: 'ok' | 'empty' | 'unavailable' | 'search_timeout',
  options: { delayMs?: number; secretError?: string } = {}
): RecordingStore {
  const base = createFixtureMilvusStore({
    artifact: data.artifact,
    index: POLICY_INDEX,
    target: data.target,
    outcome
  });
  const searches: Array<{ physicalName: string; topK: number }> = [];
  const inspects = { count: 0 };
  const store: VectorStore = {
    backend: base.backend,
    resolveBinding: () => base.resolveBinding(),
    inspectBinding: async (binding) => {
      inspects.count += 1;
      return base.inspectBinding!(binding);
    },
    search: async (binding, request) => {
      searches.push({ physicalName: binding.physicalName, topK: request.topK });
      if (options.delayMs) {
        await new Promise((resolve) => setTimeout(resolve, options.delayMs));
      }
      if (options.secretError) {
        throw new Error(options.secretError);
      }
      return base.search(binding, request);
    },
    close: () => base.close()
  };
  return { store, searches, inspects };
}

function runtimeFor(store: VectorStore, data: Fixture): OnlinePolicyVectorRuntime {
  return createOnlinePolicyVectorRuntime({
    store,
    target: data.target,
    index: POLICY_INDEX,
    model: data.embedding.model,
    dimensions: data.embedding.dimensions,
    recheckIntervalMs: 60_000,
    bindingTtlMs: 90_000
  });
}

function config(overrides: Partial<ServerConfig> = {}): ServerConfig {
  return {
    chatMode: 'deepseek',
    deepseekApiKey: 'sk-trace-test',
    policyAnswerChain: 'simplified',
    retrievalStrategy: 'vector',
    rerankEnabled: false,
    policyPreclassificationEnabled: false,
    traceMode: 'local',
    databasePath: ':memory:',
    ...overrides
  };
}

function baseOptions(data: Fixture, overrides: Partial<BuildAppOptions> = {}): BuildAppOptions {
  return {
    config: config(),
    handoffClassifier: classifier(),
    generate: fixedGenerator(),
    embeddingClient: data.embedding,
    rateLimit: { limit: 100_000, windowMs: 60_000 },
    ...overrides
  };
}

function retrievalSpan(record: TraceRecord | undefined): TraceSpanRecord | undefined {
  return record?.spans.find((span) => span.name === 'retrieval.candidates');
}

async function ask(
  options: BuildAppOptions,
  question = QUESTION
): Promise<{ response: Awaited<ReturnType<ReturnType<typeof buildApp>['inject']>>; records: TraceRecord[]; routes: RetrievalObservation[] }> {
  const records: TraceRecord[] = [];
  const routes: RetrievalObservation[] = [];
  const tracer = createRecordingTracer({ sink: { record: (record) => records.push(record) } });
  const app = buildApp({
    ...options,
    observeRoute: (event) => routes.push(event),
    tracer
  });
  try {
    const response = await app.inject({
      method: 'POST',
      url: '/api/chat',
      headers: HEADERS,
      payload: { question }
    });
    return { response, records, routes };
  } finally {
    await app.close();
  }
}

describe('add-vector-store D · 脱敏追踪与四类路径对照', () => {
  it('同一公开问句分别走 Memory、有效 Milvus、Milvus 降级与暖缓存，各自区分后端、版本、耗时与调用数', async () => {
    const data = await fixture();

    // 1. Memory 预计算命中：只有问题编码，索引来源为 snapshot。
    const memory = await ask(
      baseOptions(data, {
        config: config(),
        policyVectorIndex: {
          status: 'ready',
          value: readyPolicyVectorIndex(data.artifact, POLICY_INDEX)
        }
      })
    );
    expect(memory.response.statusCode, memory.response.body).toBe(200);
    expect(data.embedding.calls).toHaveLength(1);
    const memoryTrace = retrievalSpan(memory.records.at(-1));
    expect(memoryTrace?.attributes).toMatchObject({
      indexSource: 'snapshot',
      vectorBackend: 'memory',
      vectorActualBackend: 'memory',
      vectorResult: 'ok',
      vectorEncodeCalls: 1,
      vectorEncodedQueries: 1,
      vectorSearchCalls: 1
    });
    expect(memoryTrace?.attributes.vectorIndexType).toBeUndefined();
    expect(Number(memoryTrace?.attributes.vectorSearchMs)).toBeGreaterThanOrEqual(0);
    expect(Number(memoryTrace?.attributes.queryEncodeCalls)).toBe(1);
    expect(memoryTrace?.attributes.vectorBinding).toBeUndefined();
    expect(memoryTrace?.attributes.candidateIds).toContain('faq-exchange-window');

    // 2. 有效 Milvus：绑定物理名与安全发布标识进入轨迹，编码/搜索次数与实际外呼一致。
    const okStore = recordingFixtureStore(data, 'ok', { delayMs: 12 });
    const okRuntime = runtimeFor(okStore.store, data);
    data.embedding.calls.length = 0;
    const milvus = await ask(
      baseOptions(data, { config: config(), onlinePolicyVectorRuntime: okRuntime })
    );
    expect(milvus.response.statusCode).toBe(200);
    expect(okStore.searches).toHaveLength(1);
    expect(data.embedding.calls).toHaveLength(1);
    const milvusTrace = retrievalSpan(milvus.records.at(-1));
    expect(milvusTrace?.attributes.actualRoute).toBe('vector');
    expect(milvusTrace?.attributes.degraded).toBe(false);
    expect(milvusTrace?.attributes).toMatchObject({
      indexSource: 'remote',
      vectorBackend: 'milvus',
      vectorActualBackend: 'milvus',
      vectorResult: 'ok',
      vectorIndexType: 'FLAT',
      vectorEncodeCalls: 1,
      vectorEncodedQueries: 1,
      vectorSearchCalls: 1
    });
    expect(String(milvusTrace?.attributes.vectorBinding)).toMatch(/^pub_[a-f0-9]{16}$/);
    expect(Number(milvusTrace?.attributes.vectorRecheckMs)).toBeGreaterThanOrEqual(0);
    expect(Number(milvusTrace?.attributes.vectorSearchMs)).toBeGreaterThanOrEqual(10);
    expect(Number(milvusTrace?.attributes.vectorRawHits)).toBeGreaterThan(0);
    expect(Number(milvusTrace?.attributes.vectorCandidateCount)).toBeGreaterThan(0);
    await okRuntime.close();

    // 3. Milvus 不可用后在线 BM25：零编码零搜索，稳定原因可定位且仍完成答复。
    const downStore = recordingFixtureStore(data, 'unavailable');
    const downRuntime = runtimeFor(downStore.store, data);
    data.embedding.calls.length = 0;
    const degraded = await ask(
      baseOptions(data, { config: config(), onlinePolicyVectorRuntime: downRuntime })
    );
    expect(degraded.response.statusCode).toBe(200);
    expect(downStore.searches).toHaveLength(0);
    expect(data.embedding.calls).toHaveLength(0);
    const degradedTrace = retrievalSpan(degraded.records.at(-1));
    expect(degradedTrace?.attributes).toMatchObject({
      actualRoute: 'vector-fallback-bm25',
      degraded: true,
      indexSource: 'unavailable',
      vectorBackend: 'milvus',
      vectorActualBackend: 'bm25',
      vectorResult: 'degraded',
      vectorEncodeCalls: 0,
      vectorSearchCalls: 0
    });
    expect(String(degradedTrace?.attributes.vectorFailure)).toBe('vector_store_unavailable');
    await downRuntime.close();

    // 4. 暖缓存：第二轮零向量编码与搜索，未进入检索阶段，不冒充向量成功。
    const cacheConfig: AnswerCacheConfig = {
      enabled: true,
      url: 'redis://trace-cache',
      ttlMs: 600_000,
      timeoutMs: 50,
      namespace: 'vector-trace'
    };
    const seed = new Map<string, string>();
    const cacheStore: AnswerCacheStore = {
      get: async (key) => seed.get(key),
      set: async (key, value) => {
        seed.set(key, value);
      }
    };
    const cacheSearch = recordingFixtureStore(data, 'ok');
    const cacheRuntime = runtimeFor(cacheSearch.store, data);
    const records: TraceRecord[] = [];
    const tracer = createRecordingTracer({ sink: { record: (record) => records.push(record) } });
    const cacheApp = buildApp(
      baseOptions(data, {
        config: config({ answerCache: cacheConfig }),
        onlinePolicyVectorRuntime: cacheRuntime,
        answerCacheStore: cacheStore,
        tracer
      })
    );
    try {
      const warm = await cacheApp.inject({
        method: 'POST',
        url: '/api/chat',
        headers: HEADERS,
        payload: { question: QUESTION }
      });
      expect(warm.statusCode).toBe(200);
      expect(cacheSearch.searches).toHaveLength(1);
      expect(data.embedding.calls).toHaveLength(1);
      records.length = 0;
      cacheSearch.searches.length = 0;
      data.embedding.calls.length = 0;

      const cached = await cacheApp.inject({
        method: 'POST',
        url: '/api/chat',
        headers: HEADERS,
        payload: { question: QUESTION }
      });
      expect(cached.statusCode).toBe(200);
      expect(cached.json()).toMatchObject({ status: 'answered' });
      expect(cacheSearch.searches).toHaveLength(0);
      expect(data.embedding.calls).toHaveLength(0);
      const record = records.at(-1)!;
      expect(retrievalSpan(record)).toBeUndefined();
      expect(record.spans.some(
        (span) => span.name === 'cache.lookup' && span.attributes.decision === 'hit'
      )).toBe(true);
      expect(record.attributes).toMatchObject({
        indexSource: 'unused',
        vectorBackend: 'milvus',
        vectorActualBackend: 'none',
        vectorResult: 'skipped',
        vectorEncodeCalls: 0,
        vectorSearchCalls: 0
      });
      expect(record.attributes.vectorBinding).toBeUndefined();
    } finally {
      await cacheApp.close();
      await cacheRuntime.close();
    }
  }, 60_000);

  it('合法空候选、搜索超时与精排失败各自可区分，且不把降级算作远端成功', async () => {
    const data = await fixture();

    // 合法空候选：实际 Milvus 搜索成功、零命中，不报故障。
    const emptyStore = recordingFixtureStore(data, 'empty');
    const emptyRuntime = runtimeFor(emptyStore.store, data);
    const empty = await ask(
      baseOptions(data, { config: config(), onlinePolicyVectorRuntime: emptyRuntime })
    );
    expect(empty.response.statusCode).toBe(200);
    expect(emptyStore.searches).toHaveLength(1);
    const emptyTrace = retrievalSpan(empty.records.at(-1));
    expect(emptyTrace?.attributes).toMatchObject({
      vectorBackend: 'milvus',
      vectorActualBackend: 'milvus',
      vectorResult: 'ok',
      vectorSearchCalls: 1,
      vectorCandidateCount: 0,
      candidateCount: 0
    });
    expect(emptyTrace?.attributes.vectorFailure).toBeUndefined();
    await emptyRuntime.close();

    // 已发出后超时：按实际动作计数并整批降级，失败原因稳定。
    const timeoutStore = recordingFixtureStore(data, 'search_timeout');
    const timeoutRuntime = runtimeFor(timeoutStore.store, data);
    const timeout = await ask(
      baseOptions(data, { config: config(), onlinePolicyVectorRuntime: timeoutRuntime })
    );
    expect(timeout.response.statusCode).toBe(200);
    expect(timeoutStore.searches).toHaveLength(1);
    const timeoutTrace = retrievalSpan(timeout.records.at(-1));
    expect(timeoutTrace?.attributes).toMatchObject({
      actualRoute: 'vector-fallback-bm25',
      degraded: true,
      vectorBackend: 'milvus',
      vectorActualBackend: 'bm25',
      vectorResult: 'degraded',
      vectorEncodeCalls: 1,
      vectorSearchCalls: 1
    });
    expect(String(timeoutTrace?.attributes.vectorFailure)).toBe('vector_store_timeout');
    // 绑定失效后下一轮不再发起搜索。
    const afterTimeout = await ask(
      baseOptions(data, { config: config(), onlinePolicyVectorRuntime: timeoutRuntime })
    );
    expect(afterTimeout.response.statusCode).toBe(200);
    expect(timeoutStore.searches).toHaveLength(1);
    await timeoutRuntime.close();

    // 精排失败与存储故障分开：向量仍成功时只记重排降级。
    const rerankStore = recordingFixtureStore(data, 'ok');
    const rerankRuntime = runtimeFor(rerankStore.store, data);
    const rerankFailure = await ask(
      baseOptions(data, {
        config: config({ retrievalStrategy: 'rrf-rerank', rerankEnabled: true }),
        onlinePolicyVectorRuntime: rerankRuntime,
        rerankClient: {
          model: 'broken-rerank',
          rank: async () => {
            throw new Error('rerank upstream down');
          }
        }
      })
    );
    expect(rerankFailure.response.statusCode).toBe(200);
    const rerankTrace = retrievalSpan(rerankFailure.records.at(-1));
    expect(rerankTrace?.attributes).toMatchObject({
      actualRoute: 'rrf-rerank-fallback-rrf',
      degraded: true,
      vectorBackend: 'milvus',
      vectorActualBackend: 'milvus',
      vectorResult: 'ok',
      vectorSearchCalls: 1
    });
    expect(rerankTrace?.attributes.vectorFailure).toBeUndefined();
    const rerankSpan = rerankFailure.records.at(-1)?.spans.find(
      (span) => span.name === 'retrieval.rerank'
    );
    expect(rerankSpan?.attributes.applied).toBe(false);
    expect(typeof rerankSpan?.attributes.reason).toBe('string');
    await rerankRuntime.close();
  }, 60_000);

  it('远端错误只输出白名单字段：凭证、地址、向量、问句与 SDK 原文均缺席', async () => {
    const data = await fixture();
    const secrets = [
      'https://10.20.30.40:19530',
      'sk-live-should-not-leak',
      'reader-secret-123456',
      '[0.111,0.222,0.333,0.444]',
      '换货期限是多久？'
    ];
    const leakStore = recordingFixtureStore(data, 'ok', {
      secretError: `sdk failure token=sk-live-should-not-leak at https://10.20.30.40:19530 vector [0.111,0.222,0.333,0.444] question=换货期限是多久？`
    });
    const leakRuntime = runtimeFor(leakStore.store, data);
    const result = await ask(
      baseOptions(data, { config: config(), onlinePolicyVectorRuntime: leakRuntime })
    );
    expect(result.response.statusCode).toBe(200);
    const trace = result.records.at(-1)!;
    const span = retrievalSpan(trace);
    expect(span?.attributes).toMatchObject({
      vectorBackend: 'milvus',
      vectorActualBackend: 'bm25',
      vectorResult: 'degraded'
    });
    expect(typeof span?.attributes.vectorFailure).toBe('string');
    const serialized = JSON.stringify(trace);
    const body = result.response.body;
    for (const secret of secrets) {
      expect(serialized).not.toContain(secret);
      expect(body).not.toContain(secret);
    }
    // 所有导出键都在白名单内；未登记的 SDK 字段不会透传。
    for (const key of Object.keys(trace.attributes)) {
      expect(ALLOWED_ATTRIBUTE_KEYS.has(key), `root ${key}`).toBe(true);
    }
    for (const item of trace.spans) {
      for (const key of Object.keys(item.attributes)) {
        expect(ALLOWED_ATTRIBUTE_KEYS.has(key), `${item.name} ${key}`).toBe(true);
      }
    }
    await leakRuntime.close();

    const sanitized = sanitizeAttributes({
      vectorBackend: 'milvus',
      vectorActualBackend: 'milvus',
      vectorBinding: 'pub_0123456789abcdef',
      vectorIndexType: 'FLAT',
      vectorResult: 'ok',
      vectorFailure: 'fingerprint_mismatch',
      vectorRecheckMs: 4.5,
      vectorSearchMs: 2.25,
      vectorEncodeCalls: 1,
      vectorSearchCalls: 1,
      address: 'http://10.20.30.40:19530',
      credential: 'sk-live-should-not-leak',
      question: '换货期限是多久？',
      vector: [0.111, 0.222],
      sdkError: 'raw sdk error'
    });
    expect(sanitized).toEqual({
      vectorBackend: 'milvus',
      vectorActualBackend: 'milvus',
      vectorBinding: 'pub_0123456789abcdef',
      vectorIndexType: 'FLAT',
      vectorResult: 'ok',
      vectorFailure: 'fingerprint_mismatch',
      vectorRecheckMs: 4.5,
      vectorSearchMs: 2.25,
      vectorEncodeCalls: 1,
      vectorSearchCalls: 1
    });
    expect(sanitizeAttributes({ vectorActualBackend: 'qdrant' }).vectorActualBackend).toBeUndefined();
    expect(sanitizeAttributes({ vectorBackend: 'memory', vectorResult: 'skipped' })).toEqual({
      vectorBackend: 'memory',
      vectorResult: 'skipped'
    });
  }, 60_000);
});
