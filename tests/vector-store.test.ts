import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { ConfigError, loadConfig, loadDeploymentConfig, type MilvusVectorConfig } from '../src/server/config';
import { buildApp } from '../src/server/app';
import {
  createMemoryVectorStore,
  createMilvusVectorStore,
  parseVectorStoreHits,
  VectorStoreError,
  VECTOR_STORE_ERROR_CODES,
  type MilvusClientLike,
  type MilvusSdkLike,
  type VectorStore
} from '../src/server/faq/policy-vectors/index.js';
import type { EmbeddingClient } from '../src/server/faq/vector';
import { POLICY_INDEX } from '../src/server/faq/corpus';
import type { RetrievalObservation } from '../src/server/chat/retrieval-route';
import type { AnswerCacheStore } from '../src/server/chat/answer-cache';
import { runVectorCli } from '../src/server/faq/policy-vectors/vector-cli';
import { runProcess } from './support/async-process';

vi.mock('@zilliz/milvus2-sdk-node', () => {
  throw new Error('Milvus SDK 不能在默认 Memory 路径加载');
});

const MILVUS_ENV = {
  POLICY_VECTOR_BACKEND: 'milvus',
  MILVUS_ADDRESS: 'http://127.0.0.1:19530',
  MILVUS_DATABASE: 'shopcare_policy',
  MILVUS_ALIAS: 'shopcare_policy_vectors',
  MILVUS_USERNAME: 'shopcare_vector_reader',
  MILVUS_PASSWORD: 'reader-secret-123456'
} as const;

function milvusConfig(overrides: NodeJS.ProcessEnv = {}): MilvusVectorConfig {
  const config = loadConfig({ CHAT_MODE: 'preset', ...MILVUS_ENV, ...overrides });
  if (!config.milvusVector) {
    throw new Error('测试配置缺少 milvusVector');
  }
  return config.milvusVector;
}

function expectConfigError(env: NodeJS.ProcessEnv, pattern: RegExp): void {
  let message = '';
  try {
    loadConfig({ CHAT_MODE: 'preset', ...env });
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    message = (error as Error).message;
  }
  expect(message).toMatch(pattern);
  expect(message).not.toContain('reader-secret-123456');
  expect(message).not.toContain('127.0.0.1');
}

