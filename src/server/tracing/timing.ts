import { AsyncLocalStorage } from 'node:async_hooks';
import type {
  RequestTrace,
  SpanName,
  SupportTracer,
  TraceAttributes,
  TraceValue
} from './types.js';

/**
 * 分段计时与脱敏追踪的采集基础。
 *
 * 供应商适配器在实际消费点把「收到响应头」「正文读完」两个时刻交给这里，
 * 请求结束时由追踪导出层把结果合并进已登记的 Span 属性。全程只用单调时钟，
 * 未观测到的段保持 undefined，绝不补零，也不把问句、正文或凭证带进来。
 */

/** 一次外呼所属的操作；同一轮里文档编码与问题编码分别归类。 */
export type UpstreamOperation =
  | 'document_embed'
  | 'query_embed'
  | 'rerank'
  | 'intent_classify'
  | 'generation';

/** 外呼结果的稳定枚举；只描述发生了什么，不携带上游原文。 */
export type UpstreamResult =
  | 'ok'
  | 'timeout'
  | 'auth'
  | 'quota'
  | 'unavailable'
  | 'invalid_response'
  | 'dimension_mismatch'
  | 'cancelled'
  | 'no_body'
  | 'budget_rejected';

/** 流式终态；区分正常结束、空正文、仅终态、断流与超时。 */
export type StreamStatus =
  | 'completed'
  | 'empty'
  | 'terminal_only'
  | 'no_body'
  | 'cancelled'
  | 'timeout';

/** 索引来源；snapshot 指命中预计算文件，unused 指本轮未进入向量检索。 */
export type IndexSource = 'online' | 'snapshot' | 'unavailable' | 'unused';

export interface UpstreamTimingEvent {
  operation: UpstreamOperation;
  /** 同一请求并发问段的标识（q1/q2）；没有问段时不填。 */
  label?: string;
  /** 调用前 → 收到响应头（毫秒，有限非负）；未观测留空。 */
  headersMs?: number;
  /** 调用前 → 正文读完并解析或失败（毫秒，有限非负）；未观测留空。 */
  completeMs?: number;
  /** 调用前 → 首个非空内容增量（毫秒）；仅流式生成有，终态答复留空。 */
  firstContentMs?: number;
  /** 本次调用结果；成功或稳定失败原因。 */
  result: UpstreamResult;
  /** 流式消费终态；仅流式生成记录。 */
  streamStatus?: StreamStatus;
}

/** 单次请求的分段日志；适配器写入，导出层读取后即丢弃。 */
export class RequestTimingLog {
  readonly events: UpstreamTimingEvent[] = [];
  /** 本轮向量索引来源；同一请求多个问段共用。 */
  indexSource?: IndexSource;
  /** 本轮是否已被预算拦截；拦截后外呼不算已发出。 */
  budgetDenied = false;

  observe(event: UpstreamTimingEvent): void {
    // 只保留有限非负的耗时；异常值按缺测处理，不写 0 冒充观测结果。
    this.events.push({
      ...event,
      ...(event.headersMs !== undefined && Number.isFinite(event.headersMs) && event.headersMs >= 0
        ? {}
        : { headersMs: undefined }),
      ...(event.completeMs !== undefined && Number.isFinite(event.completeMs) && event.completeMs >= 0
        ? {}
        : { completeMs: undefined }),
      ...(event.firstContentMs !== undefined && Number.isFinite(event.firstContentMs) && event.firstContentMs >= 0
        ? {}
        : { firstContentMs: undefined })
    });
  }

  /**
   * 按操作与问段精确取事件。
   *
   * 带问段的 Span 只统计该问段的外呼；无标签事件只属于全局 Span。问段与全局
   * 事件集合互斥，父/子 Span 才不会把同一次外呼重复累计。
   */
  of(operation: UpstreamOperation, label?: string): UpstreamTimingEvent[] {
    return this.events.filter(
      (event) => event.operation === operation && event.label === label
    );
  }
}

const logStorage = new AsyncLocalStorage<RequestTimingLog>();
const labelStorage = new AsyncLocalStorage<string>();
const operationStorage = new AsyncLocalStorage<UpstreamOperation>();

/**
 * 本次外呼的采集标记：官方适配器在消费点写入观测后置位，
 * 外层替身包装据此判断是否还需要补记，避免同一次调用被记两遍。
 */
interface UpstreamCallState {
  recorded: boolean;
}
const callStateStorage = new AsyncLocalStorage<UpstreamCallState>();

/**
 * 在追踪句柄创建时进入请求级作用域。
 *
 * enterWith 让同一异步调用链及其后续 await 都共享这份日志，不同请求各自隔离；
 * 适配器因此无需改变对外签名就能把分段结果写回当前请求。
 */
export function enterWithRequestTiming(): RequestTimingLog {
  const log = new RequestTimingLog();
  logStorage.enterWith(log);
  return log;
}

/** 当前请求的分段日志；没有追踪作用域时返回 undefined，写入自然被丢弃。 */
export function currentTimingLog(): RequestTimingLog | undefined {
  return logStorage.getStore();
}

