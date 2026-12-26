import { AsyncLocalStorage } from 'node:async_hooks';
import { performance } from 'node:perf_hooks';
import { setTimeout } from 'node:timers/promises';
import type { MilvusClient } from '@zilliz/milvus2-sdk-node';
import type { MilvusIndexConfig } from '../../src/server/config.js';
import { createMilvusVectorStore, loadMilvusSdk, milvusStatusOk } from '../../src/server/faq/policy-vectors/milvus-store.js';
import { verifyIndexResponse, verifySchema } from '../../src/server/faq/policy-vectors/publish.js';
import type { ReadyPolicyVectorIndex } from '../../src/server/faq/policy-vectors/runtime.js';
import {
  createMemoryVectorStore, VECTOR_STORE_ERROR_CODES, VectorStoreError, type VectorStoreHit
} from '../../src/server/faq/policy-vectors/store.js';
import type { BenchInstance } from './vector-instance.js';

export type BenchIndex = { kind: 'memory' } | { kind: 'flat' } |
  { kind: 'hnsw'; m: number; efConstruction: number; ef: number };

type DatabaseIndex = Exclude<BenchIndex, { kind: 'memory' }>;

interface BenchCorpus {
  size: number;
  dimension: number;
  fingerprint: string;
  rowId(index: number): string;
  rowVector(index: number): Float32Array;
}

interface ReadonlyTarget {
  address: string;
  database: string;
  username: string;
  password: string;
  physicalName: string;
}

export interface MilvusBenchTarget extends ReadonlyTarget {
  verified: BenchActual;
  collectionDescription: string;
}

export interface BenchActual {
  backend: 'memory' | 'milvus';
  index: BenchIndex;
  metric: 'COSINE';
  fingerprint: string;
  count: number;
  dimension: number;
  physicalName: string;
  indexedRows?: number;
  totalRows?: number;
  indexState?: string;
}

interface BenchBackend {
  actual: BenchActual;
  search(vector: Float32Array, topK: number, timeoutMs: number): Promise<{ actual: BenchActual; hits: readonly VectorStoreHit[] }>;
  close(): Promise<void>;
}

/** SDK 构造后在后台发起握手。拒绝由实际请求消费，已连接的数字稳态走既有搜索入口。 */
export function observeBenchConnection(client: object): () => Promise<void> | undefined {
  const connect = Reflect.get(client, 'connectPromise') as PromiseLike<unknown> | undefined;
  if (!connect) return () => undefined;
  let ready = false;
  const disposition = Promise.resolve(connect).then(() => {
    ready = true;
    return { kind: 'ready' as const };
  }, (error: unknown) => ({ kind: 'failed' as const, error }));
  return () => (ready ? undefined : disposition.then((result) => {
    if (result.kind === 'failed') throw result.error;
  }));
}

function physicalEvidence(data: BenchCorpus, index: BenchIndex, physicalName: string): BenchActual {
  return {
    backend: index.kind === 'memory' ? 'memory' : 'milvus',
    index,
    metric: 'COSINE',
    fingerprint: data.fingerprint,
    count: data.size,
    dimension: data.dimension,
    physicalName
  };
}

function indexConfig(index: DatabaseIndex): MilvusIndexConfig {
  if (index.kind === 'flat') return { type: 'FLAT', metricType: 'COSINE' };
  return { type: 'HNSW', metricType: 'COSINE', m: index.m, efConstruction: index.efConstruction, ef: index.ef };
}

function ensureOk(response: unknown, code: string): void {
  if (!response || !milvusStatusOk(response)) throw new Error(code);
}

function assertScope(target: ReadonlyTarget): void {
  if (!/^127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(target.address) || Number(target.address.split(':')[1]) > 65_535 ||
    !/^bench_[a-f0-9]{16}$/.test(target.database) || !target.physicalName.startsWith(`${target.database}_`) ||
    !target.username || !target.password || target.username.toLowerCase() === 'root') {
    throw new Error('bench_query_scope_mismatch');
  }
}

