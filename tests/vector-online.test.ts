import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp, type BuildAppOptions } from '../src/server/app';
import { loadConfig, type RetrievalStrategy, type ServerConfig } from '../src/server/config';
import { FAQ_CORPUS, POLICY_INDEX } from '../src/server/faq/corpus';
import { buildPolicyVectorArtifact } from '../src/server/faq/policy-vectors/build';
import {
  createMilvusVectorStore,
  createOnlinePolicyVectorRuntime,
  policyVectorUnavailableReason,
  searchOnlinePolicyVectors,
  withPolicyVectorRound,
  VECTOR_STORE_ERROR_CODES,
  VectorStoreError,
  type OnlinePolicyVectorRuntime,
  type OnlineVectorMeta,
  type PolicyVectorArtifact,
  type VectorStore,
  type VectorStoreBinding,
  type VectorStoreHit,
  type VectorStoreSearchResult
} from '../src/server/faq/policy-vectors';
import { readyPolicyVectorIndex } from '../src/server/faq/policy-vectors/runtime';
import { vectorTraceAttributes } from '../src/server/faq/policy-vectors/online';
import type { EmbeddingClient } from '../src/server/faq/vector';
import type { RetrievalObservation } from '../src/server/chat/retrieval-route';
import type { ChatResponse } from '../src/shared/chat';
import type { DeepSeekGenerator, MultiGeneration } from '../src/server/deepseek/client';
import type { IntentClassifier } from '../src/server/chat/handoff';
import { runVectorCli } from '../src/server/faq/policy-vectors/vector-cli';
import { setupVectorProject, type VectorProjectFixture } from './support/fake-vector-milvus';
import { tempCatalog } from './helpers/product-catalog';

const HEADERS = { host: 'vector-online.test', origin: 'http://vector-online.test' };
const QUESTION = '换货期限是多久？';

function keywordEmbedding(scale = 1, model = 'stub-embedding', dimensions = 4): EmbeddingClient & { calls: string[][] } {
  const calls: string[][] = [];
  return {
    model,
    dimensions,
    calls,
    embed: async (inputs) => {
      calls.push([...inputs]);
      return inputs.map((text) => {
        let vector: number[];
        if (text.includes('期限') || text.includes('几天')) vector = [1, 0, 0, 0];
        else if (text.includes('运费') || text.includes('邮费')) vector = [0, 1, 0, 0];
        else if (text.includes('退货')) vector = [0, 0, 1, 0];
        else vector = [0, 0, 0, 1];
        return vector.map((value) => value * scale);
      });
    }
  };
}

async function runCli(
  fixture: VectorProjectFixture,
  argv: readonly string[]
): Promise<{ ok: boolean; payload: Record<string, unknown> }> {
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
  process.exitCode = undefined;
  try {
    await runVectorCli(argv, { ...fixture.runtime, projectRoot: fixture.projectRoot });
    const failed = process.exitCode === 1;
    const parsed = JSON.parse((failed ? stderr.join('') : stdout.join('')).trim() || '{}') as Record<string, unknown>;
    return { ok: !failed, payload: parsed };
  } finally {
    process.exitCode = previousExit;
    outSpy.mockRestore();
    errSpy.mockRestore();
  }
}

async function publishVersion(
  fixture: VectorProjectFixture,
  name: string,
  client: EmbeddingClient
): Promise<{ physicalName: string; artifact: PolicyVectorArtifact }> {
  const path = join(fixture.projectRoot, `${name}.json`);
  const artifact = await buildPolicyVectorArtifact({
    index: POLICY_INDEX,
    client,
    outputPath: path,
    now: () => new Date('2026-12-26T00:00:00.000Z')
  });
  writeFileSync(path, JSON.stringify(artifact));
  const result = await runCli(fixture, ['sync', path]);
  expect(result.ok, JSON.stringify(result.payload)).toBe(true);
  return { physicalName: String(result.payload.physicalName), artifact };
}

interface StateFile {
  initialized: boolean;
  target: {
    address: string;
    database: string;
    alias: string;
    collectionPrefix: string;
    timeoutMs: number;
    index: { type: 'FLAT' | 'HNSW'; metricType: 'COSINE' };
  };
  credentials: {
    readerUsername: string;
    readerPassword: string;
  };
}

function readState(fixture: VectorProjectFixture): StateFile {
  return JSON.parse(readFileSync(fixture.stateFile, 'utf8')) as StateFile;
}

function readerEnv(fixture: VectorProjectFixture): Record<string, string> {
  const state = readState(fixture);
  return {
    MILVUS_ADDRESS: state.target.address,
    MILVUS_DATABASE: state.target.database,
    MILVUS_ALIAS: state.target.alias,
    MILVUS_COLLECTION_PREFIX: state.target.collectionPrefix,
    MILVUS_TIMEOUT_MS: String(state.target.timeoutMs),
    MILVUS_INDEX_TYPE: state.target.index.type,
    MILVUS_USERNAME: state.credentials.readerUsername,
    MILVUS_PASSWORD: state.credentials.readerPassword
  };
}

interface RecordingStore {
  store: VectorStore;
  searches: Array<{ physicalName: string; vector: number[]; topK: number }>;
  resolveCalls: { count: number };
  inspectCalls: { count: number };
}

function recordingStore(
  base: VectorStore,
  override?: (
    binding: VectorStoreBinding,
    request: { vector: readonly number[]; topK: number },
    searchNumber: number
  ) => Promise<VectorStoreSearchResult> | undefined
): RecordingStore {
  const searches: Array<{ physicalName: string; vector: number[]; topK: number }> = [];
  const resolveCalls = { count: 0 };
  const inspectCalls = { count: 0 };
  return {
    searches,
    resolveCalls,
    inspectCalls,
    store: {
      backend: base.backend,
      async resolveBinding() {
        resolveCalls.count += 1;
        return base.resolveBinding();
      },
      async inspectBinding(binding) {
        inspectCalls.count += 1;
        if (!base.inspectBinding) throw new Error('测试替身缺少只读核验');
        return base.inspectBinding(binding);
      },
      async search(binding, request) {
        const entry = { physicalName: binding.physicalName, vector: [...request.vector], topK: request.topK };
        searches.push(entry);
        const custom = override?.(binding, request, searches.length);
        if (custom) return custom;
        return base.search(binding, request);
      },
      async close() {
        await base.close();
      }
    }
  };
}

interface OnlineContext {
  app: ReturnType<typeof buildApp>;
  runtime: OnlinePolicyVectorRuntime;
  store: RecordingStore;
  embedding: EmbeddingClient & { calls: string[][] };
  config: ServerConfig;
  observations: RetrievalObservation[];
  cleanup: () => Promise<void>;
}

