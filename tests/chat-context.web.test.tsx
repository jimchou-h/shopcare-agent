// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/web/App';
import { noteChatContextState, resetChatContext } from '../src/web/chat/context-client';
import type { ChatResponse } from '../src/shared/chat';
import { CHAT_CONTEXT_HEADER, CHAT_CONTEXT_STATE_HEADER } from '../src/shared/context';
import { sseResponse } from './support/sse-mock';
import { mockHandoffEventSources } from './support/handoff-events-mock';

const TRACE_ID = 'b'.repeat(32);

const answered: ChatResponse = {
  status: 'answered',
  answer: 'L1 的公开资料：单次续航 6 小时。',
  source: {
    kind: 'product',
    id: 'product:l1:spec',
    title: 'L1 · 规格',
    excerpt: '单次续航：6 小时',
    version: '2026-12-14.1',
    productId: 'l1',
    model: 'L1',
    sectionId: 'spec'
  }
};

type FetchCall = [string, RequestInit | undefined];

/** 聊天流替身；带额外响应头用于验证服务端要求重置的情况。 */
function chatStreamResponse(extraHeaders: Record<string, string> = {}): Response {
  const response = sseResponse(answered, TRACE_ID);
  if (Object.keys(extraHeaders).length === 0) {
    return response;
  }
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(extraHeaders)) {
    headers.set(key, value);
  }
  return { ...response, headers } as unknown as Response;
}