describe('Policy vector backend configuration', () => {
  it('defaults to Memory and ignores stray Milvus and management variables', () => {
    expect(loadConfig({})).toEqual({ chatMode: 'preset' });
    expect(
      loadConfig({
        CHAT_MODE: 'preset',
        MILVUS_ADDRESS: 'http://127.0.0.1:19530',
        MILVUS_ADMIN_USERNAME: 'root',
        MILVUS_ADMIN_PASSWORD: 'admin-secret-123',
        MILVUS_MINIO_ACCESS_KEY: 'stray',
        MILVUS_MINIO_SECRET_KEY: 'stray-secret'
      })
    ).toEqual({ chatMode: 'preset' });
    const deployment = loadDeploymentConfig({
      DEEPSEEK_API_KEY: 'sk-test',
      DEMO_ACCESS_MODE: 'restricted',
      MILVUS_ADMIN_USERNAME: 'root',
      MILVUS_ADMIN_PASSWORD: 'admin-secret-123'
    });
    expect(deployment.policyVectorBackend).toBeUndefined();
    expect(deployment.milvusVector).toBeUndefined();
  });

  it('parses explicit Milvus readonly config and default flat cosine index', () => {
    const config = loadConfig({ CHAT_MODE: 'preset', ...MILVUS_ENV });
    expect(config.policyVectorBackend).toBe('milvus');
    expect(config.milvusVector).toEqual({
      address: 'http://127.0.0.1:19530',
      database: 'shopcare_policy',
      alias: 'shopcare_policy_vectors',
      collectionPrefix: 'shopcare_policy_',
      timeoutMs: 3000,
      username: 'shopcare_vector_reader',
      password: 'reader-secret-123456',
      index: { type: 'FLAT', metricType: 'COSINE' }
    });
    expect(loadConfig({ CHAT_MODE: 'preset', POLICY_VECTOR_BACKEND: 'memory' }).policyVectorBackend).toBe('memory');
  });

  it('accepts explicit HNSW settings only with complete valid positive parameters', () => {
    const config = milvusConfig({
      MILVUS_INDEX_TYPE: 'hnsw',
      MILVUS_HNSW_M: '32',
      MILVUS_HNSW_EF_CONSTRUCTION: '400',
      MILVUS_HNSW_EF: '128',
      MILVUS_TIMEOUT_MS: '2500'
    });
    expect(config.index).toEqual({
      type: 'HNSW',
      metricType: 'COSINE',
      m: 32,
      efConstruction: 400,
      ef: 128
    });
    expect(config.timeoutMs).toBe(2500);
  });

  it.each([
    ['unknown backend', { POLICY_VECTOR_BACKEND: 'qdrant' }, /POLICY_VECTOR_BACKEND/],
    ['missing address', { ...MILVUS_ENV, MILVUS_ADDRESS: '' }, /MILVUS_ADDRESS/],
    ['invalid address protocol', { ...MILVUS_ENV, MILVUS_ADDRESS: 'ftp://127.0.0.1:19530' }, /MILVUS_ADDRESS/],
    ['address with credentials', { ...MILVUS_ENV, MILVUS_ADDRESS: 'http://user:pass@127.0.0.1:19530' }, /MILVUS_ADDRESS/],
    ['address with path', { ...MILVUS_ENV, MILVUS_ADDRESS: 'http://127.0.0.1:19530/v2' }, /MILVUS_ADDRESS/],
    ['missing database', { ...MILVUS_ENV, MILVUS_DATABASE: '   ' }, /MILVUS_DATABASE/],
    ['invalid database identifier', { ...MILVUS_ENV, MILVUS_DATABASE: 'bad-name' }, /MILVUS_DATABASE/],
    ['missing alias', { ...MILVUS_ENV, MILVUS_ALIAS: '' }, /MILVUS_ALIAS/],
    ['invalid collection prefix', { ...MILVUS_ENV, MILVUS_COLLECTION_PREFIX: 'Bad-Prefix' }, /MILVUS_COLLECTION_PREFIX/],
    ['missing username', { ...MILVUS_ENV, MILVUS_USERNAME: '' }, /MILVUS_USERNAME/],
    ['root username rejected', { ...MILVUS_ENV, MILVUS_USERNAME: 'root' }, /root/],
    ['missing password', { ...MILVUS_ENV, MILVUS_PASSWORD: '   ' }, /MILVUS_PASSWORD/],
    ['default password rejected', { ...MILVUS_ENV, MILVUS_PASSWORD: 'Milvus' }, /MILVUS_PASSWORD/],
    ['short password rejected', { ...MILVUS_ENV, MILVUS_PASSWORD: 'short-pass' }, /MILVUS_PASSWORD/],
    ['non positive timeout', { ...MILVUS_ENV, MILVUS_TIMEOUT_MS: '0' }, /MILVUS_TIMEOUT_MS/],
    ['decimal timeout', { ...MILVUS_ENV, MILVUS_TIMEOUT_MS: '12.5' }, /MILVUS_TIMEOUT_MS/],
    ['oversized timeout', { ...MILVUS_ENV, MILVUS_TIMEOUT_MS: '90000' }, /MILVUS_TIMEOUT_MS/],
    ['non numeric timeout', { ...MILVUS_ENV, MILVUS_TIMEOUT_MS: 'soon' }, /MILVUS_TIMEOUT_MS/],
    ['invalid index type', { ...MILVUS_ENV, MILVUS_INDEX_TYPE: 'IVF_FLAT' }, /MILVUS_INDEX_TYPE/],
    ['flat with hnsw params', { ...MILVUS_ENV, MILVUS_HNSW_M: '16' }, /MILVUS_HNSW_M/],
    ['hnsw invalid m', { ...MILVUS_ENV, MILVUS_INDEX_TYPE: 'HNSW', MILVUS_HNSW_M: '1' }, /MILVUS_HNSW_M/],
    [
      'hnsw invalid ef construction',
      { ...MILVUS_ENV, MILVUS_INDEX_TYPE: 'HNSW', MILVUS_HNSW_EF_CONSTRUCTION: '0' },
      /MILVUS_HNSW_EF_CONSTRUCTION/
    ],
    [
      'hnsw ef below top-k floor',
      { ...MILVUS_ENV, MILVUS_INDEX_TYPE: 'HNSW', MILVUS_HNSW_EF: '9' },
      /MILVUS_HNSW_EF/
    ],
    [
      'milvus with memory file',
      { ...MILVUS_ENV, POLICY_VECTOR_INDEX_PATH: '/tmp/vectors.json' },
      /POLICY_VECTOR_INDEX_PATH/
    ]
  ])('rejects %s before listening without echoing values', (_label, env, pattern) => {
    expectConfigError(env, pattern);
  });

  it('rejects malformed address without echoing it', () => {
    expectConfigError({ ...MILVUS_ENV, MILVUS_ADDRESS: 'not-a-url' }, /MILVUS_ADDRESS/);
  });

  it('fresh Node process proves dev, restricted deploy and default config never load the SDK', async () => {
    const script = `
      import { createRequire } from 'node:module';
      const { loadConfig, loadDeploymentConfig } = await import('./src/server/config.ts');
      const { buildApp } = await import('./src/server/app.ts');
      loadConfig({});
      loadConfig({
        CHAT_MODE: 'preset',
        RETRIEVAL_STRATEGY: 'vector',
        MILVUS_ADMIN_USERNAME: 'root',
        MILVUS_ADMIN_PASSWORD: 'admin-secret-123',
        MILVUS_ADDRESS: 'http://127.0.0.1:19530'
      });
      loadDeploymentConfig({
        DEEPSEEK_API_KEY: 'sk-test',
        DEMO_ACCESS_MODE: 'restricted',
        MILVUS_ADMIN_USERNAME: 'root',
        MILVUS_ADMIN_PASSWORD: 'admin-secret-123'
      });
      const app = buildApp({ config: { chatMode: 'preset', databasePath: ':memory:' } });
      await app.close();
      const require = createRequire(import.meta.url);
      const loaded = Object.keys(require.cache).filter((file) => file.includes('milvus2-sdk-node') || file.includes('@zilliz'));
      if (loaded.length > 0) {
        process.stderr.write('sdk-loaded');
        process.exit(2);
      }
    `;
    const result = await runProcess(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
      cwd: process.cwd(),
      timeoutMs: 30_000
    });
    expect(result.timedOut).toBe(false);
    expect(result.status).toBe(0);
    expect(`${result.stdout}${result.stderr}`).not.toContain('sdk-loaded');
  }, 45_000);
});

