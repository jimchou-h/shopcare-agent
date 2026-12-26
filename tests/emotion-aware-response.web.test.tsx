// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/web/App';
import { chatResponseSchema } from '../src/shared/chat';
import { chatFinalEventSchema, TRACE_HEADER } from '../src/shared/chat-stream';
import { FEEDBACK_TOKEN_HEADER } from '../src/shared/feedback';

const TRACE_ID = 'e'.repeat(32);
const T0 = Date.UTC(2026, 11, 25, 10, 0, 0);
const FRUSTRATION_MESSAGE = '抱歉让你费心了。';
const ANGER_MESSAGE = '很抱歉给你带来不好的体验。';
const ANSWER = '退款一般 1–7 个工作日到账。跨境支付最长 15 个工作日。';
const SOURCE = {
  id: 'faq-refund-timeline',
  title: '退款到账时间',
  excerpt: '退款发起后，原支付渠道通常在 1–7 个工作日内退回；跨境支付可能延长至 15 个工作日。',
  version: '2026-12-02.1'
};
const ORDER_ID = 'SC-AB12CD34EF56';

type Transport = 'json-fallback' | 'json-inline' | 'sse';

function answeredPayload(supportMessage?: string): Record<string, unknown> {
  return {
    status: 'answered',
    answer: ANSWER,
    source: SOURCE,
    mode: 'generated',
    ...(supportMessage ? { supportMessage } : {})
  };
}

function sseResponse(payload: Record<string, unknown>, withDeltas = false): Response {
  const events: Array<Record<string, unknown>> = [
    {
      type: 'stage',
      sequence: 0,
      stage: 'chat.route',
      status: 'completed',
      traceId: TRACE_ID,
      durationMs: 1,
      attributes: { capability: 'policy' }
    }
  ];
  if (withDeltas) {
    events.push(
      { type: 'answer_delta', traceId: TRACE_ID, text: '退款一般 1–7 个工作日到账。' },
      { type: 'answer_delta', traceId: TRACE_ID, text: '跨境支付最长 15 个工作日。' }
    );
  }
  events.push({ type: 'final', traceId: TRACE_ID, totalMs: 5, response: payload });
  const body = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('');
  const final = events.at(-1)!;
  expect(chatFinalEventSchema.safeParse(final).success).toBe(true);
  return new Response(body, {
    status: 200,
    headers: {
      'content-type': 'text/event-stream',
      [TRACE_HEADER]: TRACE_ID
    }
  });
}