function stubFetch(handlers: {
  context?: () => Promise<Response>;
  chat?: () => Response | Promise<Response>;
  clear?: () => Response | Promise<Response>;
}): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/handoff/conversation') {
      return new Response(null, { status: 401 });
    }
    if (url === '/api/chat/context') {
      if (init?.method === 'DELETE') {
        return handlers.clear ? await handlers.clear() : new Response(null, { status: 204 });
      }
      if (handlers.context) {
        return handlers.context();
      }
    }
    if (url === '/api/chat/stream') {
      return await (handlers.chat ?? (() => chatStreamResponse()))();
    }
    throw new Error(`unexpected request: ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

/** 初始化请求（POST）与清除请求（DELETE）分开取，便于核对各自携带的句柄。 */
function contextCalls(
  fetchMock: ReturnType<typeof vi.fn>,
  method: 'POST' | 'DELETE'
): FetchCall[] {
  return fetchMock.mock.calls.filter(
    (call) =>
      call[0] === '/api/chat/context' &&
      ((call[1] as RequestInit | undefined)?.method ?? 'GET') === method
  ) as FetchCall[];
}

function chatHeaders(fetchMock: ReturnType<typeof vi.fn>, index = 0): Record<string, string> {
  const calls = fetchMock.mock.calls.filter((call) => call[0] === '/api/chat/stream') as FetchCall[];
  const headers = calls[index]?.[1]?.headers as Record<string, string> | undefined;
  return headers ?? {};
}

async function submit(text: string): Promise<void> {
  const user = userEvent.setup();
  await user.type(await screen.findByLabelText('你的问题'), text);
  await user.click(screen.getByRole('button', { name: '查询' }));
  // 多轮用例会有多个答复节点，这里只等「至少一条答复已渲染」。
  await screen.findAllByTestId('assistant-answer');
}

beforeEach(() => {
  // 模块级句柄在同文件多条用例之间必须归零，避免串用上一条用例的初始化结果。
  resetChatContext();
  mockHandoffEventSources();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('顾客页的咨询上下文句柄', () => {
  it('从商品动作打开候选，明确点击同单第二行才办理', async () => {
    const orderId = 'SC-ABCDEFGHIJKL';
    const purchaseAction = { type: 'purchase_lookup' as const, actionId: 'current-product-action' };
    const productReply: ChatResponse = { ...answered, purchaseAction };
    const purchaseList: ChatResponse = {
      status: 'purchase_query',
      outcome: 'matches',
      interactionId: 'current-purchase-selection',
      records: [1, 2].map((lineNumber) => ({
        orderId,
        signedAt: Date.UTC(2026, 11, 27),
        purchasedAt: Date.UTC(2026, 11, 27),
        status: '已签收',
        item: { itemId: `earbuds-${lineNumber}`, lineNumber, productName: 'L1 蓝牙耳机', skuId: 'l1' }
      }))
    };
    const stream = vi.fn()
      .mockReturnValueOnce(sseResponse(productReply, TRACE_ID))
      .mockReturnValueOnce(sseResponse(purchaseList, TRACE_ID))
      .mockReturnValueOnce(sseResponse({
        status: 'return_flow', outcome: 'notice', message: '正在核对第二行'
      }, TRACE_ID));
    const fetchMock = stubFetch({
      context: async () => Response.json({ contextId: 'ctx-page-1' }, { status: 201 }),
      chat: stream
    });
    const user = userEvent.setup();
    render(<App />);
    await submit('L1 的续航多久？');
    await user.click(await screen.findByRole('button', { name: '查看我买过的这款' }));
    expect(await screen.findByText(/第 1 项/u)).toBeInTheDocument();
    expect(await screen.findByText(/第 2 项/u)).toBeInTheDocument();
    expect(stream).toHaveBeenCalledTimes(2);
    await user.click(screen.getByRole('button', { name: /退货.*第 2 项/u }));
    await screen.findByText('正在核对第二行');
    const bodies = fetchMock.mock.calls.filter((call) => call[0] === '/api/chat/stream')
      .map((call) => JSON.parse(String((call[1] as RequestInit).body)));
    expect(bodies.slice(1)).toEqual([{ action: purchaseAction }, { action: {
      type: 'purchase_select',
      operation: 'return',
      interactionId: 'current-purchase-selection',
      orderId,
      itemId: 'earbuds-2'
    } }]);
  });

  it('无匹配时提供按单号入口，点击后进入原补单提示', async () => {
    const stream = vi.fn()
      .mockReturnValueOnce(sseResponse({
        ...answered, purchaseAction: { type: 'purchase_lookup', actionId: 'product-offer' }
      }, TRACE_ID))
      .mockReturnValueOnce(sseResponse({
        status: 'purchase_query', outcome: 'no_matches', message: '没有找到你购买过这款商品的记录。'
      }, TRACE_ID))
      .mockReturnValueOnce(sseResponse({
        status: 'order_query', outcome: 'number_required', message: '请提供订单号。'
      }, TRACE_ID));
    const fetchMock = stubFetch({
      context: async () => Response.json({ contextId: 'ctx-page-1' }, { status: 201 }),
      chat: stream
    });
    const user = userEvent.setup();
    render(<App />);
    await submit('L1 的续航多久？');
    await user.click(await screen.findByRole('button', { name: '查看我买过的这款' }));
    await user.click(await screen.findByRole('button', { name: '按单号查订单' }));
    await screen.findByText('请提供订单号。');
    const last = fetchMock.mock.calls.filter((call) => call[0] === '/api/chat/stream').at(-1);
    expect(JSON.parse(String((last?.[1] as RequestInit).body))).toMatchObject({ question: '查订单' });
  });

  it.each(['failure', 'cancelled'] as const)('%s 轮不会产生新购买卡，历史卡不可继续点击', async (outcome) => {
    const response = (actionId: string) => sseResponse({
      ...answered, purchaseAction: { type: 'purchase_lookup', actionId }
    }, TRACE_ID);
    let release!: (value: Response) => void;
    const delayed = new Promise<Response>((resolve) => { release = resolve; });
    const second = outcome === 'failure'
      ? Response.json({ status: 'upstream_error', message: '商品资料暂不可用。' }, { status: 502 })
      : delayed;
    const stream = vi.fn().mockReturnValueOnce(response('old')).mockReturnValueOnce(second);
    stubFetch({
      context: async () => Response.json({ contextId: 'ctx-page-1' }, { status: 201 }),
      chat: stream
    });
    const user = userEvent.setup();
    render(<App />);
    await submit('L1 的续航多久？');
    const oldButton = await screen.findByRole('button', { name: '查看我买过的这款' });
    expect(oldButton).toBeEnabled();
    await submit('那 Pro 呢？');
    if (outcome === 'cancelled') {
      await user.click(await screen.findByRole('button', { name: '取消' }));
      await act(async () => release(response('late')));
    } else {
      await screen.findByText('商品资料暂不可用。');
    }
    expect(screen.queryAllByRole('button', { name: '查看我买过的这款' })).toEqual([oldButton]);
    expect(oldButton).toBeDisabled();
  });
  it('页面挂载时初始化一次，聊天请求带上句柄请求头', async () => {
    const fetchMock = stubFetch({
      context: async () => Response.json({ contextId: 'ctx-page-1' }, { status: 201 })
    });
    render(<App />);
    await submit('L1 的续航多久？');

    expect(fetchMock.mock.calls.filter((call) => call[0] === '/api/chat/context')).toHaveLength(1);
    expect(chatHeaders(fetchMock)[CHAT_CONTEXT_HEADER]).toBe('ctx-page-1');
    // 句柄只放请求头，不改动聊天请求体。
    const body = JSON.parse(String((fetchMock.mock.calls.find((call) => call[0] === '/api/chat/stream') as FetchCall)[1]?.body));
    expect(body).toMatchObject({ question: 'L1 的续航多久？' });
    expect(JSON.stringify(body)).not.toContain('ctx-page-1');
  });

  it('初始化失败时不带句柄，页面仍可正常提交并显示答复', async () => {
    const fetchMock = stubFetch({ context: async () => new Response(null, { status: 500 }) });
    render(<App />);
    await submit('L1 的续航多久？');

    const headers = chatHeaders(fetchMock);
    expect(headers[CHAT_CONTEXT_HEADER]).toBeUndefined();
    expect(await screen.findByTestId('assistant-answer')).toBeInTheDocument();
  });

  it('初始化失败后在下一次提交时做有界重试，恢复后重新带上句柄', async () => {
    let attempts = 0;
    const fetchMock = stubFetch({
      context: async () => {
        attempts += 1;
        return attempts === 1
          ? new Response(null, { status: 503 })
          : Response.json({ contextId: 'ctx-page-retry' }, { status: 201 });
      }
    });
    render(<App />);
    await submit('L1 的续航多久？');

    // 每次提交最多补一次请求：挂载失败后本次提交重试并恢复记忆。
    expect(attempts).toBe(2);
    expect(chatHeaders(fetchMock)[CHAT_CONTEXT_HEADER]).toBe('ctx-page-retry');
  });

  it('服务端要求重置时丢弃旧句柄，下一轮换新句柄', async () => {
    let issued = 0;
    let resetOnce = true;
    const fetchMock = stubFetch({
      context: async () => {
        issued += 1;
        return Response.json({ contextId: `ctx-page-${issued}` }, { status: 201 });
      },
      chat: () => {
        if (resetOnce) {
          resetOnce = false;
          return chatStreamResponse({ [CHAT_CONTEXT_STATE_HEADER]: 'reset' });
        }
        return chatStreamResponse();
      }
    });
    render(<App />);

    await submit('L1 的续航多久？');
    expect(chatHeaders(fetchMock, 0)[CHAT_CONTEXT_HEADER]).toBe('ctx-page-1');
    // 本轮仍按原句作答，但页面要说明没有续记，避免顾客误以为旧型号仍在。
    const notice = await screen.findByTestId('chat-memory-notice');
    expect(notice).toHaveTextContent('咨询记忆已过期，如需继续咨询同一商品，请重新提供型号。');

    // 重置后下一轮重新初始化；旧句柄不得再次出现。
    await submit('它的配件有哪些');
    await vi.waitFor(() => expect(chatHeaders(fetchMock, 1)[CHAT_CONTEXT_HEADER]).toBe('ctx-page-2'));
    expect(issued).toBe(2);
  });

  it('连续过期只显示一个轻提示，从最后一次起计时 5 秒', async () => {
    stubFetch({ context: async () => Response.json({ contextId: 'ctx-page-1' }, { status: 201 }) });
    render(<App />);
    vi.useFakeTimers();
    try {
      const reset = () => noteChatContextState(new Headers({ [CHAT_CONTEXT_STATE_HEADER]: 'reset' }));
      await act(async () => reset());
      act(() => { vi.advanceTimersByTime(3000); });
      await act(async () => reset());
      act(() => { vi.advanceTimersByTime(4999); });
      expect(screen.getByTestId('chat-memory-notice')).toHaveTextContent('咨询记忆已过期');
      act(() => { vi.advanceTimersByTime(1); });
      expect(screen.queryByTestId('chat-memory-notice')).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('顾客页的「清除咨询记忆」', () => {
  it('清除后立即丢弃旧句柄，保留消息与草稿，下一轮换新句柄', async () => {
    let issued = 0;
    const fetchMock = stubFetch({
      context: async () => {
        issued += 1;
        return Response.json({ contextId: `ctx-page-${issued}` }, { status: 201 });
      },
      clear: () => new Response(null, { status: 204 })
    });
    render(<App />);
    await submit('L1 的续航多久？');
    expect(chatHeaders(fetchMock, 0)[CHAT_CONTEXT_HEADER]).toBe('ctx-page-1');

    const user = userEvent.setup();
    // 清除前留下一段未发送草稿：清除只重置咨询记忆，不清空输入与历史消息。
    await user.type(screen.getByLabelText('你的问题'), '那 Pro 呢');
    await user.click(screen.getByRole('button', { name: '清除咨询记忆' }));

    const notice = await screen.findByTestId('chat-memory-notice');
    expect(notice.textContent).toContain('已清除本页咨询记忆');
    expect(notice.textContent).toContain('历史消息');
    expect(screen.getAllByTestId('assistant-answer')).toHaveLength(1);
    expect(screen.getByLabelText('你的问题')).toHaveValue('那 Pro 呢');

    // 清除请求把旧句柄放在请求头里，URL 固定且不含任何凭证。
    const deletes = contextCalls(fetchMock, 'DELETE');
    expect(deletes).toHaveLength(1);
    const clearCall = deletes[0]!;
    expect(clearCall[0]).toBe('/api/chat/context');
    const headers = (clearCall[1] as RequestInit).headers as Record<string, string>;
    expect(headers[CHAT_CONTEXT_HEADER]).toBe('ctx-page-1');

    await user.clear(screen.getByLabelText('你的问题'));
    await submit('L1 Pro 的续航多久？');
    await vi.waitFor(() => expect(chatHeaders(fetchMock, 1)[CHAT_CONTEXT_HEADER]).toBe('ctx-page-2'));
  });

  it('服务端清除失败时如实提示范围，且不再复用旧句柄', async () => {
    let issued = 0;
    const fetchMock = stubFetch({
      context: async () => {
        issued += 1;
        return Response.json({ contextId: `ctx-page-${issued}` }, { status: 201 });
      },
      clear: () => new Response(null, { status: 500 })
    });
    render(<App />);
    await submit('L1 的续航多久？');

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: '清除咨询记忆' }));

    const notice = await screen.findByTestId('chat-memory-notice');
    // 只声明本页已重置，并说明旧记录的自然过期时间，不声称服务端已删除。
    expect(notice.textContent).toContain('本页已重置');
    expect(notice.textContent).toContain('30 分钟');
    expect(notice.textContent).not.toContain('已删除');

    await submit('它的配件有哪些');
    await vi.waitFor(() => expect(chatHeaders(fetchMock, 1)[CHAT_CONTEXT_HEADER]).toBe('ctx-page-2'));
    expect(chatHeaders(fetchMock, 1)[CHAT_CONTEXT_HEADER]).not.toBe('ctx-page-1');
  });

  it('清除与在途请求并发时不回写旧句柄，迟到结果照常展示', async () => {
    let issued = 0;
    let release!: (response: Response) => void;
    const pendingChat = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const fetchMock = stubFetch({
      context: async () => {
        issued += 1;
        return Response.json({ contextId: `ctx-page-${issued}` }, { status: 201 });
      },
      chat: () => pendingChat,
      clear: () => new Response(null, { status: 204 })
    });
    render(<App />);

    const user = userEvent.setup();
    await user.type(screen.getByLabelText('你的问题'), 'L1 的续航多久？');
    await user.click(screen.getByRole('button', { name: '查询' }));
    await vi.waitFor(() => expect(chatHeaders(fetchMock, 0)[CHAT_CONTEXT_HEADER]).toBe('ctx-page-1'));

    // 请求仍在途时清除：页面马上换用新句柄，不等旧请求结束。
    await user.click(screen.getByRole('button', { name: '清除咨询记忆' }));
    await screen.findByTestId('chat-memory-notice');

    // 迟到的旧响应只落到消息区，不恢复旧句柄。
    release(chatStreamResponse());
    await screen.findAllByTestId('assistant-answer');
    await submit('它的配件有哪些');
    await vi.waitFor(() => expect(chatHeaders(fetchMock, 1)[CHAT_CONTEXT_HEADER]).toBe('ctx-page-2'));
    expect(chatHeaders(fetchMock, 1)[CHAT_CONTEXT_HEADER]).not.toBe('ctx-page-1');
  });
});