describe('VectorStore contract', () => {
  const readyIndex = {
    corpusVersion: 'v1',
    corpusSignature: 'sig',
    model: 'stub',
    dimensions: 2,
    index: {
      version: 'v1',
      model: 'stub',
      dimensions: 2,
      entries: [
        { id: 'a' },
        { id: 'b' },
        { id: 'c' },
        { id: 'd' }
      ],
      vectors: [
        [1, 0],
        [0, 1],
        [-1, 0],
        [0, -1]
      ]
    }
  } as unknown as Parameters<typeof createMemoryVectorStore>[0];

  it('Memory adapter keeps raw zero and negative scores with deterministic tie order', async () => {
    const store = createMemoryVectorStore(readyIndex);
    const binding = await store.resolveBinding();
    expect(binding).toEqual({ physicalName: 'memory' });
    const result = await store.search(binding, { vector: [1, 0], topK: 4 });
    expect(result.hits).toEqual([
      { id: 'a', score: 1 },
      { id: 'b', score: 0 },
      { id: 'd', score: 0 },
      { id: 'c', score: -1 }
    ]);
    expect(store.backend).toBe('memory');
    await expect(store.search({ physicalName: 'other' }, { vector: [1, 0], topK: 1 }))
      .rejects.toMatchObject({ code: VECTOR_STORE_ERROR_CODES.bindingMismatch });
    await expect(store.search(binding, { vector: [], topK: 1 }))
      .rejects.toMatchObject({ code: VECTOR_STORE_ERROR_CODES.invalidRequest });
    await store.close();
    await expect(store.resolveBinding()).rejects.toMatchObject({ code: VECTOR_STORE_ERROR_CODES.closed });
  });

  it('strictly parses empty, zero, negative, malformed, duplicate and over-budget results', () => {
    const request = { vector: [1, 0], topK: 3 };
    expect(parseVectorStoreHits([], request)).toEqual([]);
    expect(
      parseVectorStoreHits(
        [
          { id: 'faq-a', score: 0 },
          { id: 'faq-b', score: -0.25 }
        ],
        request
      )
    ).toEqual([
      { id: 'faq-a', score: 0 },
      { id: 'faq-b', score: -0.25 }
    ]);
    expect(() => parseVectorStoreHits('bad', request)).toThrow(VectorStoreError);
    expect(() => parseVectorStoreHits([{ id: '', score: 1 }], request)).toThrow(VectorStoreError);
    expect(() => parseVectorStoreHits([{ id: 'a', score: Number.NaN }], request)).toThrow(VectorStoreError);
    expect(() => {
      parseVectorStoreHits(
        [
          { id: 'a', score: 1 },
          { id: 'a', score: 0.5 }
        ],
        request
      );
    }).toThrow(VectorStoreError);
    expect(() => {
      parseVectorStoreHits(
        [
          { id: 'a', score: 1 },
          { id: 'b', score: 0.5 },
          { id: 'c', score: 0.2 },
          { id: 'd', score: 0.1 }
        ],
        request
      );
    }).toThrow(VectorStoreError);
  });

  it('Milvus adapter loads SDK lazily, uses only readonly credentials and physical binding', async () => {
    const client = {
      describeAlias: vi.fn(async () => ({
        status: { error_code: 0, reason: '' },
        collection: 'shopcare_policy_v1',
        alias: 'shopcare_policy_vectors'
      })),
      search: vi.fn(async () => ({
        status: { error_code: 0, reason: '' },
        results: [
          { id: 'faq-b', score: 0 },
          { id: 'faq-a', score: -0.1 }
        ]
      })),
      closeConnection: vi.fn(async () => undefined)
    } satisfies MilvusClientLike;
    let createdConfig: Record<string, unknown> | undefined;
    let sdkLoads = 0;
    class FakeClient implements MilvusClientLike {
      constructor(config: Record<string, unknown>) {
        createdConfig = config;
      }
      describeAlias = client.describeAlias;
      search = client.search;
      closeConnection = client.closeConnection;
    }
    const sdk: MilvusSdkLike = {
      MilvusClient: FakeClient
    };
    const config = milvusConfig();
    const store = createMilvusVectorStore({
      config,
      loadSdk: async () => {
        sdkLoads += 1;
        return sdk;
      }
    });
    expect(sdkLoads).toBe(0);
    expect(client.describeAlias).not.toHaveBeenCalled();
    const binding = await store.resolveBinding();
    expect(binding).toEqual({ physicalName: 'shopcare_policy_v1' });
    expect(sdkLoads).toBe(1);
    expect(createdConfig).toMatchObject({
      address: 'http://127.0.0.1:19530',
      username: 'shopcare_vector_reader',
      password: 'reader-secret-123456',
      database: 'shopcare_policy',
      logLevel: 'silent'
    });
    expect(createdConfig).not.toHaveProperty('token');
    expect(client.describeAlias).toHaveBeenCalledWith({
      collection_name: 'shopcare_policy_vectors',
      alias: 'shopcare_policy_vectors',
      timeout: 3000
    });

    const result = await store.search(binding, { vector: [1, 0, 0, 0], topK: 2 });
    expect(result.hits).toEqual([
      { id: 'faq-b', score: 0 },
      { id: 'faq-a', score: -0.1 }
    ]);
    expect(sdkLoads).toBe(1);
    expect(client.search).toHaveBeenCalledWith(
      expect.objectContaining({
        collection_name: 'shopcare_policy_v1',
        db_name: 'shopcare_policy',
        anns_field: 'vector',
        data: [1, 0, 0, 0],
        limit: 2,
        metric_type: 'COSINE',
        params: {}
      })
    );
    await store.close();
    expect(client.closeConnection).toHaveBeenCalledTimes(1);
  });

  it('Milvus adapter maps alias missing, permission, timeout and invalid results to stable codes', async () => {
    const baseClient = (
      override: Partial<MilvusClientLike>
    ): MilvusSdkLike => {
      class FakeClient implements MilvusClientLike {
        describeAlias = override.describeAlias ?? (async () => ({ status: { error_code: 0 } }));
        search = override.search ?? (async () => ({ status: { error_code: 0 }, results: [] }));
        closeConnection = vi.fn(async () => undefined);
      }
      return { MilvusClient: FakeClient };
    };
    const aliasMissing = createMilvusVectorStore({
      config: milvusConfig(),
      loadSdk: async () =>
        baseClient({
          describeAlias: async () => ({
            status: { error_code: 100, reason: 'alias not found: secret-name' }
          })
        })
    });
    await expect(aliasMissing.resolveBinding()).rejects.toMatchObject({
      code: VECTOR_STORE_ERROR_CODES.aliasMissing
    });

    const denied = createMilvusVectorStore({
      config: milvusConfig(),
      loadSdk: async () =>
        baseClient({
          search: async () => {
            throw Object.assign(new Error('permission denied for secret-address'), { code: 7 });
          }
        })
    });
    await expect(denied.search({ physicalName: 'shopcare_policy_v1' }, { vector: [1, 0], topK: 1 }))
      .rejects.toMatchObject({ code: VECTOR_STORE_ERROR_CODES.permissionDenied });

    const invalid = createMilvusVectorStore({
      config: milvusConfig(),
      loadSdk: async () =>
        baseClient({
          search: async () => ({ status: { error_code: 0 }, results: 'not-an-array' })
        })
    });
    await expect(invalid.search({ physicalName: 'shopcare_policy_v1' }, { vector: [1, 0], topK: 1 }))
      .rejects.toMatchObject({ code: VECTOR_STORE_ERROR_CODES.invalidResponse });

    const slow = createMilvusVectorStore({
      config: milvusConfig({ MILVUS_TIMEOUT_MS: '100' }),
      loadSdk: async () =>
        baseClient({
          search: () => new Promise(() => undefined)
        })
    });
    await expect(slow.search({ physicalName: 'shopcare_policy_v1' }, { vector: [1, 0], topK: 1 }))
      .rejects.toMatchObject({ code: VECTOR_STORE_ERROR_CODES.timeout });
  });
});

