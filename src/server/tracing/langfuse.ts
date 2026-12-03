import { LangfuseSpanProcessor } from '@langfuse/otel';
import type { SpanStatus } from '@opentelemetry/api';
import { ROOT_CONTEXT, SpanStatusCode, TraceFlags, trace as otelTrace } from '@opentelemetry/api';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node';
import { randomBytes } from 'node:crypto';
import type { TraceAttributes, TraceRecord, TraceSink } from './types.js';

type SpanProcessorParams = NonNullable<ConstructorParameters<typeof LangfuseSpanProcessor>[0]>;

/** Langfuse 导出所需的最小配置；凭证只在服务端读取。 */
export interface LangfuseExportOptions {
  publicKey: string;
  secretKey: string;
  baseUrl?: string;
  environment?: string;
  /** 导出超时（秒）；超时只影响轨迹送达，不影响业务响应。 */
  timeoutSeconds?: number;
  /** 发布版本；同时写入 OpenTelemetry Resource 与 Langfuse release。 */
  serviceVersion?: string;
  /** 部署环境名；同时写入 Resource 与 Langfuse environment，缺省 local。 */
  deploymentEnvironment?: string;
  /** 测试可注入自定义 SpanExporter，避免真实网络；生产不传。 */
  exporter?: SpanProcessorParams['exporter'];
}

export interface ExportedTracer {
  sink: TraceSink;
  shutdown(): Promise<void>;
}

const SPAN_PREFIX = 'shopcare.';

/** 服务名固定，便于同一 Langfuse 项目里区分本服务与其它接入方。 */
const SERVICE_NAME = 'shopcare-agent';

/** 阶段状态消息最多保留的字符数；来源已是稳定码，这里只做兜底截断。 */
const MAX_STATUS_MESSAGE = 64;

function statusMessage(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0) {
    return undefined;
  }
  return value.slice(0, MAX_STATUS_MESSAGE);
}

/**
 * 请求 Span 的状态按 HTTP 结果判定。
 *
 * 5xx 是服务端失败，必须记为 Error，否则在查看端按状态筛错误时整类请求会被漏掉。
 * 4xx（限流、跨源、参数错误）属于请求本身不成立，按 OpenTelemetry 对服务端 Span
 * 的约定不标 Error，避免把正常的拒绝刷成故障。
 */
function requestStatus(attributes: TraceAttributes): SpanStatus {
  const httpStatus = attributes.httpStatus;
  if (typeof httpStatus === 'number' && httpStatus >= 500) {
    return { code: SpanStatusCode.ERROR, message: `http_${httpStatus}` };
  }
  return { code: SpanStatusCode.OK };
}

/**
 * 阶段 Span 的状态只认明确失败标记。
 *
 * 生成阶段 `status=error`（上游不可用）或 `rejected`（输出未通过校验）说明该阶段
 * 没有产出可用结果，记为 Error；`insufficient_evidence` 是正常业务结论，降级回退
 * 也已经产出可用答案，都不算失败。这样「上游失败但整轮成功降级」会表现为
 * 子 Span 失败、请求 Span 成功，正好符合排障时的预期。
 */
function stageStatus(attributes: TraceAttributes): SpanStatus {
  const status = attributes.status;
  const outcome = attributes.outcome;
  const failed =
    status === 'error' || status === 'rejected' || outcome === 'unavailable';
  if (!failed) {
    return { code: SpanStatusCode.OK };
  }
  return {
    code: SpanStatusCode.ERROR,
    message:
      statusMessage(attributes.reason) ??
      statusMessage(status) ??
      statusMessage(outcome) ??
      'stage_failed'
  };
}

/**
 * 把已裁剪的记录转换为 OpenTelemetry Span 交给 Langfuse。
 *
 * 请求在结束时才把阶段一次性发出去：所有耗时都已结算，不需要在业务路径上
 * 持有 OpenTelemetry 上下文，因此并发请求之间不会互相污染父子关系。
 * 每条记录用自身 traceId 构造 SpanContext，父 Span 也由本次记录创建。
 */
