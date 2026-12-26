import { performance } from 'node:perf_hooks';
import { stat } from 'node:fs/promises';
import type { BenchActual, BenchIndex, MilvusBenchTarget } from './vector-backend.js';
import type { VectorRow } from './vector-data.js';
import { installBenchNetworkGuard } from './vector-offline.js';
import { failureCode, runQueryRound } from './vector-round.js';

export interface AppSample {
  sampledAt: string;
  bytes: number;
  method: 'node.process.memoryUsage.rss';
  processPeakBytes: number;
}

export type WorkerRequest =
  | { kind: 'prepare'; path: string; size: number; dimension: number; seed: number; fingerprint: string;
      index: BenchIndex; target?: MilvusBenchTarget; timeoutMs: number; sampleIntervalMs: number; endpointPort?: number }
  | { kind: 'queries'; queries: VectorRow[]; queryFingerprint: string; concurrency: number; topK: number; timeoutMs: number }
  | { kind: 'close' };

type QueryResult = Awaited<ReturnType<typeof runQueryRound>>;
interface PrepareResult {
  actual: BenchActual;
  phases: Record<string, number>;
  baseline: AppSample;
  afterPrepare: AppSample;
  corpusBytes: number;
}

export type WorkerReply =
  | { id: number; kind: 'prepared'; data: PrepareResult }
  | { id: number; kind: 'results'; data: QueryResult }
  | { id: number; kind: 'closed' }
  | { id: number; kind: 'error'; code: string }
  | { kind: 'sample'; sample: AppSample };

function sample(): AppSample {
  return {
    sampledAt: new Date().toISOString(),
    bytes: process.memoryUsage.rss(),
    method: 'node.process.memoryUsage.rss',
    processPeakBytes: process.resourceUsage().maxRSS * 1024
  };
}

function send(message: WorkerReply) {
  if (process.connected) process.send?.(message);
}

type WorkerEnvelope = { id: number; request: WorkerRequest } | { abort: true };

/* This entry is launched by fork with an IPC channel, never exposed as a CLI. */
if (process.send) {
  let backend: Awaited<ReturnType<typeof import('./vector-backend.js')['openBenchBackend']>> | undefined;
  let sampler: ReturnType<typeof setInterval> | undefined;
  const abort = new AbortController();
  const onDisconnect = () => {
    abort.abort();
    clearInterval(sampler);
    if (backend) backend.close().catch(() => { process.exitCode = 1; });
  };
  process.once('disconnect', onDisconnect);
  process.on('message', async (message: WorkerEnvelope) => {
    if ('abort' in message) {
      abort.abort();
      return;
    }
    const { id, request } = message;
    try {
      switch (request.kind) {
        case 'prepare': {
          if (backend || sampler) throw new Error('bench_worker_already_prepared');
          installBenchNetworkGuard(request.endpointPort ?? 0);
          const baseline = sample();
          sampler = setInterval(() => send({ kind: 'sample', sample: sample() }), request.sampleIntervalMs).unref();
          const { readVectorData } = await import('./vector-data.js');
          const { openBenchBackend } = await import('./vector-backend.js');
          const start = performance.now();
          const data = await readVectorData(request.path, request);
          const readMs = performance.now() - start;
          const loadStart = performance.now();
          backend = await openBenchBackend(data, request.index, request.target, request.timeoutMs);
          send({
            id,
            kind: 'prepared',
            data: {
              actual: backend.actual,
              phases: {
                corpusVerifyMs: readMs,
                [request.index.kind === 'memory' ? 'memoryLoadMs' : 'queryConnectionMs']: performance.now() - loadStart
              },
              baseline,
              afterPrepare: sample(),
              corpusBytes: (await stat(request.path)).size
            }
          });
          break;
        }
        case 'queries': {
          if (!backend) throw new Error('bench_worker_unprepared');
          const { fingerprintQueries } = await import('./vector-data.js');
          if (fingerprintQueries(request.queries) !== request.queryFingerprint) {
            throw new Error('bench_query_fingerprint_mismatch');
          }
          send({ kind: 'sample', sample: sample() });
          const result = await runQueryRound(
            backend, backend.actual, request.queries, request.concurrency, request.topK, request.timeoutMs, abort.signal
          );
          send({ kind: 'sample', sample: sample() });
          send({ id, kind: 'results', data: result });
          break;
        }
        case 'close':
          clearInterval(sampler);
          if (backend) await backend.close();
          backend = undefined;
          send({ kind: 'sample', sample: sample() });
          if (process.connected) process.send?.({ id, kind: 'closed' }, () => process.disconnect());
          break;
      }
    } catch (error) {
      send({ id, kind: 'error', code: failureCode(error, 'bench_worker_failed') });
    }
  });
}
