import { randomBytes } from 'node:crypto';
import { sanitizeAttributes } from './attributes.js';
import type {
  RequestTrace,
  SpanListener,
  SpanName,
  SupportTracer,
  TraceAttributes,
  TraceMode,
  TraceRecord,
  TraceRoute,
  TraceSink,
  TraceSpanRecord,
  TraceValue,
  SpanStatus
} from './types.js';

/** 诊断 Trace ID 采用 32 位十六进制，与 OpenTelemetry 的 traceId 格式一致。 */
export function createTraceId(): string {
  return randomBytes(16).toString('hex');
}

function roundMs(value: number): number {
  return Number.isFinite(value) ? Number(Math.max(0, value).toFixed(3)) : 0;
}

/**
 * 本地输出：每次请求一行 JSON，人工或脚本都能按 Trace ID 检索。
 *
 * 时间写成 ISO 便于对照日志，耗时保留毫秒小数。输出失败（例如管道关闭）
 * 由调用方吞掉，不影响业务响应。
 */
export function createJsonLineSink(
  write: (line: string) => void = (line) => process.stdout.write(line)
): TraceSink {
  return {
    record(record) {
      write(
        `${JSON.stringify({
          traceId: record.traceId,
          route: record.route,
          startedAt: new Date(record.startedAt).toISOString(),
          durationMs: record.durationMs,
          attributes: record.attributes,
          spans: record.spans.map((span) => ({
            name: span.name,
            endedAt: new Date(span.endedAt).toISOString(),
            durationMs: span.durationMs,
            attributes: span.attributes
          }))
        })}\n`
      );
    }
  };
}

function createRequestTrace(
  route: TraceRoute,
  sink: TraceSink | undefined,
  now: () => number,
  externalTraceId?: string,
  onSpan?: SpanListener
): RequestTrace {
  // 跨进程传播来的 ID 必须是本系统生成的 32 位十六进制；不满足就重新生成，
  // 避免外部任意字符串进入轨迹或伪装成另一个请求的标识。
  const traceId =
    externalTraceId && /^[a-f0-9]{32}$/.test(externalTraceId)
      ? externalTraceId
      : createTraceId();
  const startedAt = now();
  const attributes: Record<string, unknown> = {};
  const spans: TraceSpanRecord[] = [];
  let ended = false;

  const notify = (
    name: SpanName,
    cleanAttributes: TraceAttributes,
    durationMs: number | undefined,
    status: SpanStatus
  ): void => {
    if (!onSpan) {
      return;
    }
    try {
      onSpan(name, cleanAttributes, durationMs, status);
    } catch {
      // 推送失败不得影响业务阶段继续推进。
    }
  };

  return {
    traceId,
    enabled: true,
    addSpan(
      name: SpanName,
      spanAttributes: TraceAttributes,
      durationMs: number,
      endedAt?: number,
      status: Exclude<SpanStatus, 'running'> = 'completed'
    ) {
      // 结束后的写入来自迟到的异步回调，忽略即可，不能改写已导出的轨迹。
      if (ended) {
        return;
      }
      const duration = roundMs(durationMs);
      const cleanAttributes = sanitizeAttributes(spanAttributes);
      spans.push({
        name,
        endedAt: endedAt ?? now(),
        durationMs: duration,
        attributes: cleanAttributes
      });
      // 监听器只收到同一份脱敏属性；SSE 请求据此发布阶段事件。
      notify(name, cleanAttributes, duration, status);
    },
    startSpan(name: SpanName, spanAttributes: TraceAttributes) {
      // 只发布 running 事件，不写 spans，避免把未完成的阶段导出成终态。
      if (ended) {
        return;
      }
      notify(name, sanitizeAttributes(spanAttributes), undefined, 'running');
    },
    setAttribute(name: string, value: TraceValue) {
      if (!ended) {
        attributes[name] = value;
      }
    },
    end() {
      if (ended) {
        return;
      }
      ended = true;
      const record: TraceRecord = {
        traceId,
        route,
        startedAt,
        durationMs: roundMs(now() - startedAt),
        attributes: sanitizeAttributes(attributes),
        spans
      };
      if (sink) {
        try {
          sink.record(record);
        } catch {
          // 本地输出或远端导出故障不得影响已经返回给顾客的结果。
        }
      }
    }
  };
}

const NOOP_TRACE: RequestTrace = {
  traceId: '',
  enabled: false,
  addSpan() {},
  startSpan() {},
  setAttribute() {},
  end() {}
};

/** 共享的关闭态句柄；无状态，可在任意请求间复用。 */
export const NOOP_REQUEST_TRACE = NOOP_TRACE;

/** 关闭模式：不生成 ID、不记录、不导出，供默认配置与未注入追踪的测试使用。 */
export function createNoopTracer(): SupportTracer {
  return {
    mode: 'off',
    start: () => NOOP_TRACE,
    shutdown: async () => {}
  };
}

export interface ProgressTraceOptions {
  traceId?: string;
  onSpan: SpanListener;
  now?: () => number;
}

/**
 * 只用于 SSE 页面进度的追踪句柄。
 *
 * 它具备完整 enabled 语义，可让业务正常传播 traceId 与发布阶段事件，
 * 但结束时不写入任何 TraceSink；遥测导出开关因此不影响页面进度。
 */
export function createProgressOnlyTrace(options: ProgressTraceOptions): RequestTrace {
  return createRequestTrace(
    'chat',
    undefined,
    options.now ?? Date.now,
    options.traceId,
    options.onSpan
  );
}

export interface LocalTracerOptions {
  /** 轨迹出口；默认写单行 JSON 到标准输出，测试与评测可注入内存收集器。 */
  sink?: TraceSink;
  now?: () => number;
  mode?: Extract<TraceMode, 'local' | 'langfuse'>;
}

/**
 * 记录型追踪器。
 *
 * 本地模式与 Langfuse 模式共用同一份记录构造逻辑，只有出口不同，
 * 因此两种查看端的阶段名、字段与耗时口径一致。
 */
export function createRecordingTracer(options: LocalTracerOptions = {}): SupportTracer {
  const now = options.now ?? Date.now;
  const sink = options.sink ?? createJsonLineSink();
  return {
    mode: options.mode ?? 'local',
    start: ({ route, traceId, onSpan }) => createRequestTrace(route, sink, now, traceId, onSpan),
    shutdown: async () => {}
  };
}