function assertCollectionDescription(response: unknown, expected: string): void {
  if (!response || typeof response !== 'object' || !('schema' in response) || !response.schema ||
    typeof response.schema !== 'object' || !('description' in response.schema) || response.schema.description !== expected) {
    throw new Error('bench_collection_owner_mismatch');
  }
}

function remaining(deadline: number, maximumMs: number): number {
  const budget = Math.min(maximumMs, Math.floor(deadline - performance.now()));
  if (budget <= 0) throw new Error('bench_build_timeout');
  return budget;
}

interface ObservedIndex {
  indexedRows: number;
  totalRows: number;
  indexState: string;
}

function indexEvidence(response: unknown): ObservedIndex {
  const observed = response && typeof response === 'object' && 'index_descriptions' in response &&
    Array.isArray(response.index_descriptions) ? response.index_descriptions.find((row) => row?.field_name === 'vector') : undefined;
  return {
    indexedRows: Number(observed?.indexed_rows),
    totalRows: Number(observed?.total_rows),
    indexState: String(observed?.state ?? 'unknown')
  };
}

function finishedIndex(evidence: ObservedIndex, count: number): boolean {
  return (evidence.indexState === 'Finished' || evidence.indexState === '3') &&
    evidence.indexedRows === count && evidence.totalRows === count;
}

async function waitForIndex(
  client: MilvusClient, physicalName: string, index: MilvusIndexConfig, count: number, deadline: number, signal?: AbortSignal
) {
  let finishedWithoutCoverage = 0;
  for (;;) {
    signal?.throwIfAborted();
    const response = await client.describeIndex({
      collection_name: physicalName, field_name: 'vector', timeout: remaining(deadline, 30_000)
    });
    ensureOk(response, 'bench_index_describe_failed');
    verifyIndexResponse(response, index);
    const observed = indexEvidence(response);
    if (observed.indexState === 'Failed' || observed.indexState === '4') throw new Error('bench_index_build_failed');
    if (observed.indexState === 'Finished' || observed.indexState === '3') {
      if (finishedIndex(observed, count)) return observed;
      finishedWithoutCoverage += 1;
      if (finishedWithoutCoverage >= 6) throw new Error('bench_index_coverage_mismatch');
    }
    await setTimeout(500, undefined, signal ? { signal } : undefined);
  }
}

/** 用固定 ID 批读验证全部落盘行，大小超出 Milvus offset 窗口时仍核对每个分量。 */
export function assertBenchRows(data: BenchCorpus, start: number, rows: unknown, count: number): void {
  if (!Array.isArray(rows) || rows.length !== count) throw new Error('bench_row_count_mismatch');
  const byId = new Map<string, { vector: unknown; publish_id: unknown }>();
  for (const raw of rows) {
    if (!raw || typeof raw !== 'object' || typeof raw.clause_id !== 'string' || byId.has(raw.clause_id)) {
      throw new Error('bench_row_identity_mismatch');
    }
    byId.set(raw.clause_id, { vector: raw.vector, publish_id: raw.publish_id });
  }
  for (let i = start; i < start + count; i += 1) {
    const remote = byId.get(data.rowId(i));
    const expected = data.rowVector(i);
    if (!remote || remote.publish_id !== data.fingerprint || !Array.isArray(remote.vector) ||
      remote.vector.length !== expected.length) throw new Error('bench_row_fingerprint_mismatch');
    for (let dimension = 0; dimension < expected.length; dimension += 1) {
      const actual = remote.vector[dimension];
      if (typeof actual !== 'number' || !Object.is(Math.fround(actual), expected[dimension])) {
        throw new Error('bench_row_fingerprint_mismatch');
      }
    }
  }
}

