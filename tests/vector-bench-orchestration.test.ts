import { describe, expect, it, vi } from 'vitest';
import { buildProtocol, parseBenchCommand, rotate } from '../scripts/bench/vector-plan';
import { benchWorkerTermination } from '../scripts/bench/vector-process';
import { runQueryRound, type QueryAdapter } from '../scripts/bench/vector-round';
import { POLICY_INDEX } from '../src/server/faq/corpus';
import { vectorRetrieve } from '../src/server/faq/vector';
import { createMemoryVectorStore } from '../src/server/faq/policy-vectors/store';

const query = (id: string) => ({ id, vector: Float32Array.of(1, 0) });
const actual = {
  backend: 'milvus',
  index: { kind: 'flat' },
  metric: 'COSINE',
  fingerprint: 'f',
  count: 1_000,
  dimension: 2,
  physicalName: 'test_only'
} as const;

describe('向量库基准冻结协议', () => {
  it('标准配置只做 1 万与 10 万的固定批次，百万档必须显式选择', () => {
    expect(parseBenchCommand([])).toEqual({ kind: 'run', profile: 'standard' });
    const plan = buildProtocol('standard');
    expect(plan.sizes).toEqual([10_000, 100_000]);
    expect(plan.tuning).toEqual({ size: 100_000, efValues: [32, 64, 128, 256], mValues: [16, 32], efConstruction: 200 });
    expect(plan.concurrency).toEqual([1, 8]);
    expect(plan.repeats).toBe(3);
    expect(plan.queryCounts).toMatchObject({ readiness: 1, first: 1, warmup: 100, tuning: 1_000, holdout: 1_000 });
    expect(plan.timeoutMs).toBe(2_000);
    expect(buildProtocol('million').sizes).toEqual([1_000_000]);
    expect(buildProtocol('smoke').queryCounts.holdout).toBe(64);
    expect(rotate(['memory', 'flat', 'hnsw'], 1)).toEqual(['flat', 'hnsw', 'memory']);
    expect(rotate(['memory', 'flat', 'hnsw'], 2)).toEqual(['hnsw', 'memory', 'flat']);
  });

  it('拒绝未知参数、重复选项、远程地址和清理时的额外配置', () => {
    expect(() => parseBenchCommand(['--dimension=8'])).toThrow('bench_invalid_argument');
    expect(() => parseBenchCommand(['--profile=smoke', '--profile=standard'])).toThrow('bench_invalid_argument');
    expect(() => parseBenchCommand(['--endpoint=192.0.2.99:19530'])).toThrow('bench_invalid_endpoint');
    expect(() => parseBenchCommand(['--cleanup=0123456789abcdef', '--profile=smoke'])).toThrow('bench_invalid_argument');
  });

  it('补跑只接收一个原始运行和新运行 ID，冻结标准协议', () => {
    expect(parseBenchCommand(['--recover-10k=0123456789abcdef', '--run-id=fedcba9876543210'])).toEqual({
      kind: 'run', profile: 'standard', runId: 'fedcba9876543210', recover10k: '0123456789abcdef'
    });
    expect(() => parseBenchCommand(['--recover-10k=0123456789abcdef', '--run-id=0123456789abcdef']))
      .toThrow('bench_recovery_requires_new_run');
    expect(() => parseBenchCommand(['--recover-10k=0123456789abcdef', '--profile=smoke']))
      .toThrow('bench_invalid_argument');
  });
});

