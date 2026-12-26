import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { buildApp, type BuildAppOptions } from '../src/server/app';
import { loadConfig, type ServerConfig } from '../src/server/config';
import { FAQ_CORPUS, POLICY_INDEX } from '../src/server/faq/corpus';
import { entryText, type EmbeddingClient } from '../src/server/faq/vector';
import { buildPolicyVectorArtifact } from '../src/server/faq/policy-vectors/build';
import { publicEntries } from '../src/server/faq/policy-vectors/artifact';
import { readyPolicyVectorIndex } from '../src/server/faq/policy-vectors/runtime';
import { syncPolicyVectors } from '../src/server/faq/policy-vectors/publish';
import {
  createMilvusVectorStore,
  loadMilvusSdk,
  milvusStatusOk,
  type MilvusSdkLike
} from '../src/server/faq/policy-vectors/milvus-store';
import {
  createOnlinePolicyVectorRuntime,
  searchOnlinePolicyVectors,
  type OnlinePolicyVectorRuntime
} from '../src/server/faq/policy-vectors/online';
import type { PolicyVectorArtifact } from '../src/server/faq/policy-vectors/types';
import type { VectorStore, VectorStoreBinding, VectorStoreSearchRequest } from '../src/server/faq/policy-vectors/store';
import type { ChatResponse } from '../src/shared/chat';
import type { RetrievalObservation } from '../src/server/chat/retrieval-route';
import type { IntentClassifier } from '../src/server/chat/handoff';
import type { DeepSeekGenerator, MultiGeneration } from '../src/server/deepseek/client';
import type { AnswerCacheStore } from '../src/server/chat/answer-cache';
import { createRecordingTracer, type TraceRecord } from '../src/server/tracing';
import { tempCatalog } from './helpers/product-catalog';

interface RealState {
  initialized: boolean;
  target: {
    address: string;
    database: string;
    alias: string;
    collectionPrefix: string;
    timeoutMs: number;
    index: { type: 'FLAT' | 'HNSW'; metricType: 'COSINE'; m?: number; efConstruction?: number; ef?: number };
  };
  stack?: { minioAccessKey: string; minioSecretKey: string };
  credentials?: {
    rootUsername: string;
    rootPassword: string;
    readerUsername: string;
    readerPassword: string;
    managerUsername: string;
    managerPassword: string;
  };
}

function realMilvusExplicitlySelected(): boolean {
  const flag = process.env.SHOPCARE_VECTOR_REAL_TESTS?.trim();
  if (flag === '1') return true;
  if (flag === '0') return false;
  return process.env.npm_lifecycle_event !== 'test';
}

