import { fork } from 'node:child_process';
import { benchChildEnvironment } from './vector-offline.js';
import type { AppSample, WorkerReply, WorkerRequest } from './vector-worker.js';

type Response<K extends WorkerReply['kind']> = Extract<WorkerReply, { kind: K }>;
type RequestReply = Exclude<WorkerReply, { kind: 'sample' }>;

type WorkerStop = 'closed' | 'supervisor_timeout';

export function benchWorkerTermination(
  exitCode: number | null, signal: NodeJS.Signals | null, diagnostic: string, requested: WorkerStop | undefined
) {
  let reason: string;
  if (requested === 'supervisor_timeout') reason = requested;
  else if (requested === 'closed' && exitCode === 0) reason = 'closed';
  else if (/heap out of memory|ERR_WORKER_OUT_OF_MEMORY|Ineffective mark-compacts/i.test(diagnostic)) reason = 'heap_exhausted';
  else if (/bench_external_network_denied/i.test(diagnostic)) reason = 'network_guard_rejected';
  else if (/ERR_IPC_CHANNEL_CLOSED|EPIPE/i.test(diagnostic)) reason = 'ipc_closed';
  else if (/UnhandledPromiseRejection|triggerUncaughtException/i.test(diagnostic)) reason = 'uncaught_exception';
  else if (/DEADLINE_EXCEEDED|ECONNRESET|ECONNREFUSED|UNAVAILABLE/i.test(diagnostic)) reason = 'transport_failure';
  else if (signal) reason = 'signalled';
  else reason = exitCode === 0 ? 'unexpected_clean_exit' : 'nonzero_exit';
  return { exitCode, signal, reason };
}

export type BenchWorkerExit = ReturnType<typeof benchWorkerTermination> & { at: string };

/** 每个测量组合拥有独立 Node 堆。管理身份从未发送给该进程。 */
export function startBenchWorker(heapLimitMiB: number, signal: AbortSignal) {
  const child = fork(new URL('./vector-worker.ts', import.meta.url), [], {
    execArgv: ['--import', 'tsx', `--max-old-space-size=${heapLimitMiB}`],
    env: benchChildEnvironment(),
    serialization: 'advanced',
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    windowsHide: true
  });
  const samples: AppSample[] = [];
  let sequence = 0;
  let unavailable = false;
  let requested: WorkerStop | undefined;
  let diagnostic = '';
  let terminal: BenchWorkerExit | undefined;
  let pending: { id: number; resolve: (reply: RequestReply) => void; reject: (error: Error) => void } | undefined;
  child.stderr?.on('data', (chunk: Buffer) => {
    diagnostic = (diagnostic + chunk.toString('utf8')).slice(-8_192);
  });
  function stop() {
    if (child.connected) child.send({ abort: true }, () => undefined);
  }
  signal.addEventListener('abort', stop, { once: true });
  const exited = new Promise<void>((resolve) => {
    child.once('close', (exitCode, exitSignal) => {
      unavailable = true;
      terminal = { ...benchWorkerTermination(exitCode, exitSignal, diagnostic, requested), at: new Date().toISOString() };
      diagnostic = '';
      signal.removeEventListener('abort', stop);
      pending?.reject(new Error('bench_worker_exited'));
      resolve();
    });
  });
  child.on('error', () => {
    unavailable = true;
    pending?.reject(new Error('bench_worker_unavailable'));
  });
  child.on('message', (reply: WorkerReply) => {
    if (reply.kind === 'sample') {
      samples.push(reply.sample);
    } else if (pending?.id === reply.id) {
      if (reply.kind === 'error') pending.reject(new Error(reply.code));
      else pending.resolve(reply);
    }
  });

  async function request<K extends RequestReply['kind']>(payload: WorkerRequest, kind: K, budgetMs: number): Promise<Response<K>> {
    if (unavailable || pending || !child.connected) throw new Error('bench_worker_unavailable');
    let timer: ReturnType<typeof setTimeout> | undefined;
    const id = ++sequence;
    try {
      const result = await new Promise<RequestReply>((resolve, reject) => {
        pending = { id, resolve, reject };
        timer = setTimeout(() => {
          requested = 'supervisor_timeout';
          child.kill();
          reject(new Error('bench_worker_timeout'));
        }, budgetMs);
        child.send({ id, request: payload }, (error) => {
          if (error) reject(new Error('bench_worker_ipc_failed'));
        });
        if (signal.aborted) stop();
      });
      if (result.kind !== kind) throw new Error('bench_worker_protocol_mismatch');
      return result as Response<K>;
    } finally {
      clearTimeout(timer);
      pending = undefined;
    }
  }

  return {
    samples,
    get exitEvidence() { return terminal; },
    prepare: (payload: Extract<WorkerRequest, { kind: 'prepare' }>, budgetMs: number) => request(payload, 'prepared', budgetMs),
    query: (payload: Extract<WorkerRequest, { kind: 'queries' }>) => {
      // 并发请求在同步 Memory 适配器中仍可逐个完成。进程预算按最慢串行上界计算，
      // 避免请求各自都在期限内却因工作进程过早退出丢失后续观测。
      const budget = payload.queries.length * payload.timeoutMs + 30_000;
      return request(payload, 'results', budget);
    },
    async close(): Promise<void> {
      try {
        if (child.connected && !pending) {
          requested ??= 'closed';
          await request({ kind: 'close' }, 'closed', 10_000);
        }
      } finally {
        const timer = setTimeout(() => child.kill(), 1_000);
        await exited;
        clearTimeout(timer);
      }
    }
  };
}
