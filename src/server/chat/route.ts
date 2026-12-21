import type { FastifyInstance } from 'fastify';
import { FEEDBACK_TOKEN_HEADER } from '../../shared/feedback.js';
import { NOOP_REQUEST_TRACE, TRACE_HEADER } from '../tracing/index.js';
import { handleChatRequest, type ChatRouteDeps } from './handle-chat-request.js';

// 对外保留原入口契约：类型与共用处理函数仍从 route 导出，调用方无需改导入路径。
export type { ChatRouteDeps, AnswerCacheRuntime } from './handle-chat-request.js';
export { handleChatRequest } from './handle-chat-request.js';

/**
 * 只注册 JSON 问答入口。SSE 入口由应用装配单独注册，两个入口不再互相导入或代注册，
 * 共用业务处理放在 handle-chat-request 中，HTTP 状态与请求 Trace 由本入口负责。
 */
export function registerChatRoute(app: FastifyInstance, deps: ChatRouteDeps): void {
  app.post('/api/chat', async (request, reply) => {
    // 请求级 Trace：启用时生成诊断 ID 并写入响应头；关闭时是零开销替身。
    const trace = deps.tracer?.start({ route: 'chat' }) ?? NOOP_REQUEST_TRACE;
    if (trace.enabled) {
      reply.header(TRACE_HEADER, trace.traceId);
    }
    let failed = false;
    const feedback = deps.feedbackBindings?.begin(request);
    try {
      const response = await handleChatRequest(request, reply, deps, trace);
      if (reply.statusCode === 200 && !reply.sent && !reply.raw.destroyed && !request.raw.aborted) {
        const token = feedback?.issue(response, trace);
        if (token) {
          reply.header('cache-control', 'no-store');
          reply.header(FEEDBACK_TOKEN_HEADER, token);
        }
      }
      return response;
    } catch (error) {
      // 未处理异常由 Fastify 转成 500，此时 reply.statusCode 还是默认 200；
      // 先标记失败，结束轨迹时写真实结果。
      failed = true;
      trace.setAttribute('httpStatus', 500);
      throw error;
    } finally {
      feedback?.close();
      if (!failed) {
        // 正常返回以框架最终状态码为准（200/429/403/400/502 等）。
        trace.setAttribute('httpStatus', reply.statusCode);
      }
      trace.end();
    }
  });
}
