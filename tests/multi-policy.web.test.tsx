// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/web/App';
import type { ChatResponse } from '../src/shared/chat';
import { CHAT_ANSWER_STREAM_HEADER, type ChatStreamEvent } from '../src/shared/chat-stream';
import { sseResponse } from './support/sse-mock';

function stubChatFetch(handler: (...args: any[]) => any) {
  vi.stubGlobal('fetch', (url: string, options?: RequestInit) => {
    if (url === '/api/handoff/conversation') {
      return Promise.resolve(new Response(null, { status: 401 }));
    }
    // 句柄初始化不可用时页面按无记忆继续；这里不让它消耗本轮答复替身。
    if (url === '/api/chat/context') {
      return Promise.resolve(new Response(null, { status: 500 }));
    }
    return handler(url, options);
  });
}

const TRACE_ID = 'b'.repeat(32);

const multiResponse: ChatResponse = {
  status: 'multi_policy',
  schemaVersion: 2,
  items: [
    {
      id: 'q1',
      label: '多久发起退款',
      status: 'answered',
      answer: '验收无误后 3 个工作日内发起退款。',
      mode: 'generated',
      source: {
        id: 'faq-return-refund',
        title: '退货退款时限',
        excerpt: '商家签收退货商品并验收无误后 3 个工作日内发起退款。',
        version: '2026-01'
      }
    },
    {
      id: 'q2',
      label: '多久到账',
      status: 'insufficient_evidence',
      reason: 'missing_context',
      message: '现有政策依据不足以回答这个问题，请补充具体条件。'
    }
  ]
};