function toOtelAttributes(attributes: TraceAttributes): Record<string, string | number | boolean | string[]> {
  const output: Record<string, string | number | boolean | string[]> = {};
  for (const [key, value] of Object.entries(attributes)) {
    // OpenTelemetry 只接受可变数组，这里复制一份，避免共享引用被下游修改。
    output[`${SPAN_PREFIX}${key}`] = Array.isArray(value) ? [...(value as readonly string[])] : (value as string | number | boolean);
  }
  return output;
}

/**
 * 把阶段导出时间夹紧到应用根 Span 的区间内。
 *
 * 本地阶段的起点由 `endedAt - durationMs` 反推：结束点取 `Date.now()`，耗时取
 * `performance.now()`，两套时钟精度不同会让反推起点落在根开始之前约 1 ms。
 * 修正只作用于导出时间线，不改本地记录：
 *   1. 先把结束夹到根区间；
 *   2. 再把原始起点夹到 [根开始, 修正后结束]，保证开始不晚于结束。
 * 原本有效的阶段（含并行重叠）保持原样，完全越界的阶段缩到最近边界。
 */
export function clampStageTimes(
  rootStart: number,
  rootEnd: number,
  span: { endedAt: number; durationMs: number }
): { start: number; end: number } {
  // 异常时钟样本不得画出 NaN 时间线；生产记录已被 roundMs 约束，这里是纯函数的兜底。
  if (!Number.isFinite(rootStart) || !Number.isFinite(rootEnd) || rootStart > rootEnd) {
    return { start: rootStart, end: rootStart };
  }
  const endedAt = Number.isFinite(span.endedAt) ? span.endedAt : rootStart;
  const durationMs = Number.isFinite(span.durationMs) && span.durationMs >= 0 ? span.durationMs : 0;
  const end = Math.min(Math.max(endedAt, rootStart), rootEnd);
  const originalStart = endedAt - durationMs;
  const start = Math.min(Math.max(originalStart, rootStart), end);
  return { start, end };
}

/** Langfuse 官方接受的 observation type；大写写法不会被识别，会退化成普通 Span。 */
const LANGFUSE_OBSERVATION_TYPE_GENERATION = 'generation';

/**
 * 生成阶段映射到 Langfuse Generation 的原生属性。
 *
 * 只有真实模型调用才有 generation.answer 阶段，因此该阶段统一标记为 GENERATION；
 * 模型名与用量经客户端和允许列表双重校验，这里只做字段映射，不写问句、输出正文
 * 或凭证。usage_details 是 JSON 字符串——OpenTelemetry 属性不接受嵌套对象。
 */
function generationOtelAttributes(attributes: TraceAttributes): Record<string, string> {
  const native: Record<string, string> = {
    'langfuse.observation.type': LANGFUSE_OBSERVATION_TYPE_GENERATION
  };
  const model = attributes.model;
  if (typeof model === 'string') {
    native['langfuse.observation.model.name'] = model;
  }
  const input = attributes.inputTokens;
  const output = attributes.outputTokens;
  if (typeof input === 'number' || typeof output === 'number') {
    native['langfuse.observation.usage_details'] = JSON.stringify({
      ...(typeof input === 'number' ? { input } : {}),
      ...(typeof output === 'number' ? { output } : {})
    });
  }
  return native;
}

/** Langfuse Cloud 默认区域；Key 属于 US 区域时必须显式改地址。 */
const DEFAULT_BASE_URL = 'https://cloud.langfuse.com';

/** 导出失败告警的最小间隔：批量导出会连续失败，避免刷屏。 */
const FAILURE_WARN_INTERVAL_MS = 60_000;

/** OTLP 导出结果的成功码；失败时 callback 会带 error。 */
const EXPORT_SUCCESS = 0;

