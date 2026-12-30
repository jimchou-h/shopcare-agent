import CircuitBreaker from 'opossum';
import { AsyncLocalStorage } from 'node:async_hooks';

const FAILURE_WINDOW_MS = 30_000;
const FAILURE_THRESHOLD = 3;
const COOLDOWN_MS = 30_000;

export type ServiceCircuitOperation =
  | 'document_embed' | 'query_embed' | 'rerank' | 'milvus_search'
  | 'intent_classify' | 'generation'
  | 'order_status' | 'order_item_after_sales' | 'order_item_eligibility';

export type ServiceCircuitSettlement = 'success' | 'failure' | 'neutral' | 'auth_rejected';
type CircuitState = 'closed' | 'open' | 'half_open';

export interface ServiceCircuitEvent {
  operation: ServiceCircuitOperation;
  state: CircuitState;
  settlement: ServiceCircuitSettlement | 'short_circuit';
  outboundCount: number;
  transition?: 'opened' | 'reopened' | 'closed';
}

export class ServiceCircuitOpenError extends Error {
  constructor() {
    super('service_circuit_open');
    this.name = 'ServiceCircuitOpenError';
  }
}

export interface ServiceCircuitAttempt {
  /** 报告本次终态与实际出站数。结算在任务退出时应用，重复报告忽略。 */
  settle(settlement: ServiceCircuitSettlement, outboundCount: number): void;
}

export interface ServiceCircuits {
  /** 同步领取许可，再执行原调用。短路时任务不执行，抛 ServiceCircuitOpenError。 */
  execute<T>(operation: ServiceCircuitOperation, run: (attempt: ServiceCircuitAttempt) => Promise<T>): Promise<T>;
  /** 检测已知不能执行的后续操作，不占用探测许可。实际出站前仍须 execute。 */
  rejectIfBlocked(operation: ServiceCircuitOperation): void;
  close(): void;
}

interface ServiceCircuitsOptions {
  now?: () => number;
  onEvent?: (event: ServiceCircuitEvent) => void;
}

interface LogicalProbe {
  resolve: () => void;
  reject: (error: Error) => void;
  complete: Promise<void>;
  inFlight: boolean;
}

function createSlot(
  operation: ServiceCircuitOperation,
  now: () => number,
  observe: NonNullable<ServiceCircuitsOptions['onEvent']>,
  inAssemblyScope: <T>(run: () => T) => T
) {
  const breaker = new CircuitBreaker<[Promise<void>], void>((decision) => decision, {
    timeout: false,
    resetTimeout: COOLDOWN_MS,
    cache: false,
    enableSnapshots: false,
    rollingCountBuckets: 1,
    rollingPercentilesEnabled: false
  });
  let generation = 0;
  let failures: number[] = [];
  let probe: LogicalProbe | undefined;

  breaker.on('open', () => {
    // 只有库切换到打开态才淘汰旧代；旧调用仍按原业务路径返回。
    generation += 1;
    failures = [];
  });

  const rejectIfBlocked = () => {
    if (!breaker.opened && !breaker.isShutdown && !(breaker.halfOpen && probe?.inFlight)) return;
    observe({
      operation,
      state: breaker.halfOpen ? 'half_open' : 'open',
      settlement: 'short_circuit',
      outboundCount: 0
    });
    throw new ServiceCircuitOpenError();
  };

  return {
    rejectIfBlocked,
    async execute<T>(run: (attempt: ServiceCircuitAttempt) => Promise<T>): Promise<T> {
      rejectIfBlocked();
      const admittedGeneration = generation;
      const state = breaker.halfOpen ? 'half_open' : 'closed';
      let lease: LogicalProbe | undefined;
      if (state === 'half_open') {
        if (!probe) {
          // 库只接收一次逻辑探测。中立结果结束实际调用但保留逻辑探测，下一笔自然流量可结算它。
          probe = inAssemblyScope(() => {
            let resolve!: () => void;
            let reject!: (error: Error) => void;
            const decision = new Promise<void>((fulfill, deny) => { resolve = fulfill; reject = deny; });
            const complete = breaker.fire(decision).then(() => undefined, () => undefined);
            return { resolve, reject, complete, inFlight: false };
          });
        }
        lease = probe;
        lease.inFlight = true;
      }

      let reported: Pick<ServiceCircuitEvent, 'settlement' | 'outboundCount'> | undefined;
      try {
        return await run({
          settle(settlement, outboundCount) {
            reported ??= { settlement, outboundCount };
          }
        });
      } finally {
        const event: ServiceCircuitEvent = {
          operation, state, ...(reported ?? { settlement: 'neutral', outboundCount: 0 })
        };
        if (lease && !breaker.isShutdown) {
          if (event.settlement === 'success' || event.settlement === 'failure') {
            if (event.settlement === 'success') lease.resolve();
            else lease.reject(new Error('service_circuit_probe_failed'));
            await lease.complete;
            probe = undefined;
            event.transition = event.settlement === 'success' ? 'closed' : 'reopened';
          } else {
            lease.inFlight = false;
          }
        } else if (admittedGeneration === generation && !breaker.isShutdown) {
          if (event.settlement === 'success') failures = [];
          if (event.settlement === 'failure') {
            const completedAt = now();
            failures = failures.filter((failedAt) => completedAt - failedAt < FAILURE_WINDOW_MS);
            failures.push(completedAt);
            if (failures.length === FAILURE_THRESHOLD) {
              breaker.open();
              event.transition = 'opened';
            }
          }
        }
        observe(event);
      }
    },
    close() {
      breaker.shutdown();
      probe?.resolve();
      probe = undefined;
    }
  };
}