function stagedSse(response: ChatResponse): Response {
  const encoder = new TextEncoder();
  const traceId = TRACE_ID;
  const stageFrame = (sequence: number, stage: string) =>
    `data: ${JSON.stringify({ type: 'stage', sequence, stage, status: 'completed', traceId, durationMs: 2, attributes: {} })}\n\n`;
  const stages = [
    stageFrame(0, 'chat.policy_plan'),
    stageFrame(1, 'retrieval.candidates'),
    stageFrame(2, 'generation.answer')
  ].join('');
  const finalFrame = `data: ${JSON.stringify({ type: 'final', traceId, totalMs: 12, response })}\n\n`;
  let step = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (step === 0) {
        step += 1;
        controller.enqueue(encoder.encode(stages));
        return;
      }
      if (step === 1) {
        step += 1;
        setTimeout(() => {
          controller.enqueue(encoder.encode(finalFrame));
          controller.close();
        }, 60);
      }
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

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('双诉求政策问答的对话呈现', () => {
  it('整句答复的多个出处集中在同一条助手消息', async () => {
    const first = multiResponse.items[0];
    if (first.status !== 'answered') throw new Error('缺少政策出处');
    const sources = [first.source, {
      id: 'faq-refund-timeline',
title: '退款到账时间',
version: first.source.version,
      excerpt: '退款发起后，原支付渠道通常在 1–7 个工作日内退回。'
    }];
    const answer = '验收无误后 3 个工作日内发起退款。发起后通常在 1–7 个工作日内到账。';
    stubChatFetch(vi.fn().mockResolvedValue(stagedSse({
      status: 'answered', mode: 'generated', source: sources[0]!, sources, answer
    })));
    render(<App />);
    const user = userEvent.setup();
    await user.type(screen.getByLabelText('你的问题'), '退款发起和到账各要多久？');
    await user.click(screen.getByRole('button', { name: '查询' }));
    const message = await screen.findByTestId('assistant-answer');
    expect(within(message).getByTestId('answer-text')).toHaveTextContent(answer);
    const references = within(message).getByTestId('answer-source');
    expect(within(references).getByText('退货退款时限')).toBeInTheDocument();
    expect(within(references).getByText('退款到账时间')).toBeInTheDocument();
  });

  it('一段正文说明可回答的部分和缺少条件的部分，出处统一显示', async () => {
    let resolveFetch: ((value: Response) => void) | undefined;
    const fetchMock = vi.fn(
      () => new Promise<Response>((resolve) => { resolveFetch = resolve; })
    );
    stubChatFetch(fetchMock);

    render(<App />);
    const user = userEvent.setup();
    await user.type(screen.getByLabelText('你的问题'), '退款发起时限和到账时间？');
    await user.click(screen.getByRole('button', { name: '查询' }));

    expect(await screen.findByTestId('assistant-pending')).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/chat/stream',
      expect.objectContaining({
        body: JSON.stringify({ question: '退款发起时限和到账时间？', policyResponseVersion: 2 })
      })
    );

    expect(screen.getAllByText('正在生成回复…')).toHaveLength(1);
    const input = screen.getByLabelText('你的问题');
    await user.clear(input);
    await user.type(input, '换货要几天？');
    resolveFetch!(stagedSse(multiResponse));

    expect(await screen.findByTestId('multi-policy')).toBeInTheDocument();
    expect(screen.queryByTestId('assistant-pending')).not.toBeInTheDocument();
    expect(input).toHaveValue('换货要几天？');
    const card = screen.getByTestId('multi-policy');
    expect(within(card).getByTestId('answer-text')).toHaveTextContent(
      '验收无误后 3 个工作日内发起退款。关于「多久到账」，现有政策依据不足以回答这个问题，请补充具体条件。'
    );
    expect(within(card).getAllByTestId('multi-sources')).toHaveLength(1);
  });

  it('正文在终态前追加，两问重复的答案和出处只显示一次', async () => {
    const original = multiResponse.items[0];
    if (original.status !== 'answered') throw new Error('缺少已回答用例');
    const final: ChatResponse = {
      ...multiResponse,
      items: [original, { ...original, id: 'q2', label: '退款多久发起' }]
    };
    const encoder = new TextEncoder();
    let output!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({ start: (controller) => { output = controller; } });
    const send = (event: ChatStreamEvent) => output.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
    const fetchMock = vi.fn().mockResolvedValue(new Response(body, {
      headers: { 'x-shopcare-trace-id': TRACE_ID }
    }));
    stubChatFetch(fetchMock);
    render(<App />);
    const user = userEvent.setup();
    await user.type(screen.getByLabelText('你的问题'), '多久发起退款？退款多久发起？');
    await user.click(screen.getByRole('button', { name: '查询' }));
    expect(fetchMock).toHaveBeenCalledWith('/api/chat/stream', expect.objectContaining({
      headers: expect.objectContaining({ [CHAT_ANSWER_STREAM_HEADER]: '1' })
    }));

    send({ type: 'answer_delta', traceId: TRACE_ID, text: '验收无误后 ' });
    expect(await screen.findByText('验收无误后')).toBeInTheDocument();
    expect(screen.queryByTestId('multi-policy')).not.toBeInTheDocument();
    send({ type: 'answer_delta', traceId: TRACE_ID, text: '3 个工作日内发起退款。' });
    expect(await screen.findByText(original.answer)).toBeInTheDocument();
    send({ type: 'final', traceId: TRACE_ID, response: final });
    output.close();

    const bubble = await screen.findByTestId('multi-policy');
    expect(within(bubble).getByTestId('answer-text').textContent).toBe(original.answer);
    expect(within(bubble).getAllByTestId('multi-sources')).toHaveLength(1);
    expect(within(bubble).queryByText('退款多久发起')).not.toBeInTheDocument();
  });

  it('正文和终态同一批抵达时，仍在同一个无卡片段落内逐步显示', async () => {
    const answer = '退款发起后，原支付渠道通常在 1–7 个工作日内退回。跨境支付可能延长至 15 个工作日。';
    const original = multiResponse.items[0];
    if (original.status !== 'answered') throw new Error('缺少已回答用例');
    const response: ChatResponse = { status: 'answered', mode: 'generated', answer, source: original.source };
    const events: ChatStreamEvent[] = [
      { type: 'answer_delta', traceId: TRACE_ID, text: answer },
      { type: 'final', traceId: TRACE_ID, response }
    ];
    const wire = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('');
    stubChatFetch(vi.fn().mockResolvedValue(new Response(wire, {
      headers: { 'x-shopcare-trace-id': TRACE_ID }
    })));
    render(<App />);
    const user = userEvent.setup();
    const input = screen.getByLabelText('你的问题');
    const conversation = screen.getByTestId('conversation');
    Object.defineProperty(conversation, 'scrollHeight', {
      get: () => 200 + (screen.queryByTestId('answer-text')?.textContent?.length ?? 0)
    });
    await user.type(input, '退款发起后多久到账？');
    await user.click(screen.getByRole('button', { name: '查询' }));

    const paragraph = await screen.findByTestId('answer-text');
    const firstText = paragraph.textContent ?? '';
    expect(firstText).not.toBe('');
    expect(firstText.length).toBeLessThan(answer.length);
    expect(answer.startsWith(firstText)).toBe(true);
    expect(paragraph.closest('.ant-card')).toBeNull();
    expect(screen.queryByTestId('answer-source')).not.toBeInTheDocument();
    expect(input).toHaveValue('退款发起后多久到账？');
    expect(conversation.scrollTop).toBe(200 + firstText.length);

    expect(await screen.findByTestId('answer-source', {}, { timeout: 3000 })).toBeInTheDocument();
    expect(screen.getByTestId('answer-text')).toBe(paragraph);
    expect(paragraph).toHaveTextContent(answer);
    expect(conversation.scrollTop).toBe(200 + answer.length);
    await waitFor(() => expect(input).toHaveValue(''));
  });

  it('取消后迟到终态不会改写已取消的本轮消息', async () => {
    const encoder = new TextEncoder();
    let sendFinal!: () => void;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({ type: 'stage', sequence: 0, stage: 'chat.policy_plan', status: 'completed', traceId: TRACE_ID, durationMs: 2, attributes: {} })}\n\n`
          )
        );
        sendFinal = () => {
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({ type: 'final', traceId: TRACE_ID, response: multiResponse })}\n\n`
            )
          );
          controller.close();
        };
      }
    });
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      body: stream,
      headers: new Headers({ 'x-shopcare-trace-id': TRACE_ID }),
      json: async () => undefined
    } as unknown as Response);
    stubChatFetch(fetchMock);
    render(<App />);
    const user = userEvent.setup();
    await user.type(screen.getByLabelText('你的问题'), '退款多久到账？');
    await user.click(screen.getByRole('button', { name: '查询' }));
    expect(await screen.findByTestId('pending-stage')).toHaveTextContent('正在生成回复…');

    await user.click(screen.getByRole('button', { name: '取消' }));

    expect(await screen.findByTestId('request-cancelled')).toBeInTheDocument();
    // 明确在取消后才送达终态，避免测试依赖 CPU 调度与固定延迟。
    await act(async () => sendFinal());
    expect(screen.getByTestId('request-cancelled')).toBeInTheDocument();
    expect(screen.queryByTestId('assistant-pending')).not.toBeInTheDocument();
    expect(screen.queryByTestId('multi-policy')).not.toBeInTheDocument();
  });

  it('fetch 尚未返回时取消也会把占位消息收敛为已取消', async () => {
    stubChatFetch(vi.fn(() => new Promise<Response>(() => {})));
    render(<App />);
    const user = userEvent.setup();
    await user.type(screen.getByLabelText('你的问题'), '退款多久到账？');
    await user.click(screen.getByRole('button', { name: '查询' }));
    expect(await screen.findByTestId('assistant-pending')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '取消' }));

    expect(await screen.findByTestId('request-cancelled')).toBeInTheDocument();
    expect(screen.queryByTestId('assistant-pending')).not.toBeInTheDocument();
  });

  it('直答或缓存命中时占位消息直接显示正文，不伪造等待阶段', async () => {
    const answered: ChatResponse = {
      status: 'answered',
      answer: '签收后 7 天内可以申请换货。',
      mode: 'direct',
      source: {
        id: 'faq-exchange-window',
        title: '换货申请期限',
        excerpt: '顾客自签收商品之日起 7 天内可提交换货申请。',
        version: '2026-01'
      }
    };
    stubChatFetch(vi.fn().mockResolvedValue(sseResponse(answered, TRACE_ID)));
    render(<App />);
    const user = userEvent.setup();
    await user.type(screen.getByLabelText('你的问题'), '换货期限是多久？');
    await user.click(screen.getByRole('button', { name: '查询' }));

    expect(await screen.findByTestId('answer-text')).toHaveTextContent('签收后 7 天内可以申请换货。');
    expect(screen.queryByTestId('assistant-pending')).not.toBeInTheDocument();
  });
});
