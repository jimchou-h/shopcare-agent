import { performance } from 'node:perf_hooks';
import { setImmediate } from 'node:timers/promises';
import type { BenchActual } from './vector-backend.js';

export interface QueryAdapter {
  search(vector: Float32Array, topK: number, timeoutMs: number): Promise<{
    actual: BenchActual;
    hits: readonly { id: string; score: number }[];
  }>;
}

export interface RoundObservation {
  queryId: string;
  status: 'ok' | 'timeout' | 'error' | 'cancelled' | 'not_executed' | 'fallback' |
    'configuration_mismatch' | 'empty' | 'protocol_failure';
  hits: readonly { id: string; score: number }[];
  durationMs: number | null;
  failureCode?: string;
  actual?: BenchActual;
}

export function sameActual(expected: BenchActual, actual: BenchActual): boolean {
  const index = expected.index;
  const carriesSameParameters = index.kind !== 'hnsw' || (actual.index.kind === 'hnsw' &&
    actual.index.m === index.m && actual.index.efConstruction === index.efConstruction && actual.index.ef === index.ef);
  return expected.backend === actual.backend && index.kind === actual.index.kind && carriesSameParameters &&
    expected.metric === actual.metric && expected.fingerprint === actual.fingerprint && expected.count === actual.count &&
    expected.dimension === actual.dimension && expected.physicalName === actual.physicalName &&
    (expected.indexedRows === undefined || (expected.indexedRows === actual.indexedRows &&
      expected.totalRows === actual.totalRows && expected.indexState === actual.indexState));
}

export function failureCode(error: unknown, unknownCode: string): string {
  if (!(error instanceof Error)) return unknownCode;
  const code = 'code' in error && typeof error.code === 'string' ? error.code : error.message.split(':', 1)[0]!;
  if (/^(?:bench|milvus|vector|test)_[a-z0-9_]+$/.test(code)) return code;
  if (code === 'fallback' || code === 'timeout' || code === 'DEADLINE_EXCEEDED') return code;
  return unknownCode;
}

function statusForFailure(code: string): RoundObservation['status'] {
  if (code.includes('timeout') || code === 'DEADLINE_EXCEEDED') return 'timeout';
  if (code.includes('fallback')) return 'fallback';
  if (/mismatch|fingerprint|binding|unexpected_(?:index|target)|scope/.test(code)) return 'configuration_mismatch';
  if (/protocol|malformed|invalid_result/.test(code)) return 'protocol_failure';
  return 'error';
}

async function observe(
  adapter: QueryAdapter,
  expected: BenchActual,
  item: { id: string; vector: Float32Array },
  topK: number,
  timeoutMs: number
): Promise<RoundObservation> {
  const started = performance.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('bench_query_timeout')), timeoutMs);
    });
    const result = await Promise.race([adapter.search(item.vector, topK, timeoutMs), deadline]);
    const elapsed = performance.now() - started;
    if (elapsed >= timeoutMs) {
      return { queryId: item.id, status: 'timeout', hits: [], durationMs: timeoutMs, failureCode: 'bench_query_timeout' };
    }
    if (!sameActual(expected, result.actual)) {
      return {
        queryId: item.id,
        status: 'configuration_mismatch',
        hits: result.hits,
        durationMs: elapsed,
        actual: result.actual,
        failureCode: 'bench_query_identity_mismatch'
      };
    }
    return {
      queryId: item.id,
      status: result.hits.length === 0 ? 'empty' : 'ok',
      hits: result.hits,
      durationMs: elapsed,
      actual: result.actual
    };
  } catch (error) {
    const code = failureCode(error, 'bench_query_failed');
    const status = statusForFailure(code);
    return {
      queryId: item.id,
      status,
      hits: [],
      durationMs: status === 'timeout' ? timeoutMs : performance.now() - started,
      failureCode: code
    };
  } finally {
    clearTimeout(timer);
  }
}

/** 计时从第一次派发到最后一个已派发请求结算，提前停止的查询由计划补足分母。 */
export async function runQueryRound(
  adapter: QueryAdapter,
  expected: BenchActual,
  queries: readonly { id: string; vector: Float32Array }[],
  concurrency: number,
  topK: number,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<{ observations: RoundObservation[]; wallMs: number }> {
  let next = 0;
  let stop = false;
  let begin: number | undefined;
  let end = 0;
  const observations: RoundObservation[] = [];
  async function consume() {
    while (next < queries.length && !stop && !signal?.aborted) {
      // Memory 的精确查找同步执行。每次派发前让采样和取消消息有机会运行。
      await setImmediate();
      if (next >= queries.length || stop || signal?.aborted) break;
      const index = next++;
      begin ??= performance.now();
      const result = await observe(adapter, expected, queries[index]!, topK, timeoutMs);
      end = performance.now();
      observations[index] = result;
      if (result.status === 'configuration_mismatch' || result.status === 'fallback' || result.status === 'error') stop = true;
    }
  }
  await Promise.all(Array.from({ length: concurrency }, consume));
  return { observations, wallMs: begin === undefined ? 0 : end - begin };
}
