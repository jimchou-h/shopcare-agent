// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/web/App';
import type { ChatResponse } from '../src/shared/chat';
import { sseResponse } from './support/sse-mock';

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
  it('提交后同一条助手消息先显示真实阶段，再显示两段已校验正文', async () => {
    let resolveFetch: ((value: Response) => void) | undefined;
    const fetchMock = vi.fn(
      () => new Promise<Response>((resolve) => { resolveFetch = resolve; })
    );
    vi.stubGlobal('fetch', fetchMock);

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

    resolveFetch!(stagedSse(multiResponse));

    expect(await screen.findByTestId('pending-stage')).toHaveTextContent('生成答复');
    expect(await screen.findByTestId('multi-policy')).toBeInTheDocument();
    expect(screen.queryByTestId('assistant-pending')).not.toBeInTheDocument();
    const card = screen.getByTestId('multi-policy');
    expect(within(card).getByTestId('multi-item-q1')).toHaveTextContent('验收无误后 3 个工作日内发起退款。');
    expect(within(card).getByTestId('multi-item-q2')).toHaveTextContent('请补充具体条件');
    expect(within(card).getAllByTestId('multi-sources')).toHaveLength(1);
  });

  it('取消后迟到终态不会改写已取消的本轮消息', async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({ type: 'stage', sequence: 0, stage: 'chat.policy_plan', status: 'completed', traceId: TRACE_ID, durationMs: 2, attributes: {} })}\n\n`
          )
        );
        // 终态故意迟到：取消后它只能被丢弃，不能改写已取消的本轮消息。
        setTimeout(() => {
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({ type: 'final', traceId: TRACE_ID, response: multiResponse })}\n\n`
            )
          );
          controller.close();
        }, 1500);
      }
    });
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      body: stream,
      headers: new Headers({ 'x-shopcare-trace-id': TRACE_ID }),
      json: async () => undefined
    } as unknown as Response);
    vi.stubGlobal('fetch', fetchMock);
    render(<App />);
    const user = userEvent.setup();
    await user.type(screen.getByLabelText('你的问题'), '退款多久到账？');
    await user.click(screen.getByRole('button', { name: '查询' }));
    expect(await screen.findByTestId('pending-stage')).toHaveTextContent('拆分政策问题');

    await user.click(screen.getByRole('button', { name: '取消' }));

    expect(await screen.findByTestId('request-cancelled')).toBeInTheDocument();
    expect(screen.queryByTestId('assistant-pending')).not.toBeInTheDocument();
    expect(screen.queryByTestId('multi-policy')).not.toBeInTheDocument();
  });

  it('fetch 尚未返回时取消也会把占位消息收敛为已取消', async () => {
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => {})));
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
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(sseResponse(answered, TRACE_ID)));
    render(<App />);
    const user = userEvent.setup();
    await user.type(screen.getByLabelText('你的问题'), '换货期限是多久？');
    await user.click(screen.getByRole('button', { name: '查询' }));

    expect(await screen.findByTestId('answer-text')).toHaveTextContent('签收后 7 天内可以申请换货。');
    expect(screen.queryByTestId('assistant-pending')).not.toBeInTheDocument();
  });
});
