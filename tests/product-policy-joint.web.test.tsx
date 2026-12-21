// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/web/App';
import type { ChatResponse } from '../src/shared/chat';

const TRACE_ID = 'd'.repeat(32);

function sse(response: ChatResponse): Response {
  const encoder = new TextEncoder();
  const frame = `data: ${JSON.stringify({ type: 'final', traceId: TRACE_ID, totalMs: 9, response })}\n\n`;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(frame));
      controller.close();
    }
  });
  return {
    ok: true,
    status: 200,
    body,
    headers: new Headers({ 'x-shopcare-trace-id': TRACE_ID }),
    json: async () => undefined
  } as unknown as Response;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('商品与政策联合答复的对话呈现', () => {
  it('一条消息同时展开商品资料与政策依据两类出处', async () => {
    const response: ChatResponse = {
      status: 'answered',
      answer:
        'L1的规格：型号：L1；单次续航：6 小时\nL1的原装配件：USB-C 充电线 1 根。退货需保持配件齐全。',
      source: {
        kind: 'product',
        id: 'product:l1:spec',
        title: 'L1 · 规格',
        excerpt: '型号：L1\n单次续航：6 小时',
        version: '2026-12-13.1',
        productId: 'l1',
        model: 'L1',
        sectionId: 'spec'
      },
      sources: [
        {
          kind: 'product',
          id: 'product:l1:spec',
          title: 'L1 · 规格',
          excerpt: '型号：L1\n单次续航：6 小时',
          version: '2026-12-13.1',
          productId: 'l1',
          model: 'L1',
          sectionId: 'spec'
        },
        {
          kind: 'product',
          id: 'product:l1:accessories',
          title: 'L1 · 原装配件',
          excerpt: 'L1 原装配件包括：USB-C 充电线 1 根。',
          version: '2026-12-13.1',
          productId: 'l1',
          model: 'L1',
          sectionId: 'accessories'
        },
        {
          id: 'faq-return-condition',
          title: '退货商品条件',
          excerpt: '退货商品应保持完好，配件、赠品及原包装齐全。',
          version: '2026-12-02.1'
        }
      ]
    };
    vi.stubGlobal('fetch', (url: string) =>
      (url === '/api/handoff/conversation'
        ? Promise.resolve(new Response(null, { status: 401 }))
        : Promise.resolve(sse(response))));

    render(<App />);
    const user = userEvent.setup();
    await user.type(screen.getByLabelText('你的问题'), 'L1 的充电线丢了还能退货吗？');
    await user.click(screen.getByRole('button', { name: '查询' }));
    const message = await screen.findByTestId('assistant-answer');
    const references = within(message).getByTestId('answer-source');
    expect(references).toHaveTextContent('政策依据');
    const items = within(references).getAllByTestId('source-title');
    expect(items.map((item) => item.textContent).join(' ')).toContain('L1 · 规格');
    expect(items.map((item) => item.textContent).join(' ')).toContain('L1 · 原装配件');
    expect(items.map((item) => item.textContent).join(' ')).toContain('退货商品条件');
  });
});
