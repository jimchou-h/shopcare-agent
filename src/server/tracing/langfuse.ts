import { LangfuseSpanProcessor } from '@langfuse/otel';
import type { SpanStatus } from '@opentelemetry/api';
import { ROOT_CONTEXT, SpanStatusCode, TraceFlags, trace as otelTrace } from '@opentelemetry/api';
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
  /** 测试可注入自定义 SpanExporter，避免真实网络；生产不传。 */
  exporter?: SpanProcessorParams['exporter'];
}

export interface ExportedTracer {
  sink: TraceSink;
  shutdown(): Promise<void>;
}

const SPAN_PREFIX = 'shopcare.';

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

export function createLangfuseExporter(options: LangfuseExportOptions): ExportedTracer {
  // processor 负责批量与超时；shouldExportSpan 显式放行本服务自定义阶段，
  // 默认过滤器只认 Langfuse/GenAI Span，会把 RAG 与业务阶段丢掉。
  const processor = new LangfuseSpanProcessor({
    publicKey: options.publicKey,
    secretKey: options.secretKey,
    ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}),
    ...(options.environment ? { environment: options.environment } : {}),
    ...(options.timeoutSeconds ? { timeout: options.timeoutSeconds } : {}),
    ...(options.exporter ? { exporter: options.exporter } : {}),
    shouldExportSpan: ({ otelSpan }) => otelSpan.name.startsWith(SPAN_PREFIX)
  });

  // 只为本服务创建 tracer，不 register 到全局：避免影响同进程其它库的追踪配置。
  const provider = new NodeTracerProvider({ spanProcessors: [processor] });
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
          for (const span of record.spans) {
            const child = tracer.startSpan(
              `${SPAN_PREFIX}${span.name}`,
              {
                startTime: span.endedAt - span.durationMs,
                attributes: toOtelAttributes(span.attributes)
              },
              rootContext
            );
            child.setStatus(stageStatus(span.attributes));
            child.end(span.endedAt);
          }
          // 请求状态最后设置：子阶段失败不影响整轮结论，只有 5xx 才是请求失败。
          root.setStatus(requestStatus(record.attributes));
          root.end(record.startedAt + record.durationMs);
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