export async function buildBenchCollection(
  instance: BenchInstance, group: string, data: BenchCorpus, requested: BenchIndex,
  prepareTimeoutMs = 1_200_000, signal?: AbortSignal
): Promise<{ target: MilvusBenchTarget; actual: BenchActual; phases: Record<string, number> }> {
  if (requested.kind === 'memory') throw new Error('bench_invalid_build_index');
  const started = performance.now();
  const deadline = started + prepareTimeoutMs;
  const physicalName = await instance.registerCollection(group);
  const target = instance.readonlyTarget(group);
  const collectionDescription = instance.collectionDescription(group);
  assertScope(target);
  if (physicalName !== target.physicalName || !target.physicalName.startsWith(`${target.database}_`)) {
    throw new Error('bench_build_scope_mismatch');
  }
  const index = indexConfig(requested);
  const phases: Record<string, number> = {};
  const observed = await instance.withAdmin(async (client: MilvusClient) => {
    const { ConsistencyLevelEnum, DataType } = await import('@zilliz/milvus2-sdk-node');
    const request = { collection_name: physicalName, db_name: target.database };
    let phase = performance.now();
    signal?.throwIfAborted();
    const created = await client.createCollection({
      ...request,
      description: collectionDescription,
      shards_num: 1,
      timeout: remaining(deadline, 30_000),
      fields: [
        { name: 'clause_id', data_type: DataType.VarChar, is_primary_key: true, max_length: 128 },
        { name: 'publish_id', data_type: DataType.VarChar, max_length: 128 },
        { name: 'vector', data_type: DataType.FloatVector, dim: data.dimension }
      ]
    });
    ensureOk(created, 'bench_create_collection_failed');
    phases.createCollectionMs = performance.now() - phase;
    phase = performance.now();
    const insertBatch = 512;
    for (let start = 0; start < data.size; start += insertBatch) {
      signal?.throwIfAborted();
      const count = Math.min(insertBatch, data.size - start);
      const rows = Array.from({ length: count }, (_, offset) => {
        const position = start + offset;
        return { clause_id: data.rowId(position), publish_id: data.fingerprint, vector: Array.from(data.rowVector(position)) };
      });
      const result = await client.insert({ ...request, data: rows, timeout: remaining(deadline, 60_000) });
      ensureOk(result, 'bench_insert_failed');
      if (Number(result.insert_cnt) !== count) throw new Error('bench_insert_count_mismatch');
    }
    phases.insertMs = performance.now() - phase;
    phase = performance.now();
    ensureOk(await client.flushSync({
      collection_names: [physicalName],
      db_name: target.database,
      timeout: remaining(deadline, 120_000)
    }), 'bench_flush_failed');
    phases.flushMs = performance.now() - phase;
    phase = performance.now();
    const createdIndex = await client.createIndex({
      ...request,
      field_name: 'vector',
      index_name: 'vector_idx',
      index_type: index.type,
      metric_type: index.metricType,
      timeout: remaining(deadline, 60_000),
      params: requested.kind === 'hnsw' ? { M: requested.m, efConstruction: requested.efConstruction } : {}
    });
    ensureOk(createdIndex, 'bench_index_create_failed');
    const indexState = await waitForIndex(client, physicalName, index, data.size, deadline, signal);
    phases.indexMs = performance.now() - phase;
    phase = performance.now();
    ensureOk(await client.loadCollectionSync({ ...request, timeout: remaining(deadline, 180_000) }), 'bench_load_failed');
    const load = await client.getLoadState({ ...request, timeout: remaining(deadline, 30_000) });
    ensureOk(load, 'bench_load_state_failed');
    if (!['LoadStateLoaded', 'Loaded', '3'].includes(String(load.state))) throw new Error('bench_load_state_mismatch');
    phases.loadMs = performance.now() - phase;
    phase = performance.now();
    const described = await client.describeCollection({ ...request, timeout: remaining(deadline, 30_000) });
    ensureOk(described, 'bench_schema_describe_failed');
    assertCollectionDescription(described, collectionDescription);
    verifySchema(described, data.dimension);
    const statistics = await client.getCollectionStatistics({ ...request, timeout: remaining(deadline, 30_000) });
    ensureOk(statistics, 'bench_collection_statistics_failed');
    if (Number(statistics.data.row_count) !== data.size) throw new Error('bench_collection_count_mismatch');
    const readBatch = 512;
    for (let start = 0; start < data.size; start += readBatch) {
      signal?.throwIfAborted();
      const count = Math.min(readBatch, data.size - start);
      const ids = Array.from({ length: count }, (_, offset) => data.rowId(start + offset));
      const response = await client.query({
        ...request,
        filter: `clause_id in ${JSON.stringify(ids)}`,
        limit: count,
        output_fields: ['clause_id', 'publish_id', 'vector'],
        consistency_level: ConsistencyLevelEnum.Strong,
        timeout: remaining(deadline, 60_000)
      });
      ensureOk(response, 'bench_row_readback_failed');
      assertBenchRows(data, start, response.data, count);
    }
    phases.verifyMs = performance.now() - phase;
    return indexState;
  });
  phases.totalMs = performance.now() - started;
  const actual = { ...physicalEvidence(data, requested, physicalName), ...observed };
  return { target: { ...target, verified: actual, collectionDescription }, phases, actual };
}

