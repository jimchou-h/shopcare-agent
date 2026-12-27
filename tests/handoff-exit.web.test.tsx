// @vitest-environment jsdom
import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import type { HandoffMessage, HandoffTicket } from '../src/shared/handoff';
import { App } from '../src/web/App';
import { mockHandoffEventSources } from './support/handoff-events-mock';
import { sseResponse } from './support/sse-mock';

const activeTicket: HandoffTicket = {
  ticketId: 'HT-exit',
state: 'in_progress',
createdAt: 1,
claimedAt: 2,
closedAt: null,
  closeReason: null,
flowKind: null,
flowStep: null
};
const closedTicket: HandoffTicket = {
  ...activeTicket, state: 'closed', closeReason: 'demo_completed', closedAt: 3
};
const existingMessage: HandoffMessage = {
  ticketId: activeTicket.ticketId,
messageId: 'HM-before-end',
sender: 'agent',
  text: '这是已经保存的人工回复。',
sequence: 3,
sentAt: 3
};

const snapshot = (ticket: HandoffTicket | null, messages: HandoffMessage[] = [], cursor = 0) =>
  Response.json({ ticket, messages, cursor });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

it('结束后仅主动带入人工草稿，保留原 AI 草稿，且再次发送才提交', async () => {
  const events = mockHandoffEventSources();
  const ask = vi.fn<(_options?: RequestInit) => Response>(() => sseResponse({
    status: 'answered',
answer: 'AI 已收到新问题。',
    source: { id: 'faq-exchange-window', title: '换货申请期限', excerpt: '签收后 7 天内。', version: '1' }
  }));
  vi.stubGlobal('fetch', vi.fn(async (url: string, options?: RequestInit) => {
    if (url === '/api/handoff/conversation') return snapshot(null);
    if (url === '/api/chat/stream') return ask(options);
    throw new Error('未知请求');
  }));

  render(<App />);
  const user = userEvent.setup();
  await user.type(screen.getByRole('textbox', { name: '你的问题' }), '原 AI 草稿');
  act(() => events.emit({ type: 'ticket', sequence: 1, ticket: activeTicket }));
  await user.type(await screen.findByRole('textbox', { name: '发给人工客服' }), '未发出的人工草稿');
  act(() => events.emit({ type: 'message', sequence: 3, message: existingMessage }));
  act(() => events.emit({ type: 'ticket', sequence: 4, ticket: closedTicket }));

  const aiInput = screen.getByRole('textbox', { name: '发给 AI' });
  expect(aiInput).toHaveValue('原 AI 草稿');
  expect(screen.queryByRole('textbox', { name: '发给人工客服' })).not.toBeInTheDocument();
  expect(screen.getByText('未发出的人工草稿')).toBeInTheDocument();
  const transcript = within(screen.getByRole('log'));
  const history = transcript.getByText(existingMessage.text);
  const ended = transcript.getByText('模拟交接已结束，可以返回助手继续咨询。');
  expect(history.compareDocumentPosition(ended) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(ask).not.toHaveBeenCalled();

  await user.click(screen.getByRole('button', { name: '带入 AI 输入框' }));
  expect(aiInput).toHaveValue('原 AI 草稿\n\n未发出的人工草稿');
  expect(ask).not.toHaveBeenCalled();
  await user.click(screen.getByRole('button', { name: '发送' }));
  const reply = await screen.findByText('AI 已收到新问题。');
  const endingBeforeReply = transcript.getByText('模拟交接已结束，可以返回助手继续咨询。');
  expect(endingBeforeReply.compareDocumentPosition(reply) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(ask).toHaveBeenCalledTimes(1);
  expect(JSON.parse(String(ask.mock.calls[0]?.[0]?.body)).question).toBe('原 AI 草稿\n\n未发出的人工草稿');
});

it('撤回回执立即锁住人工输入，结束提示等较早已保存消息到齐再出现', async () => {
  const events = mockHandoffEventSources();
  const withdrawn: HandoffTicket = { ...closedTicket, closeReason: 'visitor_withdrew' };
  const receipt = '已撤回模拟交接，可以继续使用助手。';
  vi.stubGlobal('fetch', vi.fn(async (url: string, options?: RequestInit) => {
    if (url === '/api/handoff/conversation') return snapshot(activeTicket, [], 2);
    if (url === '/api/handoff/HT-exit/actions' && JSON.parse(String(options?.body)).action === 'withdraw') {
      return Response.json({ ticket: withdrawn, message: receipt });
    }
    throw new Error('未知请求');
  }));

  render(<App />);
  await userEvent.setup().click(await screen.findByRole('button', { name: '撤回交接' }));
  expect(await screen.findByRole('textbox', { name: '发给 AI' })).toBeInTheDocument();
  expect(screen.queryByRole('textbox', { name: '发给人工客服' })).not.toBeInTheDocument();
  expect(screen.queryByText(receipt)).not.toBeInTheDocument();

  act(() => events.emit({ type: 'message', sequence: 3, message: existingMessage }));
  const earlier = await screen.findByText(existingMessage.text);
  expect(screen.queryByText(receipt)).not.toBeInTheDocument();
  act(() => events.emit({ type: 'ticket', sequence: 4, ticket: withdrawn }));
  const ending = await screen.findByText(receipt);
  expect(earlier.compareDocumentPosition(ending) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it.each([true, false])('结束后核对不确定的发送结果（已保存=%s），只允许带入未保存草稿', async (accepted) => {
  const events = mockHandoffEventSources();
  const submittedText = '联系电话 13800138000';
  const savedMessage: HandoffMessage = {
    ...existingMessage, sender: 'customer', text: '联系电话 138****8000'
  };
  let currentTicket = activeTicket;
  let failOriginal: (error: Error) => void = () => undefined;
  const firstRequest = new Promise<Response>((_resolve, reject) => { failOriginal = reject; });
  let attempts = 0;
  const send = vi.fn<(_options?: RequestInit) => Promise<Response>>(async () => {
    attempts += 1;
    if (attempts === 1) return firstRequest;
    return accepted ? Response.json({ message: savedMessage })
      : Response.json({ status: 'conflict', reason: 'ticket_not_in_progress' }, { status: 409 });
  });
  const fetchMock = vi.fn(async (url: string, options?: RequestInit) => {
    if (url === '/api/handoff/conversation') { return currentTicket.state === 'closed'
      ? snapshot(currentTicket, accepted ? [savedMessage] : [], 4)
      : snapshot(currentTicket, [], 2); }
    if (url === '/api/handoff/HT-exit/messages') return send(options);
    throw new Error('未知请求');
  });
  vi.stubGlobal('fetch', fetchMock);

  render(<App />);
  const user = userEvent.setup();
  await user.type(await screen.findByRole('textbox', { name: '发给人工客服' }), submittedText);
  await user.click(screen.getByRole('button', { name: '发送' }));
  expect(send).toHaveBeenCalledTimes(1);
  currentTicket = closedTicket;
  act(() => {
    if (accepted) events.emit({ type: 'message', sequence: 3, message: savedMessage });
    events.emit({ type: 'ticket', sequence: 4, ticket: closedTicket });
  });
  expect(screen.queryByRole('button', { name: '带入 AI 输入框' })).not.toBeInTheDocument();
  await act(async () => { failOriginal(new Error('连接断开')); });
  expect(screen.queryByRole('button', { name: '带入 AI 输入框' })).not.toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: '核对发送结果' }));
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls[0]?.[0]?.body).toBe(send.mock.calls[1]?.[0]?.body);

  if (accepted) {
    expect(screen.getAllByText(savedMessage.text)).toHaveLength(1);
    expect(screen.queryByRole('region', { name: '未发送的人工草稿' })).not.toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: '发给 AI' })).toHaveValue('');
  } else {
    await user.click(await screen.findByRole('button', { name: '带入 AI 输入框' }));
    expect(screen.getByRole('textbox', { name: '发给 AI' })).toHaveValue(submittedText);
  }
  expect(fetchMock).not.toHaveBeenCalledWith('/api/chat/stream', expect.anything());
});

