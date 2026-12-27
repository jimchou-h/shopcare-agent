// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { FeedbackControl } from '../src/web/chat/feedback-control';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
it('取消和失败保留选择，重试仅提交本条凭据和原因', async () => {
  const fetcher = vi.fn().mockRejectedValueOnce(new Error()).mockResolvedValueOnce(Response.json({ status: 'recorded' }));
  vi.stubGlobal('fetch', fetcher);
  const user = userEvent.setup();
  render(<FeedbackControl token={'a'.repeat(64)} />);
  await user.click(screen.getByRole('button', { name: '未解决' }));
  expect(screen.getByRole('button', { name: '未解决', expanded: true })).toBeInTheDocument();
  expect(screen.getByRole('group', { name: '这条回复有什么问题？' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '提交反馈' })).toBeDisabled();
  await user.click(screen.getByLabelText('回答不完整'));
  await user.click(screen.getByRole('button', { name: '取消' }));
  await user.click(screen.getByRole('button', { name: '未解决' }));
  expect(screen.getByLabelText('回答不完整')).toBeChecked();
  await user.click(screen.getByRole('button', { name: '提交反馈' }));
  expect(await screen.findByText('反馈提交失败，请重试。')).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: '提交反馈' }));
  expect(await screen.findByText('已收到反馈')).toBeInTheDocument();
  expect(JSON.parse(fetcher.mock.calls[0]![1]!.body)).toEqual({ feedbackToken: 'a'.repeat(64), reason: 'incomplete' });
});

it('两条答复各自绑定 JSON 凭据，旧服务不展示入口', async () => {
  const { App } = await import('../src/web/App');
  const answer = { status: 'insufficient_evidence', message: '暂无依据' };
  let count = 0;
  type FeedbackFetch = (url: string, options?: RequestInit) => Promise<object>;
  const fetcher = vi.fn<FeedbackFetch>(async (url) => {
    if (url === '/api/chat/context' || url === '/api/handoff/conversation') return { ok: false, status: 401 };
    if (url === '/api/chat/feedback') return Response.json({ status: 'recorded' });
    count++;
    const headers = new Headers();
    if (count === 1) headers.set('x-shopcare-feedback-token', 'a'.repeat(64));
    else if (count === 2) headers.set('x-shopcare-feedback-token', 'b'.repeat(64));
    return { ok: true, body: null, headers, json: async () => answer };
  });
  vi.stubGlobal('fetch', fetcher);
  const user = userEvent.setup();
  render(<App />);
  for (const question of ['问题一', '问题二', '问题三']) {
    const input = screen.getByRole('textbox', { name: '你的问题' });
    await user.clear(input); await user.type(input, question);
    await user.click(screen.getByRole('button', { name: '查询' }));
    await screen.findAllByText('暂无依据');
  }
  const buttons = await screen.findAllByRole('button', { name: '未解决' });
  expect(buttons).toHaveLength(2);
  await user.click(buttons[0]!);
  await user.click(screen.getByLabelText('答非所问'));
  await user.click(screen.getByRole('button', { name: '提交反馈' }));
  await screen.findByText('已收到反馈');
  const feedback = fetcher.mock.calls.find(([url]) => url === '/api/chat/feedback');
  expect(JSON.parse(String(feedback?.[1]?.body))).toEqual({ feedbackToken: 'a'.repeat(64), reason: 'off_topic' });
});


it.each([429, 503, 403, 200])('反馈 %s 或无效成功响应保留选择并可重试', async (status) => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}', { status })));
  const user = userEvent.setup();
  render(<FeedbackControl token={'c'.repeat(64)} />);
  await user.click(screen.getByRole('button', { name: '未解决' }));
  await user.click(screen.getByLabelText('其他'));
  await user.click(screen.getByRole('button', { name: '提交反馈' }));
  expect(await screen.findByText('反馈提交失败，请重试。')).toBeInTheDocument();
  expect(screen.getByLabelText('其他')).toBeChecked();
  expect(screen.getByRole('button', { name: '提交反馈' })).toBeEnabled();
});

it.each([[404, '这条回复已无法评价'], [409, '这条回复已记录其他反馈']])('反馈 %s 给出明确状态', async (status, message) => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}', { status })));
  const user = userEvent.setup();
  render(<FeedbackControl token={'d'.repeat(64)} />);
  await user.click(screen.getByRole('button', { name: '未解决' }));
  await user.click(screen.getByLabelText('其他'));
  await user.click(screen.getByRole('button', { name: '提交反馈' }));
  expect(await screen.findByText(message)).toBeInTheDocument();
});