/** 创建应用实例内的固定操作注册表。未用槽位不分配库实例，close 释放库定时器。 */
export function createServiceCircuits(options: ServiceCircuitsOptions = {}): ServiceCircuits {
  const slots = new Map<ServiceCircuitOperation, ReturnType<typeof createSlot>>();
  const now = options.now ?? (() => performance.now());
  // 库的逻辑探测可能跨请求存活，应用装配作用域避免留住首笔已取消请求的上下文。
  const inAssemblyScope = AsyncLocalStorage.snapshot();
  const observe = (event: ServiceCircuitEvent): void => {
    try {
      options.onEvent?.(event);
    } catch {
      // 观测端故障不能替换实际业务结果或阻止释放探测许可。
    }
  };
  let closed = false;
  return {
    async execute(operation, run) {
      if (closed) throw new ServiceCircuitOpenError();
      let slot = slots.get(operation);
      if (!slot) {
        slot = inAssemblyScope(() => createSlot(operation, now, observe, inAssemblyScope));
        slots.set(operation, slot);
      }
      return await slot.execute(run);
    },
    rejectIfBlocked(operation) {
      if (closed) throw new ServiceCircuitOpenError();
      slots.get(operation)?.rejectIfBlocked();
    },
    close() {
      if (closed) return;
      closed = true;
      for (const slot of slots.values()) slot.close();
      slots.clear();
    }
  };
}

const disabledAttempt: ServiceCircuitAttempt = { settle: () => undefined };

/** 关闭保护时原样执行传输，调用端仍可共用同一套终态分类。 */
export function executeWithServiceCircuit<T>(
  circuits: ServiceCircuits | undefined,
  operation: ServiceCircuitOperation,
  run: (attempt: ServiceCircuitAttempt) => Promise<T>
): Promise<T> {
  return circuits ? circuits.execute(operation, run) : run(disabledAttempt);
}

/** 只按已收到的 HTTP 状态归因，401/403 单列且对熔断中立。 */
export function serviceCircuitHttpSettlement(status: number): ServiceCircuitSettlement {
  if (status === 401 || status === 403) return 'auth_rejected';
  if (status === 429 || (status >= 500 && status <= 599)) return 'failure';
  return 'neutral';
}

const requestSignals = new AsyncLocalStorage<AbortSignal>();

/** 把本轮连接关闭信号交给受保护的在线依赖。办理写入继续使用自身的确认与恢复边界。 */
export function withServiceRequestSignal<T>(signal: AbortSignal, run: () => T): T {
  return requestSignals.run(signal, run);
}

export function currentServiceRequestSignal(): AbortSignal | undefined {
  return requestSignals.getStore();
}

const transportErrorCodes = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET'
]);

function hasTransportErrorCode(value: unknown): boolean {
  return typeof value === 'object' && value !== null && 'code' in value &&
    typeof value.code === 'string' && transportErrorCodes.has(value.code);
}

/** 仅把 Fetch/Node 已识别的连接和超时异常计给上游。解析、预算及未知异常由调用点另判。 */
export function isServiceConnectionError(error: unknown): boolean {
  return error instanceof Error && (hasTransportErrorCode(error) || hasTransportErrorCode(error.cause));
}