function stubEmbedding(): EmbeddingClient & { calls: string[][] } {
  const calls: string[][] = [];
  return {
    model: 'runtime-stub',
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

const JSON_HEADERS = { host: 'vector-store.test', origin: 'http://vector-store.test' };

describe('Optional backend assembly keeps default paths unchanged', () => {
  it('valid Milvus config falls back to BM25 without encoding or loading SDK', async () => {
    const embedding = stubEmbedding();
    const routes: RetrievalObservation[] = [];
    const config = loadConfig({
      CHAT_MODE: 'preset',
      RETRIEVAL_STRATEGY: 'rrf',
      ...MILVUS_ENV
    });
    const app = buildApp({
      config,
      embeddingClient: embedding,
      observeRoute: (event) => routes.push(event)
    });
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/api/chat',
        headers: JSON_HEADERS,
        payload: { question: '换货期限是多久？' }
      });
      expect(response.statusCode).toBe(200);
      expect(response.json<{ status: string }>().status).toBe('answered');
      expect(embedding.calls).toHaveLength(0);
      expect(routes[0]).toMatchObject({ route: 'rrf-fallback-bm25', degraded: true });
      expect(routes[0]?.reason).toContain('policy_vector_backend_unavailable');
    } finally {
      await app.close();
    }
  });

  it('Memory default still encodes only online when no artifact is configured, ignoring stray admin env', async () => {
    const embedding = stubEmbedding();
    const config = loadConfig({
      CHAT_MODE: 'preset',
      RETRIEVAL_STRATEGY: 'vector',
      MILVUS_ADMIN_USERNAME: 'root',
      MILVUS_ADMIN_PASSWORD: 'admin-secret-123',
      MILVUS_ADDRESS: 'http://127.0.0.1:19530'
    });
    expect(config.milvusVector).toBeUndefined();
    const app = buildApp({ config, embeddingClient: embedding });
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/api/chat',
        headers: JSON_HEADERS,
        payload: { question: '换货期限是多久？' }
      });
      expect(response.statusCode).toBe(200);
      expect(response.json<{ status: string }>().status).toBe('answered');
      // 既有未配置制品的 Memory 路线仍整库编码文档后再编码问题。
      expect(embedding.calls).toHaveLength(2);
      expect(embedding.calls[0]!.length).toBeGreaterThan(1);
      expect(embedding.calls[1]).toHaveLength(1);
    } finally {
      await app.close();
    }
  });

  it('injected store lifecycle closes with the app', async () => {
    let closed = 0;
    const store: VectorStore = {
      backend: 'memory',
      resolveBinding: async () => ({ physicalName: 'memory' }),
      search: async () => ({ hits: [] }),
      close: async () => {
        closed += 1;
      }
    };
    const app = buildApp({
      config: { chatMode: 'preset' },
      vectorStore: store
    });
    await app.close();
    expect(closed).toBe(0);
  });

  it('direct answer and warm answer cache paths make zero vector encoding calls', async () => {
    const entry = POLICY_INDEX.entries.find((item) => item.id === 'faq-return-window')!;
    const cache = new Map<string, string>();
    const store: AnswerCacheStore = {
      get: async (key) => cache.get(key),
      set: async (key, value) => {
        cache.set(key, value);
      }
    };
    const embedding = stubEmbedding();
    let generateCalls = 0;
    const generate = {
      generate: async () => {
        generateCalls += 1;
        return {
          status: 'answered' as const,
          faqId: entry.id,
          evidenceQuote: entry.excerpt,
          answer: entry.answer
        };
      }
    };
    const directApp = buildApp({
      config: {
        chatMode: 'deepseek',
        deepseekApiKey: 'sk-test',
        policyAnswerChain: 'simplified',
        retrievalStrategy: 'rrf',
        directAnswer: { enabled: true },
        policyPreclassificationEnabled: false,
        databasePath: ':memory:'
      },
      handoffClassifier: { classify: async () => 'policy' },
      generate: generate as never,
      embeddingClient: embedding
    });
    try {
      const response = await directApp.inject({
        method: 'POST',
        url: '/api/chat',
        headers: JSON_HEADERS,
        payload: { question: '退货期限是多久？' }
      });
      expect(response.statusCode).toBe(200);
      expect(response.json<{ status: string }>().status).toBe('answered');
      expect(embedding.calls).toHaveLength(0);
      expect(generateCalls).toBe(0);
    } finally {
      await directApp.close();
    }

    const cachedApp = buildApp({
      config: {
        chatMode: 'deepseek',
        deepseekApiKey: 'sk-test',
        policyAnswerChain: 'simplified',
        retrievalStrategy: 'rrf-rerank',
        rerankEnabled: true,
        directAnswer: { enabled: false },
        policyPreclassificationEnabled: false,
        answerCache: { enabled: true, url: 'redis://test', ttlMs: 600_000, timeoutMs: 50, namespace: 'test' },
        databasePath: ':memory:'
      },
      handoffClassifier: { classify: async () => 'policy' },
      generate: generate as never,
      embeddingClient: embedding,
      rerankClient: {
        model: 'test-reranker',
        rank: async (_query, documents) => documents.map((_document, index) => ({ index, relevance: 0.9 }))
      },
      answerCacheStore: store
    });
    try {
      const first = await cachedApp.inject({
        method: 'POST',
        url: '/api/chat',
        headers: JSON_HEADERS,
        payload: { question: '退货期限是多久？' }
      });
      expect(first.statusCode).toBe(200);
      expect(first.json<{ status: string }>().status).toBe('answered');
      const callsAfterFirst = embedding.calls.length;
      const generatesAfterFirst = generateCalls;
      const second = await cachedApp.inject({
        method: 'POST',
        url: '/api/chat',
        headers: JSON_HEADERS,
        payload: { question: '退货期限是多久？' }
      });
      expect(second.statusCode).toBe(200);
      expect(second.json<{ status: string }>().status).toBe('answered');
      expect(generateCalls).toBe(generatesAfterFirst);
      expect(embedding.calls.length).toBe(callsAfterFirst);
    } finally {
      await cachedApp.close();
    }
  });
});