it('流回退只采用实际 JSON 响应的凭据', async () => {
  const { App } = await import('../src/web/App');
  const fetcher = vi.fn(async (url: string) => {
    if (url === '/api/chat/context' || url === '/api/handoff/conversation') return { ok: false, status: 401 };
    if (url === '/api/chat/stream') return { ok: false, status: 404, headers: new Headers({ 'x-shopcare-feedback-token': 'a'.repeat(64) }) };
    if (url === '/api/chat') return { ok: true, headers: new Headers({ 'x-shopcare-feedback-token': 'b'.repeat(64) }), json: async () => ({ status: 'insufficient_evidence', message: '暂无依据' }) };
    return Response.json({ status: 'recorded' });
  });
  vi.stubGlobal('fetch', fetcher);
  const user = userEvent.setup(); render(<App />);
  await user.type(screen.getByRole('textbox', { name: '你的问题' }), '问题');
  await user.click(screen.getByRole('button', { name: '查询' }));
  await user.click(await screen.findByRole('button', { name: '未解决' }));
  await user.click(screen.getByLabelText('其他'));
  await user.click(screen.getByRole('button', { name: '提交反馈' }));
  await screen.findByText('已收到反馈');
  const call = fetcher.mock.calls.find(([url]) => url === '/api/chat/feedback');
  expect(JSON.parse(String((call as unknown as [string, RequestInit])[1].body)).feedbackToken).toBe('b'.repeat(64));
});


it('SSE 终态凭据绑定到该轮；流中断不显示反馈', async () => {
  const { App } = await import('../src/web/App');
  let count = 0;
  const traceId = 'e'.repeat(32);
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/chat/context' || url === '/api/handoff/conversation') return { ok: false, status: 401 };
    count++;
    const event = count === 1 ? { type: 'final', traceId, feedbackToken: 'f'.repeat(64), response: { status: 'insufficient_evidence', message: '暂无依据' } } : { type: 'stage', traceId, sequence: 0, stage: 'chat.guardrail', status: 'completed', durationMs: 1 };
    return new Response(`data: ${JSON.stringify(event)}\n\n`, { headers: { 'x-shopcare-trace-id': traceId } });
  }));
  const user = userEvent.setup(); render(<App />);
  for (const [i, question] of ['第一轮', '第二轮'].entries()) {
    const input = screen.getByRole('textbox', { name: '你的问题' });
    await user.clear(input); await user.type(input, question);
    await user.click(screen.getByRole('button', { name: '查询' }));
    if (i === 0) await screen.findByRole('button', { name: '未解决' });
    else await screen.findByText('连接中断，请重试。');
  }
  expect(screen.getAllByRole('button', { name: '未解决' })).toHaveLength(1);
});

it('业务卡即使带伪造凭据也不显示反馈', async () => {
  const { App } = await import('../src/web/App');
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/chat/context' || url === '/api/handoff/conversation') return { ok: false, status: 401 };
    return { ok: true, body: null, headers: new Headers({ 'x-shopcare-feedback-token': 'a'.repeat(64) }), json: async () => ({ status: 'blocked', reason: 'off_topic', message: '不能处理' }) };
  }));
  const user = userEvent.setup(); render(<App />);
  await user.type(screen.getByRole('textbox', { name: '你的问题' }), '问题');
  await user.click(screen.getByRole('button', { name: '查询' }));
  await screen.findByText('不能处理');
  expect(screen.queryByRole('button', { name: '未解决' })).not.toBeInTheDocument();
});

it('旧反馈请求迟到只更新原消息，另一条仍可操作', async () => {
  const { App } = await import('../src/web/App');
  let resolveFeedback!: (response: Response) => void;
  let count = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/chat/context' || url === '/api/handoff/conversation') return { ok: false, status: 401 };
    if (url === '/api/chat/feedback') return new Promise<Response>((resolve) => { resolveFeedback = resolve; });
    count++;
    return { ok: true, body: null, headers: new Headers({ 'x-shopcare-feedback-token': (count === 1 ? 'a' : 'b').repeat(64) }), json: async () => ({ status: 'insufficient_evidence', message: `答复${count}` }) };
  }));
  const user = userEvent.setup(); render(<App />);
  const input = screen.getByRole('textbox', { name: '你的问题' });
  await user.type(input, '第一轮'); await user.click(screen.getByRole('button', { name: '查询' }));
  await user.click(await screen.findByRole('button', { name: '未解决' }));
  await user.click(screen.getByLabelText('其他')); await user.click(screen.getByRole('button', { name: '提交反馈' }));
  await user.type(input, '第二轮'); await user.click(screen.getByRole('button', { name: '查询' }));
  await screen.findByText('答复2');
  expect(screen.getByRole('button', { name: '未解决', expanded: true })).toBeDisabled();
  await user.click(screen.getByRole('button', { name: '未解决', expanded: false }));
  await user.click(screen.getAllByLabelText('答非所问')[1]!);
  resolveFeedback(Response.json({ status: 'recorded' }));
  expect(await screen.findByText('已收到反馈')).toBeInTheDocument();
  expect(screen.getByLabelText('答非所问')).toBeChecked();
  expect(screen.getByRole('button', { name: '提交反馈' })).toBeEnabled();
});