describe('严格查询计量', () => {
  it('子进程退出只留下安全分类、真实退出码和信号', () => {
    expect(benchWorkerTermination(134, 'SIGABRT', 'JavaScript heap out of memory at fixture-secret', undefined))
      .toEqual({ exitCode: 134, signal: 'SIGABRT', reason: 'heap_exhausted' });
    expect(benchWorkerTermination(0, null, 'fixture-secret', 'closed'))
      .toEqual({ exitCode: 0, signal: null, reason: 'closed' });
  });

  it('三个负分结果保留在原始 topK，政策召回仍按原业务阈值过滤', async () => {
    const index = {
      version: POLICY_INDEX.version,
      model: 'offline-negative-test',
      dimensions: 2,
      entries: POLICY_INDEX.entries.slice(0, 3),
      vectors: [[-1, 0], [-1, 1], [-1, 2]]
    };
    const raw = createMemoryVectorStore({
      index,
      model: index.model,
      dimensions: index.dimensions,
      corpusVersion: index.version,
      corpusSignature: 'fixed-negative-rows'
    });
    try {
      const { hits } = await raw.search(await raw.resolveBinding(), { vector: [1, 0], topK: 5 });
      expect(hits.map(({ id }) => id)).toEqual([...index.entries].reverse().map(({ id }) => id));
      expect(hits.every(({ score }) => score < 0)).toBe(true);
      expect(await vectorRetrieve('固定负分测试', index, {
        model: index.model, dimensions: index.dimensions, embed: async () => [[1, 0]]
      }, 5)).toEqual([]);
    } finally {
      await raw.close();
    }
  });
  it('同时保持固定顺序、并发上限和 SDK 实际身份', async () => {
    const pending: Array<() => void> = [];
    const search = vi.fn(() => new Promise<Awaited<ReturnType<QueryAdapter['search']>>>((resolve) => {
      pending.push(() => resolve({ actual, hits: [{ id: 'r1', score: 1 }] }));
    }));
    const work = runQueryRound({ search }, actual, [query('q1'), query('q2'), query('q3')], 2, 5, 2_000);
    await vi.waitFor(() => expect(search).toHaveBeenCalledTimes(2));
    pending[1]?.();
    await vi.waitFor(() => expect(search).toHaveBeenCalledTimes(3));
    pending[2]?.();
    pending[0]?.();
    const result = await work;
    expect(result.observations.map(({ queryId, status }) => ({ queryId, status }))).toEqual([
      { queryId: 'q1', status: 'ok' }, { queryId: 'q2', status: 'ok' }, { queryId: 'q3', status: 'ok' }
    ]);
    expect(search).toHaveBeenCalledWith(Float32Array.of(1, 0), 5, 2_000);
    expect(result.wallMs).toBeGreaterThan(0);
  });

  it('保留空列表和超时，遇到身份偏差或回退停止该组合', async () => {
    const search = vi.fn<QueryAdapter['search']>()
      .mockResolvedValueOnce({ actual, hits: [] })
      .mockImplementationOnce(() => new Promise(() => undefined))
      .mockResolvedValueOnce({ actual: { ...actual, fingerprint: 'other' }, hits: [{ id: 'r1', score: 1 }] });
    const result = await runQueryRound({ search }, actual, ['a', 'b', 'c', 'd'].map(query), 1, 5, 50);
    expect(result.observations.map((item) => item.status)).toEqual(['empty', 'timeout', 'configuration_mismatch']);
    expect(result.observations[1]?.durationMs).toBe(50);
    expect(result.observations[2]?.actual?.fingerprint).toBe('other');
    expect(search).toHaveBeenCalledTimes(3);

    const fallback = { search: vi.fn().mockRejectedValue(Object.assign(new Error(), { code: 'fallback' })) };
    const fellBack = await runQueryRound(fallback, actual, [query('a'), query('b')], 1, 5, 50);
    expect(fellBack.observations.map((item) => item.status)).toEqual(['fallback']);
  });

  it('取消后保留已完成观测且不派发后续查询', async () => {
    const controller = new AbortController();
    const search = vi.fn(async () => {
      controller.abort();
      return { actual, hits: [{ id: 'r1', score: 1 }] };
    });
    const result = await runQueryRound({ search }, actual, [query('a'), query('b')], 1, 5, 10, controller.signal);
    expect(result.observations).toMatchObject([{ queryId: 'a', status: 'ok' }]);
    expect(search).toHaveBeenCalledTimes(1);
  });
});