describe('Isolated vector Compose contract', () => {
  it('pins versions, isolates project/volumes/ports and keeps Attu opt-in', () => {
    const compose = readFileSync('compose.vector.yaml', 'utf8');
    expect(compose).toMatch(/^name: shopcare-vector$/mu);
    expect(compose).toContain('milvusdb/milvus:v2.6.28');
    expect(compose).toContain('quay.io/coreos/etcd:v3.5.25');
    expect(compose).toContain('milvusdb/minio:RELEASE.2024-12-18T13-15-44Z');
    expect(compose).toContain('zilliz/attu:v3.0.0');
    expect(compose).toMatch(/profiles: \["attu"\]/u);
    expect(compose).toContain('127.0.0.1:${MILVUS_PORT:-19530}:19530');
    expect(compose).toContain('127.0.0.1:${MILVUS_ATTU_PORT:-18000}:3000');
    expect(compose).toContain('COMMON_SECURITY_AUTHORIZATIONENABLED: "true"');
    expect(compose).toContain('vector-etcd:/etcd');
    expect(compose).toContain('vector-minio:/minio_data');
    expect(compose).toContain('vector-milvus:/var/lib/milvus');
    expect(compose).not.toContain('shopcare-data');
    expect(compose).not.toContain('minioadmin');
    expect(compose).toContain('${MILVUS_MINIO_ACCESS_KEY:-}');
    expect(compose).toContain('${MILVUS_MINIO_SECRET_KEY:-}');
    const service = (name: string) => {
      const start = compose.indexOf(`  ${name}:\n`);
      if (start < 0) return '';
      const rest = compose.slice(start);
      const next = rest.slice(1).search(/^ {2}[a-z][a-z0-9-]*:$/mu);
      return next < 0 ? rest : rest.slice(0, next + 1);
    };
    expect(service('etcd')).not.toContain('ports:');
    expect(service('minio')).not.toContain('ports:');
    expect(service('milvus')).toContain('ports:');
    expect(service('attu')).toContain('profiles: ["attu"]');
  });

  it('declares fixed SDK dependency, vector scripts and lockfile entry', () => {
    const packageJson = JSON.parse(readFileSync('package.json', 'utf8')) as {
      scripts: Record<string, string>;
      dependencies: Record<string, string>;
    };
    expect(packageJson.dependencies['@zilliz/milvus2-sdk-node']).toBe('2.6.17');
    expect(packageJson.scripts['vector:up']).toBe('tsx scripts/vector.ts up');
    expect(packageJson.scripts['vector:init']).toBe('tsx scripts/vector.ts init');
    expect(packageJson.scripts['vector:doctor']).toBe('tsx scripts/vector.ts doctor');
    expect(packageJson.scripts['vector:down']).toBe('tsx scripts/vector.ts down');
    const lock = readFileSync('pnpm-lock.yaml', 'utf8');
    expect(lock).toContain('@zilliz/milvus2-sdk-node');
    expect(lock).toMatch(/@zilliz\/milvus2-sdk-node@2\.6\.17/u);
  });
});