function createOnlineContext(
  fixture: VectorProjectFixture,
  options: {
    mode?: 'preset' | 'deepseek';
    strategy?: RetrievalStrategy;
    chain?: 'legacy' | 'simplified';
    embedding?: EmbeddingClient & { calls: string[][] };
    env?: Record<string, string>;
    config?: Partial<ServerConfig>;
    store?: VectorStore;
    storeOverride?: Parameters<typeof recordingStore>[1];
    runtime?: OnlinePolicyVectorRuntime;
    generate?: DeepSeekGenerator;
    rerankClient?: BuildAppOptions['rerankClient'];
    tracer?: BuildAppOptions['tracer'];
    handoffClassifier?: BuildAppOptions['handoffClassifier'];
    policyPlanReplay?: BuildAppOptions['policyPlanReplay'];
    answerCacheStore?: BuildAppOptions['answerCacheStore'];
    productCatalog?: BuildAppOptions['productCatalog'];
    recheckIntervalMs?: number;
    bindingTtlMs?: number;
  } = {}
): OnlineContext {
  const mode = options.mode ?? 'preset';
  const embedding = options.embedding ?? keywordEmbedding();
  const env: NodeJS.ProcessEnv = {
    CHAT_MODE: mode,
    RETRIEVAL_STRATEGY: options.strategy ?? (mode === 'preset' ? 'vector' : 'rrf-rerank'),
    ...(mode === 'deepseek'
      ? {
          DEEPSEEK_API_KEY: 'sk-test',
          POLICY_ANSWER_CHAIN: options.chain ?? 'simplified',
          POLICY_PRECLASSIFICATION_ENABLED: 'false'
        }
      : {}),
    POLICY_VECTOR_BACKEND: 'milvus',
    ...readerEnv(fixture),
    ...(options.env ?? {})
  };
  const config: ServerConfig = {
    ...loadConfig(env),
    databasePath: ':memory:',
    ...(options.config ?? {})
  };
  const baseStore =
    options.store ??
    createMilvusVectorStore({
      config: config.milvusVector!,
      loadSdk: async () => fixture.fake.sdk
    });
  const recording = recordingStore(baseStore, options.storeOverride);
  const runtime =
    options.runtime ??
    createOnlinePolicyVectorRuntime({
      store: recording.store,
      target: config.milvusVector!,
      index: POLICY_INDEX,
      model: embedding.model,
      dimensions: embedding.dimensions,
      ...(options.recheckIntervalMs !== undefined ? { recheckIntervalMs: options.recheckIntervalMs } : {}),
      ...(options.bindingTtlMs !== undefined ? { bindingTtlMs: options.bindingTtlMs } : {})
    });
  const observations: RetrievalObservation[] = [];
  const app = buildApp({
    config,
    embeddingClient: embedding,
    onlinePolicyVectorRuntime: runtime,
    observeRoute: (event) => observations.push(event),
    ...(options.generate ? { generate: options.generate } : {}),
    ...(options.rerankClient ? { rerankClient: options.rerankClient } : {}),
    ...(options.tracer ? { tracer: options.tracer } : {}),
    ...(options.handoffClassifier ? { handoffClassifier: options.handoffClassifier } : {}),
    ...(options.policyPlanReplay ? { policyPlanReplay: options.policyPlanReplay } : {}),
    ...(options.answerCacheStore ? { answerCacheStore: options.answerCacheStore } : {}),
    ...(options.productCatalog ? { productCatalog: options.productCatalog } : {})
  });
  return {
    app,
    runtime,
    store: recording,
    embedding,
    config,
    observations,
    cleanup: async () => {
      await app.close();
      runtime.stop();
      await runtime.close();
    }
  };
}

async function ask(app: ReturnType<typeof buildApp>, question = QUESTION, url = '/api/chat', headers: Record<string, string> = {}, extra: Record<string, unknown> = {}) {
  return app.inject({
    method: 'POST',
    url,
    headers: { ...HEADERS, ...headers },
    payload: { question, ...extra }
  });
}

function parseSseFinal(body: string): ChatResponse {
  const events = body
    .split('\n')
    .filter((line) => line.startsWith('data:'))
    .map((line) => JSON.parse(line.slice(5).trim()) as { type: string; response?: ChatResponse });
  const final = events.find((event) => event.type === 'final');
  if (!final?.response) throw new Error('缺少 final 事件');
  return final.response;
}

function fixedGenerator(captured: string[][], answer = '换货期限固定答复。'): DeepSeekGenerator {
  return {
    generate: async ({ candidates }) => {
      captured.push(candidates.map((candidate) => candidate.faqId));
      const target = candidates.find((candidate) => candidate.faqId === 'faq-exchange-window') ?? candidates[0];
      if (!target) return { status: 'insufficient_evidence' };
      return {
        status: 'answered',
        faqId: target.faqId,
        evidenceQuote: target.excerpt.slice(0, 20),
        answer
      };
    }
  };
}

