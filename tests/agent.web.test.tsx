// @vitest-environment jsdom
import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { App } from '../src/web/App';
import type { HandoffTicket } from '../src/shared/handoff';
import { mockHandoffEventSources } from './support/handoff-events-mock';

const waitingTicket: HandoffTicket = {
  ticketId: 'HT-current',
state: 'waiting',
closeReason: null,
createdAt: 1,
  claimedAt: null,
closedAt: null,
flowKind: 'exchange',
flowStep: 'declaration'
};

beforeEach(() => { mockHandoffEventSources(); });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
});

it('直接打开坐席页，未领取演示订单时可返回顾客页领取', async () => {
  window.history.replaceState(null, '', '/agent');
  vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 401 })));

  render(<App />);

  expect(screen.getByRole('heading', { name: '模拟坐席' })).toBeInTheDocument();
  expect(await screen.findByText('请先在顾客页领取示例订单。')).toBeInTheDocument();
  expect(screen.getByRole('link', { name: '返回顾客页' })).toHaveAttribute('href', '/');
  expect(screen.queryByRole('button', { name: '接单' })).not.toBeInTheDocument();
});

it('有效会话暂无工单时，可返回顾客页发起转人工', async () => {
  window.history.replaceState(null, '', '/agent');
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ticket: null, messages: [], cursor: 0 })));

  render(<App />);

  expect(await screen.findByText('暂无工单，请在顾客页发起转人工。')).toBeInTheDocument();
  expect(screen.getByRole('link', { name: '返回顾客页' })).toHaveAttribute('href', '/');
  expect(screen.queryByRole('button', { name: '接单' })).not.toBeInTheDocument();
});

it('已有有效会话的空坐席页无需刷新即可看到新工单', async () => {
  window.history.replaceState(null, '', '/agent');
  const events = mockHandoffEventSources();
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ticket: null, messages: [], cursor: 0 })));

  render(<App />);
  expect(await screen.findByText('暂无工单，请在顾客页发起转人工。')).toBeInTheDocument();

  act(() => events.emit({ type: 'ticket', sequence: 1, ticket: waitingTicket }));
  expect(await screen.findByText('HT-current')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '接单' })).toBeInTheDocument();
  expect(screen.getByRole('textbox', { name: '发给顾客' })).toBeDisabled();
});

it('坐席直达可查看当前工单的原办理并接单', async () => {
  window.history.replaceState(null, '', '/agent');
  let ticket = waitingTicket;
  vi.stubGlobal('fetch', vi.fn(async (url: string, options?: RequestInit) => {
    if (url === '/api/handoff/conversation') return Response.json({ ticket, messages: [], cursor: 0 });
    if (url === '/api/handoff/HT-current/actions' && options?.method === 'POST' &&
      JSON.parse(String(options.body)).action === 'claim') {
      ticket = { ...ticket, state: 'in_progress', claimedAt: 2 };
      return Response.json({ ticket, message: '模拟坐席已接单。' });
    }
    throw new Error('未知工单请求');
  }));

  render(<App />);

  expect(await screen.findByText('HT-current')).toBeInTheDocument();
  expect(screen.getByText('换货 · 商品状态申报')).toBeInTheDocument();
  expect(screen.getByText('待接单')).toBeInTheDocument();
  await userEvent.setup().click(screen.getByRole('button', { name: '接单' }));
  expect(await screen.findByText('处理中')).toBeInTheDocument();
});

it('坐席可查看退货工单正在选择订单', async () => {
  window.history.replaceState(null, '', '/agent');
  const ticket = { ...waitingTicket, flowKind: 'return', flowStep: 'order' };
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/handoff/conversation') return Response.json({ ticket, messages: [], cursor: 0 });
    return new Response(null, { status: 404 });
  }));
  render(<App />);

  expect(await screen.findByText('退货 · 选择订单')).toBeVisible();
  expect(screen.getByRole('button', { name: '接单' })).toBeEnabled();
});

