import { ConfigError } from '../config.js';
import { createLangfuseExporter, verifyLangfuseCredentials } from './langfuse.js';
import { createNoopTracer, createRecordingTracer } from './recorder.js';
import type { SupportTracer, TraceMode, TraceSink } from './types.js';

export {
  ALLOWED_ATTRIBUTE_KEYS,
  EVIDENCE_REASON_CODES,
  GENERATION_REASON_CODES,
  VALIDATION_PROBLEMS,
  sanitizeAttributes
} from './attributes.js';
export type {
  EvidenceReasonCode,
  GenerationReasonCode,
  ValidationProblem
} from './attributes.js';
export {
  createJsonLineSink,
  createProgressOnlyTrace,
  createRecordingTracer,
  createTraceId,
  NOOP_REQUEST_TRACE
} from './recorder.js';
export {
  enterWithRequestTiming,
  errorResult,
  httpStatusResult,
  withTimingLabel,
  withUpstreamOperation,
  withUpstreamTiming,
  wrapTraceWithTiming,
  currentTimingLog,
  markBudgetDenied,
  recordIndexSource,
  recordUpstream,
  RequestTimingLog,
  upstreamTimingAttributes
} from './timing.js';
export type {
  IndexSource,
  StreamStatus,
  UpstreamOperation,
  UpstreamResult,
  UpstreamTimingEvent
} from './timing.js';
export { TRACE_HEADER } from './types.js';
export type {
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
  TraceValue
} from './types.js';

export interface TracingOptions {
  mode?: TraceMode;
  /** 测试或评测可注入内存出口；提供时不再构造 Langfuse 导出器。 */
  sink?: TraceSink;
  langfuse?: {
    publicKey?: string;
    secretKey?: string;
    baseUrl?: string;
    environment?: string;
    timeoutSeconds?: number;
  };
  /** 导出用发布版本；缺省回退包版本。 */
  serviceVersion?: string;
  /** 导出用部署环境名；缺省 local。 */
  deploymentEnvironment?: string;
  now?: () => number;
}

export interface Tracing {
  tracer: SupportTracer;
  shutdown(): Promise<void>;
}

/**
 * 按配置构造追踪器。
 *
 * - `off`：零记录替身，不产生响应头，也不创建任何出口。
 * - `local`：单行 JSON 输出，无需任何凭证，供本地排障与评测使用。
 * - `langfuse`：同一份记录交给 OpenTelemetry 导出器；凭证缺失时启动即失败。
 */
export function createTracing(options: TracingOptions = {}): Tracing {
  const mode = options.mode ?? 'off';

  if (mode === 'off') {
    const tracer = createNoopTracer();
    return { tracer, shutdown: () => tracer.shutdown() };
  }

  if (mode === 'local' || options.sink) {
    const tracer = createRecordingTracer({
      ...(options.sink ? { sink: options.sink } : {}),
      ...(options.now ? { now: options.now } : {}),
      mode
    });
    return { tracer, shutdown: () => tracer.shutdown() };
  }

  const publicKey = options.langfuse?.publicKey;
  const secretKey = options.langfuse?.secretKey;
  if (!publicKey || !secretKey) {
    // 错误信息只提变量名；凭证本身绝不进入异常或日志。
    throw new ConfigError('追踪模式 langfuse 需要 LANGFUSE_PUBLIC_KEY 与 LANGFUSE_SECRET_KEY。');
  }

  const exporter = createLangfuseExporter({
    publicKey,
    secretKey,
    ...(options.langfuse?.baseUrl ? { baseUrl: options.langfuse.baseUrl } : {}),
    ...(options.langfuse?.environment ? { environment: options.langfuse.environment } : {}),
    ...(options.langfuse?.timeoutSeconds
      ? { timeoutSeconds: options.langfuse.timeoutSeconds }
      : {}),
    ...(options.serviceVersion ? { serviceVersion: options.serviceVersion } : {}),
    ...(options.deploymentEnvironment
      ? { deploymentEnvironment: options.deploymentEnvironment }
      : {})
  });

  // 启动后异步核对一次凭证与区域；失败只告警，不阻塞服务启动。
  // 区域填错时导出会全部 401，提前一行日志比事后排查轨迹缺失省事。
  void verifyLangfuseCredentials({
    publicKey,
    secretKey,
    ...(options.langfuse?.baseUrl ? { baseUrl: options.langfuse.baseUrl } : {})
  });
  const tracer = createRecordingTracer({
    sink: exporter.sink,
    ...(options.now ? { now: options.now } : {}),
    mode: 'langfuse'
  });
  return { tracer, shutdown: () => exporter.shutdown() };
}
