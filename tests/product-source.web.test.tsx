// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/web/App';
import type { ChatResponse } from '../src/shared/chat';

const TRACE_ID = 'c'.repeat(32);

function productSse(response: ChatResponse): Response {
  const encoder = new TextEncoder();
  const finalFrame = `data: ${JSON.stringify({ type: 'final', traceId: TRACE_ID, totalMs: 8, response })}\n\n`;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(finalFrame));
      controller.close();
    }
  });
  return {
    ok: true,
    status: 200,
    body: stream,
    headers: new Headers({ 'x-shopcare-trace-id': TRACE_ID }),
    json: async () => undefined
  } as unknown as Response;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('商品资料出处的对话呈现', () => {
  it('助手消息按商品资料展示出处，含型号与资料版本', async () => {
    const response: ChatResponse = {
      status: 'answered',
      answer: 'L1的原装配件：L1 原装配件包括：充电盒 1 个、USB-C 充电线 1 根。',
      source: {
        kind: 'product',
        id: 'product:l1:accessories',
        title: 'L1 · 原装配件',
        excerpt: 'L1 原装配件包括：充电盒 1 个、USB-C 充电线 1 根。',
        version: '2026-12-13.1',
        productId: 'l1',
        model: 'L1',
        sectionId: 'accessories'
      }
    };
    vi.stubGlobal('fetch', (url: string) =>
      url === '/api/handoff/conversation'
        ? Promise.resolve(new Response(null, { status: 401 }))
        : Promise.resolve(productSse(response)));

    render(<App />);
    const user = userEvent.setup();
    await user.type(screen.getByLabelText('你的问题'), 'L1 的原装配件有哪些？');
    await user.click(screen.getByRole('button', { name: '查询' }));
    const message = await screen.findByTestId('assistant-answer');
    const references = within(message).getByTestId('answer-source');
    expect(references).toHaveTextContent('商品资料');
    expect(references).toHaveTextContent('L1');
    expect(references).toHaveTextContent('2026-12-13.1');
    expect(references).not.toHaveTextContent('FAQ');
  });
});