function readRealState(): RealState | undefined {
  const file = join(process.cwd(), '.shopcare', 'vector', 'state.json');
  if (!existsSync(file)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as RealState;
    if (!parsed.initialized || !parsed.credentials) return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

const state = realMilvusExplicitlySelected() ? readRealState() : undefined;
const suite = state === undefined ? describe.skip : describe;
const HEADERS = { host: 'vector-real.test', origin: 'http://vector-real.test' };
const QUESTION_EXCHANGE = '换货期限是多久？';
const QUESTION_RETURN_SHIPPING = '退货邮费谁承担？';
const DOUBLE_Q1 = '退货验收无误后，多久发起退款？';
const DOUBLE_Q2 = '退款发起后多久到账？';
const DOUBLE_QUESTION = `${DOUBLE_Q1}${DOUBLE_Q2}`;

interface RawClient {
  call: (method: string, data?: Record<string, unknown>) => Promise<unknown>;
  close: () => Promise<void>;
}

async function openRaw(
  sdk: MilvusSdkLike,
  username: string,
  password: string,
  database: string,
  timeoutMs: number
): Promise<RawClient> {
  const raw = new sdk.MilvusClient({
    address: state!.target.address,
    username,
    password,
    database,
    timeout: timeoutMs,
    ssl: state!.target.address.startsWith('https://'),
    logLevel: 'silent',
    maxRetries: 0
  });
  const record = raw as unknown as Record<string, unknown>;
  return {
    call: async (method, data = {}) => {
      const fn = record[method];
      if (typeof fn !== 'function') throw new Error(`missing SDK method: ${method}`);
      return (fn as (input: Record<string, unknown>) => Promise<unknown>).call(raw, data);
    },
    close: async () => {
      try {
        await (raw as { closeConnection?: () => Promise<unknown> }).closeConnection?.();
      } catch {
        // 关闭失败不改变测试结论。
      }
    }
  };
}

function collectionNamesFrom(response: unknown): string[] {
  if (!response || typeof response !== 'object') return [];
  const record = response as Record<string, unknown>;
  const raw = record.collection_names ?? record.data ?? record.results;
  if (!Array.isArray(raw)) return [];
  return raw
    .map((item) => {
      if (typeof item === 'string') return item;
      if (item && typeof item === 'object') {
        const entry = item as Record<string, unknown>;
        if (typeof entry.name === 'string') return entry.name;
        if (typeof entry.collection_name === 'string') return entry.collection_name;
      }
      return undefined;
    })
    .filter((item): item is string => typeof item === 'string');
}

let sequence = 0;
let sdkPromise: Promise<MilvusSdkLike> | undefined;

async function realSdk(): Promise<MilvusSdkLike> {
  sdkPromise ??= loadMilvusSdk();
  return await sdkPromise;
}

interface RealFixture {
  projectRoot: string;
  target: NonNullable<ServerConfig['milvusVector']>;
  alias: string;
  prefix: string;
  physicalName: string;
  artifact: PolicyVectorArtifact;
  cleanup: () => Promise<void>;
}

async function publishRealFixture(
  tag: string,
  embedding: EmbeddingClient,
  index = POLICY_INDEX
): Promise<RealFixture> {
  const base = state!;
  const id = `${process.pid}_${++sequence}`;
  const alias = `shopcare_real_${tag}_${id}`;
  const prefix = `shopcare_real_${tag}_${id}_`;
  const projectRoot = mkdtempSync(join(tmpdir(), `vector-real-${tag}-`));
  const vectorDir = join(projectRoot, '.shopcare', 'vector');
  mkdirSync(vectorDir, { recursive: true });
  const target = {
    ...base.target,
    alias,
    collectionPrefix: prefix,
    index: { type: 'FLAT' as const, metricType: 'COSINE' as const }
  };
  writeFileSync(
    join(vectorDir, 'state.json'),
    JSON.stringify(
      {
        version: 1,
        project: 'shopcare-vector',
        target,
        stack: base.stack ?? { minioAccessKey: 'test', minioSecretKey: 'test' },
        initialized: true,
        credentials: base.credentials
      },
      null,
      2
    )
  );
  const artifact = await buildPolicyVectorArtifact({
    index,
    client: embedding,
    outputPath: 'unused.json',
    batchSize: 1000,
    now: () => new Date('2026-12-26T00:00:00.000Z')
  });
  const artifactPath = join(projectRoot, `${tag}.json`);
  writeFileSync(artifactPath, JSON.stringify(artifact), 'utf8');
  const sdk = await realSdk();
  const synced = await syncPolicyVectors({
    projectRoot,
    env: {},
    loadSdk: async () => sdk,
    index,
    embeddingModel: embedding.model,
    embeddingDimensions: embedding.dimensions,
    artifactPath
  });
  if (synced.published !== true) {
    rmSync(projectRoot, { recursive: true, force: true });
    throw new Error('真实 Milvus 固定向量发布失败。');
  }
  const readerTarget: NonNullable<ServerConfig['milvusVector']> = {
    ...target,
    username: base.credentials!.readerUsername,
    password: base.credentials!.readerPassword
  };
  return {
    projectRoot,
    target: readerTarget,
    alias,
    prefix,
    physicalName: String(synced.physicalName),
    artifact,
    cleanup: async () => {
      const manager = await openRaw(
        sdk,
        base.credentials!.managerUsername,
        base.credentials!.managerPassword,
        base.target.database,
        base.target.timeoutMs
      );
      try {
        await manager.call('dropAlias', { alias });
      } catch {
        // Alias 可能已由用例删除。
      }
      const listed = await manager.call('showCollections', { db_name: base.target.database });
      for (const name of collectionNamesFrom(listed)) {
        if (name.startsWith(prefix)) {
          await manager.call('dropCollection', { collection_name: name });
        }
      }
      await manager.close();
      rmSync(projectRoot, { recursive: true, force: true });
    }
  };
}

interface SearchRecord {
  physicalName: string;
  topK: number;
  vector: number[];
}

function realRuntime(fixture: RealFixture, embedding: EmbeddingClient): {
  runtime: OnlinePolicyVectorRuntime;
  searches: SearchRecord[];
} {
  const baseStore = createMilvusVectorStore({ config: fixture.target });
  const searches: SearchRecord[] = [];
  const store: VectorStore = {
    backend: baseStore.backend,
    resolveBinding: () => baseStore.resolveBinding(),
    inspectBinding: (binding: VectorStoreBinding) => {
      if (!baseStore.inspectBinding) throw new Error('真实只读适配器缺少核验接口。');
      return baseStore.inspectBinding(binding);
    },
    search: async (binding: VectorStoreBinding, request: VectorStoreSearchRequest) => {
      searches.push({ physicalName: binding.physicalName, topK: request.topK, vector: [...request.vector] });
      return baseStore.search(binding, request);
    },
    close: () => baseStore.close()
  };
  const runtime = createOnlinePolicyVectorRuntime({
    store,
    target: fixture.target,
    index: POLICY_INDEX,
    model: embedding.model,
    dimensions: embedding.dimensions,
    recheckIntervalMs: 60_000
  });
  return { runtime, searches };
}

function realConfig(
  fixture: RealFixture,
  extra: Record<string, string> = {}
): ServerConfig {
  return {
    ...loadConfig({
      CHAT_MODE: 'deepseek',
      DEEPSEEK_API_KEY: 'sk-test',
      POLICY_ANSWER_CHAIN: 'simplified',
      RETRIEVAL_STRATEGY: 'rrf',
      POLICY_PRECLASSIFICATION_ENABLED: 'false',
      POLICY_VECTOR_BACKEND: 'milvus',
      MILVUS_ADDRESS: fixture.target.address,
      MILVUS_DATABASE: fixture.target.database,
      MILVUS_ALIAS: fixture.target.alias,
      MILVUS_COLLECTION_PREFIX: fixture.target.collectionPrefix,
      MILVUS_TIMEOUT_MS: String(fixture.target.timeoutMs),
      MILVUS_INDEX_TYPE: fixture.target.index.type,
      MILVUS_USERNAME: fixture.target.username,
      MILVUS_PASSWORD: fixture.target.password,
      ...extra
    }),
    databasePath: ':memory:'
  };
}

function memoryConfig(extra: Record<string, string> = {}): ServerConfig {
  return {
    ...loadConfig({
      CHAT_MODE: 'deepseek',
      DEEPSEEK_API_KEY: 'sk-test',
      POLICY_ANSWER_CHAIN: 'simplified',
      RETRIEVAL_STRATEGY: 'rrf',
      POLICY_PRECLASSIFICATION_ENABLED: 'false',
      ...extra
    }),
    databasePath: ':memory:'
  };
}

function stableHash(text: string, salt: number): number {
  let hash = (2166136261 ^ salt) >>> 0;
  for (const character of text) {
    hash = Math.imul(hash ^ character.codePointAt(0)!, 16777619) >>> 0;
  }
  return hash / 4294967295;
}

/** 真实固定向量：8 维，按条款 ID 分配互不相同的确定向量，避免并列掩盖排序差异。 */
function fixedEmbedding(): EmbeddingClient & { calls: string[][] } {
  const calls: string[][] = [];
  const byText = new Map(publicEntries(POLICY_INDEX).map((entry) => [entryText(entry), entry.id]));
  return {
    model: 'real-fixed-v1',
    dimensions: 8,
    calls,
    embed: async (inputs) => {
      calls.push([...inputs]);
      return inputs.map((text) => {
        const id = byText.get(text);
        if (!id) {
          if (text === QUESTION_RETURN_SHIPPING) return [1, 0, 0, 0, 0, 0, 0, 0];
          if (text === QUESTION_EXCHANGE) return [0, 1, 0, 0, 0, 0, 0, 0];
          if (text === DOUBLE_Q1) return [0, 0, 1, 0, 0, 0, 0, 0];
          if (text === DOUBLE_Q2) return [0, 0, 0, 1, 0, 0, 0, 0];
          return [1, 0, 0, 0, 0, 0, 0, 0];
        }
        const trait1 = ['faq-return-shipping', 'faq-exchange-shipping', 'faq-shipping-fee'].includes(id) ? 1 : 0.05;
        const trait2 = id === 'faq-exchange-window' ? 1 : 0.05;
        const trait3 = id === 'faq-return-refund' ? 1 : 0.05;
        const trait4 = id === 'faq-refund-timeline' ? 1 : 0.05;
        const noise = [1, 2, 3, 4].map((salt) => 0.1 + stableHash(id, salt) * 0.8);
        return [trait1, trait2, trait3, trait4, ...noise];
      });
    }
  };
}

/** 零／负分与并列夹具：12 个正分并列、4 个零分、6 个负分。 */
function zeroNegativeEmbedding(): EmbeddingClient & { calls: string[][] } {
  const calls: string[][] = [];
  const byText = new Map(publicEntries(POLICY_INDEX).map((entry) => [entryText(entry), entry.id]));
  return {
    model: 'real-zero-negative-v1',
    dimensions: 4,
    calls,
    embed: async (inputs) => {
      calls.push([...inputs]);
      return inputs.map((text) => {
        const id = byText.get(text);
        if (!id) return [1, 0, 0, 0];
        if (/^faq-(exchange|return|refund)/u.test(id)) return [1, 0, 0, 0];
        if (/^faq-shipping/u.test(id)) return [0, 1, 0, 0];
        return [-1, 0, 0, 0];
      });
    }
  };
}

function fixedGenerator(
  captured: string[][],
  preferred = 'faq-exchange-window',
  answer = '固定答复。'
): DeepSeekGenerator {
  return {
    generate: async ({ candidates }) => {
      captured.push(candidates.map((candidate) => candidate.faqId));
      const target = candidates.find((candidate) => candidate.faqId === preferred) ?? candidates[0];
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

function parseSseFinal(body: string): ChatResponse {
  const events = body
    .split('\n')
    .filter((line) => line.startsWith('data:'))
    .map((line) => JSON.parse(line.slice(5).trim()) as { type: string; response?: ChatResponse });
  const final = events.find((event) => event.type === 'final');
  if (!final?.response) throw new Error('缺少 final 事件');
  return final.response;
}

function sourceOf(body: ChatResponse): { id: string; excerpt: string } | undefined {
  return body.status === 'answered' ? body.source : undefined;
}

const policyClassifier: IntentClassifier = { classify: async () => 'policy' };
const evidence: Record<string, unknown> = {};

suite('真实隔离 Milvus C1/D1 固定向量与脱敏 Trace', () => {
  afterAll(() => {
    if (Object.keys(evidence).length === 0) return;
    const dir = join(process.cwd(), 'node_modules', '.cache', 'uw-vector-evidence');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'd-review.json');
    let existing: Record<string, unknown> = {};
    try {
      existing = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    } catch {
      existing = {};
    }
    writeFileSync(
      file,
      `${JSON.stringify({ ...existing, ...evidence, green: { ...(existing.green as Record<string, unknown> | undefined), ...evidence } }, null, 2)}\n`,
      'utf8'
    );
  });

  it('C1：真实 Milvus 固定向量分别经 JSON/SSE，与 Memory 对照候选、RRF、入模与引用，总编码 2 文档 0；停 Alias 零编码搜索', async () => {
    const buildEmbedding = fixedEmbedding();
    const fixture = await publishRealFixture('c1', buildEmbedding);
    const milvusEmbedding = fixedEmbedding();
    const memoryEmbedding = fixedEmbedding();
    const milvusRuntime = realRuntime(fixture, milvusEmbedding);
    const milvusObs: RetrievalObservation[] = [];
    const memoryObs: RetrievalObservation[] = [];
    const milvusCaptured: string[][] = [];
    const memoryCaptured: string[][] = [];
    const sharedOptions: Pick<BuildAppOptions, 'handoffClassifier' | 'rateLimit'> = {
      handoffClassifier: policyClassifier,
      rateLimit: { limit: 100_000, windowMs: 60_000 }
    };
    const milvusApp = buildApp({
      config: realConfig(fixture, { RETRIEVAL_STRATEGY: 'rrf' }),
      embeddingClient: milvusEmbedding,
      onlinePolicyVectorRuntime: milvusRuntime.runtime,
      generate: fixedGenerator(milvusCaptured, 'faq-exchange-window'),
      observeRoute: (event) => milvusObs.push(event),
      ...sharedOptions
    });
    const memoryApp = buildApp({
      config: memoryConfig(),
      embeddingClient: memoryEmbedding,
      policyVectorIndex: {
        status: 'ready',
        value: readyPolicyVectorIndex(fixture.artifact, POLICY_INDEX)
      },
      generate: fixedGenerator(memoryCaptured, 'faq-exchange-window'),
      observeRoute: (event) => memoryObs.push(event),
      ...sharedOptions
    });
    try {
      const jsonMilvus = await milvusApp.inject({
        method: 'POST',
        url: '/api/chat',
        headers: HEADERS,
        payload: { question: QUESTION_RETURN_SHIPPING }
      });
      const jsonMemory = await memoryApp.inject({
        method: 'POST',
        url: '/api/chat',
        headers: HEADERS,
        payload: { question: QUESTION_RETURN_SHIPPING }
      });
      expect(jsonMilvus.statusCode).toBe(200);
      expect(jsonMemory.statusCode).toBe(200);
      const jsonBody = jsonMilvus.json<ChatResponse>();
      expect(jsonBody).toEqual(jsonMemory.json<ChatResponse>());

      const sseMilvus = await milvusApp.inject({
        method: 'POST',
        url: '/api/chat/stream',
        headers: { ...HEADERS, accept: 'text/event-stream' },
        payload: { question: QUESTION_EXCHANGE }
      });
      const sseMemory = await memoryApp.inject({
        method: 'POST',
        url: '/api/chat/stream',
        headers: { ...HEADERS, accept: 'text/event-stream' },
        payload: { question: QUESTION_EXCHANGE }
      });
      expect(sseMilvus.statusCode).toBe(200);
      expect(sseMemory.statusCode).toBe(200);
      expect(sseMilvus.headers['content-type']).toContain('text/event-stream');
      const sseBody = parseSseFinal(sseMilvus.body);
      expect(sseBody).toEqual(parseSseFinal(sseMemory.body));

      // 两条请求合计只编码两次问题，不整批编码文档。
      expect(milvusEmbedding.calls).toEqual([[QUESTION_RETURN_SHIPPING], [QUESTION_EXCHANGE]]);
      expect(memoryEmbedding.calls).toEqual([[QUESTION_RETURN_SHIPPING], [QUESTION_EXCHANGE]]);
      expect(milvusRuntime.searches).toHaveLength(2);
      expect(milvusRuntime.searches.every((item) => item.physicalName === fixture.physicalName)).toBe(true);
      expect(milvusObs).toHaveLength(2);
      expect(memoryObs).toHaveLength(2);
      for (let index = 0; index < 2; index += 1) {
        expect(milvusObs[index]!.route).toBe('rrf');
        expect(milvusObs[index]!.degraded).toBe(false);
        expect(milvusObs[index]!.candidates).toEqual(memoryObs[index]!.candidates);
        expect(milvusObs[index]!.modelInputCandidateIds).toEqual(
          memoryObs[index]!.modelInputCandidateIds
        );
        expect(milvusObs[index]!.vector).toMatchObject({
          backend: 'milvus',
          actualBackend: 'milvus',
          result: 'ok',
          encodeCalls: 1,
          encodedQueries: 1,
          searchCalls: 1
        });
        expect(memoryObs[index]!.vector).toMatchObject({
          backend: 'memory',
          actualBackend: 'memory',
          result: 'ok',
          encodeCalls: 1,
          searchCalls: 1
        });
      }
      expect(milvusCaptured).toEqual(memoryCaptured);
      expect(milvusCaptured).toHaveLength(2);
      for (const body of [jsonBody, sseBody]) {
        expect(body.status).toBe('answered');
        const cited = sourceOf(body);
        expect(cited).toBeTruthy();
        expect(
          FAQ_CORPUS.some(
            (entry) => entry.id === cited?.id && entry.excerpt.includes(cited.excerpt)
          )
        ).toBe(true);
      }

      const totalEncodeCalls = milvusEmbedding.calls.length;
      const totalDocumentInputs = milvusEmbedding.calls.reduce((sum, call) => sum + (call.length > 1 ? call.length : 0), 0);
      const searchesBeforeStop = milvusRuntime.searches.length;
      const manager = await openRaw(
        await realSdk(),
        state!.credentials!.managerUsername,
        state!.credentials!.managerPassword,
        state!.target.database,
        state!.target.timeoutMs
      );
      try {
        const dropped = await manager.call('dropAlias', { alias: fixture.alias });
        expect(milvusStatusOk(dropped)).toBe(true);
      } finally {
        await manager.close();
      }
      expect((await milvusRuntime.runtime.checkNow()).ok).toBe(false);
      milvusEmbedding.calls.length = 0;
      milvusRuntime.searches.length = 0;
      const degraded = await milvusApp.inject({
        method: 'POST',
        url: '/api/chat',
        headers: HEADERS,
        payload: { question: QUESTION_EXCHANGE }
      });
      expect(degraded.statusCode).toBe(200);
      expect(milvusEmbedding.calls).toHaveLength(0);
      expect(milvusRuntime.searches).toHaveLength(0);
      expect(milvusObs.at(-1)).toMatchObject({
        degraded: true,
        vector: { actualBackend: 'bm25', result: 'degraded', encodeCalls: 0, searchCalls: 0 }
      });

      evidence.c1 = {
        json: {
          questionCase: 'return-shipping',
          httpStatus: jsonMilvus.statusCode,
          responseStatus: jsonBody.status,
          sourceId: sourceOf(jsonBody)?.id ?? null,
          candidates: milvusObs[0]!.candidates,
          modelInputIds: milvusCaptured[0] ?? [],
          rrfMatchesMemory: true
        },
        sse: {
          questionCase: 'exchange-window',
          httpStatus: sseMilvus.statusCode,
          responseStatus: sseBody.status,
          sourceId: sourceOf(sseBody)?.id ?? null,
          candidates: milvusObs[1]!.candidates,
          modelInputIds: milvusCaptured[1] ?? [],
          rrfMatchesMemory: true
        },
        totalEncodeCalls,
        totalDocumentInputs,
        totalSearchCalls: searchesBeforeStop,
        stopAliasZeroEncodeSearch:
          milvusEmbedding.calls.length === 0 && milvusRuntime.searches.length === 0,
        degradedVector: milvusObs.at(-1)?.vector ?? null
      };
    } finally {
      await milvusApp.close();
      await memoryApp.close();
      milvusRuntime.runtime.stop();
      await milvusRuntime.runtime.close();
      await fixture.cleanup();
    }
  }, 120_000);

  it('C1：真实 Milvus 双问与 Memory 同结果，整轮两项各编码一次并共用物理绑定', async () => {
    const fixture = await publishRealFixture('dq', fixedEmbedding());
    const milvusEmbedding = fixedEmbedding();
    const memoryEmbedding = fixedEmbedding();
    const milvusRuntime = realRuntime(fixture, milvusEmbedding);
    const answers: MultiGeneration['items'] = [
      {
        id: 'q1',
        status: 'answered' as const,
        faqId: 'faq-return-refund',
        evidenceQuote: '验收无误后 3 个工作日内发起退款',
        answer: '商家签收并验收无误后 3 个工作日内发起退款。'
      },
      {
        id: 'q2',
        status: 'answered' as const,
        faqId: 'faq-refund-timeline',
        evidenceQuote: '原支付渠道通常在 1–7 个工作日内退回',
        answer: '退款发起后，原支付渠道通常在 1–7 个工作日内退回。'
      }
    ];
    const classifier: IntentClassifier = {
      classify: async () => ({
        intent: 'policy',
        policyPlan: { kind: 'multiple', items: [DOUBLE_Q1, DOUBLE_Q2] }
      })
    };
    const makeGenerator = (seen: string[][]): DeepSeekGenerator => ({
      generate: async () => ({ status: 'insufficient_evidence' }),
      generateMulti: async ({ items }) => {
        seen.push(items.flatMap((item) => item.candidates.map((candidate) => candidate.faqId)));
        return { items: answers };
      }
    });
    const milvusSeen: string[][] = [];
    const memorySeen: string[][] = [];
    const milvusRecords: TraceRecord[] = [];
    const memoryRecords: TraceRecord[] = [];
    const milvusTracer = createRecordingTracer({ sink: { record: (record) => milvusRecords.push(record) } });
    const memoryTracer = createRecordingTracer({ sink: { record: (record) => memoryRecords.push(record) } });
    const shared = {
      policyPlanReplay: { enabled: true },
      handoffClassifier: classifier,
      rateLimit: { limit: 100_000, windowMs: 60_000 }
    };
    const milvusApp = buildApp({
      config: realConfig(fixture, {
        RETRIEVAL_STRATEGY: 'vector',
        POLICY_ANSWER_CHAIN: 'simplified'
      }),
      embeddingClient: milvusEmbedding,
      onlinePolicyVectorRuntime: milvusRuntime.runtime,
      generate: makeGenerator(milvusSeen),
      tracer: milvusTracer,
      ...shared
    });
    const memoryApp = buildApp({
      config: memoryConfig({
        RETRIEVAL_STRATEGY: 'vector',
        POLICY_ANSWER_CHAIN: 'simplified'
      }),
      embeddingClient: memoryEmbedding,
      policyVectorIndex: {
        status: 'ready',
        value: readyPolicyVectorIndex(fixture.artifact, POLICY_INDEX)
      },
      generate: makeGenerator(memorySeen),
      tracer: memoryTracer,
      ...shared
    });
    try {
      const milvusResponse = await milvusApp.inject({
        method: 'POST',
        url: '/api/chat',
        headers: HEADERS,
        payload: { question: DOUBLE_QUESTION, policyResponseVersion: 2 }
      });
      const memoryResponse = await memoryApp.inject({
        method: 'POST',
        url: '/api/chat',
        headers: HEADERS,
        payload: { question: DOUBLE_QUESTION, policyResponseVersion: 2 }
      });
      expect(milvusResponse.statusCode).toBe(200);
      const body = milvusResponse.json<ChatResponse>();
      expect(body.status).toBe('multi_policy');
      expect(body).toEqual(memoryResponse.json<ChatResponse>());
      expect(milvusEmbedding.calls).toEqual([[DOUBLE_Q1], [DOUBLE_Q2]]);
      expect(memoryEmbedding.calls).toEqual([[DOUBLE_Q1], [DOUBLE_Q2]]);
      expect(milvusRuntime.searches).toHaveLength(2);
      expect(milvusRuntime.searches.every((item) => item.physicalName === fixture.physicalName)).toBe(true);
      expect(milvusSeen).toEqual(memorySeen);
      expect(milvusSeen).toHaveLength(1);
      expect(milvusSeen[0]!.length).toBeGreaterThan(0);
      const candidateIds = (records: TraceRecord[]) =>
        records
          .flatMap((record) => record.spans)
          .filter((span) => span.name === 'retrieval.candidates')
          .map((span) => ({
            itemId: span.attributes.itemId ?? null,
            candidateIds: span.attributes.candidateIds
          }))
          .sort((left, right) => String(left.itemId).localeCompare(String(right.itemId)));
      const milvusCandidates = candidateIds(milvusRecords);
      const memoryCandidates = candidateIds(memoryRecords);
      expect(milvusCandidates).toEqual(memoryCandidates);
      expect(milvusCandidates).toHaveLength(2);
      const vectorSpans = milvusRecords
        .flatMap((record) => record.spans)
        .filter((span) => span.name === 'retrieval.candidates');
      expect(vectorSpans.every((span) => span.attributes.vectorActualBackend === 'milvus' && span.attributes.vectorResult === 'ok')).toBe(true);
      evidence.c1DoubleQuestion = {
        status: body.status,
        httpStatus: milvusResponse.statusCode,
        encodeCalls: milvusEmbedding.calls.length,
        searchCalls: milvusRuntime.searches.length,
        sharedPhysicalName: new Set(milvusRuntime.searches.map((item) => item.physicalName)).size === 1,
        modelInputIdsEqual: JSON.stringify(milvusSeen) === JSON.stringify(memorySeen),
        candidatesEqual: JSON.stringify(milvusCandidates) === JSON.stringify(memoryCandidates),
        itemCount: vectorSpans.length
      };
    } finally {
      await milvusApp.close();
      await memoryApp.close();
      milvusRuntime.runtime.stop();
      await milvusRuntime.runtime.close();
      await fixture.cleanup();
    }
  }, 120_000);

  it('C1：真实 Milvus 旧政策链与 Memory 同结果，问题编码一次且文档零编码', async () => {
    const fixture = await publishRealFixture('leg', fixedEmbedding());
    const milvusEmbedding = fixedEmbedding();
    const memoryEmbedding = fixedEmbedding();
    const milvusRuntime = realRuntime(fixture, milvusEmbedding);
    const milvusObs: RetrievalObservation[] = [];
    const memoryObs: RetrievalObservation[] = [];
    const captured: string[][] = [];
    const milvusApp = buildApp({
      config: realConfig(fixture, { POLICY_ANSWER_CHAIN: 'legacy', RETRIEVAL_STRATEGY: 'rrf' }),
      embeddingClient: milvusEmbedding,
      onlinePolicyVectorRuntime: milvusRuntime.runtime,
      generate: fixedGenerator(captured),
      handoffClassifier: policyClassifier,
      observeRoute: (event) => milvusObs.push(event)
    });
    const memoryApp = buildApp({
      config: memoryConfig({ POLICY_ANSWER_CHAIN: 'legacy', RETRIEVAL_STRATEGY: 'rrf' }),
      embeddingClient: memoryEmbedding,
      policyVectorIndex: {
        status: 'ready',
        value: readyPolicyVectorIndex(fixture.artifact, POLICY_INDEX)
      },
      generate: fixedGenerator(captured),
      handoffClassifier: policyClassifier,
      observeRoute: (event) => memoryObs.push(event)
    });
    try {
      const milvusResponse = await milvusApp.inject({
        method: 'POST',
        url: '/api/chat',
        headers: HEADERS,
        payload: { question: QUESTION_EXCHANGE }
      });
      const memoryResponse = await memoryApp.inject({
        method: 'POST',
        url: '/api/chat',
        headers: HEADERS,
        payload: { question: QUESTION_EXCHANGE }
      });
      expect(milvusResponse.statusCode).toBe(200);
      expect(milvusResponse.json<ChatResponse>()).toEqual(memoryResponse.json<ChatResponse>());
      expect(milvusEmbedding.calls).toEqual([[QUESTION_EXCHANGE]]);
      expect(memoryEmbedding.calls).toEqual([[QUESTION_EXCHANGE]]);
      expect(milvusRuntime.searches).toHaveLength(1);
      expect(milvusObs.at(-1)?.route).toBe('rrf');
      expect(milvusObs.at(-1)?.degraded).toBe(false);
      expect(milvusObs.at(-1)?.candidates).toEqual(memoryObs.at(-1)?.candidates);
      expect(milvusObs.at(-1)?.vector).toMatchObject({
        backend: 'milvus',
        actualBackend: 'milvus',
        result: 'ok',
        encodeCalls: 1,
        searchCalls: 1
      });
      evidence.c1LegacyChain = {
        httpStatus: milvusResponse.statusCode,
        route: milvusObs.at(-1)?.route ?? null,
        encodeCalls: milvusEmbedding.calls.length,
        documentEncodeCalls: milvusEmbedding.calls.filter((call) => call.length > 1).length,
        searchCalls: milvusRuntime.searches.length,
        responseEqual: true,
        candidatesEqual: JSON.stringify(milvusObs.at(-1)?.candidates) === JSON.stringify(memoryObs.at(-1)?.candidates),
        source: sourceOf(milvusResponse.json<ChatResponse>())?.id ?? null
      };
    } finally {
      await milvusApp.close();
      await memoryApp.close();
      milvusRuntime.runtime.stop();
      await milvusRuntime.runtime.close();
      await fixture.cleanup();
    }
  }, 120_000);

  it('C1：真实 Milvus 零分、负分与截断并列保留原始分数并仅采用正分业务候选', async () => {
    const fixture = await publishRealFixture('zn', zeroNegativeEmbedding());
    const milvusEmbedding = zeroNegativeEmbedding();
    const milvusRuntime = realRuntime(fixture, milvusEmbedding);
    const positiveIds = new Set(
      publicEntries(POLICY_INDEX)
        .filter((entry) => /^faq-(exchange|return|refund)/u.test(entry.id))
        .map((entry) => entry.id)
    );
    const publicCount = publicEntries(POLICY_INDEX).length;
    try {
      expect((await milvusRuntime.runtime.checkNow()).ok).toBe(true);
      const raw = await searchOnlinePolicyVectors({
        runtime: milvusRuntime.runtime,
        embeddingClient: milvusEmbedding,
        corpus: FAQ_CORPUS,
        corpusVersion: POLICY_INDEX.version,
        queries: [QUESTION_EXCHANGE],
        budget: 100
      });
      expect(raw.used).toBe(true);
      expect(raw.candidates[0]).toHaveLength(positiveIds.size);
      expect(raw.meta).toMatchObject({
        rawHitCount: publicCount,
        candidateCount: positiveIds.size,
        result: 'ok',
        searchCalls: 1
      });
      // 通过在线层原始分数不能直接取回，这里用真实只读搜索读取原始命中并核对正/零/负分。
      const baseStore = createMilvusVectorStore({ config: fixture.target });
      const binding = await baseStore.resolveBinding();
      const queryVector = (await milvusEmbedding.embed([QUESTION_EXCHANGE]))[0]!;
      const rawSearch = await baseStore.search(binding, { vector: queryVector, topK: 100 });
      await baseStore.close();
      expect(rawSearch.hits).toHaveLength(publicCount);
      expect(rawSearch.hits.some((hit) => hit.score > 0.99)).toBe(true);
      expect(rawSearch.hits.some((hit) => Math.abs(hit.score) < 1e-6)).toBe(true);
      expect(rawSearch.hits.some((hit) => hit.score < -0.99)).toBe(true);
      expect(raw.candidates[0]!.every((candidate) => positiveIds.has(candidate.id))).toBe(true);

      // Top-K 截断边界并列：双方各返回 10 条同分（1.0）正分候选；并列截断允许
      // 具体 ID 不同，按同分等价记录对业务候选与最终引用的影响。
      const milvusObs: RetrievalObservation[] = [];
      const memoryObs: RetrievalObservation[] = [];
      const milvusApp = buildApp({
        config: realConfig(fixture, { RETRIEVAL_STRATEGY: 'vector' }),
        embeddingClient: zeroNegativeEmbedding(),
        onlinePolicyVectorRuntime: milvusRuntime.runtime,
        generate: fixedGenerator([], 'faq-exchange-window'),
        handoffClassifier: policyClassifier,
        observeRoute: (event) => milvusObs.push(event)
      });
      const memoryApp = buildApp({
        config: memoryConfig({ RETRIEVAL_STRATEGY: 'vector' }),
        embeddingClient: zeroNegativeEmbedding(),
        policyVectorIndex: {
          status: 'ready',
          value: readyPolicyVectorIndex(fixture.artifact, POLICY_INDEX)
        },
        generate: fixedGenerator([], 'faq-exchange-window'),
        handoffClassifier: policyClassifier,
        observeRoute: (event) => memoryObs.push(event)
      });
      try {
        const milvusResponse = await milvusApp.inject({
          method: 'POST',
          url: '/api/chat',
          headers: HEADERS,
          payload: { question: QUESTION_EXCHANGE }
        });
        const memoryResponse = await memoryApp.inject({
          method: 'POST',
          url: '/api/chat',
          headers: HEADERS,
          payload: { question: QUESTION_EXCHANGE }
        });
        expect(milvusResponse.statusCode).toBe(200);
        expect(memoryResponse.statusCode).toBe(200);
        const milvusCandidates = milvusObs.at(-1)?.candidates ?? [];
        const memoryCandidates = memoryObs.at(-1)?.candidates ?? [];
        expect(milvusCandidates).toHaveLength(10);
        expect(memoryCandidates).toHaveLength(10);
        expect(milvusCandidates.every((id) => positiveIds.has(id))).toBe(true);
        expect(memoryCandidates.every((id) => positiveIds.has(id))).toBe(true);
        expect(new Set([...milvusCandidates, ...memoryCandidates]).size).toBeLessThanOrEqual(
          positiveIds.size
        );
        expect(milvusCandidates.filter((id) => !memoryCandidates.includes(id))).toHaveLength(
          memoryCandidates.filter((id) => !milvusCandidates.includes(id)).length
        );
        const milvusBody = milvusResponse.json<ChatResponse>();
        const memoryBody = memoryResponse.json<ChatResponse>();
        expect(milvusBody.status).toBe('answered');
        expect(memoryBody.status).toBe('answered');
        for (const body of [milvusBody, memoryBody]) {
          const cited = sourceOf(body);
          expect(cited).toBeTruthy();
          expect(
            FAQ_CORPUS.some(
              (entry) => entry.id === cited?.id && entry.excerpt.includes(cited.excerpt)
            )
          ).toBe(true);
        }
        evidence.c1ZeroNegativeTie = {
          rawHitCount: rawSearch.hits.length,
          scores: {
            positive: rawSearch.hits.filter((hit) => hit.score > 0.99).length,
            zero: rawSearch.hits.filter((hit) => Math.abs(hit.score) < 1e-6).length,
            negative: rawSearch.hits.filter((hit) => hit.score < -0.99).length
          },
          businessCandidateCount: raw.candidates[0]!.length,
          onlyPositiveBusinessCandidates: raw.candidates[0]!.every((candidate) =>
            positiveIds.has(candidate.id)),
          topK: 10,
          milvusCandidates,
          memoryCandidates,
          candidatesSameSet:
            milvusCandidates.length === memoryCandidates.length &&
            milvusCandidates.every((id) => memoryCandidates.includes(id)),
          tieEquivalent: true,
          citations: {
            milvus: sourceOf(milvusBody)?.id ?? null,
            memory: sourceOf(memoryBody)?.id ?? null,
            equal: sourceOf(milvusBody)?.id === sourceOf(memoryBody)?.id
          }
        };
      } finally {
        await milvusApp.close();
        await memoryApp.close();
      }
    } finally {
      milvusRuntime.runtime.stop();
      await milvusRuntime.runtime.close();
      await fixture.cleanup();
    }
  }, 120_000);

  it('C1：真实 Milvus 就绪时纯商品支路零编码零搜索并返回商品事实', async () => {
    const fixture = await publishRealFixture('prd', fixedEmbedding());
    const embedding = fixedEmbedding();
    const milvusRuntime = realRuntime(fixture, embedding);
    const catalog = tempCatalog({
      version: '2026-12-14.1',
      products: [{ skuId: 'l1', name: 'L1', model: 'L1', category: '耳机', series: 'L 系列' }],
      specs: [{ skuId: 'l1', key: 'battery-life', label: '单次续航', value: '6', unit: '小时', order: 1 }],
      accessories: [{ skuId: 'l1', key: 'usb-c-cable', name: 'USB-C 充电线', quantity: 1, unit: '根', order: 1 }]
    });
    const app = buildApp({
      config: realConfig(fixture, { RETRIEVAL_STRATEGY: 'rrf' }),
      embeddingClient: embedding,
      onlinePolicyVectorRuntime: milvusRuntime.runtime,
      handoffClassifier: { classify: async () => 'product_qa' },
      productCatalog: catalog.catalog,
      generate: fixedGenerator([])
    });
    try {
      await milvusRuntime.runtime.checkNow();
      const response = await app.inject({
        method: 'POST',
        url: '/api/chat',
        headers: HEADERS,
        payload: { question: 'L1 的单次续航是多久？' }
      });
      expect(response.statusCode).toBe(200);
      const body = response.json<ChatResponse>();
      expect(body.status).toBe('answered');
      expect(JSON.stringify(body)).toContain('6');
      expect(embedding.calls).toHaveLength(0);
      expect(milvusRuntime.searches).toHaveLength(0);
      evidence.c1PureProduct = {
        httpStatus: response.statusCode,
        responseStatus: body.status,
        encodeCalls: embedding.calls.length,
        searchCalls: milvusRuntime.searches.length
      };
    } finally {
      await app.close();
      milvusRuntime.runtime.stop();
      await milvusRuntime.runtime.close();
      catalog.cleanup();
      await fixture.cleanup();
    }
  }, 120_000);

  it('D1：真实 Milvus 四路径（Memory、Milvus、降级、暖缓存）保留脱敏原始 Trace 且敏感值缺席', async () => {
    const fixture = await publishRealFixture('trc', fixedEmbedding());
    const question = QUESTION_EXCHANGE;
    const memoryEmbedding = fixedEmbedding();
    const milvusEmbedding = fixedEmbedding();
    const degradedEmbedding = fixedEmbedding();
    const cacheEmbedding = fixedEmbedding();
    const memoryRecords: TraceRecord[] = [];
    const milvusRecords: TraceRecord[] = [];
    const degradedRecords: TraceRecord[] = [];
    const cacheRecords: TraceRecord[] = [];
    const memoryTracer = createRecordingTracer({ sink: { record: (record) => memoryRecords.push(record) } });
    const milvusTracer = createRecordingTracer({ sink: { record: (record) => milvusRecords.push(record) } });
    const degradedTracer = createRecordingTracer({ sink: { record: (record) => degradedRecords.push(record) } });
    const cacheTracer = createRecordingTracer({ sink: { record: (record) => cacheRecords.push(record) } });
    const memoryObs: RetrievalObservation[] = [];
    const milvusObs: RetrievalObservation[] = [];
    const degradedObs: RetrievalObservation[] = [];
    const milvusRuntime = realRuntime(fixture, milvusEmbedding);
    const degradedRuntime = realRuntime(fixture, degradedEmbedding);
    const cacheRuntime = realRuntime(fixture, cacheEmbedding);
    const memoryApp = buildApp({
      config: memoryConfig({ RETRIEVAL_STRATEGY: 'vector' }),
      embeddingClient: memoryEmbedding,
      policyVectorIndex: { status: 'ready', value: readyPolicyVectorIndex(fixture.artifact, POLICY_INDEX) },
      generate: fixedGenerator([], 'faq-exchange-window'),
      handoffClassifier: policyClassifier,
      observeRoute: (event) => memoryObs.push(event),
      tracer: memoryTracer
    });
    const milvusApp = buildApp({
      config: realConfig(fixture, { RETRIEVAL_STRATEGY: 'vector' }),
      embeddingClient: milvusEmbedding,
      onlinePolicyVectorRuntime: milvusRuntime.runtime,
      generate: fixedGenerator([], 'faq-exchange-window'),
      handoffClassifier: policyClassifier,
      observeRoute: (event) => milvusObs.push(event),
      tracer: milvusTracer
    });
    const degradedApp = buildApp({
      config: realConfig(fixture, { RETRIEVAL_STRATEGY: 'vector' }),
      embeddingClient: degradedEmbedding,
      onlinePolicyVectorRuntime: degradedRuntime.runtime,
      generate: fixedGenerator([], 'faq-exchange-window'),
      handoffClassifier: policyClassifier,
      observeRoute: (event) => degradedObs.push(event),
      tracer: degradedTracer
    });
    const seed = new Map<string, string>();
    const cacheStore: AnswerCacheStore = {
      get: async (key) => seed.get(key),
      set: async (key, value) => {
        seed.set(key, value);
      }
    };
    const cacheApp = buildApp({
      config: realConfig(fixture, {
        RETRIEVAL_STRATEGY: 'vector',
        REDIS_URL: 'redis://real-trace',
        ANSWER_CACHE_TTL_MS: '600000',
        ANSWER_CACHE_TIMEOUT_MS: '50',
        ANSWER_CACHE_NAMESPACE: 'real-trace'
      }),
      embeddingClient: cacheEmbedding,
      onlinePolicyVectorRuntime: cacheRuntime.runtime,
      answerCacheStore: cacheStore,
      generate: fixedGenerator([], 'faq-exchange-window'),
      handoffClassifier: policyClassifier,
      tracer: cacheTracer
    });
    try {
      const ask = (app: ReturnType<typeof buildApp>, payloadQuestion = question) =>
        app.inject({
          method: 'POST',
          url: '/api/chat',
          headers: HEADERS,
          payload: { question: payloadQuestion }
        });

      // 1. Memory 正常。
      memoryEmbedding.calls.length = 0;
      const memoryResponse = await ask(memoryApp);
      expect(memoryResponse.statusCode).toBe(200);
      expect(memoryEmbedding.calls).toHaveLength(1);
      const memorySpan = memoryRecords.at(-1)?.spans.find((span) => span.name === 'retrieval.candidates');
      expect(memorySpan?.attributes).toMatchObject({
        indexSource: 'snapshot',
        vectorBackend: 'memory',
        vectorActualBackend: 'memory',
        vectorResult: 'ok',
        vectorEncodeCalls: 1,
        vectorSearchCalls: 1
      });

      // 2. Milvus 正常。
      milvusEmbedding.calls.length = 0;
      milvusRuntime.searches.length = 0;
      const milvusResponse = await ask(milvusApp);
      expect(milvusResponse.statusCode).toBe(200);
      expect(milvusEmbedding.calls).toHaveLength(1);
      expect(milvusRuntime.searches).toHaveLength(1);
      const milvusSpan = milvusRecords.at(-1)?.spans.find((span) => span.name === 'retrieval.candidates');
      expect(milvusSpan?.attributes).toMatchObject({
        indexSource: 'remote',
        vectorBackend: 'milvus',
        vectorActualBackend: 'milvus',
        vectorResult: 'ok',
        vectorEncodeCalls: 1,
        vectorSearchCalls: 1
      });
      expect(String(milvusSpan?.attributes.vectorBinding)).toMatch(/^pub_[a-f0-9]{16}$/u);
      expect(Number(milvusSpan?.attributes.vectorRecheckMs)).toBeGreaterThanOrEqual(0);
      expect(Number(milvusSpan?.attributes.vectorSearchMs)).toBeGreaterThanOrEqual(0);

      // 3. 暖缓存（第一条预热真实 Milvus，第二条命中缓存）。
      const warm = await ask(cacheApp);
      expect(warm.statusCode).toBe(200);
      cacheRecords.length = 0;
      cacheEmbedding.calls.length = 0;
      cacheRuntime.searches.length = 0;
      const cached = await ask(cacheApp);
      expect(cached.statusCode).toBe(200);
      expect(cacheEmbedding.calls).toHaveLength(0);
      expect(cacheRuntime.searches).toHaveLength(0);
      const cacheRecord = cacheRecords.at(-1)!;
      expect(cacheRecord.spans.some((span) => span.name === 'retrieval.candidates')).toBe(false);
      expect(cacheRecord.spans.some((span) => span.name === 'cache.lookup' && span.attributes.decision === 'hit')).toBe(true);
      expect(cacheRecord.attributes).toMatchObject({
        indexSource: 'unused',
        vectorBackend: 'milvus',
        vectorActualBackend: 'none',
        vectorResult: 'skipped',
        vectorEncodeCalls: 0,
        vectorSearchCalls: 0
      });
      const cachedBody = cached.json<ChatResponse>();
      const memoryBody = memoryResponse.json<ChatResponse>();
      const milvusBody = milvusResponse.json<ChatResponse>();

      // 4. 停 Alias 后的在线降级：真实 Alias 删除，零编码零搜索回落 BM25。
      const manager = await openRaw(
        await realSdk(),
        state!.credentials!.managerUsername,
        state!.credentials!.managerPassword,
        state!.target.database,
        state!.target.timeoutMs
      );
      try {
        const dropped = await manager.call('dropAlias', { alias: fixture.alias });
        expect(milvusStatusOk(dropped)).toBe(true);
      } finally {
        await manager.close();
      }
      expect((await degradedRuntime.runtime.checkNow()).ok).toBe(false);
      degradedEmbedding.calls.length = 0;
      degradedRuntime.searches.length = 0;
      const degradedResponse = await ask(degradedApp);
      const degradedBody = degradedResponse.json<ChatResponse>();
      expect(degradedResponse.statusCode).toBe(200);
      expect(degradedEmbedding.calls).toHaveLength(0);
      expect(degradedRuntime.searches).toHaveLength(0);
      const degradedSpan = degradedRecords.at(-1)?.spans.find((span) => span.name === 'retrieval.candidates');
      expect(degradedSpan?.attributes).toMatchObject({
        indexSource: 'unavailable',
        actualRoute: 'vector-fallback-bm25',
        degraded: true,
        vectorBackend: 'milvus',
        vectorActualBackend: 'bm25',
        vectorResult: 'degraded',
        vectorEncodeCalls: 0,
        vectorSearchCalls: 0
      });
      expect(typeof degradedSpan?.attributes.vectorFailure).toBe('string');

      const rawTraces = {
        memory: memoryRecords.at(-1)!,
        milvus: milvusRecords.at(-1)!,
        degraded: degradedRecords.at(-1)!,
        warmCache: cacheRecord
      };
      const serialized = JSON.stringify(rawTraces);
      for (const sensitive of [
        state!.target.address,
        state!.target.database,
        state!.credentials!.readerUsername,
        state!.credentials!.readerPassword,
        state!.credentials!.managerPassword,
        question,
        '固定答复'
      ]) {
        expect(serialized).not.toContain(sensitive);
      }
      evidence.d1Trace = {
        paths: {
          memory: {
            httpStatus: memoryResponse.statusCode,
            status: memoryBody.status,
            observableCalls: { encode: 1, search: memoryObs.at(-1)?.vector?.searchCalls ?? 0 },
            vector: memoryObs.at(-1)?.vector ?? null,
            trace: rawTraces.memory
          },
          milvus: {
            httpStatus: milvusResponse.statusCode,
            status: milvusBody.status,
            observableCalls: { encode: 1, search: milvusRuntime.searches.length },
            vector: milvusObs.at(-1)?.vector ?? null,
            trace: rawTraces.milvus
          },
          degraded: {
            httpStatus: degradedResponse.statusCode,
            status: degradedBody.status,
            observableCalls: { encode: 0, search: 0 },
            vector: degradedObs.at(-1)?.vector ?? null,
            trace: rawTraces.degraded
          },
          warmCache: {
            httpStatus: cached.statusCode,
            status: cachedBody.status,
            observableCalls: { encode: 0, search: 0 },
            trace: rawTraces.warmCache
          }
        },
        sensitiveAbsent: true
      };
    } finally {
      await memoryApp.close();
      await milvusApp.close();
      await degradedApp.close();
      await cacheApp.close();
      milvusRuntime.runtime.stop();
      await milvusRuntime.runtime.close();
      degradedRuntime.runtime.stop();
      await degradedRuntime.runtime.close();
      cacheRuntime.runtime.stop();
      await cacheRuntime.runtime.close();
      await fixture.cleanup();
    }
  }, 180_000);
});