it('坐席接单反馈只显示在发起工单，实时切换到下一张时消失', async () => {
  window.history.replaceState(null, '', '/agent');
  const events = mockHandoffEventSources();
  const accepted: HandoffTicket = { ...waitingTicket, state: 'in_progress', claimedAt: 2 };
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/handoff/conversation') return Response.json({ ticket: waitingTicket, messages: [], cursor: 1 });
    if (url === '/api/handoff/HT-current/actions') return Response.json({ ticket: accepted, message: '模拟坐席已接单。' });
    throw new Error('未知工单请求');
  }));

  render(<App />);
  await userEvent.setup().click(await screen.findByRole('button', { name: '接单' }));
  expect(await screen.findByText('模拟坐席已接单。')).toBeInTheDocument();

  act(() => events.emit({ type: 'ticket', sequence: 2, ticket: { ...accepted, state: 'closed', closeReason: 'visitor_withdrew', closedAt: 3 } }));
  expect(screen.getByText('顾客已撤回交接。')).toBeInTheDocument();
  expect(screen.queryByText('模拟坐席已接单。')).not.toBeInTheDocument();

  act(() => events.emit({ type: 'ticket', sequence: 3, ticket: { ...waitingTicket, ticketId: 'HT-next', createdAt: 4 } }));
  expect(await screen.findByText('HT-next')).toBeInTheDocument();
  expect(screen.getByText('待接单')).toBeInTheDocument();
  expect(screen.queryByText('模拟坐席已接单。')).not.toBeInTheDocument();
});

it.each([
  [200, '模拟坐席已接单。'],
  [409, '工单状态已变化，请查看刷新后的状态。'],
  [503, '操作暂时无法完成，请查看状态后重试。']
] as const)('切到新工单后，旧接单响应 %i 不显示反馈', async (status, feedback) => {
  window.history.replaceState(null, '', '/agent');
  const events = mockHandoffEventSources();
  let current = waitingTicket;
  let cursor = 1;
  let respond: (response: Response) => void = () => {};
  const pendingResponse = new Promise<Response>((resolve) => { respond = resolve; });
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/handoff/conversation') return Response.json({ ticket: current, messages: [], cursor });
    if (url === '/api/handoff/HT-current/actions') return pendingResponse;
    throw new Error('未知工单请求');
  }));

  render(<App />);
  await userEvent.setup().click(await screen.findByRole('button', { name: '接单' }));
  current = { ...waitingTicket, ticketId: 'HT-next', createdAt: 4 };
  cursor = 3;
  act(() => {
    events.emit({ type: 'ticket', sequence: 2, ticket: { ...waitingTicket, state: 'closed', closeReason: 'visitor_withdrew', closedAt: 3 } });
    events.emit({ type: 'ticket', sequence: 3, ticket: current });
  });
  expect(await screen.findByText('HT-next')).toBeInTheDocument();

  await act(async () => {
    respond(status === 200
      ? Response.json({ ticket: { ...waitingTicket, state: 'in_progress', claimedAt: 2 }, message: feedback })
      : new Response(null, { status }));
  });
  expect(screen.getByText('HT-next')).toBeInTheDocument();
  expect(screen.getByText('待接单')).toBeInTheDocument();
  expect(screen.queryByText(feedback)).not.toBeInTheDocument();
});

it('结束交接要经过确认，结单后工单只读', async () => {
  window.history.replaceState(null, '', '/agent');
  // jsdom 不支持弹窗测量滚动条时读取伪元素样式。
  const readStyle = window.getComputedStyle.bind(window);
  vi.spyOn(window, 'getComputedStyle').mockImplementation((element) => readStyle(element));
  let ticket: HandoffTicket = { ...waitingTicket, state: 'in_progress', claimedAt: 2 };
  const close = vi.fn(() => {
    ticket = { ...ticket, state: 'closed', closeReason: 'demo_completed', closedAt: 3 };
    return Response.json({ ticket, message: '模拟交接已结束，可以返回助手继续咨询。' });
  });
  vi.stubGlobal('fetch', vi.fn(async (url: string, options?: RequestInit) => {
    if (url === '/api/handoff/conversation') return Response.json({ ticket, messages: [], cursor: 0 });
    if (url === '/api/handoff/HT-current/actions' && options?.method === 'POST' &&
      JSON.parse(String(options.body)).action === 'close') return close();
    throw new Error('未知工单请求');
  }));

  render(<App />);
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: '结束交接' }));
  const dialog = within(await screen.findByRole('dialog', { name: '结束这次交接？' }));
  await user.click(dialog.getByRole('button', { name: '取消' }));
  expect(close).not.toHaveBeenCalled();
  expect(screen.getByText('处理中')).toBeInTheDocument();

  await user.click(screen.getByRole('button', { name: '结束交接' }));
  const reopened = within(await screen.findByRole('dialog', { name: '结束这次交接？' }));
  await user.click(reopened.getByRole('button', { name: '确认结束' }));
  expect(await screen.findByText('已结束')).toBeInTheDocument();
  expect(screen.getByText('模拟坐席完成')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '结束交接' })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '接单' })).not.toBeInTheDocument();
});