/** 标记并发问段；包裹单个问段的检索与生成，事件自动带上该标识。 */
export function withTimingLabel<T>(label: string, run: () => T): T {
  return labelStorage.run(label, run);
}

/** 标记当前外呼操作；由适配器在真正调用供应商的地方包裹。 */
export function withUpstreamOperation<T>(operation: UpstreamOperation, run: () => T): T {
  // 每次外呼建立独立的采集标记，确保并发问段互不串味。
  return operationStorage.run(operation, () => callStateStorage.run({ recorded: false }, run));
}

/**
 * 包裹一次供应商外呼：标记操作类型，并为不带内部采集点的替身补记一条观测。
 *
 * 官方适配器在作用域内自行 recordUpstream 并置位，补记会自动跳过；注入的替身
 * 没有内部采集，则由这里按操作、问段标签补记一次。业务返回值与异常原样透传，
 * 不改变任何检索或降级行为。
 */
export async function withUpstreamCall<T>(
  operation: UpstreamOperation,
  run: () => Promise<T>
): Promise<T> {
  return withUpstreamOperation(operation, async () => {
    const started = performance.now();
    let result: UpstreamResult = 'ok';
    try {
      return await run();
    } catch (error) {
      result = errorResult(error);
      throw error;
    } finally {
      // 只有官方适配器未写入观测（即注入替身）时才补记，避免双重累计。
      if (!callStateStorage.getStore()?.recorded) {
        // 替身对外只暴露一次 embed 调用，无法区分文档编码与查询编码；
        // 统一记为查询编码，使问段的 queryEncodeCalls 等于该问段实际向量外呼数。
        const recordedOperation = operation === 'document_embed' ? 'query_embed' : operation;
        recordUpstream({ operation: recordedOperation, completeMs: elapsedMs(started), result });
      }
    }
  });
}

/** 适配器在消费点写入一次外呼观测。未进入请求作用域时静默丢弃。 */
export function recordUpstream(
  input: Omit<UpstreamTimingEvent, 'operation' | 'label'> & { operation?: UpstreamOperation }
): void {
  const log = logStorage.getStore();
  const operation = input.operation ?? operationStorage.getStore();
  if (!log) {
    return;
  }
  const label = labelStorage.getStore();
  const { operation: _operation, ...rest } = input;
  // 只要采集点写入了本次观测，就置位标记，替身包装不再补记，防止重复累计。
  const state = callStateStorage.getStore();
  if (state) {
    state.recorded = true;
  }
  // 预算拦截的 fetch 从未到供应商；即使适配器在 finally 里补记，也要改记为
  // budget_rejected 且清掉耗时，保证"被拒尝试"与"真实发出的调用"分开。
  if (log.budgetDenied) {
    log.observe({ operation: operation ?? 'generation', ...(label ? { label } : {}), result: 'budget_rejected' });
    log.budgetDenied = false;
    return;
  }
  if (!operation) {
    return;
  }
  log.observe({ ...rest, operation, ...(label ? { label } : {}) });
}

/** 由预算适配器在本轮拒绝外呼时调用；不改变业务，只影响追踪归因。 */
export function markBudgetDenied(): void {
  const log = logStorage.getStore();
  if (log) {
    log.budgetDenied = true;
  }
}

/** 记录本轮索引来源；供 retrieval.candidates 的 Span 使用。 */
export function recordIndexSource(source: IndexSource): void {
  const log = logStorage.getStore();
  if (log) {
    log.indexSource = source;
  }
}

/** 单调时钟下的已耗毫秒；异常值按缺测返回 undefined。 */
export function elapsedMs(started: number): number | undefined {
  const value = performance.now() - started;
  return Number.isFinite(value) && value >= 0 ? Number(value.toFixed(3)) : undefined;
}

/** HTTP 状态收敛为稳定结果；上游正文不进入日志。 */
export function httpStatusResult(status: number): UpstreamResult {
  if (status === 401 || status === 403) return 'auth';
  if (status === 402 || status === 429) return 'quota';
  return 'unavailable';
}

/** 把受控错误收敛成稳定结果；未知异常归为 unavailable。 */
export function errorResult(error: unknown, timedOut = false): UpstreamResult {
  if (timedOut) return 'timeout';
  if (error && typeof error === 'object' && 'reason' in error) {
    const reason = (error as { reason?: unknown }).reason;
    if (
      reason === 'timeout' || reason === 'auth' || reason === 'quota' ||
      reason === 'unavailable' || reason === 'invalid_response' || reason === 'dimension_mismatch'
    ) {
      return reason;
    }
  }
  return 'unavailable';
}

function maxMs(events: readonly UpstreamTimingEvent[], key: 'headersMs' | 'completeMs'): number | undefined {
  const values = events
    .map((event) => event[key])
    .filter((value): value is number => typeof value === 'number');
  return values.length > 0 ? Math.max(...values) : undefined;
}

function firstResult(events: readonly UpstreamTimingEvent[]): UpstreamResult | undefined {
  const failed = events.find((event) => event.result !== 'ok');
  return failed?.result ?? (events.length > 0 ? 'ok' : undefined);
}

