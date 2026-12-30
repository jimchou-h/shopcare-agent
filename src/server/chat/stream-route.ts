import type { FastifyInstance } from 'fastify';
import {
  CHAT_ANSWER_STREAM_HEADER,
  CHAT_STREAM_ACCEPT,
  chatAnswerDeltaEventSchema,
  chatErrorEventSchema,
  chatFinalEventSchema,
  chatStageEventSchema,
  type ChatStreamEvent
} from '../../shared/chat-stream.js';
import { chatErrorResponseSchema } from '../../shared/chat.js';
import {
  CHAT_CONTEXT_STATE_HEADER,
  CHAT_CONTEXT_STATE_RESET
} from '../../shared/context.js';
import { handleChatRequest, type ChatRouteDeps } from './handle-chat-request.js';
import { resolveRequestContext } from './request-context.js';
import {
  createProgressOnlyTrace,
  createTraceId,
  TRACE_HEADER,
  type SpanListener,
  type SpanName,
  type TraceAttributes
} from '../tracing/index.js';

/**
 * 注册同源 SSE 入口。
 *
 * 业务处理与 JSON 入口完全共用。这里劫持响应，阶段在 tracing 边界产生时
 * 立刻写到连接上；终态再写业务响应或错误。事件边产生边发送，不做缓冲。
 */
export function registerChatStreamRoute(app: FastifyInstance, deps: ChatRouteDeps): void {
  app.post('/api/chat/stream', async (request, reply) => {
    const startedAt = performance.now();
    // 咨询上下文在写任何帧之前解析：句柄不可用时页面必须能在首帧前拿到 reset 响应头。
    // 结果按请求缓存，业务处理随后复用同一次读取，不会重复分配代次。
    const context = resolveRequestContext(request, {
      store: deps.chatContext,
      repository: deps.repository,
      now: deps.now
    });
    // 劫持响应：由本处理器直接写 SSE 帧，Fastify 不再接管序列化。
    reply.hijack();
    reply.raw.statusCode = 200;
    if (context.reset) {
      reply.raw.setHeader(CHAT_CONTEXT_STATE_HEADER, CHAT_CONTEXT_STATE_RESET);
    }
    reply.raw.setHeader('content-type', `${CHAT_STREAM_ACCEPT}; charset=utf-8`);
    // 阶段帧发出时尚未知道终态是否会携带只属于当前浏览器的反馈凭据。
    reply.raw.setHeader('cache-control', 'no-store, no-cache, no-transform');
    reply.raw.setHeader('connection', 'keep-alive');
    reply.raw.setHeader('x-accel-buffering', 'no');

    let nextSequence = 0;
    // 同一阶段实例的 running 与终态共用编号；完成事件更新原行而不是新增一行。
    // 并行子项按 stage + itemId 各自排队：只按阶段名排队时，先完成的子项会领走
    // 另一项的开始编号，页面把耗时记到错误的子项上。
    const pendingSequences = new Map<string, number[]>();
    const allocateSequence = (
      name: SpanName,
      status: string,
      attributes: TraceAttributes
    ): number => {
      const { itemId } = attributes;
      const key = typeof itemId === 'string' ? `${name}#${itemId}` : name;
      if (status === 'running') {
        const value = nextSequence++;
        const queue = pendingSequences.get(key) ?? [];
        queue.push(value);
        pendingSequences.set(key, queue);
        return value;
      }
      const queue = pendingSequences.get(key);
      const existing = queue?.shift();
      if (queue?.length === 0) {
        pendingSequences.delete(key);
      }
      return existing ?? nextSequence++;
    };
    // 即使追踪关闭，也给每轮生成可复制的 ID；只回给本轮页面，不写任何日志。
    let traceId = createTraceId();
    /** 写一帧并立即 flush；写失败只断开连接，不影响业务用例继续完成。 */
    const write = (event: ChatStreamEvent): void => {
      try {
        reply.raw.write(`data: ${JSON.stringify(event)}\n\n`);
      } catch {
        // 客户端断开后写入失败，忽略即可。
      }
    };
    const controller = new AbortController();
    reply.raw.once('close', () => controller.abort());
    // 无论是否订阅正文增量，都把断开信号交给业务处理：取消后不得提交迟到的咨询焦点。
    // 未订阅增量时 onText 为空操作，终态仍由 final 帧一次性发布。
    const streamingAnswer = request.headers[CHAT_ANSWER_STREAM_HEADER] === '1';
    // 服务端从接收聊天请求到首次真正发出已核验的非空正文，单独计时。
    // 只在本进程发出有效增量时结算，阶段事件、响应头与空增量都不冒充首段。
    let firstDeltaMs: number | undefined;
    const policyReply = {
      signal: controller.signal,
      onText(text: string) {
        if (!streamingAnswer || controller.signal.aborted) {
          return;
        }
        const delta = chatAnswerDeltaEventSchema.safeParse({ type: 'answer_delta', traceId, text });
        if (delta.success) {
          // 只把已核验的非空增量当作首段；空增量照常发出以维持原有流顺序，但不计首段时刻。
          if (firstDeltaMs === undefined && text.trim()) {
            firstDeltaMs = Number((performance.now() - startedAt).toFixed(3));
            trace.setAttribute('firstDeltaMs', firstDeltaMs);
          }
          write(delta.data);
        }
      }
    };

    // 阶段监听拿到的是 sanitizeAttributes 之后的脱敏副本；这里再按键名白名单过滤。
    const onSpan: SpanListener = (name, attributes, durationMs, status) => {
      if (name === 'dependency.circuit') return;
      const parsed = chatStageEventSchema.safeParse({
        type: 'stage',
        sequence: allocateSequence(name, status, attributes),
        stage: name,
        status,
        traceId,
        ...(durationMs === undefined ? {} : { durationMs }),
        attributes: publicStageAttributes(attributes)
      });
      if (parsed.success) {
        write(parsed.data);
      }
    };
    // 页面进度独立于遥测导出：trace off 时用只进度的句柄，照样发布阶段。
    const recordingTracer = deps.tracer?.mode === 'off' ? undefined : deps.tracer;
    const trace =
      recordingTracer
        ? recordingTracer.start({ route: 'chat', onSpan })
        : createProgressOnlyTrace({ onSpan });

    if (trace.enabled) {
      traceId = trace.traceId;
    }
    if (trace.enabled) {
      reply.raw.setHeader(TRACE_HEADER, trace.traceId);
    } else {
      reply.raw.setHeader(TRACE_HEADER, traceId);
    }

    let failed = false;
    let captured: { status: number; body: unknown } | undefined;
    const feedback = deps.feedbackBindings?.begin(request);
    try {
      // 业务处理共用 JSON 入口；结果通过 onResult 捕获，阶段事件已边产生边写出。
      await handleChatRequest(request, reply, deps, trace, (status, body) => {
        captured = { status, body };
      }, policyReply);

      const status = captured?.status ?? reply.statusCode;
      const payload = captured?.body;
      const parsedError = chatErrorResponseSchema.safeParse(payload);
      if (status >= 400 || parsedError.success) {
        const error = chatErrorEventSchema.safeParse({
          type: 'error',
          traceId,
          error: parsedError.success
            ? parsedError.data
            : { status: 'upstream_error', message: '请求暂时无法完成，请重试。' }
        });
        if (error.success) {
          write(error.data);
        }
      } else {
        const totalMs = Number((performance.now() - startedAt).toFixed(3));
        const final = chatFinalEventSchema.safeParse({
          type: 'final',
          traceId,
          totalMs,
          response: payload
        });
        if (final.success) {
          const token = status === 200 && !controller.signal.aborted && !reply.raw.destroyed
            ? feedback?.issue(final.data.response, recordingTracer ? trace : undefined)
            : undefined;
          write(token ? { ...final.data, feedbackToken: token } : final.data);
        }
      }
    } catch {
      failed = true;
      trace.setAttribute('httpStatus', 500);
      const event = chatErrorEventSchema.safeParse({
        type: 'error',
        traceId,
        error: { status: 'upstream_error', message: '请求暂时无法完成，请重试。' }
      });
      if (event.success) {
        write(event.data);
      }
    } finally {
      feedback?.close();
      if (!failed) {
        trace.setAttribute('httpStatus', reply.statusCode);
      }
      trace.end();
      reply.raw.end();
    }
  });
}

