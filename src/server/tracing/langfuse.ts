import { LangfuseSpanProcessor } from '@langfuse/otel';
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
            child.setStatus({ code: SpanStatusCode.OK });
            child.end(span.endedAt);
          }
          root.setStatus({ code: SpanStatusCode.OK });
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