/**
 * 导出器的最小结构。
 *
 * 不直接依赖 `@opentelemetry/sdk-trace-base` 的 `SpanExporter` 类型：
 * 它只是 Langfuse SDK 的传递依赖，显式引用会让本模块与 SDK 内部版本绑死。
 */
interface SpanExporterLike {
  export(spans: unknown[], done: (result: { code: number; error?: Error }) => void): void;
  shutdown?(): Promise<void>;
  forceFlush?(): Promise<void>;
}

/** 从异常里只取 HTTP 状态码，避免把服务端返回的整段文本写进日志。 */
function exportFailureReason(error: Error | undefined, code: number): string {
  // OTLP 导出器把状态码放在 error.code 上，message 往往只有一句泛化描述。
  const status = (error as { code?: unknown } | undefined)?.code;
  if (typeof status === 'number' && status >= 400 && status < 600) {
    return `HTTP ${status}`;
  }
  const matched = error?.message.match(/\b([45][0-9]{2})\b/);
  return matched ? `HTTP ${matched[1]}` : (error?.name ?? `code_${code}`);
}

/**
 * 给底层导出器加一层失败告警。
 *
 * Langfuse 的批量导出在后台运行，401、区域填错或网络超时都会静默丢弃，
 * 业务不受影响、但排障时无法确认「到底发没发」。这里只记录错误类型与状态码，
 * 不打印 URL、请求头或凭证。
 */
function withFailureLogging(exporter: SpanExporterLike): SpanExporterLike {
  let lastWarnAt = 0;
  return {
    export(spans, done) {
      exporter.export(spans, (result) => {
        if (result.code !== EXPORT_SUCCESS) {
          const now = Date.now();
          if (now - lastWarnAt >= FAILURE_WARN_INTERVAL_MS) {
            lastWarnAt = now;
            const reason = exportFailureReason(result.error, result.code);
            console.warn(
              `[tracing] Langfuse 导出失败（${reason}），轨迹未送达；请检查 LANGFUSE_BASE_URL 与凭证所属区域。`
            );
          }
        }
        done(result);
      });
    },
    ...(exporter.shutdown ? { shutdown: () => exporter.shutdown!() } : {}),
    ...(exporter.forceFlush ? { forceFlush: () => exporter.forceFlush!() } : {})
  };
}

/**
 * 启动时校验 Langfuse 凭证与区域。
 *
 * 只发一个只读请求，失败时打印告警而不阻塞启动：追踪是诊断能力，
 * 不应因为远端不可用导致演示起不来。告警只含地址与状态码，不含 Key。
 */
export async function verifyLangfuseCredentials(options: {
  publicKey: string;
  secretKey: string;
  baseUrl?: string;
}): Promise<void> {
  const baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
  const authorization = `Basic ${Buffer.from(
    `${options.publicKey}:${options.secretKey}`
  ).toString('base64')}`;
  try {
    const response = await fetch(`${baseUrl}/api/public/projects`, {
      headers: { Authorization: authorization },
      signal: AbortSignal.timeout(5000)
    });
    if (!response.ok) {
      console.warn(
        `[tracing] Langfuse 凭证校验失败：${baseUrl} 返回 HTTP ${response.status}。请确认 Key 所属区域与 LANGFUSE_BASE_URL 一致。`
      );
    }
  } catch (error) {
    // 网络不可达或超时：同样只报地址与错误类型。
    const reason = error instanceof Error ? error.name : 'unknown';
    console.warn(`[tracing] Langfuse 连通性检查失败：无法访问 ${baseUrl}（${reason}）。`);
  }
}

