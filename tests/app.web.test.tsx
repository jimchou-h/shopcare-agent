// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/web/App';
import type { ChatResponse } from '../src/shared/chat';
import type { HandoffTicket } from '../src/shared/handoff';
import type { DemoSessionResponse } from '../src/shared/orders';
import { sseErrorResponse, sseResponse } from './support/sse-mock';
import { mockHandoffEventSources } from './support/handoff-events-mock';

function stubGlobal(name: string, handler: (...args: any[]) => any) {
  vi.stubGlobal(name, (url: string, options?: RequestInit) => {
    if (url === '/api/handoff/conversation') {
      return Promise.resolve({ ok: false, status: 401 });
    }
    // 咨询句柄初始化不参与这些用例：初始化不可用时页面按「无记忆」继续提问。
    if (url === '/api/chat/context') {
      return Promise.resolve({ ok: false, status: 500 });
    }
    return handler(url, options);
  });
}

const answered: ChatResponse = {
  status: 'answered',
  answer: '顾客自签收商品之日起 7 天内可以申请换货。',
  source: {
    id: 'faq-exchange-window',
    title: '换货申请期限',
    excerpt: '顾客自签收商品之日起 7 天内（含第 7 天）可提交换货申请，逾期不再受理。',
    version: '2026-11-26.1'
  }
};

const snapshot = (ticket: unknown) => Response.json({ ticket, messages: [], cursor: 0 });

