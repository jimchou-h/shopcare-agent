import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/server/app';
import { loadConfig } from '../src/server/config';
import { POLICY_INDEX } from '../src/server/faq/corpus';
import {
  buildPolicyVectorArtifact,
  computePolicyPublishIdentity,
  createMilvusVectorStore,
  createOnlinePolicyVectorRuntime,
  milvusStatusOk,
  storageVectorOf,
  type PolicyVectorArtifact
} from '../src/server/faq/policy-vectors';
import type { EmbeddingClient } from '../src/server/faq/vector';
import type { ChatResponse } from '../src/shared/chat';

interface IntegrationState {
  initialized: boolean;
  target: {
    address: string;
    database: string;
    alias: string;
    collectionPrefix: string;
    timeoutMs: number;
    index: { type: 'FLAT' | 'HNSW'; metricType: 'COSINE'; m?: number; efConstruction?: number; ef?: number };
  };
  credentials?: {
    rootUsername: string;
    rootPassword: string;
    readerUsername: string;
    readerPassword: string;
    managerUsername: string;
    managerPassword: string;
  };
}

function readIntegrationState(): IntegrationState | undefined {
  const file = join(process.cwd(), '.shopcare', 'vector', 'state.json');
  if (!existsSync(file)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as IntegrationState;
    if (!parsed.initialized || !parsed.credentials) return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

function realMilvusExplicitlySelected(): boolean {
  const flag = process.env.SHOPCARE_VECTOR_REAL_TESTS?.trim();
  if (flag === '1') return true;
  if (flag === '0') return false;
  // 默认 `pnpm test` 不因本地残留状态而连接真实服务；显式直接运行真实套件或设置开关才启用。
  return process.env.npm_lifecycle_event !== 'test';
}

const integrationState = realMilvusExplicitlySelected() ? readIntegrationState() : undefined;
const suite = integrationState === undefined ? describe.skip : describe;
const ALIAS = `shopcare_online_it_${process.pid}`;

function keywordEmbedding(): EmbeddingClient & { calls: string[][] } {
  const calls: string[][] = [];
  return {
    model: 'integration-stub',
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

type ClientCaller = (method: string, data?: Record<string, unknown>) => Promise<unknown>;

interface RawClient {
  call: ClientCaller;
  close: () => Promise<void>;
}

async function openClient(username: string, password: string, database: string): Promise<RawClient> {
  const sdk = await import('@zilliz/milvus2-sdk-node');
  const raw = new sdk.MilvusClient({
    address: integrationState!.target.address,
    username,
    password,
    database,
    timeout: integrationState!.target.timeoutMs,
    ssl: integrationState!.target.address.startsWith('https://'),
    logLevel: 'silent'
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
        await raw.closeConnection();
      } catch {
        // 忽略关闭失败。
      }
    }
  };
}

function schemaFields(dimensions: number): Array<Record<string, unknown>> {
  return [
    {
      name: 'clause_id',
      description: '公开条款 ID',
      data_type: 'VarChar',
      is_primary_key: true,
      type_params: { max_length: '128' }
    },
    {
      name: 'publish_id',
      description: '发布身份摘要',
      data_type: 'VarChar',
      type_params: { max_length: '128' }
    },
    {
      name: 'vector',
      description: '公开条款向量',
      data_type: 'FloatVector',
      type_params: { dim: String(dimensions) }
    }
  ];
}

suite('真实隔离 Milvus 在线绑定与恢复（只读身份、固定向量）', () => {
  let manager: RawClient;
  let reader: RawClient;
  let artifact: PolicyVectorArtifact;
  let physicalName: string;
  let cleanup: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    if (!integrationState) return;
    manager = await openClient(
      integrationState.credentials!.managerUsername,
      integrationState.credentials!.managerPassword,
      integrationState.target.database
    );
    reader = await openClient(
      integrationState.credentials!.readerUsername,
      integrationState.credentials!.readerPassword,
      integrationState.target.database
    );
    const embedding = keywordEmbedding();
    artifact = await buildPolicyVectorArtifact({
      index: POLICY_INDEX,
      client: embedding,
      outputPath: 'unused.json',
      now: () => new Date('2026-12-26T00:00:00.000Z')
    });
    const target = {
      ...integrationState.target,
      alias: ALIAS
    };
    const identity = computePolicyPublishIdentity({
      formatVersion: artifact.formatVersion,
      encodingVersion: artifact.encodingVersion,
      corpusVersion: artifact.corpusVersion,
      corpusFingerprint: artifact.corpusFingerprint,
      inputDigest: artifact.inputDigest,
      corpusSignature: (
        await import('../src/server/faq/policy-vectors/runtime')
      ).corpusSignatureOf(POLICY_INDEX.entries),
      provider: artifact.provider,
      model: artifact.model,
      dimensions: artifact.dimensions,
      target,
      rows: artifact.rows.map((row) => ({
        clauseId: row.clauseId,
        vector: storageVectorOf(row.vector, artifact.dimensions)
      }))
    });
    physicalName = identity.physicalName;
    const created = await manager.call('createCollection', {
      collection_name: physicalName,
      fields: schemaFields(artifact.dimensions)
    });
    expect(milvusStatusOk(created)).toBe(true);
    const inserted = await manager.call('insert', {
      collection_name: physicalName,
      data: identity.rows.map((row) => ({
        clause_id: row.clauseId,
        publish_id: identity.fingerprint,
        vector: row.vector
      }))
    });
    expect(milvusStatusOk(inserted)).toBe(true);
    await manager.call('flushSync', { collection_names: [physicalName] });
    const indexed = await manager.call('createIndex', {
      collection_name: physicalName,
      field_name: 'vector',
      index_name: 'vector_idx',
      index_type: integrationState.target.index.type,
      metric_type: integrationState.target.index.metricType,
      ...(integrationState.target.index.type === 'HNSW'
        ? {
            params: {
              M: integrationState.target.index.m,
              efConstruction: integrationState.target.index.efConstruction
            }
          }
        : { params: {} })
    });
    expect(milvusStatusOk(indexed)).toBe(true);
    const loaded = await manager.call('loadCollection', { collection_name: physicalName });
    expect(milvusStatusOk(loaded)).toBe(true);
    for (let attempt = 0; attempt < 120; attempt += 1) {
      const stateResponse = await manager.call('getLoadState', { collection_name: physicalName });
      if ((stateResponse as { state?: unknown }).state === 'LoadStateLoaded') break;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    const aliased = await manager.call('createAlias', { collection_name: physicalName, alias: ALIAS });
    expect(milvusStatusOk(aliased)).toBe(true);
    cleanup = async () => {
      try {
        await manager.call('dropAlias', { alias: ALIAS });
      } catch {
        // 已清理或 Alias 不存在。
      }
      try {
        await manager.call('dropCollection', { collection_name: physicalName });
      } catch {
        // 集合可能由前次失败残留。
      }
    };
  }, 120_000);

  afterAll(async () => {
    await cleanup?.();
    await reader?.close();
    await manager?.close();
  });

  it('真实 SDK 只读拒绝与管理身份写入隔离', async () => {
    if (!integrationState) return;
    let aliasDenied = false;
    try {
      const denied = await reader.call('alterAlias', { collection_name: physicalName, alias: ALIAS });
      aliasDenied = !milvusStatusOk(denied);
    } catch {
      aliasDenied = true;
    }
    expect(aliasDenied).toBe(true);
    let insertDenied = false;
    try {
      const deniedInsert = await reader.call('insert', {
        collection_name: physicalName,
        data: [{ clause_id: 'x', publish_id: 'x', vector: [0, 0, 0, 1] }]
      });
      insertDenied = !milvusStatusOk(deniedInsert);
    } catch {
      insertDenied = true;
    }
    expect(insertDenied).toBe(true);
  }, 60_000);

  it('真实实例绑定、停止/恢复与题目检索证据', async () => {
    if (!integrationState) return;
    const embedding = keywordEmbedding();
    const config = {
      ...loadConfig({
        CHAT_MODE: 'preset',
        RETRIEVAL_STRATEGY: 'vector',
        POLICY_VECTOR_BACKEND: 'milvus',
        MILVUS_ADDRESS: integrationState.target.address,
        MILVUS_DATABASE: integrationState.target.database,
        MILVUS_ALIAS: ALIAS,
        MILVUS_COLLECTION_PREFIX: integrationState.target.collectionPrefix,
        MILVUS_TIMEOUT_MS: String(integrationState.target.timeoutMs),
        MILVUS_INDEX_TYPE: integrationState.target.index.type,
        ...(integrationState.target.index.type === 'HNSW' && integrationState.target.index.m !== undefined
          ? {
              MILVUS_HNSW_M: String(integrationState.target.index.m),
              MILVUS_HNSW_EF_CONSTRUCTION: String(integrationState.target.index.efConstruction),
              MILVUS_HNSW_EF: String(integrationState.target.index.ef)
            }
          : {}),
        MILVUS_USERNAME: integrationState.credentials!.readerUsername,
        MILVUS_PASSWORD: integrationState.credentials!.readerPassword
      }),
      databasePath: ':memory:'
    };
    const baseStore = createMilvusVectorStore({
      config: config.milvusVector!
    });
    const runtime = createOnlinePolicyVectorRuntime({
      store: baseStore,
      target: config.milvusVector!,
      index: POLICY_INDEX,
      model: embedding.model,
      dimensions: embedding.dimensions,
      recheckIntervalMs: 30_000
    });
    const observations: Array<{ route: string; degraded: boolean; reason?: string }> = [];
    const app = buildApp({
      config,
      embeddingClient: embedding,
      onlinePolicyVectorRuntime: runtime,
      observeRoute: (event) => observations.push({ route: event.route, degraded: event.degraded, ...(event.reason ? { reason: event.reason } : {}) })
    });
    try {
      const first = await app.inject({
        method: 'POST',
        url: '/api/chat',
        headers: { host: 'vector-online-it.test', origin: 'http://vector-online-it.test' },
        payload: { question: '换货期限是多久？' }
      });
      expect(first.statusCode).toBe(200);
      expect(first.json<ChatResponse>()).toMatchObject({ status: 'answered', source: { id: 'faq-exchange-window' } });
      expect(embedding.calls).toHaveLength(1);
      expect(embedding.calls[0]).toEqual(['换货期限是多久？']);
      expect(observations.at(-1)).toMatchObject({ route: 'vector', degraded: false });
      expect(runtime.status()).toMatchObject({ state: 'verified', backend: 'milvus' });
      expect(runtime.status().binding?.physicalName).toBe(physicalName);

      // 停止：删除 Alias 后复核失败，下一轮零编码零搜索回落 BM25。
      const dropped = await manager.call('dropAlias', { alias: ALIAS });
      expect(milvusStatusOk(dropped)).toBe(true);
      await runtime.checkNow();
      embedding.calls.length = 0;
      const degraded = await app.inject({
        method: 'POST',
        url: '/api/chat',
        headers: { host: 'vector-online-it.test', origin: 'http://vector-online-it.test' },
        payload: { question: '换货期限是多久？' }
      });
      expect(degraded.statusCode).toBe(200);
      expect(degraded.json<ChatResponse>()).toMatchObject({ status: 'answered', source: { id: 'faq-exchange-window' } });
      expect(embedding.calls).toHaveLength(0);
      expect(observations.at(-1)).toMatchObject({ degraded: true });
      expect(observations.at(-1)?.reason).toContain('policy_vector_backend_unavailable');

      // 恢复：重建 Alias 后无需重启，复核成功即恢复只读搜索。
      const restored = await manager.call('createAlias', { collection_name: physicalName, alias: ALIAS });
      expect(milvusStatusOk(restored)).toBe(true);
      expect((await runtime.checkNow()).ok).toBe(true);
      const recovered = await app.inject({
        method: 'POST',
        url: '/api/chat',
        headers: { host: 'vector-online-it.test', origin: 'http://vector-online-it.test' },
        payload: { question: '换货期限是多久？' }
      });
      expect(recovered.statusCode).toBe(200);
      expect(recovered.json<ChatResponse>()).toMatchObject({ status: 'answered', source: { id: 'faq-exchange-window' } });
      expect(embedding.calls).toHaveLength(1);
      expect(observations.at(-1)).toMatchObject({ route: 'vector', degraded: false });
    } finally {
      await app.close();
      runtime.stop();
      await runtime.close();
    }
  }, 120_000);
});