/** 阶段属性白名单：只放行已登记的稳定标识字段。 */
const ALLOWED_KEYS = new Set([
  'decision',
  'guardrailReason',
  'handoffRule',
  'intent',
  'routeSource',
  'itemId',
  'itemIds',
  'planKind',
  'modelPlanKind',
  'splitConfidence',
  'itemCount',
  'sharedConditionCount',
  'planReason',
  'planDetail',
  'itemReason',
  'capability',
  'outcome',
  'step',
  'flowId',
  // 咨询记忆只发布固定枚举，不含问句、页句柄、Cookie 或访客标识。
  'memoryDecision',
  'requested',
  'answerChain',
  'actualRoute',
  'degraded',
  'reason',
  'candidateIds',
  'candidateCount',
  'modelInputCandidateIds',
  'protectedCandidateIds',
  'supplementalCandidateIds',
  'hardFilteredCandidateIds',
  'evidenceId',
  'evidenceIds',
  'shadowStatus',
  'shadowReason',
  'shadowBasis',
  'shadowMatter',
  'shadowTopic',
  'shadowClauseId',
  'shadowDurationMs',
  'status',
  'mode',
  'model',
  'inputTokens',
  'outputTokens',
  'fallback',
  'firstWrite',
  'reasonCode',
  'generationReasonCode',
  'validationProblem',
  'validationDiagnostics',
  'beforeIds',
  'afterIds',
  'applied',
  'requestId',
  // 分段计时枚举与有限非负数；不含问句、正文、向量、路径或凭证。
  'indexSource',
  'encodeReason',
  'queryEncodeReason',
  'classifyResult',
  'rerankResult',
  'generationResult',
  'streamStatus',
  'budgetRejectedCalls',
  'documentEncodeCalls',
  'documentEncodeHeadersMs',
  'documentEncodeCompleteMs',
  'queryEncodeCalls',
  'queryEncodeHeadersMs',
  'queryEncodeCompleteMs',
  'classifyHeadersMs',
  'classifyCompleteMs',
  'rerankHeadersMs',
  'rerankCompleteMs',
  'generationHeadersMs',
  'generationFirstContentMs',
  'generationCompleteMs',
  'firstDeltaMs'
]);

function publicStageAttributes(
  attributes: Record<string, unknown>
): Record<string, string | number | boolean | string[]> {
  const allowed: Record<string, string | number | boolean | string[]> = {};
  for (const [key, value] of Object.entries(attributes)) {
    if (!ALLOWED_KEYS.has(key)) {
      continue;
    }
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
