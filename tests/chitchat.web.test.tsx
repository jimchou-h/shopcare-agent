// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/web/App';
import { chatResponseSchema } from '../src/shared/chat';
import { chatFinalEventSchema, TRACE_HEADER } from '../src/shared/chat-stream';
import { FEEDBACK_TOKEN_HEADER } from '../src/shared/feedback';

type ConversationKind = 'chitchat' | 'complaint';

interface ConversationResponse {
  status: 'conversation';
  kind: ConversationKind;
  message: string;
}

const TRACE_ID = 'c'.repeat(32);
const FEEDBACK_TOKEN = 'f'.repeat(64);
const CHITCHAT_MESSAGE = '我可以帮你查订单、看商品资料，或咨询退换货。';
const COMPLAINT_MESSAGE = '抱歉让你有不好的体验。可以说说具体问题，或回复“转人工”联系模拟坐席。';
/** 含标签、属性和实体的文案，用于验证按纯文本转义而非解析成 DOM。 */
const ESCAPED_MESSAGE = '抱歉让你有不好的体验。<img src=x onerror="window.__xss=1"><script>window.__xss=2</script> & 回复“转人工”';

const CLAIMED = {
  status: 'claimed',
  order: {
    orderId: 'SC-AB12CD34EF56',
    productName: '轻量通勤双肩包',
    status: '已签收'
  }
};

function conversation(
  kind: ConversationKind,
  message = kind === 'chitchat' ? CHITCHAT_MESSAGE : COMPLAINT_MESSAGE
): ConversationResponse {
  return {
    status: 'conversation',
    kind,
    message
  };
}

function sseFinal(payload: ConversationResponse, forgedFeedbackToken = false): Response {
  const stageEvent = {
    type: 'stage',
    sequence: 0,
    stage: 'chat.guardrail',
    status: 'completed',
    traceId: TRACE_ID,
    durationMs: 1,
    attributes: {
      decision: 'allow'
    }
  };
  // 短答不伪造生成增量：只有终态携带完整短答；真实响应不带反馈凭据。
  const finalEvent = {
    type: 'final',
    traceId: TRACE_ID,
    totalMs: 5,
    ...(forgedFeedbackToken ? { feedbackToken: FEEDBACK_TOKEN } : {}),
    response: payload
  };
  const body = [stageEvent, finalEvent]
    .map((event) => `data: ${JSON.stringify(event)}\n\n`)
    .join('');
  return new Response(body, {
    status: 200,
    headers: {
      'content-type': 'text/event-stream',
      [TRACE_HEADER]: TRACE_ID
    }
  });
}

/** 页面实际的两条 JSON 消费路径（回退 /api/chat 与无流直返）以及 SSE 路径。 */
type Transport = 'json-fallback' | 'json-inline' | 'sse';

