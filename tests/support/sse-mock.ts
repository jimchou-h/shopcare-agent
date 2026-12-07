import { vi } from 'vitest';

function sseResponseFromFrames(frames: string, traceId: string): Response {
  const encoder = new TextEncoder();
  let index = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index >= frames.length) {
        controller.close();
        return;
      }
      controller.enqueue(encoder.encode(frames.slice(index, index + 48)));
      index += 48;
    }
  });
  return {
    ok: true,
    status: 200,
    body: stream,
    headers: new Headers({ 'x-shopcare-trace-id': traceId }),
    json: async () => undefined
  } as unknown as Response;
}

/** 构造符合 use-chat 消费方式的 SSE 成功响应替身。 */
export function sseResponse(body: unknown, traceId = 'a'.repeat(32)): Response {
  const frames = [
    `data: ${JSON.stringify({
      type: 'stage',
      sequence: 0,
      stage: 'chat.guardrail',
      status: 'completed',
      traceId,
      durationMs: 1,
      attributes: { decision: 'allow' }
    })}\n\n`,
    `data: ${JSON.stringify({ type: 'final', traceId, totalMs: 8, response: body })}\n\n`
  ].join('');
  return sseResponseFromFrames(frames, traceId);
}

/** 构造服务端错误事件的 SSE 替身，用于不可解析响应与上游故障场景。 */
export function sseErrorResponse(message: string, traceId = 'a'.repeat(32)): Response {
  const frame = `data: ${JSON.stringify({
    type: 'error',
    traceId,
    error: { status: 'upstream_error', message }
  })}\n\n`;
  return sseResponseFromFrames(frame, traceId);
}

/** 把返回 ChatResponse 的 fetch mock 包装成 SSE 响应。 */
export function asStreamMock(original: unknown): unknown {
  const fn = original as (...args: unknown[]) => Promise<unknown>;
  return vi.fn(async (...args: unknown[]) => {
    const result = await fn(...args);
    if (typeof result === 'object' && result !== null && 'json' in result) {
      const response = result as { json: () => Promise<unknown> };
      return sseResponse(await response.json());
    }
    return result;
  });
}
