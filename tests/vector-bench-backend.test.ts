import { describe, expect, it } from 'vitest';
import {
  assertBenchRows, observeBenchConnection, openBenchBackend, verifyBenchSearch, type BenchIndex, type MilvusBenchTarget
} from '../scripts/bench/vector-backend';
import { createVectorData } from '../scripts/bench/vector-data';

const corpus = createVectorData({ size: 16, dimension: 8, seed: 42 });
const index = { kind: 'hnsw', m: 16, efConstruction: 200, ef: 32 } as const;
const database = 'bench_0123456789abcdef';
const target: MilvusBenchTarget = {
  address: '127.0.0.1:19530',
  database,
  username: 'bench_reader',
  password: 'fixture-only',
  physicalName: `${database}_n16_tuning_hnsw_m16`,
  collectionDescription: 'fixture-only-owner-marker',
  verified: {
    backend: 'milvus',
    metric: 'COSINE',
    index,
    count: corpus.size,
    dimension: corpus.dimension,
    fingerprint: corpus.fingerprint,
    physicalName: `${database}_n16_tuning_hnsw_m16`
  }
};

describe('基准后端只接受已验证的同一数据和搜索参数', () => {
  it('消化 SDK 后台握手拒绝，并在严格请求内返回同一个失败', async () => {
    const error = Object.assign(new Error('fixture'), { code: 'DEADLINE_EXCEEDED' });
    const wait = observeBenchConnection({ connectPromise: Promise.reject(error) });
    await Promise.resolve();
    await expect(wait()).rejects.toBe(error);
    const ready = observeBenchConnection({ connectPromise: Promise.resolve() });
    await ready();
    expect(ready()).toBeUndefined();
  });

  it('逐行对照 ID、指纹和全部 Float32 分量，输入顺序由本地计划决定', () => {
    const rows = [1, 0].map((position) => ({
      clause_id: corpus.rowId(position), publish_id: corpus.fingerprint, vector: Array.from(corpus.rowVector(position))
    }));
    expect(() => assertBenchRows(corpus, 0, rows, 2)).not.toThrow();
    expect(() => assertBenchRows(corpus, 0, [rows[0], rows[0]], 2)).toThrow('bench_row_identity_mismatch');
    expect(() => assertBenchRows(corpus, 0, [rows[0]], 2)).toThrow('bench_row_count_mismatch');
    rows[0]!.vector[0] = 0.123;
    expect(() => assertBenchRows(corpus, 0, rows, 2)).toThrow('bench_row_fingerprint_mismatch');
  });

  it('SDK 实际请求走同库物理名和 COSINE，严格核对 ef 与 topK', () => {
    const request = {
      collection_name: target.physicalName,
      db_name: target.database,
      metric_type: 'COSINE',
      anns_field: 'vector',
      limit: 5,
      timeout: 2_000,
      data: Array.from(corpus.rowVector(0)),
      params: { ef: 32 }
    };
    expect(() => verifyBenchSearch(request, target, index, corpus.dimension, 5, 2_000)).not.toThrow();
    for (const change of [{ db_name: 'default' }, { collection_name: 'other' }, { metric_type: 'L2' },
      { limit: 6 }, { timeout: 3000 }, { data: [] }, { params: { ef: 64 } }]) {
      expect(() => verifyBenchSearch({ ...request, ...change }, target, index, corpus.dimension, 5, 2_000)).toThrow(/不符/);
    }
    expect(() => verifyBenchSearch({ ...request, data: Array.from(corpus.rowVector(1)) }, target, index,
      corpus.dimension, 5, 2_000, request.data)).toThrow(/不符/);
  });

  it('拒绝错数据、错构建参数和错命名空间，均发生在 SDK 首次连接前', async () => {
    const wrongIndex: BenchIndex = { ...index, m: 32 };
    await expect(openBenchBackend({ ...corpus, fingerprint: '0'.repeat(64) }, index, target))
      .rejects.toThrow('bench_build_fingerprint_mismatch');
    await expect(openBenchBackend(corpus, wrongIndex, target)).rejects.toThrow('bench_build_fingerprint_mismatch');
    await expect(openBenchBackend(corpus, index, { ...target, database: 'default' })).rejects.toThrow('bench_query_scope_mismatch');
  });
});