describe('add-vector-store C · 共享政策召回与绑定', () => {
  const cleanup: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    while (cleanup.length > 0) {
      const item = cleanup.pop()!;
      await item();
    }
  });

  it.each([false, true])('熔断 AC3：Milvus 无绑定优先，已核验但开路时仍跳过编码（开启 %s）', async (enabled) => {
    const fixture = setupVectorProject();
    cleanup.push(() => fixture.cleanup());
    await publishVersion(fixture, 'circuit', keywordEmbedding());
    const config = {
      ...loadConfig({ CHAT_MODE: 'preset', POLICY_VECTOR_BACKEND: 'milvus', ...readerEnv(fixture) }),
      retrievalStrategy: 'vector' as const,
      databasePath: ':memory:'
    };
    const target = config.milvusVector!;
    const store = createMilvusVectorStore({ config: target, loadSdk: async () => fixture.fake.sdk });
    const embedding = keywordEmbedding();
    const runtime = createOnlinePolicyVectorRuntime({
      store,
      target,
      index: POLICY_INDEX,
      model: embedding.model,
      dimensions: embedding.dimensions,
      recheckIntervalMs: 60_000
    });
    const observations: RetrievalObservation[] = [];
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let monotonic = 0;
    const app = buildApp({
      config,
      embeddingClient: embedding,
      onlinePolicyVectorRuntime: runtime,
      serviceCircuit: enabled ? { now: () => monotonic } : false,
      observeRoute: (entry) => observations.push(entry)
    });
    let searches = 0;
    const failSearch = () => fixture.fake.state.failNext('search', () => {
      searches += 1;
      throw Object.assign(new Error('test upstream unavailable'), { code: 14 });
    });
    try {
      for (let i = 0; i < 3; i += 1) {
        expect((await runtime.checkNow()).ok).toBe(true);
        failSearch();
        expect((await ask(app)).json()).toMatchObject({ status: 'answered', source: { id: 'faq-exchange-window' } });
        monotonic += 1_000;
      }
      expect((await ask(app)).json()).toMatchObject({ status: 'answered' });
      expect(observations.at(-1)?.vector).toMatchObject({ encodeCalls: 0, searchCalls: 0, actualBackend: 'bm25' });
      expect(observations.at(-1)?.reason).not.toContain('service_circuit_open');
      expect((await runtime.checkNow()).ok).toBe(true);
      fixture.fake.state.failNext('search', () => { searches += 1; });
      expect((await ask(app)).json()).toMatchObject({ status: 'answered', source: { id: 'faq-exchange-window' } });
      expect(embedding.calls).toHaveLength(enabled ? 3 : 4);
      expect(searches).toBe(enabled ? 3 : 4);
      if (enabled) {
        expect(observations.at(-1)?.vector).toMatchObject({ encodeCalls: 0, searchCalls: 0, failure: 'service_circuit_open' });
        monotonic += 30_000;
        await vi.advanceTimersByTimeAsync(30_000);
        const recovered = await ask(app, QUESTION, '/api/chat/stream');
        expect(parseSseFinal(recovered.body)).toMatchObject({ status: 'answered', source: { id: 'faq-exchange-window' } });
        expect(searches).toBe(4);
        expect(observations.at(-1)?.vector).toMatchObject({ encodeCalls: 1, searchCalls: 1, actualBackend: 'milvus' });
      }
    } finally {
      await app.close();
      await runtime.close();
      vi.useRealTimers();
    }
  });

  it('AC-C1：JSON/SSE 走已验物理绑定，只编码问题、引用本地原文且与 Memory 同结果', async () => {
    const fixture = setupVectorProject();
    cleanup.push(() => fixture.cleanup());
    const v1 = await publishVersion(fixture, 'v1', keywordEmbedding());
    const ctx = createOnlineContext(fixture);
    cleanup.push(() => ctx.cleanup());
    const memoryEmbedding = keywordEmbedding();
    const memoryLoad = {
      status: 'ready' as const,
      value: readyPolicyVectorIndex(v1.artifact, POLICY_INDEX)
    };
    const memoryApp = buildApp({
      config: { chatMode: 'preset', retrievalStrategy: 'vector', databasePath: ':memory:' },
      embeddingClient: memoryEmbedding,
      policyVectorIndex: memoryLoad
    });
    cleanup.push(() => memoryApp.close());
    const memoryResponse = (await ask(memoryApp)).json<ChatResponse>();

    const jsonResponse = await ask(ctx.app);
    expect(jsonResponse.statusCode).toBe(200);
    const json = jsonResponse.json<ChatResponse>();
    expect(json).toEqual(memoryResponse);
    expect(json).toMatchObject({ status: 'answered', source: { id: 'faq-exchange-window' } });
    expect(ctx.embedding.calls).toEqual([[QUESTION]]);
    expect(memoryEmbedding.calls).toEqual([[QUESTION]]);
    expect(ctx.store.searches).toHaveLength(1);
    expect(ctx.store.searches[0]).toMatchObject({
      physicalName: v1.physicalName,
      vector: [1, 0, 0, 0],
      topK: 10
    });
    expect(ctx.observations[0]).toMatchObject({
      route: 'vector',
      degraded: false,
      vector: {
        backend: 'milvus',
        result: 'ok',
        encodeCalls: 1,
        encodedQueries: 1,
        searchCalls: 1,
        indexType: 'FLAT'
      }
    });
    expect(ctx.observations[0]?.vector?.bindingId).toMatch(/^pub_[a-f0-9]{16}$/u);

    ctx.embedding.calls.length = 0;
    ctx.store.searches.length = 0;
    const sseResponse = await ask(ctx.app, QUESTION, '/api/chat/stream', { accept: 'text/event-stream' });
    expect(sseResponse.statusCode).toBe(200);
    expect(sseResponse.headers['content-type']).toContain('text/event-stream');
    expect(parseSseFinal(sseResponse.body)).toEqual(memoryResponse);
    expect(ctx.embedding.calls).toEqual([[QUESTION]]);
    expect(ctx.store.searches).toHaveLength(1);
    expect(ctx.store.searches[0]?.physicalName).toBe(v1.physicalName);
  }, 60_000);

  it('AC-C1：正式生成与旧政策链的实际入模名单、引用和本地原文与 Memory 对照一致', async () => {
    const fixture = setupVectorProject();
    cleanup.push(() => fixture.cleanup());
    const v1 = await publishVersion(fixture, 'v1', keywordEmbedding());
    for (const chain of ['simplified', 'legacy'] as const) {
      const milvusCaptured: string[][] = [];
      const milvusEmbedding = keywordEmbedding();
      const strategy = chain === 'simplified' ? 'rrf-rerank' : 'rrf';
      const rerankClient = chain === 'simplified'
        ? {
            model: 'identity-rerank',
            rank: async (_query: string, documents: readonly string[]) => documents.map((_document, index) => ({
              index,
              relevance: documents.length - index
            }))
          }
        : undefined;
      const ctx = createOnlineContext(fixture, {
        mode: 'deepseek',
        chain,
        strategy,
        embedding: milvusEmbedding,
        generate: fixedGenerator(milvusCaptured),
        ...(rerankClient ? { rerankClient } : {})
      });
      cleanup.push(() => ctx.cleanup());
      const response = await ask(ctx.app);
      expect(response.statusCode).toBe(200);
      const body = response.json<ChatResponse>();
      expect(body).toMatchObject({ status: 'answered', source: { id: 'faq-exchange-window' } });
      expect(ctx.embedding.calls).toHaveLength(1);
      expect(ctx.store.searches).toHaveLength(1);
      expect(ctx.store.searches[0]?.physicalName).toBe(v1.physicalName);
      expect(ctx.observations.at(-1)?.vector).toMatchObject({
        backend: 'milvus',
        result: 'ok',
        encodeCalls: 1,
        searchCalls: 1
      });
      expect(milvusCaptured).toHaveLength(chain === 'simplified' ? 1 : 0);

      const memoryCaptured: string[][] = [];
      const memoryEmbedding = keywordEmbedding();
      const memoryApp = buildApp({
        config: {
          ...loadConfig({
            CHAT_MODE: 'deepseek',
            DEEPSEEK_API_KEY: 'sk-test',
            POLICY_ANSWER_CHAIN: chain,
            RETRIEVAL_STRATEGY: strategy,
            POLICY_PRECLASSIFICATION_ENABLED: 'false'
          }),
          databasePath: ':memory:'
        },
        embeddingClient: memoryEmbedding,
        policyVectorIndex: {
          status: 'ready',
          value: readyPolicyVectorIndex(v1.artifact, POLICY_INDEX)
        },
        generate: fixedGenerator(memoryCaptured),
        ...(rerankClient ? { rerankClient } : {})
      });
      cleanup.push(() => memoryApp.close());
      const memoryResponse = await ask(memoryApp);
      expect(memoryResponse.statusCode).toBe(200);
      expect(response.json<ChatResponse>()).toEqual(memoryResponse.json<ChatResponse>());
      expect(milvusCaptured).toEqual(memoryCaptured);
      expect(ctx.observations.at(-1)).toMatchObject({
        route: chain === 'simplified' ? 'rrf-rerank' : 'rrf',
        degraded: false,
        vector: { backend: 'milvus', result: 'ok', encodeCalls: 1, searchCalls: 1 }
      });
      expect(memoryEmbedding.calls).toEqual([[QUESTION]]);
    }
  }, 60_000);

  it('AC-C1：双查询批次只发一次问题编码、两次搜索共用同一物理名；第二路失败整批丢弃并可复核恢复', async () => {
    const fixture = setupVectorProject();
    cleanup.push(() => fixture.cleanup());
    const v1 = await publishVersion(fixture, 'v1', keywordEmbedding());
    let failSecond = false;
    const baseStore = createMilvusVectorStore({
      config: loadConfig({ CHAT_MODE: 'preset', POLICY_VECTOR_BACKEND: 'milvus', ...readerEnv(fixture) }).milvusVector!,
      loadSdk: async () => fixture.fake.sdk
    });
    const recording = recordingStore(baseStore, (_binding, _request, searchNumber) => {
      if (failSecond && searchNumber === 2) {
        return Promise.reject(new VectorStoreError(VECTOR_STORE_ERROR_CODES.timeout, 'timeout'));
      }
      return undefined;
    });
    const embedding = keywordEmbedding();
    const runtime = createOnlinePolicyVectorRuntime({
      store: recording.store,
      target: loadConfig({ CHAT_MODE: 'preset', POLICY_VECTOR_BACKEND: 'milvus', ...readerEnv(fixture) }).milvusVector!,
      index: POLICY_INDEX,
      model: embedding.model,
      dimensions: embedding.dimensions,
      bindingTtlMs: 90_000,
      recheckIntervalMs: 60_000
    });
    cleanup.push(() => runtime.close());
    expect(await runtime.acquireRoundBinding()).toMatchObject({ ok: true });

    const first = await searchOnlinePolicyVectors({
      runtime,
      embeddingClient: embedding,
      corpus: FAQ_CORPUS,
      corpusVersion: POLICY_INDEX.version,
      queries: ['原问：换货期限', '改写问：几天内换货']
    });
    expect(first.used).toBe(true);
    expect(first.candidates).toHaveLength(2);
    expect(first.meta).toMatchObject({
      encodeCalls: 1,
      encodedQueries: 2,
      searchCalls: 2,
      result: 'ok'
    });
    expect(embedding.calls).toEqual([['原问：换货期限', '改写问：几天内换货']]);
    expect(recording.searches).toHaveLength(2);
    expect(recording.searches.map((item) => item.physicalName)).toEqual([v1.physicalName, v1.physicalName]);

    embedding.calls.length = 0;
    recording.searches.length = 0;
    failSecond = true;
    const failed = await searchOnlinePolicyVectors({
      runtime,
      embeddingClient: embedding,
      corpus: FAQ_CORPUS,
      corpusVersion: POLICY_INDEX.version,
      queries: ['原问：换货期限', '改写问：几天内换货']
    });
    expect(failed.used).toBe(false);
    expect(failed.candidates).toEqual([[], []]);
    expect(failed.reason).toBe(policyVectorUnavailableReason(VECTOR_STORE_ERROR_CODES.timeout));
    expect(failed.meta).toMatchObject({
      encodeCalls: 1,
      encodedQueries: 2,
      searchCalls: 2,
      result: 'degraded',
      failure: VECTOR_STORE_ERROR_CODES.timeout
    });
    expect(embedding.calls).toEqual([['原问：换货期限', '改写问：几天内换货']]);
    expect(recording.searches).toHaveLength(2);
    expect(runtime.status().state).toBe('unavailable');

    // 已知无有效绑定时零编码零搜索；下一轮只读复核成功后无需重启即可恢复。
    embedding.calls.length = 0;
    recording.searches.length = 0;
    const whileDown = await searchOnlinePolicyVectors({
      runtime,
      embeddingClient: embedding,
      corpus: FAQ_CORPUS,
      corpusVersion: POLICY_INDEX.version,
      queries: ['换货期限是多久？']
    });
    expect(whileDown.used).toBe(false);
    expect(embedding.calls).toHaveLength(0);
    expect(recording.searches).toHaveLength(0);

    failSecond = false;
    const restored = await runtime.checkNow();
    expect(restored.ok).toBe(true);
    const afterRestore = await searchOnlinePolicyVectors({
      runtime,
      embeddingClient: embedding,
      corpus: FAQ_CORPUS,
      corpusVersion: POLICY_INDEX.version,
      queries: ['换货期限是多久？']
    });
    expect(afterRestore.used).toBe(true);
    expect(recording.searches).toHaveLength(1);
    expect(recording.searches[0]?.physicalName).toBe(v1.physicalName);
    expect(runtime.status()).toMatchObject({ state: 'verified', backend: 'milvus' });
  }, 60_000);

  it('AC-C2：默认 30 秒复核前继续使用已绑物理名，复核后切换新兼容版；过期绑定不延期且不发起查询', async () => {
    const fixture = setupVectorProject();
    cleanup.push(() => fixture.cleanup());
    const v1 = await publishVersion(fixture, 'v1', keywordEmbedding(1));
    const v2 = await publishVersion(fixture, 'v2', keywordEmbedding(1.1));
    expect(v1.physicalName).not.toBe(v2.physicalName);
    expect(fixture.fake.state.aliases.get('shopcare_policy_vectors')).toBe(v2.physicalName);

    const baseStore = createMilvusVectorStore({
      config: loadConfig({ CHAT_MODE: 'preset', POLICY_VECTOR_BACKEND: 'milvus', ...readerEnv(fixture) }).milvusVector!,
      loadSdk: async () => fixture.fake.sdk
    });
    const recording = recordingStore(baseStore);
    const embedding = keywordEmbedding();
    const runtime = createOnlinePolicyVectorRuntime({
      store: recording.store,
      target: loadConfig({ CHAT_MODE: 'preset', POLICY_VECTOR_BACKEND: 'milvus', ...readerEnv(fixture) }).milvusVector!,
      index: POLICY_INDEX,
      model: embedding.model,
      dimensions: embedding.dimensions
    });
    cleanup.push(() => runtime.close());
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    cleanup.push(() => {
      vi.useRealTimers();
    });
    runtime.start();
    expect(await runtime.checkNow()).toMatchObject({ ok: true });
    expect(recording.inspectCalls.count).toBe(1);
    // 批次开始后 Alias 立即切换：当前绑定仍只指向旧物理名。
    fixture.fake.state.aliases.set('shopcare_policy_vectors', v1.physicalName);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(recording.inspectCalls.count).toBe(1);
    const beforeWindow = await searchOnlinePolicyVectors({
      runtime,
      embeddingClient: embedding,
      corpus: FAQ_CORPUS,
      corpusVersion: POLICY_INDEX.version,
      queries: [QUESTION]
    });
    expect(beforeWindow.used).toBe(true);
    expect(recording.searches.at(-1)?.physicalName).toBe(v2.physicalName);

    await vi.advanceTimersByTimeAsync(1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(recording.inspectCalls.count).toBe(2);
    const afterWindow = await searchOnlinePolicyVectors({
      runtime,
      embeddingClient: embedding,
      corpus: FAQ_CORPUS,
      corpusVersion: POLICY_INDEX.version,
      queries: [QUESTION]
    });
    expect(afterWindow.used).toBe(true);
    expect(afterWindow.meta.bindingId).not.toBe(beforeWindow.meta.bindingId);
    expect(recording.searches.at(-1)?.physicalName).toBe(v1.physicalName);

    // 绑定过期且没有完成复核时必须停止新查询，且不延长旧绑定。
    let nowMs = 1_000_000;
    const expiring = createOnlinePolicyVectorRuntime({
      store: recording.store,
      target: loadConfig({ CHAT_MODE: 'preset', POLICY_VECTOR_BACKEND: 'milvus', ...readerEnv(fixture) }).milvusVector!,
      index: POLICY_INDEX,
      model: embedding.model,
      dimensions: embedding.dimensions,
      now: () => nowMs,
      bindingTtlMs: 100,
      recheckIntervalMs: 60_000
    });
    cleanup.push(() => expiring.close());
    expect((await expiring.acquireRoundBinding()).ok).toBe(true);
    nowMs += 101;
    recording.searches.length = 0;
    embedding.calls.length = 0;
    const expired = await searchOnlinePolicyVectors({
      runtime: expiring,
      embeddingClient: embedding,
      corpus: FAQ_CORPUS,
      corpusVersion: POLICY_INDEX.version,
      queries: [QUESTION]
    });
    expect(expired.used).toBe(false);
    expect(expired.reason).toBe(policyVectorUnavailableReason('binding_expired'));
    expect(embedding.calls).toHaveLength(0);
    expect(recording.searches).toHaveLength(0);
    expect(expiring.status().state).toBe('unavailable');
    expect(await expiring.checkNow()).toMatchObject({ ok: true });
    expect(expiring.status().state).toBe('verified');
  }, 60_000);

  it('AC-C2：同版指纹不符/失配时零编码零搜索降级，修复后周期复核恢复且无管理写入', async () => {
    const fixture = setupVectorProject();
    cleanup.push(() => fixture.cleanup());
    const v1 = await publishVersion(fixture, 'v1', keywordEmbedding());
    const ctx = createOnlineContext(fixture);
    cleanup.push(() => ctx.cleanup());
    const first = await ask(ctx.app);
    expect(first.statusCode).toBe(200);
    expect(first.json<ChatResponse>()).toMatchObject({ status: 'answered', source: { id: 'faq-exchange-window' } });
    expect(ctx.store.searches).toHaveLength(1);
    const aliasCallsBefore = fixture.fake.state.aliasCalls.length;
    const dropsBefore = fixture.fake.state.dropCalls.length;
    const clientConfigsBefore = fixture.fake.state.clientConfigs.length;

    const rows = fixture.fake.state.collections.get(v1.physicalName)!.rows;
    const original = rows.map((row) => ({ ...row, vector: [...row.vector] }));
    rows[0]!.publish_id = `pub_${'0'.repeat(16)}`;
    expect((await ctx.runtime.checkNow()).ok).toBe(false);
    expect(ctx.runtime.status().state).toBe('unavailable');
    expect(ctx.runtime.status().reason).toContain('fingerprint_mismatch');

    ctx.embedding.calls.length = 0;
    ctx.store.searches.length = 0;
    const degraded = await ask(ctx.app);
    expect(degraded.statusCode).toBe(200);
    expect(degraded.json<ChatResponse>()).toMatchObject({ status: 'answered', source: { id: 'faq-exchange-window' } });
    expect(ctx.embedding.calls).toHaveLength(0);
    expect(ctx.store.searches).toHaveLength(0);
    const degradedObservation = ctx.observations.at(-1)!;
    expect(degradedObservation.degraded).toBe(true);
    expect(degradedObservation.reason).toMatch(/policy_vector_backend_unavailable:.*fingerprint_mismatch/u);
    expect(degradedObservation.vector).toMatchObject({ encodeCalls: 0, searchCalls: 0, result: 'degraded' });

    fixture.fake.state.collections.get(v1.physicalName)!.rows.splice(0, rows.length, ...original);
    expect((await ctx.runtime.checkNow()).ok).toBe(true);
    ctx.embedding.calls.length = 0;
    ctx.store.searches.length = 0;
    const recovered = await ask(ctx.app);
    expect(recovered.statusCode).toBe(200);
    expect(recovered.json<ChatResponse>()).toMatchObject({ status: 'answered', source: { id: 'faq-exchange-window' } });
    expect(ctx.embedding.calls).toEqual([[QUESTION]]);
    expect(ctx.store.searches).toHaveLength(1);
    expect(ctx.store.searches[0]?.physicalName).toBe(v1.physicalName);
    expect(ctx.observations.at(-1)).toMatchObject({ route: 'vector', degraded: false });
    // 只读路径保持零管理写入。
    expect(fixture.fake.state.aliasCalls).toHaveLength(aliasCallsBefore);
    expect(fixture.fake.state.dropCalls).toHaveLength(dropsBefore);
    expect(fixture.fake.state.clientConfigs.slice(clientConfigsBefore).every((config) =>
      config.username === readState(fixture).credentials.readerUsername)).toBe(true);
  }, 60_000);

  it('AC-C2：超时、读权限拒绝与未知候选污染整批降级，BM25 证据仍核验且无 Memory 重建、重试或写操作', async () => {
    const fixture = setupVectorProject();
    cleanup.push(() => fixture.cleanup());
    const v1 = await publishVersion(fixture, 'v1', keywordEmbedding());
    const cases: Array<{
      name: string;
      reason: string;
      override: NonNullable<Parameters<typeof recordingStore>[1]>;
    }> = [
      {
        name: 'search timeout',
        reason: VECTOR_STORE_ERROR_CODES.timeout,
        override: () => Promise.reject(new VectorStoreError(VECTOR_STORE_ERROR_CODES.timeout, 'timeout'))
      },
      {
        name: 'permission denied',
        reason: VECTOR_STORE_ERROR_CODES.permissionDenied,
        override: () => Promise.reject(new VectorStoreError(VECTOR_STORE_ERROR_CODES.permissionDenied, 'denied'))
      },
      {
        name: 'unknown candidate',
        reason: VECTOR_STORE_ERROR_CODES.invalidResult,
        override: () => Promise.resolve({
          hits: [
            { id: v1.artifact.rows[0]!.clauseId, score: 0.9 },
            { id: 'faq-unknown-contaminant', score: 0.8 }
          ]
        })
      }
    ];
    for (const item of cases) {
      const ctx = createOnlineContext(fixture, { storeOverride: item.override });
      cleanup.push(() => ctx.cleanup());
      const aliasCallsBefore = fixture.fake.state.aliasCalls.length;
      const clientConfigsBefore = fixture.fake.state.clientConfigs.length;
      const response = await ask(ctx.app);
      expect(response.statusCode).toBe(200);
      const body = response.json<ChatResponse>();
      expect(body).toMatchObject({ status: 'answered', source: { id: 'faq-exchange-window' } });
      expect(ctx.embedding.calls).toHaveLength(1);
      expect(ctx.embedding.calls[0]).toEqual([QUESTION]);
      expect(ctx.store.searches).toHaveLength(1);
      const observation = ctx.observations.at(-1)!;
      expect(observation.degraded).toBe(true);
      expect(observation.reason).toContain(policyVectorUnavailableReason(item.reason));
      expect(observation.candidates).not.toContain('faq-unknown-contaminant');
      expect(observation.vector).toMatchObject({
        encodeCalls: 1,
        searchCalls: 1,
        result: 'degraded',
        failure: item.reason
      });
      // 已知无有效绑定后再次请求为零编码零搜索。
      ctx.embedding.calls.length = 0;
      ctx.store.searches.length = 0;
      const again = await ask(ctx.app, QUESTION);
      expect(again.statusCode).toBe(200);
      expect(ctx.embedding.calls).toHaveLength(0);
      expect(ctx.store.searches).toHaveLength(0);
      expect(fixture.fake.state.aliasCalls).toHaveLength(aliasCallsBefore);
      expect(fixture.fake.state.clientConfigs.slice(clientConfigsBefore).every((config) =>
        config.username === readState(fixture).credentials.readerUsername)).toBe(true);
    }
  }, 60_000);

  it('AC-C1：原始零分/负分/全负/短列表与业务过滤分离，合法空表不报异常', async () => {
    const fixture = setupVectorProject();
    cleanup.push(() => fixture.cleanup());
    await publishVersion(fixture, 'v1', keywordEmbedding());
    const baseStore = createMilvusVectorStore({
      config: loadConfig({ CHAT_MODE: 'preset', POLICY_VECTOR_BACKEND: 'milvus', ...readerEnv(fixture) }).milvusVector!,
      loadSdk: async () => fixture.fake.sdk
    });
    let rawHits: VectorStoreHit[] = [
      { id: 'faq-exchange-window', score: 1 },
      { id: 'faq-return-window', score: 0 },
      { id: 'faq-warranty-period', score: -0.5 }
    ];
    const recording = recordingStore(baseStore, () => Promise.resolve({ hits: rawHits }));
    const embedding = keywordEmbedding();
    const target = loadConfig({ CHAT_MODE: 'preset', POLICY_VECTOR_BACKEND: 'milvus', ...readerEnv(fixture) }).milvusVector!;
    const runtime = createOnlinePolicyVectorRuntime({
      store: recording.store,
      target,
      index: POLICY_INDEX,
      model: embedding.model,
      dimensions: embedding.dimensions,
      recheckIntervalMs: 60_000
    });
    cleanup.push(() => runtime.close());
    const askOnline = () => searchOnlinePolicyVectors({
      runtime,
      embeddingClient: embedding,
      corpus: FAQ_CORPUS,
      corpusVersion: POLICY_INDEX.version,
      queries: [QUESTION]
    });

    const mixed = await askOnline();
    expect(mixed.used).toBe(true);
    expect(mixed.candidates[0]).toHaveLength(1);
    expect(mixed.candidates[0]?.[0]).toMatchObject({ id: 'faq-exchange-window', score: 1, strategy: 'vector' });
    expect(mixed.meta).toMatchObject({ rawHitCount: 3, candidateCount: 1, result: 'ok' });

    rawHits = [{ id: 'faq-return-window', score: -0.25 }];
    const allNegative = await askOnline();
    expect(allNegative.used).toBe(true);
    expect(allNegative.candidates).toEqual([[]]);
    expect(allNegative.meta).toMatchObject({ rawHitCount: 1, candidateCount: 0, result: 'ok' });
    expect(runtime.status().state).toBe('verified');

    rawHits = [];
    const empty = await askOnline();
    expect(empty.used).toBe(true);
    expect(empty.candidates).toEqual([[]]);
    expect(empty.meta).toMatchObject({ rawHitCount: 0, candidateCount: 0, result: 'ok' });
    expect(runtime.status().state).toBe('verified');

    rawHits = [
      { id: 'faq-exchange-window', score: 0.8 },
      { id: 'faq-warranty-period', score: 0.6 },
      { id: 'faq-return-window', score: 0 }
    ];
    const short = await askOnline();
    expect(short.used).toBe(true);
    expect(short.candidates[0]?.map((item) => item.id)).toEqual(['faq-exchange-window', 'faq-warranty-period']);
    expect(short.meta.rawHitCount).toBe(3);

    // 超过预算的原始结果属于非法结果，整批丢弃且不送业务层。
    rawHits = Array.from({ length: 11 }, (_value, index) => ({
      id: index === 0 ? 'faq-exchange-window' : `faq-extra-${index}`,
      score: 1 - index * 0.01
    }));
    const overBudget = await askOnline();
    expect(overBudget.used).toBe(false);
    expect(overBudget.candidates).toEqual([[]]);
    expect(overBudget.meta).toMatchObject({
      rawHitCount: 11,
      candidateCount: 0,
      result: 'degraded',
      failure: VECTOR_STORE_ERROR_CODES.invalidResult
    });
    expect(runtime.status().state).toBe('unavailable');
  }, 60_000);

  it('AC-C2：精排失败保留融合顺序并保留真实向量观测', async () => {
    const fixture = setupVectorProject();
    cleanup.push(() => fixture.cleanup());
    const v1 = await publishVersion(fixture, 'v1', keywordEmbedding());
    const identityRerank = {
      model: 'identity-rerank',
      rank: async (_query: string, documents: readonly string[]) => documents.map((_document, index) => ({
        index,
        relevance: documents.length - index
      }))
    };
    const successCaptured: string[][] = [];
    const success = createOnlineContext(fixture, {
      strategy: 'rrf-rerank',
      generate: fixedGenerator(successCaptured),
      rerankClient: identityRerank
    });
    cleanup.push(() => success.cleanup());
    const successResponse = await ask(success.app);
    expect(successResponse.statusCode).toBe(200);
    expect(successResponse.json<ChatResponse>()).toMatchObject({ status: 'answered', source: { id: 'faq-exchange-window' } });
    const fusedOrder = successCaptured[0];

    const failedCaptured: string[][] = [];
    const failed = createOnlineContext(fixture, {
      strategy: 'rrf-rerank',
      generate: fixedGenerator(failedCaptured),
      rerankClient: {
        model: 'broken-rerank',
        rank: async () => {
          throw new Error('rerank_timeout');
        }
      }
    });
    cleanup.push(() => failed.cleanup());
    const failedResponse = await ask(failed.app);
    expect(failedResponse.statusCode).toBe(200);
    expect(failedResponse.json<ChatResponse>()).toMatchObject({ status: 'answered', source: { id: 'faq-exchange-window' } });
    expect(failedCaptured[0]).toEqual(fusedOrder);
    expect(failed.observations.at(-1)).toMatchObject({
      route: 'rrf-rerank-fallback-rrf',
      degraded: true,
      vector: { backend: 'milvus', result: 'ok', searchCalls: 1 }
    });
    expect(failed.store.searches).toHaveLength(1);
    expect(failed.store.searches[0]?.physicalName).toBe(v1.physicalName);
  }, 60_000);

  it('AC-C1：规则/BM25/直答/暖缓存不产生向量编码或搜索，纯商品路径不受影响', async () => {
    const fixture = setupVectorProject();
    cleanup.push(() => fixture.cleanup());
    await publishVersion(fixture, 'v1', keywordEmbedding());
    for (const strategy of ['rule', 'bm25'] as const) {
      const ctx = createOnlineContext(fixture, { strategy });
      cleanup.push(() => ctx.cleanup());
      const response = await ask(ctx.app);
      expect(response.statusCode).toBe(200);
      expect(ctx.embedding.calls).toHaveLength(0);
      expect(ctx.store.searches).toHaveLength(0);
    }

    const direct = createOnlineContext(fixture, {
      mode: 'deepseek',
      strategy: 'rrf',
      env: { DIRECT_ANSWER_ENABLED: 'true' }
    });
    cleanup.push(() => direct.cleanup());
    const directResponse = await ask(direct.app, '退货期限是多久？');
    expect(directResponse.statusCode).toBe(200);
    expect(directResponse.json<ChatResponse>()).toMatchObject({ status: 'answered', mode: 'direct' });
    expect(direct.embedding.calls).toHaveLength(0);
    expect(direct.store.searches).toHaveLength(0);

    const cachedValues = new Map<string, string>();
    const cacheStore = {
      get: async (key: string) => cachedValues.get(key),
      set: async (key: string, value: string) => {
        cachedValues.set(key, value);
      }
    };
    const cachedCaptured: string[][] = [];
    const cached = createOnlineContext(fixture, {
      mode: 'deepseek',
      strategy: 'rrf',
      env: {
        ANSWER_CACHE_TTL_MS: '600000',
        ANSWER_CACHE_TIMEOUT_MS: '50',
        ANSWER_CACHE_NAMESPACE: 'test'
      },
      config: {
        answerCache: { enabled: true, url: 'redis://test', ttlMs: 600_000, timeoutMs: 50, namespace: 'test' }
      },
      generate: fixedGenerator(cachedCaptured),
      answerCacheStore: cacheStore,
      handoffClassifier: { classify: async () => 'policy' }
    });
    cleanup.push(() => cached.cleanup());
    const firstCached = await ask(cached.app);
    expect(firstCached.statusCode).toBe(200);
    expect(firstCached.json<ChatResponse>()).toMatchObject({ status: 'answered' });
    expect(cached.embedding.calls).toHaveLength(1);
    expect(cached.store.searches).toHaveLength(1);
    const callsAfterFirst = cached.embedding.calls.length;
    const searchesAfterFirst = cached.store.searches.length;
    const secondCached = await ask(cached.app);
    expect(secondCached.statusCode).toBe(200);
    expect(cached.embedding.calls).toHaveLength(callsAfterFirst);
    expect(cached.store.searches).toHaveLength(searchesAfterFirst);
    expect(cachedCaptured).toHaveLength(1);
  }, 60_000);

  it('AC-C1：双诉求共享一轮绑定并保持与 Memory 一致的实际入模与引用', async () => {
    const fixture = setupVectorProject();
    cleanup.push(() => fixture.cleanup());
    const v1 = await publishVersion(fixture, 'v1', keywordEmbedding());
    const question = '退货验收无误后，多久发起退款？退款发起后多久到账？';
    const answers: MultiGeneration['items'] = [
      {
        id: 'q1',
        status: 'answered',
        faqId: 'faq-return-refund',
        evidenceQuote: '验收无误后 3 个工作日内发起退款',
        answer: '商家签收并验收无误后 3 个工作日内发起退款。'
      },
      {
        id: 'q2',
        status: 'answered',
        faqId: 'faq-refund-timeline',
        evidenceQuote: '原支付渠道通常在 1–7 个工作日内退回',
        answer: '退款发起后，原支付渠道通常在 1–7 个工作日内退回。'
      }
    ];
    const classifier: IntentClassifier = {
      classify: vi.fn(async () => ({
        intent: 'policy' as const,
        policyPlan: { kind: 'multiple', items: ['退货验收无误后，多久发起退款？', '退款发起后多久到账？'] }
      }))
    };
    const milvusInputs: string[][] = [];
    const milvusGenerate: DeepSeekGenerator = {
      generate: vi.fn(async () => ({ status: 'insufficient_evidence' as const })),
      generateMulti: vi.fn(async ({ items }) => {
        milvusInputs.push(items.flatMap((item: { candidates: ReadonlyArray<{ faqId: string }> }) =>
          item.candidates.map((candidate) => candidate.faqId)));
        return { items: answers };
      })
    };
    const milvusEmbedding = keywordEmbedding();
    const milvusConfigWithCatalog: ServerConfig = {
      ...loadConfig({
        CHAT_MODE: 'deepseek',
        DEEPSEEK_API_KEY: 'sk-test',
        POLICY_ANSWER_CHAIN: 'simplified',
        RETRIEVAL_STRATEGY: 'vector',
        POLICY_PRECLASSIFICATION_ENABLED: 'false',
        POLICY_VECTOR_BACKEND: 'milvus',
        ...readerEnv(fixture)
      }),
      databasePath: ':memory:',
      traceMode: 'local'
    };
    const milvusStoreWrapper = recordingStore(
      createMilvusVectorStore({
        config: milvusConfigWithCatalog.milvusVector!,
        loadSdk: async () => fixture.fake.sdk
      })
    );
    const milvusRuntimeWithRecording = createOnlinePolicyVectorRuntime({
      store: milvusStoreWrapper.store,
      target: milvusConfigWithCatalog.milvusVector!,
      index: POLICY_INDEX,
      model: milvusEmbedding.model,
      dimensions: milvusEmbedding.dimensions,
      recheckIntervalMs: 60_000
    });
    cleanup.push(() => milvusRuntimeWithRecording.close());
    const milvusApp = buildApp({
      config: milvusConfigWithCatalog,
      embeddingClient: milvusEmbedding,
      onlinePolicyVectorRuntime: milvusRuntimeWithRecording,
      policyPlanReplay: { enabled: true },
      handoffClassifier: classifier,
      generate: milvusGenerate
    });
    cleanup.push(() => milvusApp.close());
    const milvusResponse = await ask(milvusApp, question, '/api/chat', {}, { policyResponseVersion: 2 });
    expect(milvusResponse.statusCode).toBe(200);
    const milvusBody = milvusResponse.json<ChatResponse>();
    expect(milvusBody.status).toBe('multi_policy');
    expect(milvusEmbedding.calls).toHaveLength(2);
    expect(milvusEmbedding.calls.every((call) => call.length === 1)).toBe(true);
    expect(milvusStoreWrapper.searches).toHaveLength(2);
    expect(milvusStoreWrapper.searches.map((item) => item.physicalName)).toEqual([
      v1.physicalName,
      v1.physicalName
    ]);

    const memoryEmbedding = keywordEmbedding();
    const memoryInputs: string[][] = [];
    const memoryGenerate: DeepSeekGenerator = {
      generate: vi.fn(async () => ({ status: 'insufficient_evidence' as const })),
      generateMulti: vi.fn(async ({ items }) => {
        memoryInputs.push(items.flatMap((item: { candidates: ReadonlyArray<{ faqId: string }> }) =>
          item.candidates.map((candidate) => candidate.faqId)));
        return { items: answers };
      })
    };
    const memoryApp = buildApp({
      config: {
        ...loadConfig({
          CHAT_MODE: 'deepseek',
          DEEPSEEK_API_KEY: 'sk-test',
          POLICY_ANSWER_CHAIN: 'simplified',
          RETRIEVAL_STRATEGY: 'vector',
          POLICY_PRECLASSIFICATION_ENABLED: 'false'
        }),
        databasePath: ':memory:'
      },
      embeddingClient: memoryEmbedding,
      policyVectorIndex: {
        status: 'ready',
        value: readyPolicyVectorIndex(v1.artifact, POLICY_INDEX)
      },
      policyPlanReplay: { enabled: true },
      handoffClassifier: classifier,
      generate: memoryGenerate
    });
    cleanup.push(() => memoryApp.close());
    const memoryResponse = await ask(memoryApp, question, '/api/chat', {}, { policyResponseVersion: 2 });
    expect(memoryResponse.statusCode).toBe(200);
    expect(milvusBody).toEqual(memoryResponse.json<ChatResponse>());
    expect(milvusInputs).toEqual(memoryInputs);
    expect(memoryEmbedding.calls).toHaveLength(2);
  }, 60_000);

  it('AC-C1：商品联合问答的政策支路使用同一 Milvus 绑定并保持商品事实与入模对照', async () => {
    const fixture = setupVectorProject();
    cleanup.push(() => fixture.cleanup());
    const v1 = await publishVersion(fixture, 'v1', keywordEmbedding());
    const catalog = tempCatalog({
      version: '2026-12-14.1',
      products: [
        { skuId: 'l1', name: 'L1', model: 'L1', category: '耳机', series: 'L 系列' },
        { skuId: 'l1-pro', name: 'L1 Pro', model: 'L1 Pro', category: '耳机', series: 'L 系列' }
      ],
      specs: [
        { skuId: 'l1', key: 'model', label: '型号', value: 'L1', order: 1 },
        { skuId: 'l1', key: 'battery-life', label: '单次续航', value: '6', unit: '小时', order: 2 },
        { skuId: 'l1-pro', key: 'model', label: '型号', value: 'L1 Pro', order: 1 }
      ],
      accessories: [
        { skuId: 'l1', key: 'charging-case', name: '充电盒', quantity: 1, unit: '个', order: 1 },
        { skuId: 'l1', key: 'usb-c-cable', name: 'USB-C 充电线', quantity: 1, unit: '根', order: 2 },
        { skuId: 'l1-pro', key: 'magnetic-cable', name: '磁吸充电线', quantity: 1, unit: '根', order: 1 }
      ]
    });
    cleanup.push(() => catalog.cleanup());
    const question = 'L1 的原配充电线丢了，还能申请无理由退货吗？';
    const makeGenerator = (seen: string[][]): DeepSeekGenerator => ({
      generate: async ({ candidates }) => {
        seen.push(candidates.map((candidate) => candidate.faqId));
        const policy = candidates.find((candidate) => candidate.faqId === 'faq-return-condition') ?? candidates[0];
        if (!policy) return { status: 'insufficient_evidence' };
        return {
          status: 'answered',
          faqId: policy.faqId,
          evidenceQuote: policy.excerpt.slice(0, 20),
          answer: '政策条件按原文说明。'
        };
      }
    });
    const milvusSeen: string[][] = [];
    const milvusEmbedding = keywordEmbedding();
    const milvusConfig: ServerConfig = {
      ...loadConfig({
        CHAT_MODE: 'deepseek',
        DEEPSEEK_API_KEY: 'sk-test',
        POLICY_ANSWER_CHAIN: 'simplified',
        RETRIEVAL_STRATEGY: 'rrf',
        POLICY_PRECLASSIFICATION_ENABLED: 'false',
        POLICY_VECTOR_BACKEND: 'milvus',
        ...readerEnv(fixture)
      }),
      databasePath: ':memory:'
    };
    const baseStore = createMilvusVectorStore({
      config: milvusConfig.milvusVector!,
      loadSdk: async () => fixture.fake.sdk
    });
    const recording = recordingStore(baseStore);
    const runtime = createOnlinePolicyVectorRuntime({
      store: recording.store,
      target: milvusConfig.milvusVector!,
      index: POLICY_INDEX,
      model: milvusEmbedding.model,
      dimensions: milvusEmbedding.dimensions,
      recheckIntervalMs: 60_000
    });
    cleanup.push(() => runtime.close());
    const milestoneApp = buildApp({
      config: milvusConfig,
      embeddingClient: milvusEmbedding,
      onlinePolicyVectorRuntime: runtime,
      handoffClassifier: { classify: async () => 'product_policy_qa' },
      generate: makeGenerator(milvusSeen),
      productCatalog: catalog.catalog
    });
    cleanup.push(() => milestoneApp.close());
    const milvusResponse = await ask(milestoneApp, question);
    expect(milvusResponse.statusCode).toBe(200);
    const milvusBody = milvusResponse.json<ChatResponse>();
    expect(milvusBody).toMatchObject({ status: 'answered' });
    expect(JSON.stringify(milvusBody)).toContain('L1');
    expect(milvusEmbedding.calls).toHaveLength(1);
    expect(milvusEmbedding.calls[0]?.[0]).toContain(question);
    expect(recording.searches).toHaveLength(1);
    expect(recording.searches[0]?.physicalName).toBe(v1.physicalName);
    expect(milvusSeen).toHaveLength(1);

    const memorySeen: string[][] = [];
    const memoryEmbedding = keywordEmbedding();
    const memoryApp = buildApp({
      config: {
        ...loadConfig({
          CHAT_MODE: 'deepseek',
          DEEPSEEK_API_KEY: 'sk-test',
          POLICY_ANSWER_CHAIN: 'simplified',
          RETRIEVAL_STRATEGY: 'rrf',
          POLICY_PRECLASSIFICATION_ENABLED: 'false'
        }),
        databasePath: ':memory:'
      },
      embeddingClient: memoryEmbedding,
      policyVectorIndex: {
        status: 'ready',
        value: readyPolicyVectorIndex(v1.artifact, POLICY_INDEX)
      },
      handoffClassifier: { classify: async () => 'product_policy_qa' },
      generate: makeGenerator(memorySeen),
      productCatalog: catalog.catalog
    });
    cleanup.push(() => memoryApp.close());
    const memoryResponse = await ask(memoryApp, question);
    expect(memoryResponse.statusCode).toBe(200);
    expect(milvusBody).toEqual(memoryResponse.json<ChatResponse>());
    expect(milvusSeen).toEqual(memorySeen);
  }, 60_000);

  it('AC-C2：最后一个搜索 RPC 未完成前不返回本轮候选，且可响应调用方截止时间', async () => {
    const fixture = setupVectorProject();
    cleanup.push(() => fixture.cleanup());
    const v1 = await publishVersion(fixture, 'v1', keywordEmbedding());
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const baseStore = createMilvusVectorStore({
      config: loadConfig({ CHAT_MODE: 'preset', POLICY_VECTOR_BACKEND: 'milvus', ...readerEnv(fixture) }).milvusVector!,
      loadSdk: async () => fixture.fake.sdk
    });
    const recording = recordingStore(baseStore, async (binding, request) => {
      await gate;
      return baseStore.search(binding, request);
    });
    const embedding = keywordEmbedding();
    const runtime = createOnlinePolicyVectorRuntime({
      store: recording.store,
      target: loadConfig({ CHAT_MODE: 'preset', POLICY_VECTOR_BACKEND: 'milvus', ...readerEnv(fixture) }).milvusVector!,
      index: POLICY_INDEX,
      model: embedding.model,
      dimensions: embedding.dimensions,
      recheckIntervalMs: 60_000
    });
    cleanup.push(() => runtime.close());
    const app = buildApp({
      config: { ...loadConfig({ CHAT_MODE: 'preset', RETRIEVAL_STRATEGY: 'vector', POLICY_VECTOR_BACKEND: 'milvus', ...readerEnv(fixture) }), databasePath: ':memory:' },
      embeddingClient: embedding,
      onlinePolicyVectorRuntime: runtime
    });
    cleanup.push(() => app.close());
    let settled = false;
    const pending = ask(app).then((response) => {
      settled = true;
      return response;
    });
    // 先等初始绑定与问题编码完成、搜索 RPC 挂起。
    for (let index = 0; index < 50 && recording.searches.length === 0; index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(recording.searches).toHaveLength(1);
    expect(recording.searches[0]?.physicalName).toBe(v1.physicalName);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).toBe(false);
    release?.();
    const response = await pending;
    expect(response.statusCode).toBe(200);
    expect(response.json<ChatResponse>()).toMatchObject({ status: 'answered', source: { id: 'faq-exchange-window' } });
  }, 60_000);

  it('AC-C2：一轮内多个分路只绑定一次，且只读适配器遇到权限/状态拒绝时回落 BM25', async () => {
    const fixture = setupVectorProject();
    cleanup.push(() => fixture.cleanup());
    const v1 = await publishVersion(fixture, 'v1', keywordEmbedding(1));
    const v2 = await publishVersion(fixture, 'v2', keywordEmbedding(1.1));
    const target = loadConfig({ CHAT_MODE: 'preset', POLICY_VECTOR_BACKEND: 'milvus', ...readerEnv(fixture) }).milvusVector!;
    const baseStore = createMilvusVectorStore({ config: target, loadSdk: async () => fixture.fake.sdk });
    const recording = recordingStore(baseStore);
    const embedding = keywordEmbedding();
    const runtime = createOnlinePolicyVectorRuntime({
      store: recording.store,
      target,
      index: POLICY_INDEX,
      model: embedding.model,
      dimensions: embedding.dimensions,
      recheckIntervalMs: 60_000
    });
    cleanup.push(() => runtime.close());
    expect(await runtime.acquireRoundBinding()).toMatchObject({ ok: true });
    const inspectCallsBefore = recording.inspectCalls.count;
    const outcome = await withPolicyVectorRound(runtime, async () => {
      const first = await searchOnlinePolicyVectors({
        runtime,
        embeddingClient: embedding,
        corpus: FAQ_CORPUS,
        corpusVersion: POLICY_INDEX.version,
        queries: ['换货期限是多久？']
      });
      // 复核前切换 Alias；同一轮另一分路仍必须绑定原物理版本。
      fixture.fake.state.aliases.set('shopcare_policy_vectors', v1.physicalName);
      const second = await searchOnlinePolicyVectors({
        runtime,
        embeddingClient: embedding,
        corpus: FAQ_CORPUS,
        corpusVersion: POLICY_INDEX.version,
        queries: ['退货期限是多久？']
      });
      return [first, second] as const;
    });
    expect(outcome.every((item) => item.used)).toBe(true);
    expect(recording.inspectCalls.count).toBe(inspectCallsBefore);
    expect(new Set(recording.searches.map((item) => item.physicalName))).toEqual(new Set([v2.physicalName]));

    // 搜索阶段权限被拒绝（只读身份缺 Search）时整批降级，且无写入。
    let denySearch = true;
    const deniedRecording = recordingStore(baseStore, () => {
      if (denySearch) {
        return Promise.reject(new VectorStoreError(VECTOR_STORE_ERROR_CODES.permissionDenied, 'denied'));
      }
      return undefined;
    });
    const deniedRuntime = createOnlinePolicyVectorRuntime({
      store: deniedRecording.store,
      target,
      index: POLICY_INDEX,
      model: embedding.model,
      dimensions: embedding.dimensions,
      recheckIntervalMs: 60_000
    });
    cleanup.push(() => deniedRuntime.close());
    expect(await deniedRuntime.acquireRoundBinding()).toMatchObject({ ok: true });
    const aliasCallsBefore = fixture.fake.state.aliasCalls.length;
    const denied = await searchOnlinePolicyVectors({
      runtime: deniedRuntime,
      embeddingClient: embedding,
      corpus: FAQ_CORPUS,
      corpusVersion: POLICY_INDEX.version,
      queries: [QUESTION]
    });
    expect(denied.used).toBe(false);
    expect(denied.reason).toBe(policyVectorUnavailableReason(VECTOR_STORE_ERROR_CODES.permissionDenied));
    expect(denied.candidates).toEqual([[]]);
    expect(denied.meta).toMatchObject({ encodeCalls: 1, searchCalls: 1, result: 'degraded' });
    expect(fixture.fake.state.aliasCalls).toHaveLength(aliasCallsBefore);
    denySearch = false;
    expect((await deniedRuntime.checkNow()).ok).toBe(true);
    const recovered = await searchOnlinePolicyVectors({
      runtime: deniedRuntime,
      embeddingClient: embedding,
      corpus: FAQ_CORPUS,
      corpusVersion: POLICY_INDEX.version,
      queries: [QUESTION]
    });
    expect(recovered.used).toBe(true);
  }, 60_000);

  it('AC-C2：向量阶段观测字段可按白名单导出，且不包含地址、凭证、问句或向量', () => {
    const meta: OnlineVectorMeta = {
      backend: 'milvus',
      bindingId: 'pub_0123456789abcdef',
      indexType: 'FLAT',
      recheckMs: 12.5,
      searchMs: 3.5,
      encodeCalls: 1,
      encodedQueries: 2,
      searchCalls: 2,
      rawHitCount: 5,
      candidateCount: 3,
      result: 'ok'
    };
    const attributes = vectorTraceAttributes(meta);
    expect(attributes).toEqual({
      vectorBackend: 'milvus',
      vectorBinding: 'pub_0123456789abcdef',
      vectorIndexType: 'FLAT',
      vectorRecheckMs: 12.5,
      vectorSearchMs: 3.5,
      vectorEncodeCalls: 1,
      vectorEncodedQueries: 2,
      vectorSearchCalls: 2,
      vectorRawHits: 5,
      vectorCandidateCount: 3,
      vectorResult: 'ok'
    });
    expect(JSON.stringify(attributes)).not.toContain('127.0.0.1');
    expect(JSON.stringify(attributes)).not.toContain('online-stub');
  });
});
