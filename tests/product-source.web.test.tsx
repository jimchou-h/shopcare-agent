// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/web/App';
import type { ChatResponse } from '../src/shared/chat';

const TRACE_ID = 'c'.repeat(32);

const SPEC_EXCERPT = `型号：L1
类型：入耳式蓝牙耳机
单次续航：6 小时
充电盒总续航：24 小时
连接：蓝牙 5.3`;

const ACCESSORIES_EXCERPT =
  '原装配件：充电盒 1 个、USB-C 充电线 1 根、硅胶耳塞 3 副（S/M/L）、说明书 1 份。';

const TEMPLATE = `L1 的公开资料（目录版本 2026-12-14.1）

规格
${SPEC_EXCERPT}

${ACCESSORIES_EXCERPT}`;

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
  it('固定模板整段展示，商品出处列出规格与配件两片，含型号与资料版本', async () => {
    const response: ChatResponse = {
      status: 'answered',
      answer: TEMPLATE,
      source: {
        kind: 'product',
        id: 'product:l1:spec',
        title: 'L1 · 规格',
        excerpt: SPEC_EXCERPT,
        version: '2026-12-14.1',
        productId: 'l1',
        model: 'L1',
        sectionId: 'spec'
      },
      sources: [
        {
          kind: 'product',
          id: 'product:l1:spec',
          title: 'L1 · 规格',
          excerpt: SPEC_EXCERPT,
          version: '2026-12-14.1',
          productId: 'l1',
          model: 'L1',
          sectionId: 'spec'
        },
        {
          kind: 'product',
          id: 'product:l1:accessories',
          title: 'L1 · 原装配件',
          excerpt: ACCESSORIES_EXCERPT,
          version: '2026-12-14.1',
          productId: 'l1',
          model: 'L1',
          sectionId: 'accessories'
        }
      ]
    };
    vi.stubGlobal('fetch', (url: string) =>
      (url === '/api/handoff/conversation'
        ? Promise.resolve(new Response(null, { status: 401 }))
        : Promise.resolve(productSse(response))));

    render(<App />);
    const user = userEvent.setup();
    await user.type(screen.getByLabelText('你的问题'), 'L1 的防水等级是多少？');
    await user.click(screen.getByRole('button', { name: '查询' }));
    const message = await screen.findByTestId('assistant-answer');
    expect(within(message).getByTestId('answer-text')).toHaveTextContent('单次续航：6 小时');
    expect(within(message).getByTestId('answer-text')).toHaveTextContent(
      '原装配件：充电盒 1 个、USB-C 充电线 1 根、硅胶耳塞 3 副（S/M/L）、说明书 1 份。'
    );

    const references = within(message).getByTestId('answer-source');
    expect(references).toHaveTextContent('商品资料');
    expect(references).toHaveTextContent('L1');
    expect(references).toHaveTextContent('2026-12-14.1');
    expect(references).not.toHaveTextContent('FAQ');

    // 两片出处都在折叠区里，按规格、配件的顺序展示。
    const titles = within(references)
      .getAllByTestId('source-title')
      .map((node) => node.textContent);
    expect(titles).toEqual(['L1 · 规格', 'L1 · 原装配件']);
    expect(references).toHaveTextContent(ACCESSORIES_EXCERPT);
  });
});
