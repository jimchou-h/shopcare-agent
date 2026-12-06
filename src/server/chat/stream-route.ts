import type { FastifyInstance } from 'fastify';
import {
  CHAT_STREAM_ACCEPT,
  chatErrorEventSchema,
  chatFinalEventSchema,
  chatStageEventSchema,
  type ChatStreamEvent
} from '../../shared/chat-stream.js';
import { chatErrorResponseSchema } from '../../shared/chat.js';
import { handleChatRequest, type ChatRouteDeps } from './route.js';
import { NOOP_REQUEST_TRACE, TRACE_HEADER, type SpanName } from '../tracing/index.js';

/**
 * 注册同源 SSE 入口。
 *
 * 业务处理与 JSON 入口完全共用，阶段事件由真实 tracing 边界产生；
 * 这里只负责把同一轮的结果包装成事件流，不另造业务分支。
 */
export function registerChatStreamRoute(app: FastifyInstance, deps: ChatRouteDeps): void {
  app.addHook('onSend', async (request, reply, payload) => {
    if (request.url.split('?')[0] !== '/api/chat/stream') {
      return payload;
    }
    const events = (request as typeof request & { stageEvents?: ChatStreamEvent[] }).stageEvents ?? [];
    const traceId =
      typeof reply.getHeader(TRACE_HEADER) === 'string'
        ? String(reply.getHeader(TRACE_HEADER))
        : 'unknown';
    const body = typeof payload === 'string' || Buffer.isBuffer(payload) ? String(payload) : '';

    let finalEvent: ChatStreamEvent | undefined;
    const parsedError = chatErrorResponseSchema.safeParse(safeJson(body));
    if (reply.statusCode >= 400 || parsedError.success) {
      const error = chatErrorEventSchema.safeParse({
        type: 'error',
        traceId,
        error: parsedError.success
          ? parsedError.data
          : { status: 'upstream_error', message: '请求暂时无法完成，请重试。' }
      });
      if (error.success) {
        finalEvent = error.data;
      }
    } else {
      const parsedFinal = chatFinalEventSchema.safeParse({
        type: 'final',
        traceId,
        response: safeJson(body)
      });
      if (parsedFinal.success) {
        finalEvent = parsedFinal.data;
      }
    }

    const all = [...events, ...(finalEvent ? [finalEvent] : [])];
    reply.code(200);
    reply.header('content-type', `${CHAT_STREAM_ACCEPT}; charset=utf-8`);
    reply.header('cache-control', 'no-cache, no-transform');
    reply.header('connection', 'keep-alive');
    return all.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('');
  });

  app.post('/api/chat/stream', async (request, reply) => {
    const stageEvents: ChatStreamEvent[] = [];
    let sequence = 0;
    (request as typeof request & { stageEvents?: ChatStreamEvent[] }).stageEvents = stageEvents;

    const trace = deps.tracer?.start({
      route: 'chat',
      onSpan: (name: SpanName, attributes, durationMs) => {
        const event = chatStageEventSchema.safeParse({
          type: 'stage',
          sequence: sequence++,
          stage: name,
          status: 'completed',
          traceId: 'pending',
          durationMs,
          attributes: publicStageAttributes(attributes)
        });
        if (event.success) {
          stageEvents.push(event.data);
        }
      }
    }) ?? NOOP_REQUEST_TRACE;

    if (trace.enabled) {
      reply.header(TRACE_HEADER, trace.traceId);
      for (const event of stageEvents) {
        if (event.type === 'stage') {
          event.traceId = trace.traceId;
        }
      }
    }

    let failed = false;
    try {
      return await handleChatRequest(request, reply, deps, trace);
    } catch (error) {
      failed = true;
      trace.setAttribute('httpStatus', 500);
      throw error;
    } finally {
      if (!failed) {
        trace.setAttribute('httpStatus', reply.statusCode);
      }
      trace.end();
      // 监听在业务结束后才回填 ID，此时统一补齐。
      if (trace.enabled) {
        for (const event of stageEvents) {
          if (event.type === 'stage') {
            event.traceId = trace.traceId;
          }
        }
      }
    }
  });
}

function safeJson(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
}

/** 阶段属性白名单：只放行原始类型与字符串数组，正文和访客输入不进流。 */
function publicStageAttributes(
  attributes: Record<string, unknown>
): Record<string, string | number | boolean | string[]> {
  const allowed: Record<string, string | number | boolean | string[]> = {};
  for (const [key, value] of Object.entries(attributes)) {
    if (
      typeof value === 'string' ||
      typeof value === 'number' ||
      typeof value === 'boolean' ||
      (Array.isArray(value) && value.every((item) => typeof item === 'string'))
    ) {
      allowed[key] = value as string | number | boolean | string[];
    }
  }
  return allowed;
}