interface FakeMilvusState {
  databases: Set<string>;
  roles: Map<string, Set<string>>;
  users: Map<string, string>;
  userRoles: Map<string, string>;
  grants: Map<string, Set<string>>;
  collections: Set<string>;
  aliases: Map<string, string>;
  rootLogins: number;
}

/** 离线权限烟测替身：按真实 Milvus 身份与授权状态拒绝越权写入，不访问网络。 */
function fakeMilvusSdk(
  options: { allowReaderWrite?: boolean; state?: FakeMilvusState } = {}
): { sdk: MilvusSdkLike; state: FakeMilvusState } {
  const state: FakeMilvusState = options.state ?? {
    databases: new Set(['default']),
    roles: new Map([['admin', new Set<string>()]]),
    users: new Map([['root', 'Milvus']]),
    userRoles: new Map(),
    grants: new Map(),
    collections: new Set(),
    aliases: new Map(),
    rootLogins: 0
  };
  const ok = { status: { error_code: 0, reason: '' } };
  const denied = { status: { error_code: 65535, reason: 'permission denied' } };
  const str = (data: Record<string, unknown> | undefined, key: string): string => {
    const value = data?.[key];
    return typeof value === 'string' ? value : '';
  };
  const can = (username: string, db: string, privilege: string): boolean => {
    if (username === 'root') return true;
    const role = state.userRoles.get(username);
    if (!role) return false;
    if (role === 'admin') return true;
    return state.grants.get(role)?.has(`${db}:${privilege}`) ?? false;
  };
  class FakeClient implements MilvusClientLike {
    readonly username: string;
    readonly password: string;
    readonly database: string;
    constructor(config: Record<string, unknown>) {
      this.username = str(config, 'username');
      this.password = str(config, 'password');
      this.database = str(config, 'database') || 'default';
    }
    private authed(): boolean {
      return state.users.get(this.username) === this.password;
    }
    private authResponse(): unknown {
      if (this.authed()) {
        if (this.username === 'root') state.rootLogins += 1;
        return ok;
      }
      return { status: { error_code: 1800, reason: 'unauthenticated' } };
    }
    async checkHealth() {
      return this.authResponse();
    }
    async getVersion() {
      return this.authed() ? { ...ok, version: 'v2.6.28-fake' } : this.authResponse();
    }
    async listDatabases() {
      return this.authed() ? { ...ok, db_names: [...state.databases] } : this.authResponse();
    }
    async createDatabase(data: Record<string, unknown>) {
      if (!this.authed()) return denied;
      const name = str(data, 'db_name');
      if (state.databases.has(name)) return { status: { error_code: 1, reason: 'database already exists' } };
      state.databases.add(name);
      return ok;
    }
    async listRoles() {
      if (!this.authed()) return denied;
      return {
        ...ok,
        results: [...state.roles.keys()].map((name) => ({ role: { name }, users: [] }))
      };
    }
    async createRole(data: Record<string, unknown>) {
      if (!this.authed()) return denied;
      const roleName = str(data, 'roleName');
      if (state.roles.has(roleName)) return { status: { error_code: 1, reason: 'role already exists' } };
      state.roles.set(roleName, new Set());
      return ok;
    }
    async listUsers() {
      if (!this.authed()) return denied;
      return { ...ok, usernames: [...state.users.keys()] };
    }
    async createUser(data: Record<string, unknown>) {
      if (!this.authed()) return denied;
      const username = str(data, 'username');
      if (state.users.has(username)) return { status: { error_code: 1, reason: 'user already exists' } };
      state.users.set(username, str(data, 'password'));
      return ok;
    }
    async describeUser(data: Record<string, unknown>) {
      if (!this.authed()) return denied;
      if (!state.users.has(str(data, 'username'))) {
        return { status: { error_code: 1, reason: 'user not found' } };
      }
      return ok;
    }
    async addUserToRole(data: Record<string, unknown>) {
      if (!this.authed()) return denied;
      const username = str(data, 'username');
      const roleName = str(data, 'roleName');
      if (!state.users.has(username) || !state.roles.has(roleName)) {
        return { status: { error_code: 1, reason: 'not found' } };
      }
      state.userRoles.set(username, roleName);
      return ok;
    }
    async grantPrivilegeV2(data: Record<string, unknown>) {
      if (!this.authed()) return denied;
      const role = str(data, 'role');
      if (!state.roles.has(role)) return { status: { error_code: 1, reason: 'role not found' } };
      const grants = state.grants.get(role) ?? new Set<string>();
      const key = `${str(data, 'db_name')}:${str(data, 'privilege')}`;
      if (grants.has(key)) return { status: { error_code: 1, reason: 'privilege already granted' } };
      grants.add(key);
      state.grants.set(role, grants);
      return ok;
    }
    async updateUser(data: Record<string, unknown>) {
      if (!this.authed()) return denied;
      const username = str(data, 'username');
      if (state.users.get(username) !== str(data, 'oldPassword')) {
        return { status: { error_code: 1, reason: 'wrong password' } };
      }
      state.users.set(username, str(data, 'newPassword'));
      return ok;
    }
    async showCollections(data: Record<string, unknown>) {
      if (!this.authed()) return denied;
      const db = str(data, 'db_name') || this.database;
      if (!can(this.username, db, 'ShowCollections')) return denied;
      return { ...ok, collection_names: [...state.collections] };
    }
    async createCollection(data: Record<string, unknown>) {
      if (!this.authed()) return denied;
      if (!options.allowReaderWrite && !can(this.username, this.database, 'CreateCollection')) return denied;
      state.collections.add(str(data, 'collection_name'));
      return ok;
    }
    async dropCollection(data: Record<string, unknown>) {
      if (!this.authed()) return denied;
      if (!options.allowReaderWrite && !can(this.username, this.database, 'DropCollection')) return denied;
      state.collections.delete(str(data, 'collection_name'));
      return ok;
    }
    async describeAlias(data: Record<string, unknown> & { collection_name: string; alias: string }) {
      if (!this.authed()) return denied;
      const db = str(data, 'db_name') || this.database;
      if (!can(this.username, db, 'DescribeAlias')) return denied;
      const alias = str(data, 'alias');
      const collection = state.aliases.get(alias);
      if (!collection) return { status: { error_code: 1, reason: 'alias not found' } };
      return { ...ok, alias, collection };
    }
    async search() {
      return this.authed() && can(this.username, this.database, 'Search')
        ? { ...ok, results: [] }
        : denied;
    }
    async closeConnection() {
      return {};
    }
  }
  return { sdk: { MilvusClient: FakeClient }, state };
}

