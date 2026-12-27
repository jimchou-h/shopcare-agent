// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import type { HandoffMessage, HandoffTicket } from '../src/shared/handoff';
import { HandoffHistory } from '../src/web/handoff/handoff-history';
import { HandoffTranscript } from '../src/web/handoff/handoff-transcript';

const closedTicket: HandoffTicket = {
  ticketId: 'HT-earlier',
state: 'closed',
createdAt: 1,
claimedAt: 2,
closedAt: 6,
  closeReason: 'demo_completed',
flowKind: null,
flowStep: null
};

function message(sequence: number, text: string, sender: HandoffMessage['sender'] = 'agent'): HandoffMessage {
  return {
    ticketId: closedTicket.ticketId, messageId: `HM-${sequence}`, sequence, sentAt: sequence, sender, text
  };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('顾客查看已结束工单的只读记录，当前人工输入保持可用', async () => {
  const fetchHistory = vi.fn(async (url: string) => {
    if (url === '/api/handoff/history') {
      return Response.json({ tickets: [closedTicket], nextCursor: null });
    }
    if (url === '/api/handoff/HT-earlier/messages') {
      return Response.json({ messages: [message(3, 'A 已核对。')], nextCursor: null });
    }
    return new Response(null, { status: 404 });
  });
  vi.stubGlobal('fetch', fetchHistory);
  const user = userEvent.setup();
  const onReadHistory = vi.fn();
  render(
    <>
      <HandoffHistory currentTicketId="HT-current" onReadHistory={onReadHistory} />
      <textarea aria-label="发给人工客服" />
    </>
  );

  await user.click(screen.getByRole('button', { name: '查看历史工单' }));
  await user.click(await screen.findByRole('button', { name: '查看工单 HT-earlier' }));

  const history = screen.getByRole('region', { name: '工单 HT-earlier 的只读记录' });
  expect(await within(history).findByText('A 已核对。')).toBeVisible();
  expect(within(history).getByText('模拟坐席完成')).toBeVisible();
  expect(within(history).queryByRole('textbox')).not.toBeInTheDocument();
  expect(screen.getByRole('textbox', { name: '发给人工客服' })).toBeEnabled();
  expect(onReadHistory).toHaveBeenCalledOnce();
  expect(fetchHistory.mock.calls.map(([url]) => url)).toEqual([
    '/api/handoff/history', '/api/handoff/HT-earlier/messages'
  ]);
});

it('顾客可分页查看旧工单，并按服务端顺序回读更早的消息', async () => {
  const later = { ...closedTicket, ticketId: 'HT-later' };
  const fetchHistory = vi.fn(async (url: string) => {
    switch (url) {
      case '/api/handoff/history':
        return Response.json({ tickets: [later], nextCursor: later.ticketId });
      case '/api/handoff/history?before=HT-later':
        return Response.json({ tickets: [closedTicket], nextCursor: null });
      case '/api/handoff/HT-earlier/messages':
        return Response.json({ messages: [message(5, '稍后回复')], nextCursor: 5 });
      case '/api/handoff/HT-earlier/messages?before=5':
        return Response.json({ messages: [message(3, '顾客先询问', 'customer')], nextCursor: null });
      default:
        return new Response(null, { status: 404 });
    }
  });
  vi.stubGlobal('fetch', fetchHistory);
  const user = userEvent.setup();
  render(<HandoffHistory currentTicketId="HT-current" />);

  await user.click(screen.getByRole('button', { name: '查看历史工单' }));
  await user.click(await screen.findByRole('button', { name: '更早的工单' }));
  await user.click(await screen.findByRole('button', { name: '查看工单 HT-earlier' }));
  await user.click(await screen.findByRole('button', { name: '更早的人工消息' }));

  expect(await screen.findByText('顾客先询问')).toBeVisible();
  const transcript = screen.getByRole('region', { name: '工单 HT-earlier 的只读记录' });
  const messages = within(within(transcript).getByRole('list', { name: '人工消息' })).getAllByRole('listitem');
  expect(messages.map((item) => item.textContent)).toEqual(['顾客顾客先询问', '人工客服稍后回复']);
  expect(screen.queryByRole('button', { name: '更早的工单' })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '更早的人工消息' })).not.toBeInTheDocument();
});

it('当前工单沿用已有消息，较早页面读取失败时可重试', async () => {
  const visibleMessages = Array.from({ length: 50 }, (_, index) => message(index + 10, `最近消息 ${index + 1}`));
  const failPage = async () => new Response(null, { status: 503 });
  const fetchPage = vi.fn<(url: string) => Promise<Response>>(failPage)
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ messages: [message(2, '较早消息', 'customer')], nextCursor: null }));
  vi.stubGlobal('fetch', fetchPage);
  const user = userEvent.setup();
  const onReadHistory = vi.fn();
  render(<HandoffTranscript ticketId={closedTicket.ticketId} liveMessages={visibleMessages} onReadHistory={onReadHistory} />);

  expect(screen.getByText('最近消息 50')).toBeVisible();
  expect(fetchPage).not.toHaveBeenCalled();
  const earlier = screen.getByRole('button', { name: '更早的人工消息' });
  await user.click(earlier);
  expect(await screen.findByRole('alert')).toHaveTextContent('请重试');
  expect(screen.getByText('最近消息 50')).toBeVisible();
  await user.click(earlier);
  expect(await screen.findByText('较早消息')).toBeVisible();

  const messages = within(screen.getByRole('list', { name: '人工消息' })).getAllByRole('listitem');
  expect(messages[0]).toHaveTextContent('较早消息');
  expect(messages.at(-1)).toHaveTextContent('最近消息 50');
  expect(onReadHistory).toHaveBeenCalledTimes(2);
  expect(fetchPage.mock.calls.map(([url]) => url)).toEqual([
    '/api/handoff/HT-earlier/messages?before=10', '/api/handoff/HT-earlier/messages?before=10'
  ]);
});

it('访问历史记录时发现会话失效会清掉旧工单和已读取内容', async () => {
  const fetchHistory = vi.fn(async (url: string) => {
    if (url === '/api/handoff/history') {
      return Response.json({ tickets: [closedTicket], nextCursor: null });
    }
    if (url === '/api/handoff/HT-earlier/messages') {
      return Response.json({ messages: [message(3, '本会话的私有人工记录。')], nextCursor: 3 });
    }
    return new Response(null, { status: 401 });
  });
  vi.stubGlobal('fetch', fetchHistory);
  const refreshSession = vi.fn();
  const user = userEvent.setup();
  render(<HandoffHistory currentTicketId="HT-current" onSessionExpired={refreshSession} />);

  await user.click(screen.getByRole('button', { name: '查看历史工单' }));
  await user.click(await screen.findByRole('button', { name: '查看工单 HT-earlier' }));
  expect(await screen.findByText('本会话的私有人工记录。')).toBeVisible();
  await user.click(screen.getByRole('button', { name: '更早的人工消息' }));
  expect(await screen.findByText('演示会话已失效。')).toBeVisible();
  expect(screen.queryByText('本会话的私有人工记录。')).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '查看工单 HT-earlier' })).not.toBeInTheDocument();
  expect(refreshSession).toHaveBeenCalledOnce();
});