it('结束保留发送期间编辑的另一份草稿，旧回执去重，下一张工单打开空输入', async () => {
  const events = mockHandoffEventSources();
  const savedMessage: HandoffMessage = { ...existingMessage, sender: 'customer', text: '已保存的第一条。' };
  let confirmSend: (result: Response) => void = () => undefined;
  const pendingSend = new Promise<Response>((resolve) => { confirmSend = resolve; });
  const fetchMock = vi.fn(async (url: string) => {
    if (url === '/api/handoff/conversation') return snapshot(activeTicket, [], 2);
    if (url === '/api/handoff/HT-exit/messages') return pendingSend;
    throw new Error('未知请求');
  });
  vi.stubGlobal('fetch', fetchMock);

  render(<App />);
  const user = userEvent.setup();
  const humanInput = await screen.findByRole('textbox', { name: '发给人工客服' });
  await user.type(humanInput, '已保存的第一条。');
  await user.click(screen.getByRole('button', { name: '发送' }));
  await user.clear(humanInput);
  await user.type(humanInput, '后来编辑的独立草稿。');
  act(() => {
    events.emit({ type: 'message', sequence: 3, message: savedMessage });
    events.emit({ type: 'ticket', sequence: 4, ticket: closedTicket });
  });
  expect(screen.getByRole('button', { name: '带入 AI 输入框' })).toBeEnabled();
  await act(async () => { confirmSend(Response.json({ message: savedMessage })); });
  expect(screen.getAllByText(savedMessage.text)).toHaveLength(1);
  expect(screen.getByText('后来编辑的独立草稿。')).toBeInTheDocument();
  expect(screen.getByRole('textbox', { name: '发给 AI' })).toHaveValue('');

  act(() => events.emit({ type: 'ticket', sequence: 5, ticket: { ...activeTicket, ticketId: 'HT-new' } }));
  expect(screen.getByRole('textbox', { name: '发给人工客服' })).toHaveValue('');
  expect(screen.queryByText('后来编辑的独立草稿。')).not.toBeInTheDocument();
  expect(fetchMock).not.toHaveBeenCalledWith('/api/chat/stream', expect.anything());
});