describe('Offline CLI permission smoke with injected SDK', () => {
  it('initializes readonly identity, denies writes, rotates root and reports doctor status without leaking secrets', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vector-cli-smoke-'));
    const stdout: string[] = [];
    const stderr: string[] = [];
    const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      stdout.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);
    const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      stderr.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);
    const previousExit = process.exitCode;
    try {
      mkdirSync(join(dir, '.shopcare', 'vector'), { recursive: true });
      writeFileSync(
        join(dir, '.shopcare', 'vector', 'state.json'),
        JSON.stringify({
          version: 1,
          project: 'shopcare-vector',
          target: {
            address: 'http://127.0.0.1:19530',
            database: 'shopcare_policy',
            alias: 'shopcare_policy_vectors',
            collectionPrefix: 'shopcare_policy_',
            timeoutMs: 3000,
            index: { type: 'FLAT', metricType: 'COSINE' }
          },
          stack: { minioAccessKey: 'scvfakekey', minioSecretKey: 'fake-minio-secret-1234' },
          initialized: false
        })
      );
      const fake = fakeMilvusSdk();
      process.exitCode = undefined;
      await runVectorCli(['init'], {
        projectRoot: dir,
        env: {},
        loadSdk: async () => fake.sdk
      });
      expect(process.exitCode).not.toBe(1);
      const initOutput = JSON.parse(stdout.join('').trim()) as Record<string, unknown>;
      expect(initOutput).toMatchObject({
        ok: true,
        command: 'init',
        initialized: true,
        defaultCredentialsCleared: true,
        readerRoleVerified: true
      });
      const state = JSON.parse(
        readFileSync(join(dir, '.shopcare', 'vector', 'state.json'), 'utf8')
      ) as {
        credentials: {
          rootPassword: string;
          readerUsername: string;
          readerPassword: string;
          managerUsername: string;
          managerPassword: string;
        };
      };
      expect(fake.state.users.get('root')).not.toBe('Milvus');
      expect(fake.state.users.get(state.credentials.readerUsername)).toBe(state.credentials.readerPassword);
      expect(fake.state.users.get(state.credentials.managerUsername)).toBe(state.credentials.managerPassword);
      expect(fake.state.userRoles.get(state.credentials.readerUsername)).toBe('shopcare_vector_reader_role');
      const readerGrants = fake.state.grants.get('shopcare_vector_reader_role') ?? new Set<string>();
      expect(readerGrants.has('shopcare_policy:Search')).toBe(true);
      expect(readerGrants.has('shopcare_policy:DescribeAlias')).toBe(true);
      for (const forbidden of ['CreateCollection', 'DropCollection', 'Insert', 'Load', 'Release', 'AlterAlias', 'DropAlias', 'CreateIndex']) {
        expect(readerGrants.has(`shopcare_policy:${forbidden}`)).toBe(false);
      }
      const secrets = [
        state.credentials.rootPassword,
        state.credentials.readerPassword,
        state.credentials.managerPassword
      ];
      expect(stdout.join('')).not.toContain('reader-secret');
      for (const secret of secrets) {
        expect(stdout.join('')).not.toContain(secret);
        expect(stderr.join('')).not.toContain(secret);
      }

      stdout.length = 0;
      stderr.length = 0;
      process.exitCode = undefined;
      await runVectorCli(['doctor'], { projectRoot: dir, env: {}, loadSdk: async () => fake.sdk });
      expect(process.exitCode).not.toBe(1);
      expect(JSON.parse(stdout.join('').trim())).toMatchObject({
        ok: true,
        command: 'doctor',
        ready: true,
        readable: true,
        writeDenied: true,
        aliasPresent: false
      });
      fake.state.aliases.set('shopcare_policy_vectors', 'shopcare_policy_v1');
      stdout.length = 0;
      process.exitCode = undefined;
      await runVectorCli(['doctor'], { projectRoot: dir, env: {}, loadSdk: async () => fake.sdk });
      expect(JSON.parse(stdout.join('').trim())).toMatchObject({
        ok: true,
        command: 'doctor',
        aliasPresent: true
      });

      // 只读身份若被错误授予写入，init 的权限烟测必须阻断并保持原集合不受影响。
      const broadDir = mkdtempSync(join(tmpdir(), 'vector-cli-smoke-broad-'));
      try {
        mkdirSync(join(broadDir, '.shopcare', 'vector'), { recursive: true });
        writeFileSync(
          join(broadDir, '.shopcare', 'vector', 'state.json'),
          JSON.stringify({
            version: 1,
            project: 'shopcare-vector',
            target: {
              address: 'http://127.0.0.1:19530',
              database: 'shopcare_policy',
              alias: 'shopcare_policy_vectors',
              collectionPrefix: 'shopcare_policy_',
              timeoutMs: 3000,
              index: { type: 'FLAT', metricType: 'COSINE' }
            },
            stack: { minioAccessKey: 'scvfakekey', minioSecretKey: 'fake-minio-secret-1234' },
            initialized: false
          })
        );
        stdout.length = 0;
        stderr.length = 0;
        process.exitCode = undefined;
        const broad = fakeMilvusSdk({ allowReaderWrite: true });
        await runVectorCli(['init'], {
          projectRoot: broadDir,
          env: {},
          loadSdk: async () => broad.sdk
        });
        expect(process.exitCode).toBe(1);
        expect(JSON.parse(stderr.join('').trim())).toMatchObject({
          ok: false,
          command: 'init',
          code: 'vector_reader_privilege_too_broad'
        });
      } finally {
        rmSync(broadDir, { recursive: true, force: true });
      }
    } finally {
      outSpy.mockRestore();
      errSpy.mockRestore();
      process.exitCode = previousExit;
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
