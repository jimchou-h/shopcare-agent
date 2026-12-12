// @vitest-environment jsdom
import { act, cleanup, render, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import type { HandoffMessage, HandoffSender, HandoffTicket } from '../src/shared/handoff';
import { App } from '../src/web/App';
import { mockHandoffEventSources } from './support/handoff-events-mock';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

it('两页人工收发呈现相同的已脱敏正文和顺序，提交回执与事件仅显示一次', async () => {
  const ticket: HandoffTicket = {
    ticketId: 'HT-messages', state: 'in_progress', createdAt: 1, claimedAt: 2, closedAt: null,
    closeReason: null, flowKind: null, flowStep: null
  };
  const events = mockHandoffEventSources();
  const saved: HandoffMessage[] = [];
  const endpoints = new Map<string, HandoffSender>([
    ['/api/handoff/HT-messages/messages', 'customer'],
    ['/api/agent/handoff/HT-messages/messages', 'agent']
  ]);
  const fetchMock = vi.fn(async (url: string, options?: RequestInit) => {
    if (url === '/api/handoff/conversation') return Response.json({ ticket, messages: [], cursor: 1 });
    const sender = endpoints.get(url);
    if (sender && options?.method === 'POST') {
      const { text, clientMessageId } = JSON.parse(String(options.body));
      expect(clientMessageId).toMatch(/^[A-Za-z0-9_-]{1,64}$/u);
      const message = {
        ticketId: ticket.ticketId,
        messageId: `msg-${saved.length + 1}`,
        sequence: saved.length + 2,
        sentAt: 10,
        sender,
        text: String(text).replace('13800138000', '138****8000')
      };
      saved.push(message);
      return Response.json({ message });
    }
    return new Response(null, { status: 503 });
  });
  vi.stubGlobal('fetch', fetchMock);
  const customer = within(render(<App />).container);
  window.history.replaceState(null, '', '/agent');
  const agent = within(render(<App />).container);
  const user = userEvent.setup();
  const customerInput = await customer.findByRole('textbox', { name: '发给人工客服' });
  const agentInput = await agent.findByRole('textbox', { name: '发给顾客' });

  await user.type(customerInput, '我的电话是 13800138000。');
  await user.click(customer.getByRole('button', { name: '发送' }));
  expect(await customer.findByText('我的电话是 138****8000。')).toBeInTheDocument();
  act(() => events.emit({ type: 'message', sequence: 2, message: saved[0] }));
  expect(await agent.findByText('我的电话是 138****8000。')).toBeInTheDocument();

  await user.type(agentInput, '已收到 <提示>。');
  await user.click(agent.getByRole('button', { name: '发送' }));
  expect(await agent.findByText('已收到 <提示>。')).toBeInTheDocument();
  act(() => events.emit({ type: 'message', sequence: 3, message: saved[1] }));
  expect(await customer.findByText('已收到 <提示>。')).toBeInTheDocument();

  for (const page of [customer, agent]) {
    const items = within(page.getByRole('list', { name: '人工消息' })).getAllByRole('listitem');
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveTextContent('顾客');
    expect(items[0]).toHaveTextContent('138****8000');
    expect(items[1]).toHaveTextContent('人工客服');
    expect(items[1]).toHaveTextContent('<提示>');
  }
  expect(fetchMock).not.toHaveBeenCalledWith('/api/chat', expect.anything());
});