/** 把分段日志折叠成指定 Span 的脱敏属性；只在允许列表内的键会被导出。 */
export function upstreamTimingAttributes(
  name: SpanName,
  log: RequestTimingLog | undefined,
  itemId?: string
): TraceAttributes {
  const attributes: TraceAttributes = {};
  if (!log) {
    return attributes;
  }
  const put = (key: string, value: number | string | undefined): void => {
    if (value !== undefined) {
      attributes[key] = value as TraceValue;
    }
  };
  const eventsOf = (operation: UpstreamOperation) => log.of(operation, itemId);

  if (name === 'chat.intent_route') {
    const events = eventsOf('intent_classify');
    put('classifyHeadersMs', maxMs(events, 'headersMs'));
    put('classifyCompleteMs', maxMs(events, 'completeMs'));
    put('classifyResult', firstResult(events));
    return attributes;
  }
  if (name === 'retrieval.candidates') {
    put('indexSource', log.indexSource);
    // 预算拦截不计作已发出：只统计真正到过供应商的事件，拒绝尝试单列。
    const issued = (events: readonly UpstreamTimingEvent[]) =>
      events.filter((event) => event.result !== 'budget_rejected');
    const documents = eventsOf('document_embed');
    const issuedDocuments = issued(documents);
    put('documentEncodeCalls', issuedDocuments.length || undefined);
    put('documentEncodeHeadersMs', maxMs(issuedDocuments, 'headersMs'));
    put('documentEncodeCompleteMs', maxMs(issuedDocuments, 'completeMs'));
    put('encodeReason', firstResult(documents));
    const queries = eventsOf('query_embed');
    const issuedQueries = issued(queries);
    put('queryEncodeCalls', issuedQueries.length || undefined);
    put('queryEncodeHeadersMs', maxMs(issuedQueries, 'headersMs'));
    put('queryEncodeCompleteMs', maxMs(issuedQueries, 'completeMs'));
    if (queries.length > 0) {
      put('queryEncodeReason', firstResult(queries));
    }
    const rejected = [...documents, ...queries].filter(
      (event) => event.result === 'budget_rejected'
    ).length;
    put('budgetRejectedCalls', rejected || undefined);
    return attributes;
  }
  if (name === 'retrieval.rerank') {
    const events = eventsOf('rerank');
    put('rerankHeadersMs', maxMs(events, 'headersMs'));
    put('rerankCompleteMs', maxMs(events, 'completeMs'));
    put('rerankResult', firstResult(events));
    return attributes;
  }
  if (name === 'generation.answer') {
    const allGeneration = eventsOf('generation');
    const rejected = allGeneration.filter((event) => event.result === 'budget_rejected').length;
    put('budgetRejectedCalls', rejected || undefined);
    const events = allGeneration.filter((event) => event.result !== 'budget_rejected');
    put('generationHeadersMs', maxMs(events, 'headersMs'));
    put('generationCompleteMs', maxMs(events, 'completeMs'));
    const firstContent = events
      .map((event) => event.firstContentMs)
      .filter((value): value is number => typeof value === 'number');
    put('generationFirstContentMs', firstContent.length > 0 ? Math.min(...firstContent) : undefined);
    put('streamStatus', events.find((event) => event.streamStatus !== undefined)?.streamStatus);
    put('generationResult', firstResult(events));
    return attributes;
  }
  return attributes;
}

/**
 * 把分段观测合并进追踪句柄。
 *
 * 只增强 addSpan 的属性，不触碰计时与状态：显式属性优先，避免覆盖业务已经
 * 写好的结论。进入请求作用域由 start 触发，因此同一请求内的适配器都能写入。
 */
export function wrapTraceWithTiming(trace: RequestTrace): RequestTrace {
  return {
    traceId: trace.traceId,
    enabled: trace.enabled,
    addSpan(name, attributes, durationMs, endedAt, status) {
      const itemId = attributes.itemId;
      const extras = upstreamTimingAttributes(
        name,
        currentTimingLog(),
        typeof itemId === 'string' ? itemId : undefined
      );
      trace.addSpan(name, { ...extras, ...attributes }, durationMs, endedAt, status);
    },
    startSpan: (name, attributes) => trace.startSpan(name, attributes),
    setAttribute: (name, value) => trace.setAttribute(name, value),
    end: () => {
      const log = currentTimingLog();
      // 没有进入任何向量检索（缓存、直答、规则等）时补记 unused，
      // 让四种路径在导出记录里都能对上；有观测时不覆盖具体来源。
      if (trace.enabled && log) {
        trace.setAttribute('indexSource', log.indexSource ?? 'unused');
      }
      trace.end();
    }
  };
}

/** 包裹追踪器：为每轮请求建立隔离的分段日志，并在 Span 结算时合并脱敏耗时。 */
export function withUpstreamTiming(tracer: SupportTracer): SupportTracer {
  return {
    mode: tracer.mode,
    start(input) {
      enterWithRequestTiming();
      return wrapTraceWithTiming(tracer.start(input));
    },
    shutdown: () => tracer.shutdown()
  };
}