beforeEach(() => { mockHandoffEventSources(); });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('顾客问答页面', () => {
  it('顾客刷新后直接看到模拟坐席完成回执及继续入口', async () => {
    const ticket = { ticketId: 'HT-completed', state: 'closed', closeReason: 'demo_completed', createdAt: 1, claimedAt: 2, closedAt: 3, flowKind: 'exchange', flowStep: 'declaration' };
    vi.stubGlobal('fetch', vi.fn(async () => snapshot(ticket)));
    render(<App />);
    const panel = await screen.findByTestId('handoff-current');
    expect(panel).toHaveTextContent('HT-completed');
    expect(panel).toHaveTextContent('已结束');
    expect(screen.getByRole('log')).toHaveTextContent('模拟交接已结束');
    expect(screen.getByRole('button', { name: '继续原办理' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '接单' })).not.toBeInTheDocument();
  });
  it('原摘要接续失败后移除旧确认按钮', async () => {
    const ticket = { ticketId: 'HT-expired', state: 'closed', closeReason: 'visitor_withdrew', createdAt: 1, claimedAt: null, closedAt: 2, flowKind: 'exchange', flowStep: 'confirmation' };
    const summary = { status: 'exchange_flow', outcome: 'summary', confirmationId: 'confirm-abcdefghijklmnop', expiresAt: 100, summary: { orderId: 'SC-AB12CD34EF56', productName: '演示商品', reason: 'quality', reasonLabel: '质量问题', shipping: { borneBy: 'merchant', note: '商家承担' }, sources: [] } };
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/handoff/conversation') return snapshot(ticket);
      if (url.endsWith('/actions')) return { ok: true, status: 200, json: async () => ({ outcome: 'needs_review', message: '原办理需要重新核对' }) };
      return sseResponse(summary);
    }));
    render(<App />);
    const user = userEvent.setup();
    await user.type(await screen.findByRole('textbox', { name: '发给 AI' }), '查看摘要');
    await user.click(screen.getByRole('button', { name: '发送' }));
    expect(await screen.findByRole('button', { name: '确认提交' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '继续原办理' }));
    expect(await screen.findByText('原办理需要重新核对')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '确认提交' })).not.toBeInTheDocument();
  });
  it('继续原办理展示恢复步骤，失效时只显示重新核对提示', async () => {
    const ticket = { ticketId: 'HT-resume', state: 'closed', closeReason: 'visitor_withdrew', createdAt: 1, claimedAt: null, closedAt: 2, flowKind: 'exchange', flowStep: 'declaration' };
    let valid = true;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.endsWith('/actions')) { return { ok: true,
status: 200,
json: async () => (valid
        ? { outcome: 'resumed', message: '已继续原办理', response: { status: 'exchange_flow', outcome: 'step', step: 'declaration', orderId: 'SC-AB12CD34EF56', interactionId: 'interaction-1', reason: 'quality', message: '请申报商品状态', options: ['齐全', '不齐全'] } }
        : { outcome: 'needs_review', message: '原办理需要重新核对' }) }; }
      return snapshot(ticket);
    }));
    render(<App />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: '继续原办理' }));
    expect(await screen.findByText('请申报商品状态')).toBeInTheDocument();
    valid = false;
    await user.click(screen.getByRole('button', { name: '继续原办理' }));
    expect(await screen.findByText('原办理需要重新核对')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '确认提交' })).not.toBeInTheDocument();
  });
  it('切换到新工单后，顾客页不再显示旧工单的办理反馈', async () => {
    const previous: HandoffTicket = {
      ticketId: 'HT-previous',
state: 'closed',
closeReason: 'demo_completed',
      createdAt: 1,
claimedAt: 2,
closedAt: 3,
flowKind: 'exchange',
flowStep: 'confirmation'
    };
    const events = mockHandoffEventSources();
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/handoff/conversation') return snapshot(previous);
      if (url === '/api/handoff/HT-previous/actions') {
        return Response.json({ outcome: 'needs_review', message: '原办理需要重新核对' });
      }
      throw new Error('unexpected request');
    }));

    render(<App />);
    await userEvent.setup().click(await screen.findByRole('button', { name: '继续原办理' }));
    const panel = screen.getByTestId('handoff-current');
    expect(panel).toHaveTextContent('原办理需要重新核对');

    act(() => events.emit({ type: 'ticket',
sequence: 1,
ticket: {
      ticketId: 'HT-next',
state: 'waiting',
closeReason: null,
      createdAt: 4,
claimedAt: null,
closedAt: null,
flowKind: null,
flowStep: null
    } }));
    expect(panel).toHaveTextContent('HT-next');
    expect(panel).toHaveTextContent('待接单');
    expect(panel).not.toHaveTextContent('原办理需要重新核对');
  });
  it('顾客可撤回交接并看到助手可用提示', async () => {
    const events = mockHandoffEventSources();
    let ticket: Record<string, unknown> = { ticketId: 'HT-withdraw', state: 'waiting', closeReason: null, createdAt: 1, claimedAt: null, closedAt: null, flowKind: null, flowStep: null };
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.endsWith('/actions')) {
        ticket = { ...ticket, state: 'closed', closeReason: 'visitor_withdrew', closedAt: 2 };
        return Response.json({ ticket, message: '已撤回模拟交接，可以继续使用助手。' });
      }
      return snapshot(ticket);
    }));
    render(<App />);
    await userEvent.setup().click(await screen.findByRole('button', { name: '撤回交接' }));
    expect(await screen.findByRole('textbox', { name: '发给 AI' })).toBeInTheDocument();
    act(() => events.emit({ type: 'ticket', sequence: 1, ticket }));
    expect(await screen.findByText('已撤回模拟交接，可以继续使用助手。')).toBeInTheDocument();
  });
  it('顾客可另开坐席页，并在原对话手动刷新接单和结单结果', async () => {
    let ticket: HandoffTicket = { ticketId: 'HT-test', state: 'waiting', closeReason: null, createdAt: 1, claimedAt: null, closedAt: null, flowKind: null, flowStep: null };
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/handoff/conversation') return snapshot(ticket);
      throw new Error('unexpected request');
    }));

    render(<App />);

    const agentLink = screen.getByRole('link', { name: '模拟坐席' });
    expect(agentLink).toHaveAttribute('href', '/agent');
    expect(agentLink).toHaveAttribute('target', '_blank');
    const panel = await screen.findByTestId('handoff-current');
    expect(panel).toHaveTextContent('HT-test');
    expect(panel).toHaveTextContent('待接单');
    const user = userEvent.setup();
    ticket = { ...ticket, state: 'in_progress', claimedAt: 2 };
    await user.click(screen.getByRole('button', { name: '刷新状态' }));
    expect(await screen.findByText('处理中')).toBeInTheDocument();
    ticket = { ...ticket, state: 'closed', closeReason: 'demo_completed', closedAt: 3 };
    await user.click(screen.getByRole('button', { name: '刷新状态' }));
    expect(await screen.findByText('模拟交接已结束，可以返回助手继续咨询。')).toBeInTheDocument();
    expect(panel).toHaveTextContent('HT-test');
    expect(screen.queryByRole('button', { name: '撤回交接' })).not.toBeInTheDocument();
  });
  it('顾客待接单时不能发送，并可随远端状态启用人工输入或返回 AI', async () => {
    const ticket: HandoffTicket = { ticketId: 'HT-live', state: 'waiting', closeReason: null, createdAt: 1, claimedAt: null, closedAt: null, flowKind: null, flowStep: null };
    const events = mockHandoffEventSources();
    const submit = vi.fn();
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/handoff/conversation') return Response.json({ ticket, messages: [], cursor: 1 });
      // 句柄初始化不属于本轮提交，不能计入「是否发出聊天请求」。
      if (url === '/api/chat/context') return new Response(null, { status: 500 });
      return submit(url);
    }));

    render(<App />);

    expect(await screen.findByRole('textbox', { name: '发给人工客服' })).toBeDisabled();
    await userEvent.setup().click(screen.getByRole('button', { name: '发送' }));
    expect(submit).not.toHaveBeenCalled();
    expect(screen.queryByRole('textbox', { name: '你的问题' })).not.toBeInTheDocument();

    act(() => events.emit({ type: 'ticket', sequence: 2, ticket: { ...ticket, state: 'in_progress', claimedAt: 2 } }));
    expect(screen.getByRole('textbox', { name: '发给人工客服' })).toBeEnabled();
    act(() => events.emit({ type: 'ticket', sequence: 3, ticket: { ...ticket, state: 'closed', closeReason: 'demo_completed', claimedAt: 2, closedAt: 3 } }));
    expect(screen.getByRole('textbox', { name: '发给 AI' })).toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: '发给人工客服' })).not.toBeInTheDocument();
  });
  it('聊天回执展示模拟人工编号和待接单状态', async () => {
    const ticket = { ticketId: 'HT-chat', state: 'waiting', closeReason: null, createdAt: 1, claimedAt: null, closedAt: null, flowKind: null, flowStep: null };
    vi.stubGlobal('fetch', vi.fn(async (url: string) => (url === '/api/handoff/conversation'
      ? snapshot(null)
      : sseResponse({ status: 'handoff', outcome: 'ticket', message: '模拟人工 · 待接单', ticket }))));
    render(<App />);
    const user = userEvent.setup();
    await user.type(screen.getByLabelText('你的问题'), '转人工');
    await user.click(screen.getByRole('button', { name: '查询' }));
    expect(await screen.findByTestId('handoff-message')).toHaveTextContent('模拟人工');
    expect(screen.getByTestId('handoff-message')).toHaveTextContent('待接单');
    expect(screen.getByTestId('handoff-message')).toHaveTextContent('HT-chat');
  });
  it('升级后清理旧 Key，访客直接用同源预置问答', async () => {
    const legacyKey = 'shopcare:deepseek-key';
    const otherKey = 'shopcare:unrelated-preference';
    localStorage.setItem(legacyKey, 'legacy-test-key');
    localStorage.setItem(otherKey, 'keep');
    const fetchMock = vi.fn().mockResolvedValue(sseResponse({ ...answered, mode: 'preset' }));
    stubGlobal('fetch', fetchMock);

    try {
      render(<App />);
      expect(localStorage.getItem(legacyKey)).toBeNull();
      expect(localStorage.getItem(otherKey)).toBe('keep');
      expect(screen.queryByLabelText('DeepSeek API Key')).not.toBeInTheDocument();

      const user = userEvent.setup();
      await user.type(screen.getByLabelText('你的问题'), '换货期限是多久？');
      await user.click(screen.getByRole('button', { name: '查询' }));

      expect(await screen.findByTestId('answer-mode')).toHaveTextContent('预置演示');
      expect(screen.getByTestId('source-title')).toHaveTextContent('换货申请期限');
      expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
        '/api/chat/stream',
        expect.objectContaining({ method: 'POST', body: JSON.stringify({ question: '换货期限是多久？', policyResponseVersion: 2 }) })
      );
    } finally {
      localStorage.removeItem(legacyKey);
      localStorage.removeItem(otherKey);
    }
  });

  it.each(['换货期限是多久？', '我收到货以后几天内还能申请换货？'])(
    '展示「%s」的结论与出处',
    async (question) => {
      const fetchMock = vi.fn().mockResolvedValue(sseResponse(answered));
      stubGlobal('fetch', fetchMock);

      render(<App />);
      const user = userEvent.setup();

      await user.type(screen.getByLabelText('你的问题'), question);
      await user.click(screen.getByRole('button', { name: '查询' }));

      expect(await screen.findByTestId('answer-text')).toHaveTextContent(answered.answer);
      expect(screen.getByTestId('source-title')).toHaveTextContent(answered.source.title);
      expect(screen.getByTestId('source-excerpt')).toHaveTextContent(answered.source.excerpt);

      expect(fetchMock).toHaveBeenCalledWith(
        '/api/chat/stream',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ question, policyResponseVersion: 2 })
        })
      );
    }
  );

  it('证据不足时显示补充引导且不显示出处', async () => {
    const insufficient: ChatResponse = {
      status: 'insufficient_evidence',
      message: '没有找到与这个问题对应的政策说明。请补充涉及的商品、时间或具体诉求。'
    };
    stubGlobal('fetch', vi.fn().mockResolvedValue(sseResponse(insufficient)));

    render(<App />);
    const user = userEvent.setup();

    await user.type(screen.getByLabelText('你的问题'), '会员积分怎么兑换？');
    await user.click(screen.getByRole('button', { name: '查询' }));

    expect(await screen.findByTestId('insufficient-message')).toHaveTextContent(
      insufficient.message
    );
    expect(screen.getByTestId('insufficient-message').closest('.ant-alert')).toBeNull();
    expect(screen.queryByTestId('answer-source')).not.toBeInTheDocument();
    expect(screen.queryByText(/政策依据/)).not.toBeInTheDocument();
  });

  it('空白输入被页面拒绝，修正后可提交', async () => {
    const fetchMock = vi.fn().mockResolvedValue(sseResponse(answered));
    stubGlobal('fetch', fetchMock);

    render(<App />);
    const user = userEvent.setup();
    const input = screen.getByLabelText('你的问题');

    await user.type(input, '   ');
    await user.click(screen.getByRole('button', { name: '查询' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('请输入售后问题。');
    expect(fetchMock).not.toHaveBeenCalled();

    await user.clear(input);
    await user.type(input, '换货期限是多久？');
    await user.click(screen.getByRole('button', { name: '查询' }));

    expect(await screen.findByTestId('answer-text')).toHaveTextContent(answered.answer);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('服务异常时保留原问题并支持重试成功', async () => {
    const question = '换货期限是多久？';
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('network down'))
      .mockResolvedValueOnce(sseResponse(answered));
    stubGlobal('fetch', fetchMock);

    render(<App />);
    const user = userEvent.setup();
    const input = screen.getByLabelText('你的问题');

    await user.type(input, question);
    await user.click(screen.getByRole('button', { name: '查询' }));

    expect(await screen.findByTestId('request-failed')).toHaveTextContent('请稍后重试');
    expect(input).toHaveValue(question);

    await user.click(screen.getByRole('button', { name: '重试' }));

    expect(await screen.findByTestId('answer-text')).toHaveTextContent(answered.answer);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('服务返回错误状态时提示重试', async () => {
    stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 500,
        json: async () => ({})
      })
    );

    render(<App />);
    const user = userEvent.setup();

    await user.type(screen.getByLabelText('你的问题'), '换货期限是多久？');
    await user.click(screen.getByRole('button', { name: '查询' }));

    expect(await screen.findByTestId('request-failed')).toHaveTextContent('请稍后重试');
    expect(screen.getByRole('button', { name: '重试' })).toBeInTheDocument();
  });

  it('展示服务端返回的可重试错误文案', async () => {
    stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 502,
        json: async () => ({
          status: 'upstream_error',
          message: '生成服务暂时不可用，请稍后重试。'
        })
      })
    );

    render(<App />);
    const user = userEvent.setup();

    await user.type(screen.getByLabelText('你的问题'), '换货期限是多久？');
    await user.click(screen.getByRole('button', { name: '查询' }));

    expect(await screen.findByTestId('failure-message')).toHaveTextContent(
      '生成服务暂时不可用，请稍后重试。'
    );
    expect(screen.queryByTestId('answer-source')).not.toBeInTheDocument();
  });

  it.each([
    { mode: 'direct', label: '已审核问法直答', answer: answered.answer },
    { mode: 'generated', label: 'DeepSeek 生成', answer: '模型生成的换货期限正文。' },
    { mode: 'fallback', label: '降级为预置答复', answer: answered.answer }
  ])('回答来源标记为「$label」', async ({ mode, label, answer }) => {
    stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(sseResponse({ ...answered, answer, mode }))
    );

    render(<App />);
    const user = userEvent.setup();

    await user.type(screen.getByLabelText('你的问题'), '换货期限是多久？');
    await user.click(screen.getByRole('button', { name: '查询' }));

    expect(await screen.findByTestId('answer-mode')).toHaveTextContent(label);
    expect(screen.getByTestId('answer-text')).toHaveTextContent(answer);
    expect(screen.getByTestId('source-title')).toHaveTextContent(answered.source.title);
  });

  it('转人工诉求引导领取且不展示政策出处', async () => {
    const message = '请先领取示例订单，然后重新请求模拟人工。';
    stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(sseResponse({ status: 'handoff', outcome: 'session_required', message }))
    );

    render(<App />);
    const user = userEvent.setup();

    await user.type(screen.getByLabelText('你的问题'), '退货政策我已经知道了，只想转人工');
    await user.click(screen.getByRole('button', { name: '查询' }));

    expect(await screen.findByTestId('handoff-message')).toHaveTextContent('需要演示会话');
    expect(screen.getByTestId('handoff-text')).toHaveTextContent(message);
    expect(screen.queryByTestId('answer-source')).not.toBeInTheDocument();
  });

  it('编辑草稿不会改变旧回答对应的问题', async () => {
    stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(sseResponse(answered))
    );

    render(<App />);
    const user = userEvent.setup();
    const input = screen.getByLabelText('你的问题');

    await user.type(input, '换货期限是多久？');
    await user.click(screen.getByRole('button', { name: '查询' }));
    expect(await screen.findByTestId('assistant-answer')).toBeInTheDocument();
    expect(screen.getByTestId('user-message')).toHaveTextContent('换货期限是多久？');

    await user.clear(input);
    await user.type(input, '退货期限是多久？');

    expect(screen.getByTestId('user-message')).toHaveTextContent('换货期限是多久？');
    expect(screen.getByTestId('user-message')).not.toHaveTextContent('退货期限是多久？');
  });

  it('结构不完整的回答显示重试提示', async () => {
    stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(sseErrorResponse('请稍后重试'))
    );

    render(<App />);
    const user = userEvent.setup();

    await user.type(screen.getByLabelText('你的问题'), '换货期限是多久？');
    await user.click(screen.getByRole('button', { name: '查询' }));

    expect(await screen.findByTestId('request-failed')).toHaveTextContent('请稍后重试');
    expect(screen.getByRole('button', { name: '重试' })).toBeInTheDocument();
    expect(screen.queryByTestId('answer-text')).not.toBeInTheDocument();
  });

  it('收到部分正文和 SSE 错误时保留原问题与未发送草稿，恢复后只重试原问题', async () => {
    const originalQuestion = '换货期限是多久？';
    const traceId = 'a'.repeat(32);
    const delta = '请先核对商品签收日期。';
    let upstream!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({ start: (controller) => { upstream = controller; } });
    const encoder = new TextEncoder();
    const send = (event: Record<string, unknown>) => upstream.enqueue(encoder.encode(`data: ${JSON.stringify({ ...event, traceId })}\n\n`));
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(stream, { headers: { 'x-shopcare-trace-id': traceId } }))
      .mockResolvedValueOnce(sseResponse(answered));
    stubGlobal('fetch', fetchMock);

    render(<App />);
    const user = userEvent.setup();
    const input = screen.getByLabelText('你的问题');

    await user.type(input, originalQuestion);
    await user.click(screen.getByRole('button', { name: '查询' }));
    send({ type: 'answer_delta', text: delta });

    await user.clear(input);
    await user.type(input, '退货期限是多久？');

    send({ type: 'error', error: { status: 'upstream_error', message: '生成服务暂时不可用，请稍后重试。' } });
    upstream.close();

    const failed = await screen.findByTestId('request-failed');
    expect(failed).toHaveTextContent('未完成的问题');
    expect(failed).toHaveTextContent('生成服务暂时不可用，请稍后重试。');
    expect(failed).toHaveTextContent(delta);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // 失败卡片展示实际提交的问题，输入框保留顾客后来编辑的草稿。
    expect(screen.getByTestId('failed-question')).toHaveTextContent(originalQuestion);
    expect(input).toHaveValue('退货期限是多久？');

    await user.click(screen.getByRole('button', { name: '重试' }));

    expect(await screen.findByTestId('answer-text')).toHaveTextContent(answered.answer);
    expect(input).toHaveValue('退货期限是多久？');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      '/api/chat/stream',
      expect.objectContaining({ body: JSON.stringify({ question: originalQuestion, policyResponseVersion: 2 }) })
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      '/api/chat/stream',
      expect.objectContaining({ body: JSON.stringify({ question: originalQuestion, policyResponseVersion: 2 }) })
    );
  });
});