/** 在正式适配器与 SDK 的接缝核对每次请求确实消费计划中的索引参数。 */
export function verifyBenchSearch(
  request: Record<string, unknown>, target: ReadonlyTarget,
  index: DatabaseIndex, dimension: number, topK: number, timeoutMs: number, expectedVector?: readonly number[]
): void {
  const params = request.params;
  const vector = request.data;
  const vectorMatches = Array.isArray(vector) && vector.length === dimension &&
    (expectedVector === undefined || expectedVector.every((value, position) => Object.is(vector[position], value)));
  const efMatches = params !== null && typeof params === 'object' &&
    (index.kind === 'hnsw' ? Object.keys(params).length === 1 && 'ef' in params && params.ef === index.ef :
      Object.keys(params).length === 0);
  if (request.collection_name !== target.physicalName || request.db_name !== target.database ||
    request.metric_type !== 'COSINE' || request.anns_field !== 'vector' || request.limit !== topK ||
    request.timeout !== timeoutMs || !vectorMatches || !efMatches) {
    throw new VectorStoreError(VECTOR_STORE_ERROR_CODES.bindingMismatch, '基准 SDK 搜索实际参数与实验计划不符。');
  }
}

function memoryStore(data: BenchCorpus) {
  const entries = Array.from({ length: data.size }, (_, row) => ({ id: data.rowId(row) }));
  const vectors = Array.from({ length: data.size }, (_, row) => Array.from(data.rowVector(row)));
  // 通用 VectorStore 只消费稳定 ID 与向量，实验不构造政策正文或业务条款属性。
  const index = { index: { entries, vectors } } as unknown as ReadyPolicyVectorIndex;
  return createMemoryVectorStore(index);
}

function assertBuiltIdentity(data: BenchCorpus, index: DatabaseIndex, target: MilvusBenchTarget): void {
  if (!target.verified?.index) throw new Error('bench_build_fingerprint_mismatch');
  const verifiedIndex = target.verified.index;
  const sameBuild = verifiedIndex.kind === index.kind &&
    (index.kind !== 'hnsw' || (verifiedIndex.kind === 'hnsw' &&
      index.m === verifiedIndex.m && index.efConstruction === verifiedIndex.efConstruction));
  if (!sameBuild || target.verified.backend !== 'milvus' || target.verified.metric !== 'COSINE' ||
    target.verified.physicalName !== target.physicalName || target.verified.fingerprint !== data.fingerprint ||
    target.verified.count !== data.size || target.verified.dimension !== data.dimension) {
    throw new Error('bench_build_fingerprint_mismatch');
  }
}