function stubFetch(
  transport: Transport,
  payload: ConversationResponse,
  forgedFeedbackToken = false
) {
  const feedbackHeaders = forgedFeedbackToken
    ? new Headers({
      [FEEDBACK_TOKEN_HEADER]: FEEDBACK_TOKEN
    })
    : new Headers();
  const fetchMock = vi.fn(async (url: string) => {
    if (url === '/api/handoff/conversation') return new Response(null, { status: 401 });
    if (url === '/api/chat/context') return new Response(null, { status: 500 });
    if (url === '/api/demo/session') {
      return {
        ok: true,
        json: async () => CLAIMED
      };
    }
    if (url === '/api/chat/stream') {
      if (transport === 'json-fallback') return new Response(null, { status: 404 });
      if (transport === 'json-inline') {
        return {
          ok: true,
          body: null,
          headers: feedbackHeaders,
          json: async () => payload
        };
      }
      return sseFinal(payload, forgedFeedbackToken);
    }
    if (url === '/api/chat') {
      return {
        ok: true,
        headers: feedbackHeaders,
        json: async () => payload
      };
    }
    throw new Error(`unexpected request: ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

async function submitQuestion(question: string): Promise<void> {
  const user = userEvent.setup();
  await user.type(screen.getByLabelText('你的问题'), question);
  await user.click(screen.getByRole('button', { name: '查询' }));
}

function expectConversationOnce(message: string): void {
  const log = screen.getByTestId('conversation');
  expect(within(log).getAllByText(message)).toHaveLength(1);
  // 正文只出现一次：没有增量叠加、终态重复或额外气泡。
  expect(log.textContent?.split(message)).toHaveLength(2);
}

function expectNoPolicyOrControls(): void {
  const log = screen.getByTestId('conversation');
  expect(log.querySelector('details.policy-sources')).toBeNull();
  expect(within(log).queryByTestId('answer-source')).not.toBeInTheDocument();
  expect(within(log).queryByTestId('multi-sources')).not.toBeInTheDocument();
  expect(within(log).queryByText('政策依据')).not.toBeInTheDocument();
  expect(within(log).queryByText('商品资料')).not.toBeInTheDocument();
  expect(within(log).queryByRole('button', { name: '未解决' })).not.toBeInTheDocument();
  expect(within(log).queryByText('提交反馈')).not.toBeInTheDocument();
  // 助手消息中除处理流程折叠条外不出现任何办理/反馈按钮。
  const actionButtons = within(log).queryAllByRole('button')
    .filter((button) => !/处理流程/.test(button.textContent ?? ''));
  expect(actionButtons).toHaveLength(0);
  // 右侧「最近依据」也不写入政策出处卡片。
  expect(document.querySelector('.context-source')).toBeNull();
  expect(screen.getByText('提出政策问题后，这里会显示本轮引用的政策原文。')).toBeInTheDocument();
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const CASES = [
  ['chitchat', CHITCHAT_MESSAGE, '有人在吗？'],
  ['complaint', COMPLAINT_MESSAGE, '我要投诉，服务太差了']
] as const;

describe('闲聊与投诉的对话短答展示', () => {
  it.each(CASES)('%s 的规范载荷同时满足 JSON 响应与 SSE 终态 schema', (kind, message) => {
    const payload = conversation(kind, message);
    expect(chatResponseSchema.safeParse(payload).success).toBe(true);
    expect(chatFinalEventSchema.safeParse({
      type: 'final',
      traceId: TRACE_ID,
      totalMs: 5,
      response: payload
    }).success).toBe(true);
  });

  it.each(CASES)('%s JSON 路径在真实页面只展示一次，且无政策依据/反馈/办理控件', async (kind, message, question) => {
    const fetchMock = stubFetch('json-fallback', conversation(kind, message));
    render(<App />);
    await submitQuestion(question);

    expect(await screen.findByText(message)).toBeInTheDocument();
    expectConversationOnce(message);
    expectNoPolicyOrControls();
    expect(fetchMock.mock.calls.filter(([url]) => url === '/api/chat/feedback')).toHaveLength(0);
  });

  it.each(CASES)('%s SSE 路径在真实页面只展示一次，且无政策依据/反馈/办理控件', async (kind, message, question) => {
    const fetchMock = stubFetch('sse', conversation(kind, message));
    render(<App />);
    await submitQuestion(question);

    expect(await screen.findByText(message)).toBeInTheDocument();
    expectConversationOnce(message);
    expectNoPolicyOrControls();
    expect(fetchMock.mock.calls.filter(([url]) => url === '/api/chat/feedback')).toHaveLength(0);
  });

  it.each(['json-inline', 'sse'] as const)('%s 直连路径同样只展示一次短答', async (transport) => {
    const payload = conversation('chitchat', CHITCHAT_MESSAGE);
    stubFetch(transport, payload);
    render(<App />);
    await submitQuestion('你好');

    expect(await screen.findByText(CHITCHAT_MESSAGE)).toBeInTheDocument();
    expectConversationOnce(CHITCHAT_MESSAGE);
    expectNoPolicyOrControls();
  });

  it.each(['json-fallback', 'sse'] as const)('%s 路径下含 HTML 的短答按纯文本转义且只展示一次', async (transport) => {
    const payload = conversation('complaint', ESCAPED_MESSAGE);
    stubFetch(transport, payload);
    render(<App />);
    await submitQuestion('我要投诉');

    expect(await screen.findByText(ESCAPED_MESSAGE)).toBeInTheDocument();
    expectConversationOnce(ESCAPED_MESSAGE);
    expect(screen.getByTestId('conversation').querySelector('img, script')).toBeNull();
    expectNoPolicyOrControls();
  });

  it.each(['json-fallback', 'sse'] as const)('%s 路径即使夹带伪造反馈凭据也不展示反馈入口', async (transport) => {
    const fetchMock = stubFetch(transport, conversation('complaint', COMPLAINT_MESSAGE), true);
    render(<App />);
    await submitQuestion('我要投诉');

    expect(await screen.findByText(COMPLAINT_MESSAGE)).toBeInTheDocument();
    expectConversationOnce(COMPLAINT_MESSAGE);
    expectNoPolicyOrControls();
    expect(fetchMock.mock.calls.filter(([url]) => url === '/api/chat/feedback')).toHaveLength(0);
  });
});
