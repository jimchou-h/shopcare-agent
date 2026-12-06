import { vi } from 'vitest';

/** 构造符合 use-chat 消费方式的 SSE Response 替身。 */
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
    json: async () => body
  } as unknown as Response;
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