export async function openBenchBackend(
  data: BenchCorpus, index: BenchIndex, target?: MilvusBenchTarget, timeoutMs = 2_000
): Promise<BenchBackend> {
  if (index.kind === 'memory') {
    if (target) throw new Error('bench_memory_scope_mismatch');
    const store = memoryStore(data);
    const binding = await store.resolveBinding();
    const actual = physicalEvidence(data, index, binding.physicalName);
    return {
      actual,
      async search(vector, topK, appliedTimeout) {
        if (appliedTimeout !== timeoutMs || topK !== 5 || vector.length !== data.dimension) {
          throw new Error('bench_query_input_mismatch');
        }
        const { hits } = await store.search(binding, { vector: Array.from(vector), topK });
        return { actual, hits };
      },
      close: () => store.close()
    };
  }
  if (!target) throw new Error('bench_query_scope_mismatch');
  const scoped = target;
  const queryIndex = index;
  const queryContext = new AsyncLocalStorage<readonly number[]>();
  assertScope(scoped);
  assertBuiltIdentity(data, queryIndex, scoped);
  const actual = { ...scoped.verified, index: queryIndex };
  const sdk = await loadMilvusSdk();
  const readOptions = {
    address: scoped.address,
    database: scoped.database,
    username: scoped.username,
    password: scoped.password,
    timeout: timeoutMs,
    logLevel: 'silent',
    maxRetries: 0
  };
  const verificationClient = new sdk.MilvusClient(readOptions);
  try {
    await observeBenchConnection(verificationClient)();
    const request = { collection_name: scoped.physicalName, db_name: scoped.database, timeout: timeoutMs };
    const described = await verificationClient.describeCollection?.(request);
    ensureOk(described, 'bench_reader_schema_failed');
    assertCollectionDescription(described, scoped.collectionDescription);
    verifySchema(described, data.dimension);
    const describedIndex = await verificationClient.describeIndex?.({ ...request, field_name: 'vector' });
    ensureOk(describedIndex, 'bench_reader_index_failed');
    verifyIndexResponse(describedIndex, indexConfig(queryIndex));
    const observed = indexEvidence(describedIndex);
    if (!finishedIndex(observed, data.size)) throw new Error('bench_reader_index_coverage_mismatch');
    Object.assign(actual, observed);
    const loaded = await verificationClient.getLoadState?.(request);
    ensureOk(loaded, 'bench_reader_load_state_failed');
    const state = loaded && typeof loaded === 'object' && 'state' in loaded ? String(loaded.state) : '';
    if (!['LoadStateLoaded', 'Loaded', '3'].includes(state)) throw new Error('bench_reader_load_state_mismatch');
  } finally {
    await verificationClient.closeConnection();
  }
  const store = createMilvusVectorStore({
    config: { ...scoped, alias: scoped.physicalName, collectionPrefix: scoped.database, timeoutMs, index: indexConfig(queryIndex) },
    loadSdk: async () => {
      class ObservedClient extends sdk.MilvusClient {
        private readonly waitForConnection: () => Promise<void> | undefined;

        constructor(config: Record<string, unknown>) {
          super({ ...config, maxRetries: 0 });
          this.waitForConnection = observeBenchConnection(this);
        }
        override search(request: Record<string, unknown>): Promise<unknown> {
          const expectedVector = queryContext.getStore();
          if (!expectedVector) throw new VectorStoreError(VECTOR_STORE_ERROR_CODES.bindingMismatch, '基准 SDK 搜索缺少输入绑定。');
          verifyBenchSearch(request, scoped, queryIndex, data.dimension, 5, timeoutMs, expectedVector);
          const pending = this.waitForConnection();
          if (pending) return pending.then(() => super.search(request));
          return super.search(request);
        }
      }
      return { MilvusClient: ObservedClient };
    }
  });
  return {
    actual,
    async search(vector, topK, appliedTimeout) {
      if (appliedTimeout !== timeoutMs || topK !== 5 || vector.length !== data.dimension) {
        throw new Error('bench_query_input_mismatch');
      }
      const values = Array.from(vector);
      const { hits } = await queryContext.run(values, () => store.search(
        { physicalName: target.physicalName }, { vector: values, topK }
      ));
      return { actual, hits };
    },
    close: () => store.close()
  };
}