function stubFetch(transport: Transport, payload: Record<string, unknown>, withDeltas = false) {
  expect(chatResponseSchema.safeParse(payload).success).toBe(true);
  const feedbackHeaders = new Headers({ [FEEDBACK_TOKEN_HEADER]: 'f'.repeat(64) });
  const fetchMock = vi.fn(async (url: string) => {
    if (url === '/api/handoff/conversation') return new Response(null, { status: 401 });
    if (url === '/api/chat/context') return new Response(null, { status: 500 });
    if (url === '/api/demo/session') {
      return {
        ok: true,
        json: async () => ({
          status: 'claimed',
          order: { orderId: ORDER_ID, productName: '轻量通勤双肩包', status: '已签收' }
        })
      };
    }
    if (url === '/api/chat/stream') {
      if (transport === 'json-fallback') return new Response(null, { status: 404 });
      if (transport === 'json-inline') {
        return {
          ok: true,
          body: null,
          headers: feedbackHeaders,
          json: async () => payload
        };
      }
      return sseResponse(payload, withDeltas);
    }
    if (url === '/api/chat') {
      return { ok: true, headers: feedbackHeaders, json: async () => payload };
    }
    throw new Error(`unexpected request: ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

async function submitQuestion(question: string): Promise<void> {
  const user = userEvent.setup();
  await user.type(screen.getByLabelText('你的问题'), question);
  await user.click(screen.getByRole('button', { name: '查询' }));
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('当轮情绪短句的页面展示', () => {
  it.each([
    ['json-fallback', FRUSTRATION_MESSAGE, '等了好久，退款多久到账？'],
    ['json-inline', ANGER_MESSAGE, '太气人了，退款多久到账？'],
    ['sse', FRUSTRATION_MESSAGE, '等了好久，退款多久到账？'],
    ['sse', ANGER_MESSAGE, '太气人了，退款多久到账？']
  ] as const)('%s 政策答复只展示一次固定短句且正文/出处不变', async (transport, message, question) => {
    stubFetch(transport, answeredPayload(message), transport === 'sse');
    render(<App />);
    await submitQuestion(question);

    const support = await screen.findByText(message);
    expect(screen.getAllByText(message)).toHaveLength(1);
    expect(screen.getAllByText(ANSWER)).toHaveLength(1);
    expect(screen.getByTestId('answer-source')).toBeInTheDocument();
    expect(document.querySelectorAll('[data-testid="support-message"]')).toHaveLength(1);
    // 短句位于正文之后、出处之前的同一段展示内。
    const answer = screen.getByTestId('answer-text');
    expect(answer.compareDocumentPosition(support)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    const source = screen.getByTestId('answer-source');
    expect(support.compareDocumentPosition(source)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    // 流式增量里没有短句模板，最终仅渲染一次。
    const streamed = screen.getByTestId('answer-text').textContent ?? '';
    expect(streamed).toContain('退款一般 1–7 个工作日到账。');
    expect(streamed).not.toContain(message);
  });

  it.each(['json-fallback', 'sse'] as const)('%s 查单成功只展示一次短句', async (transport) => {
    const payload = {
      status: 'order_query',
      outcome: 'found',
      order: { orderId: ORDER_ID, productName: '轻量通勤双肩包', status: '已签收' },
      supportMessage: ANGER_MESSAGE
    };
    stubFetch(transport, payload);
    render(<App />);
    await submitQuestion('太气人了，帮我看看订单状态');

    expect(await screen.findByTestId('order-card')).toBeInTheDocument();
    expect(await screen.findByText(ANGER_MESSAGE)).toBeInTheDocument();
    expect(screen.getAllByText(ANGER_MESSAGE)).toHaveLength(1);
    expect(screen.getAllByTestId('support-message')).toHaveLength(1);
  });

  it.each(['json-fallback', 'sse'] as const)('%s 中性/满意不带短句', async (transport) => {
    stubFetch(transport, answeredPayload());
    render(<App />);
    await submitQuestion('退款多久到账？');
    expect(await screen.findByTestId('answer-text')).toBeInTheDocument();
    expect(screen.queryByTestId('support-message')).not.toBeInTheDocument();
    expect(screen.queryByText(FRUSTRATION_MESSAGE)).not.toBeInTheDocument();
    expect(screen.queryByText(ANGER_MESSAGE)).not.toBeInTheDocument();
  });

  it.each([
    [
      'complaint',
      { status: 'conversation', kind: 'complaint', message: '抱歉让你有不好的体验。可以说说具体问题，或回复“转人工”联系模拟坐席。' }
    ],
    [
      'clarify',
      { status: 'insufficient_evidence', message: '现有政策依据不足以回答这个问题，请补充具体条件。' }
    ],
    [
      'blocked',
      { status: 'blocked', reason: 'prompt_injection', message: '我可以帮你查询订单、办理换货或解答售后政策。' }
    ],
    [
      'handoff',
      {
        status: 'handoff',
        outcome: 'ticket',
        message: '模拟人工 · 待接单',
        ticket: {
          ticketId: 'T-1',
          state: 'waiting',
          closeReason: null,
          createdAt: T0,
          claimedAt: null,
          closedAt: null,
          flowKind: null,
          flowStep: null
        }
      }
    ],
    [
      'order-miss',
      { status: 'order_query', outcome: 'not_found', message: '未找到可查询的订单。' }
    ],
    [
      'multi-policy',
      {
        status: 'multi_policy',
        schemaVersion: 2,
        supportMessage: FRUSTRATION_MESSAGE,
        items: [
          { id: 'q1', label: '退款', status: 'answered', answer: ANSWER, source: SOURCE, mode: 'generated' },
          { id: 'q2', label: '退货', status: 'insufficient_evidence', message: '现有政策依据不足以回答这个问题。', reason: 'no_evidence' }
        ]
      }
    ]
  ] as const)('%s 排除路径不展示任何安抚短句', async (_name, payload) => {
    stubFetch('sse', payload as unknown as Record<string, unknown>);
    render(<App />);
    await submitQuestion('测试排除路径');
    expect(await screen.findByTestId('conversation')).toBeInTheDocument();
    expect(screen.queryByTestId('support-message')).not.toBeInTheDocument();
    expect(screen.queryByText(FRUSTRATION_MESSAGE)).not.toBeInTheDocument();
    expect(screen.queryByText(ANGER_MESSAGE)).not.toBeInTheDocument();
  });
});