it('开启人工交接后仍能取消建单前已开始的 AI 回复', async () => {
  const events = mockHandoffEventSources();
  let aiSignal: AbortSignal | null | undefined;
  vi.stubGlobal('fetch', vi.fn(async (url: string, options?: RequestInit) => {
    if (url === '/api/handoff/conversation') return snapshot(null);
    if (url === '/api/chat/stream') {
      aiSignal = options?.signal;
      return new Promise<Response>((_resolve, reject) => {
        aiSignal?.addEventListener('abort', () => reject(new DOMException('请求已取消', 'AbortError')), { once: true });
      });
    }
    throw new Error('未知请求');
  }));

  render(<App />);
  const user = userEvent.setup();
  await user.type(screen.getByRole('textbox', { name: '你的问题' }), '建单前已经提交的问题');
  await user.click(screen.getByRole('button', { name: '查询' }));
  expect(await screen.findByText('正在生成回复…')).toBeInTheDocument();
  act(() => events.emit({ type: 'ticket', sequence: 1, ticket: { ...activeTicket, state: 'waiting', claimedAt: null } }));
  expect(screen.getByRole('textbox', { name: '发给人工客服' })).toBeDisabled();
  expect(aiSignal?.aborted).toBe(false);

  await user.click(screen.getByRole('button', { name: '取消' }));
  expect(await screen.findByText('本轮请求已取消')).toBeInTheDocument();
  expect(aiSignal?.aborted).toBe(true);
});

it('顾客撤回后坐席仍可阅读历史和未发草稿，人工回复保持只读', async () => {
  window.history.replaceState(null, '', '/agent');
  const events = mockHandoffEventSources();
  const fetchMock = vi.fn(async () => snapshot(activeTicket, [existingMessage], 3));
  vi.stubGlobal('fetch', fetchMock);

  render(<App />);
  await userEvent.setup().type(await screen.findByRole('textbox', { name: '发给顾客' }), '坐席未发的回复');
  act(() => events.emit({ type: 'ticket', sequence: 4, ticket: { ...closedTicket, closeReason: 'visitor_withdrew' } }));
  const log = within(screen.getByRole('log'));
  expect(log.getByText(existingMessage.text)).toBeInTheDocument();
  expect(log.getByText('顾客已撤回交接。')).toBeInTheDocument();
  expect(screen.getByText('坐席未发的回复')).toBeInTheDocument();
  expect(screen.queryByRole('textbox', { name: '发给顾客' })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '发送' })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '带入 AI 输入框' })).not.toBeInTheDocument();
  expect(fetchMock).toHaveBeenCalledTimes(1);
});
