import { mkdtemp, readFile, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createVectorData,
  fingerprintQueries,
  readVectorData,
  vectorBytes,
  writeVectorData
} from '../scripts/bench/vector-data.js';
import {
  createExactReference,
  exactTopK,
  scoreObservation,
  summarizeRound,
  type BenchObservation
} from '../scripts/bench/vector-score.js';
import { FAQ_CORPUS } from '../src/server/faq/corpus.js';
import { createMemoryVectorStore } from '../src/server/faq/policy-vectors/store.js';
import { vectorRetrieve, type VectorIndex } from '../src/server/faq/vector.js';

const independentOptions = { size: 1000, dimension: 1024, seed: 42 };
const handRows = Array.from([0.25, 0.5, 0.75, 1, 2, -2], (slope, position) => ({
  id: String.fromCharCode(65 + position),
  vector: Float32Array.of(1, slope)
}));
const handQuery = Float32Array.of(1, 0);
const known = new Set(handRows.map((row) => row.id));
const isKnownId = (id: string) => known.has(id);

function observation(queryId: string, ids: string, durationMs = 2): BenchObservation {
  return { queryId, status: 'ok', hits: [...ids].map((id) => ({ id, score: 0.5 })), durationMs };
}

describe('向量基准数据的固定输入与精确真值', () => {
  it('两次生成的 1000 条 Float32、分组和精确真值相同，任一字节被更改可检测', async () => {
    const first = createVectorData(independentOptions);
    const second = createVectorData(independentOptions);
    expect(first.fingerprint).toBe('47661fd05fd2bdf74bfd329563d6bccacc03dc4cd3ef74aec4ebbf9e11734e96');
    expect(first.fingerprint).toBe(second.fingerprint);
    expect(vectorBytes(first.values).equals(vectorBytes(second.values))).toBe(true);
    expect([...first.rows()].map((row) => row.id)).toEqual([...second.rows()].map((row) => row.id));
    expect(createVectorData({ ...independentOptions, seed: 43 }).fingerprint).not.toBe(first.fingerprint);

    const groups = ['readiness', 'first', 'warmup', 'tuning', 'holdout'] as const;
    const firstQueries = groups.flatMap((group) => first.queries(group, 16));
    const secondQueries = groups.flatMap((group) => second.queries(group, 16));
    expect(new Set(firstQueries.map((query) => query.id)).size).toBe(firstQueries.length);
    const queryBytes = firstQueries.map((query) => vectorBytes(query.vector).toString('base64'));
    expect(new Set(queryBytes).size).toBe(firstQueries.length);
    const rowBytes = new Set([...first.rows()].map((row) => vectorBytes(row.vector).toString('base64')));
    expect(rowBytes.size).toBe(independentOptions.size);
    expect(queryBytes.some((bytes) => rowBytes.has(bytes))).toBe(false);
    expect(fingerprintQueries(firstQueries)).toBe('be66c064667e53e4485205621a3fe07de713d60eec2bcb7f62009f1eecc3cfd6');
    expect(fingerprintQueries(firstQueries)).toBe(fingerprintQueries(secondQueries));
    expect(fingerprintQueries([...firstQueries].reverse())).not.toBe(fingerprintQueries(firstQueries));
    const truth = createExactReference(first, firstQueries);
    const again = createExactReference(second, secondQueries);
    expect(truth).toEqual(again);
    expect(truth.get(firstQueries[0]!.id)?.boundaryIds).toEqual([first.rowId(4), first.rowId(5)]);
    const actual = firstQueries.map((query) => {
      const ids = truth.get(query.id)!.ranked.map(({ id }) => id);
      return { queryId: query.id, status: 'ok' as const, hits: ids.map((id) => ({ id, score: 0.5 })), durationMs: 1 };
    });
    const planQueryIds = firstQueries.map((query) => query.id);
    const round = { planQueryIds, observations: actual, wallMs: 100, timeoutMs: 2000 };
    expect(summarizeRound({ ...round, reference: truth, isKnownId: first.hasRowId })).toEqual(
      summarizeRound({ ...round, reference: again, isKnownId: second.hasRowId })
    );

    const directory = await mkdtemp(join(tmpdir(), 'shopcare-vector-data-'));
    const path = join(directory, 'corpus.f32');
    try {
      await writeVectorData(path, first);
      const reopened = await readVectorData(path, { ...independentOptions, fingerprint: first.fingerprint });
      expect(vectorBytes(reopened.values).equals(vectorBytes(first.values))).toBe(true);
      const changed = await readFile(path);
      changed[8] = changed[8]! ^ 1;
      await writeFile(path, changed);
      await expect(readVectorData(path, first)).rejects.toThrow(/fingerprint/u);
    } finally {
      await unlink(path);
      await rmdir(directory);
    }
  });

  it('第五名精确/近并列不超计，合法短表按实际命中结算', () => {
    const fourthEdge = { id: 'G', vector: Float32Array.of(1, 2.000001) };
    const beyondEdge = { id: 'H', vector: Float32Array.of(1, 2.00001) };
    const truth = exactTopK([...handRows, fourthEdge, beyondEdge], handQuery);
    const knownId = (id: string) => isKnownId(id) || id === 'G' || id === 'H';
    expect(truth.ranked.map(({ id }) => id)).toEqual(['A', 'B', 'C', 'D', 'E']);
    expect(truth.requiredIds).toEqual(['A', 'B', 'C', 'D']);
    expect(truth.boundaryIds).toEqual(['E', 'F', 'G']);
    expect(scoreObservation(truth, observation('q', 'ABCDF'), knownId)).toMatchObject({ status: 'ok', numerator: 5, denominator: 5 });
    expect(scoreObservation(truth, observation('q', 'ABCEF'), knownId)).toMatchObject({ status: 'ok', numerator: 4, denominator: 5 });
    expect(scoreObservation(truth, observation('q', 'ABCDG'), knownId)).toMatchObject({ status: 'ok', numerator: 5 });
    expect(scoreObservation(truth, observation('q', 'ABCDH'), knownId)).toMatchObject({ status: 'ok', numerator: 4 });
    expect(scoreObservation(truth, observation('q', 'ABC'), knownId)).toMatchObject({ status: 'incomplete', numerator: 3, denominator: 5 });
  });

  it('畸形、超预算、重复、未知和空列表各自保留失败状态', () => {
    const truth = exactTopK(handRows, handQuery);
    for (const ids of ['ABCDEA', 'ABBDF', 'ABCDX']) {
      expect(scoreObservation(truth, observation('q', ids), isKnownId)).toMatchObject({ status: 'protocol_failure', numerator: 0, denominator: 5 });
    }
    const bad = { ...observation('q', ''), hits: [{ id: 'A', score: NaN }] };
    expect(scoreObservation(truth, bad, isKnownId)).toMatchObject({ status: 'protocol_failure', numerator: 0 });
    expect(scoreObservation(truth, observation('q', ''), isKnownId)).toMatchObject({ status: 'empty', numerator: 0 });
    expect(() => exactTopK([{ id: 'Z', vector: Float32Array.of(0, 0) }], handQuery)).toThrow(/norm/u);
    expect(() => exactTopK([{ id: 'Z', vector: Float32Array.of(NaN, 0) }], handQuery)).toThrow(/norm/u);
  });

  it('遗漏、超时、提前报错、取消和回退留在计划分母及规定耗时窗口', () => {
    const planned = ['ok', 'timeout', 'error', 'fallback', 'cancelled', 'missing'];
    const truth = exactTopK(handRows, handQuery);
    const base = { planQueryIds: planned, reference: new Map(planned.map((id) => [id, truth])), wallMs: 2005, timeoutMs: 2000, isKnownId };
    const observations = [
      observation('ok', 'ABCDF'),
      { ...observation('timeout', '', 2005), status: 'timeout' as const },
      { ...observation('error', '', 3), status: 'error' as const },
      { ...observation('fallback', 'ABCDF', 4), status: 'fallback' as const },
      { ...observation('cancelled', '', 5), status: 'cancelled' as const }
    ];
    expect(summarizeRound({ ...base, observations })).toMatchObject({
      planned: 6,
      executed: 4,
      succeeded: 1,
      failed: 5,
      missingTiming: 2,
      complete: false,
      numerator: 5,
      denominator: 30,
      recall: 1 / 6,
      statusCounts: { ok: 1, timeout: 1, error: 1, fallback: 1, cancelled: 1, not_executed: 1 },
      latencyMs: { p50: 3, p95: 2000, p99: 2000 },
      successfulLatencyMs: { p50: 2, p95: 2, p99: 2 },
      qps: 1000 / 2005,
      attemptedQps: 4000 / 2005
    });
    const duplicates = summarizeRound({ ...base, observations: [...observations, observation('ok', 'ABCDE')] });
    expect(duplicates).toMatchObject({ numerator: 0, denominator: 30, statusCounts: { protocol_failure: 1 }, complete: false });
  });

  it('三条全负向量的原始 topK=5 与精确顺序一致，政策过滤后为空', async () => {
    const entries = FAQ_CORPUS.slice(0, 3);
    const vectors = [[-1, 0], [-1, 1], [-1, 2]];
    const index: VectorIndex = { entries, vectors, dimensions: 2, version: 'fixture', model: 'fixture' };
    const store = createMemoryVectorStore({ index, dimensions: 2, corpusVersion: 'fixture', corpusSignature: '', model: 'fixture' });
    try {
      const result = await store.search(await store.resolveBinding(), { vector: [1, 0], topK: 5 });
      const rows = entries.map((entry, position) => ({ id: entry.id, vector: Float32Array.from(vectors[position]!) }));
      const truth = exactTopK(rows, handQuery);
      expect(result.hits.map((hit) => hit.id)).toEqual([entries[2]!.id, entries[1]!.id, entries[0]!.id]);
      expect(result.hits.map((hit) => hit.id)).toEqual(truth.ranked.map((hit) => hit.id));
      expect(result.hits.every((hit) => hit.score < 0)).toBe(true);
      expect(await vectorRetrieve('合成测试', index, { model: 'fixture', dimensions: 2, embed: async () => [[1, 0]] }, 5)).toEqual([]);
    } finally {
      await store.close();
    }
  });
});