export function createLangfuseExporter(options: LangfuseExportOptions): ExportedTracer {
  const deploymentEnvironment = options.deploymentEnvironment ?? 'local';
  // Resource 决定查看端的服务、环境与版本维度；三者来自部署配置，不随请求变化。
  const resource = resourceFromAttributes({
    'service.name': SERVICE_NAME,
    ...(options.serviceVersion ? { 'service.version': options.serviceVersion } : {}),
    'deployment.environment.name': deploymentEnvironment
  });

  // processor 负责批量与超时；shouldExportSpan 显式放行本服务自定义阶段，
  // 默认过滤器只认 Langfuse/GenAI Span，会把 RAG 与业务阶段丢掉。
  const processor = new LangfuseSpanProcessor({
    publicKey: options.publicKey,
    secretKey: options.secretKey,
    ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}),
    // Langfuse 的 environment/release 与 Resource 用同一组值，查看端筛选才一致。
    ...(options.environment
      ? { environment: options.environment }
      : { environment: deploymentEnvironment }),
    ...(options.serviceVersion ? { release: options.serviceVersion } : {}),
    ...(options.timeoutSeconds ? { timeout: options.timeoutSeconds } : {}),
    ...(options.exporter ? { exporter: options.exporter } : {}),
    shouldExportSpan: ({ otelSpan }) => otelSpan.name.startsWith(SPAN_PREFIX)
  });

  // 真正的导出器在内部批量处理器里；取出来包一层失败告警。
  // SDK 内部结构变化时取不到就跳过，导出本身不受影响。
  const batch = (processor as unknown as { processor?: { _exporter?: SpanExporterLike } })
    .processor;
  if (batch?._exporter) {
    batch._exporter = withFailureLogging(batch._exporter);
  }

  // 只为本服务创建 tracer，不 register 到全局：避免影响同进程其它库的追踪配置。
  const provider = new NodeTracerProvider({ resource, spanProcessors: [processor] });
  const tracer = provider.getTracer('shopcare-support', '1.0.0');

  return {
    sink: {
      record(record: TraceRecord) {
        try {
          // 用记录自身的 traceId 作为父上下文，导出端看到的 Trace ID 与响应头诊断 ID
          // 完全一致；否则 OTel 会另生成一个 ID，排障时无法按响应头回查。
          const parentContext = otelTrace.setSpanContext(ROOT_CONTEXT, {
            traceId: record.traceId,
            spanId: randomBytes(8).toString('hex'),
            traceFlags: TraceFlags.SAMPLED
          });
          const root = tracer.startSpan(
            `${SPAN_PREFIX}request`,
            { startTime: record.startedAt, attributes: toOtelAttributes(record.attributes) },
            parentContext
          );
          const rootContext = otelTrace.setSpanContext(ROOT_CONTEXT, root.spanContext());
          const rootEnd = record.startedAt + record.durationMs;
          for (const span of record.spans) {
            // 只在导出边界修正时间，本地 endedAt / durationMs 与父子关联保持不变。
            const { start, end } = clampStageTimes(record.startedAt, rootEnd, span);
            const child = tracer.startSpan(
              `${SPAN_PREFIX}${span.name}`,
              {
                startTime: start,
                attributes: {
                  ...toOtelAttributes(span.attributes),
                  // 真实调用的回答生成阶段额外写 Langfuse 原生字段；其它阶段保持普通 Span。
                  ...(span.name === 'generation.answer' ? generationOtelAttributes(span.attributes) : {})
                }
              },
              rootContext
            );
            child.setStatus(stageStatus(span.attributes));
            child.end(end);
          }
          // 请求状态最后设置：子阶段失败不影响整轮结论，只有 5xx 才是请求失败。
          root.setStatus(requestStatus(record.attributes));
          root.end(rootEnd);
        } catch {
          // 构造 Span 失败（例如 SDK 版本变化）时只丢轨迹，业务结果照常返回。
        }
      }
    },
    async shutdown() {
      try {
        // 关闭前尽力刷新队列；网络不可达时 forceFlush 可能抛错，不能冒泡到进程退出。
        await provider.shutdown();
      } catch {
        // 导出端故障只影响轨迹，不影响进程正常退出。
      }
    }
  };
}