const demoOrder = {
  orderId: 'SC-AB12CD34EF56',
  productName: '轻量通勤双肩包',
  status: '已签收'
};

const claimed: DemoSessionResponse = { status: 'claimed', order: demoOrder };

const orderFound: ChatResponse = {
  status: 'order_query',
  outcome: 'found',
  order: demoOrder
};


async function expectClaimedOrder(): Promise<void> {
  expect(await screen.findByText(demoOrder.orderId)).toBeInTheDocument();
  expect(screen.getAllByText(demoOrder.productName).length).toBeGreaterThan(0);
}

function mockOrderFetch(chatResponse: ChatResponse) {
  return vi.fn(async (url: string) => {
    if (url === '/api/demo/session') {
      return { ok: true, json: async () => claimed };
    }
    return sseResponse(chatResponse);
  });
}

describe('顾客在问答页查单', () => {
  it('领取示例订单后用快捷操作查询，页面展示单号、商品和状态', async () => {
    const fetchMock = mockOrderFetch(orderFound);
    stubGlobal('fetch', fetchMock);

    render(<App />);
    const user = userEvent.setup();

    await user.click(screen.getByRole('button', { name: '领取示例订单' }));

    await expectClaimedOrder();
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/demo/session',
      expect.objectContaining({
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}'
      })
    );

    await user.click(screen.getByRole('button', { name: '查询示例订单' }));
    expect(screen.getByLabelText('你的问题')).toHaveValue(`查订单 ${demoOrder.orderId}`);

    await user.click(screen.getByRole('button', { name: '查询' }));

    expect(await screen.findByTestId('order-id')).toHaveTextContent(demoOrder.orderId);
    expect(screen.getByTestId('order-product')).toHaveTextContent(demoOrder.productName);
    expect(screen.getByTestId('order-status')).toHaveTextContent('已签收');
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/chat/stream',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ question: `查订单 ${demoOrder.orderId}`, policyResponseVersion: 2 })
      })
    );
  });

  it('没有会话时展示领取引导并可直接领取', async () => {
    const fetchMock = mockOrderFetch({
      status: 'order_query',
      outcome: 'session_required',
      message: '请先领取示例订单，再查询订单状态。'
    });
    stubGlobal('fetch', fetchMock);

    render(<App />);
    const user = userEvent.setup();

    await user.type(screen.getByLabelText('你的问题'), '查订单 SC-AB12CD34EF56');
    await user.click(screen.getByRole('button', { name: '查询' }));

    expect(await screen.findByTestId('order-message')).toHaveTextContent(
      '请先领取示例订单，再查询订单状态。'
    );

    await user.click(screen.getByRole('button', { name: '去领取示例订单' }));
    await expectClaimedOrder();
  });

  it('查无结果时展示提示且不出现订单卡片', async () => {
    stubGlobal(
      'fetch',
      mockOrderFetch({
        status: 'order_query',
        outcome: 'not_found',
        message: '未找到可查询的订单。'
      })
    );

    render(<App />);
    const user = userEvent.setup();

    await user.type(screen.getByLabelText('你的问题'), '查订单 SC-ZZZZZZZZZZZZ');
    await user.click(screen.getByRole('button', { name: '查询' }));

    expect(await screen.findByTestId('order-message')).toHaveTextContent('未找到可查询的订单。');
    expect(screen.queryByTestId('order-card')).not.toBeInTheDocument();
  });

  it('缺单号时展示补单号提示，补充后展示订单', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        sseResponse({
          status: 'order_query',
          outcome: 'number_required',
          message: '请提供要查询的订单号，例如「查订单 SC-XXXXXXXXXXXX」。'
        } satisfies ChatResponse)
      )
      .mockResolvedValueOnce(sseResponse(orderFound));
    stubGlobal('fetch', fetchMock);

    render(<App />);
    const user = userEvent.setup();
    const input = screen.getByLabelText('你的问题');

    await user.type(input, '查订单');
    await user.click(screen.getByRole('button', { name: '查询' }));

    expect(await screen.findByTestId('order-message')).toHaveTextContent(
      '请提供要查询的订单号'
    );

    await user.clear(input);
    await user.type(input, demoOrder.orderId);
    await user.click(screen.getByRole('button', { name: '查询' }));

    expect(await screen.findByTestId('order-id')).toHaveTextContent(demoOrder.orderId);
    expect(fetchMock).toHaveBeenLastCalledWith(
      '/api/chat/stream',
      expect.objectContaining({ body: JSON.stringify({ question: demoOrder.orderId, policyResponseVersion: 2 }) })
    );
  });

  it('领取被限流时展示服务端提示并可重试', async () => {
    stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 429,
        json: async () => ({
          status: 'rate_limited',
          message: '请求过于频繁，请稍后重试。'
        })
      })
    );

    render(<App />);
    const user = userEvent.setup();

    await user.click(screen.getByRole('button', { name: '领取示例订单' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('请求过于频繁，请稍后重试。');
    expect(screen.getByRole('button', { name: '重试领取' })).toBeEnabled();
  });

  it('领取失败时展示服务端提示并可通过重试完成领取', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 503,
        json: async () => ({
          status: 'unavailable',
          message: '领取服务暂时不可用，请稍后重试。'
        })
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => claimed
      });
    stubGlobal('fetch', fetchMock);

    render(<App />);
    const user = userEvent.setup();

    await user.click(screen.getByRole('button', { name: '领取示例订单' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('领取服务暂时不可用，请稍后重试。');

    const retry = await screen.findByRole('button', { name: '重试领取' });
    await user.click(retry);

    await expectClaimedOrder();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
