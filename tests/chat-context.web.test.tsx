// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/web/App';
import { resetChatContext } from '../src/web/chat/context-client';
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
  chat?: () => Response;
}): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
    if (url === '/api/handoff/conversation') {
      return new Response(null, { status: 401 });
    }
    if (url === '/api/chat/context' && handlers.context) {
      return handlers.context();
    }
    if (url === '/api/chat/stream') {
      return (handlers.chat ?? (() => chatStreamResponse()))();
    }
    throw new Error(`unexpected request: ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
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

    // 重置后下一轮重新初始化；旧句柄不得再次出现。
    await submit('它的配件有哪些');
    await vi.waitFor(() => expect(chatHeaders(fetchMock, 1)[CHAT_CONTEXT_HEADER]).toBe('ctx-page-2'));
    expect(issued).toBe(2);  });
});
