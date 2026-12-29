// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/web/App';
import type { ChatResponse } from '../src/shared/chat';
import type { FaqSource } from '../src/shared/faq';
import type { DemoSessionResponse } from '../src/shared/orders';
import { sseResponse } from './support/sse-mock';
import { mockHandoffEventSources } from './support/handoff-events-mock';

const demoOrder = {
  orderId: 'SC-AB12CD34EF56',
  productName: '轻量通勤双肩包',
  status: '已签收'
};

const claimed: DemoSessionResponse = { status: 'claimed', order: demoOrder };

const VERSION = '2026-11-26.1';

const sources: FaqSource[] = [
  {
    id: 'faq-exchange-window',
    title: '换货申请期限',
    excerpt: '顾客自签收商品之日起 7 天内（含第 7 天）可提交换货申请，逾期不再受理。',
    version: VERSION
  },
  {
    id: 'faq-exchange-condition',
    title: '换货需要满足的条件',
    excerpt: '申请换货的商品应保持完好，配件、赠品及原包装齐全；已影响二次销售的商品不支持换货。',
    version: VERSION
  },
  {
    id: 'faq-exchange-shipping',
    title: '换货的运费由谁承担',
    excerpt: '因商品质量问题发起的换货，往返运费由商家承担；非质量原因发起的换货，寄回运费由顾客承担。',
    version: VERSION
  }
];

const reasonStep: ChatResponse = {
  status: 'exchange_flow',
  outcome: 'step',
  step: 'reason',
  orderId: demoOrder.orderId,
  interactionId: 'interaction-reason-1',
  message: '请选择换货原因：回复「质量问题」或「其他原因」。',
  options: ['质量问题', '其他原因']
};

const declarationStep: ChatResponse = {
  status: 'exchange_flow',
  outcome: 'step',
  step: 'declaration',
  orderId: demoOrder.orderId,
  interactionId: 'interaction-declaration-1',
  reason: 'quality',
  message: '已记录换货原因：质量问题。请选择商品现状：齐全或不齐全。',
  options: ['齐全', '不齐全']
};

const summaryResponse: ChatResponse = {
  status: 'exchange_flow',
  outcome: 'summary',
  confirmationId: 'confirm-abcdefghijklmnop',
  // 有效期取未来，表示该夹具是一张仍可确认的有效摘要卡。
  expiresAt: Date.now() + 10 * 60 * 1000,
  summary: {
    orderId: demoOrder.orderId,
    productName: demoOrder.productName,
    reason: 'quality',
    reasonLabel: '质量问题',
    shipping: {
      borneBy: 'merchant',
      note: '因商品质量问题换货，往返运费由商家承担。'
    },
    sources
  }
};

const submittedResponse = {
  status: 'exchange_application',
  outcome: 'submitted',
  application: { applicationId: 'EX-AB12CD34EF56', status: 'submitted' }
} as const;

const confirmNotice: ChatResponse = {
  status: 'exchange_flow',
  outcome: 'notice',
  message: '请点击摘要中的「确认提交」按钮完成申请。若需结束本次办理，请回复「取消换货」。'
};

const answered: ChatResponse = {
  status: 'answered',
  answer: '顾客自签收商品之日起 7 天内可以申请换货。',
  source: sources[0]!,
  mode: 'preset'
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function jsonResponse(body: unknown) {
  return { ok: true, status: 200, json: async () => body };
}

function mockConversation(chatResponses: ChatResponse[], confirmResponse: unknown = submittedResponse) {
  const queue = [...chatResponses];
  return vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/demo/session') {
      return jsonResponse(claimed);
    }
    if (url === '/api/chat/stream') {
      const next = queue.shift();
      if (!next) {
        throw new Error('测试没有为这次问答准备响应');
      }
      return sseResponse(next);
    }
    if (url === '/api/exchange/confirm') {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      expect(body.confirmationId).toBe('confirm-abcdefghijklmnop');
      return jsonResponse(confirmResponse);
    }
    throw new Error(`未预期的请求：${url}`);
  });
}

function userMessageTexts(): string[] {
  return screen.getAllByTestId('user-message').map((node) => node.textContent ?? '');
}

/** 整页统计：只有带 active 生命周期标记的换货卡才是可操作入口。 */
function activeExchangeCardCount(): number {
  return document.querySelectorAll('[data-testid="exchange-card"][data-card-state="active"]').length;
}

function exchangeCardStates(): string[] {
  return Array.from(document.querySelectorAll('[data-testid="exchange-card"]'))
    .map((node) => node.getAttribute('data-card-state') ?? '');
}

async function reachSummary(user: ReturnType<typeof userEvent.setup>) {
  await user.type(screen.getByLabelText('你的问题'), '我想换货');
  await user.click(screen.getByRole('button', { name: '查询' }));
  await screen.findByRole('button', { name: '质量问题' });
  await user.click(screen.getByRole('button', { name: '质量问题' }));
  await screen.findByRole('button', { name: '齐全' });
  await user.click(screen.getByRole('button', { name: '齐全' }));
  return screen.findByTestId('exchange-summary');
}

describe('顾客在对话里办理换货', () => {
  it('办理步骤、确认摘要及回执展示同一笔订单内已选的商品行', async () => {
    if (summaryResponse.status !== 'exchange_flow' || summaryResponse.outcome !== 'summary') throw new Error('缺少换货摘要');
    const item = { itemId: 'fixture-item-second', productName: 'L1 Pro 蓝牙耳机', skuId: 'l1-pro', lineNumber: 2 };
    const fetchMock = mockConversation([
      { ...reasonStep, item },
      { ...declarationStep, item },
      {
        ...summaryResponse,
        summary: { ...summaryResponse.summary, productName: item.productName, item }
      }
    ], {
      ...submittedResponse,
      application: { ...submittedResponse.application, orderId: demoOrder.orderId, item }
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<App />);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: '领取示例订单' }));
    await reachSummary(user);
    expect(screen.getAllByTestId('exchange-step-item')).toHaveLength(2);
    for (const step of screen.getAllByTestId('exchange-step-item')) {
      expect(step).toHaveTextContent('第 2 件 · L1 Pro 蓝牙耳机');
    }
    expect(screen.getByTestId('exchange-summary-item')).toHaveTextContent('第 2 件 · L1 Pro 蓝牙耳机');
    await user.click(screen.getByRole('button', { name: '确认提交' }));
    expect(await screen.findByTestId('exchange-receipt-item')).toHaveTextContent(
      `${demoOrder.orderId} · 第 2 件 · L1 Pro 蓝牙耳机`
    );
  });

  it('逐轮补充原因和申报，摘要展示订单、运费、出处并可确认提交', async () => {
    const fetchMock = mockConversation([reasonStep, declarationStep, summaryResponse]);
    vi.stubGlobal('fetch', fetchMock);

    render(<App />);
    const user = userEvent.setup();

    await user.click(screen.getByRole('button', { name: '领取示例订单' }));
    await user.type(screen.getByLabelText('你的问题'), '我想换货');
    await user.click(screen.getByRole('button', { name: '查询' }));

    expect(await screen.findByTestId('exchange-step-message')).toHaveTextContent('请选择换货原因');
    expect(screen.getByRole('button', { name: '质量问题' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '其他原因' })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '质量问题' }));

    await waitFor(() => {
      const steps = screen.getAllByTestId('exchange-step-message');
      expect(steps.at(-1)).toHaveTextContent('已记录换货原因：质量问题');
    });
    await user.click(screen.getByRole('button', { name: '齐全' }));

    expect(await screen.findByTestId('exchange-summary')).toBeInTheDocument();
    expect(screen.getByTestId('exchange-reason-label')).toHaveTextContent('质量问题');
    expect(screen.getByTestId('exchange-shipping')).toHaveTextContent('往返运费由商家承担');
    expect(screen.getByText('换货申请期限')).toBeInTheDocument();
    expect(screen.getByText('换货需要满足的条件')).toBeInTheDocument();
    expect(screen.getByText('换货的运费由谁承担')).toBeInTheDocument();

    expect(userMessageTexts()).toEqual(
      expect.arrayContaining(['我想换货', '质量问题', '齐全'])
    );

    await user.click(screen.getByRole('button', { name: '确认提交' }));

    expect(await screen.findByTestId('exchange-receipt')).toHaveTextContent('已提交');
    expect(screen.getByTestId('exchange-application-id')).toHaveTextContent('EX-AB12CD34EF56');

    // 确认提交写回本轮流程：同一条助手消息的面板出现「换货提交」阶段。
    const toggles = screen.getAllByRole('button', { name: /查看处理流程/ });
    await user.click(toggles.at(-1)!);
    expect(await screen.findByText('换货提交')).toBeInTheDocument();
  }, 10_000);

  it('步骤按钮提交结构化动作并携带当前交互标识', async () => {
    const fetchMock = mockConversation([reasonStep, declarationStep, summaryResponse]);
    vi.stubGlobal('fetch', fetchMock);

    render(<App />);
    const user = userEvent.setup();

    await user.click(screen.getByRole('button', { name: '领取示例订单' }));
    await user.type(screen.getByLabelText('你的问题'), '我想换货');
    await user.click(screen.getByRole('button', { name: '查询' }));
    await screen.findByRole('button', { name: '质量问题' });
    await user.click(screen.getByRole('button', { name: '质量问题' }));
    await screen.findByRole('button', { name: '齐全' });
    await user.click(screen.getByRole('button', { name: '齐全' }));
    await screen.findByTestId('exchange-summary');

    const bodies = fetchMock.mock.calls
      .filter(([url]) => url === '/api/chat/stream')
      .map(([, init]) => JSON.parse(String(init?.body)));

    // 文本输入仍走 question；步骤按钮只提交绑定标识的动作，不再发送选项文本。
    expect(bodies[0]).toEqual({ question: '我想换货', policyResponseVersion: 2 });
    expect(bodies[1]).toEqual({
      action: {
        type: 'exchange_reason',
        interactionId: 'interaction-reason-1',
        value: 'quality'
      }
    });
    expect(bodies[2]).toEqual({
      action: {
        type: 'exchange_declaration',
        interactionId: 'interaction-declaration-1',
        value: 'complete'
      }
    });
    expect(userMessageTexts()).toEqual(expect.arrayContaining(['质量问题', '齐全']));
  }, 10_000);

  it('等待确认时输入「确认」只显示按钮提示，不调用确认接口', async () => {
    const fetchMock = mockConversation([
      reasonStep,
      declarationStep,
      summaryResponse,
      confirmNotice
    ]);
    vi.stubGlobal('fetch', fetchMock);

    render(<App />);
    const user = userEvent.setup();
    const input = screen.getByLabelText('你的问题');

    await user.type(input, '我想换货');
    await user.click(screen.getByRole('button', { name: '查询' }));
    await screen.findByRole('button', { name: '质量问题' });
    await user.click(screen.getByRole('button', { name: '质量问题' }));
    await screen.findByRole('button', { name: '齐全' });
    await user.click(screen.getByRole('button', { name: '齐全' }));
    await screen.findByTestId('exchange-summary');

    await user.clear(input);
    await user.type(input, '确认');
    await user.click(screen.getByRole('button', { name: '查询' }));

    expect(await screen.findByTestId('exchange-notice')).toHaveTextContent('确认提交');
    expect(
      fetchMock.mock.calls.filter(([url]) => url === '/api/exchange/confirm')
    ).toHaveLength(0);
  });

  it('办理途中插问 FAQ 后保留当前步骤，下一轮继续办理', async () => {
    vi.stubGlobal(
      'fetch',
      mockConversation([reasonStep, declarationStep, answered, summaryResponse])
    );

    render(<App />);
    const user = userEvent.setup();
    const input = screen.getByLabelText('你的问题');

    await user.type(input, '我想换货');
    await user.click(screen.getByRole('button', { name: '查询' }));
    await screen.findByRole('button', { name: '质量问题' });
    await user.click(screen.getByRole('button', { name: '质量问题' }));
    await screen.findByRole('button', { name: '齐全' });

    await user.clear(input);
    await user.type(input, '换货期限是多久？');
    await user.click(screen.getByRole('button', { name: '查询' }));

    expect(await screen.findByTestId('answer-text')).toHaveTextContent(answered.answer);
    expect(screen.getByTestId('source-title')).toHaveTextContent('换货申请期限');
    // 步骤消息仍在，下一轮选项继续可点。
    expect(screen.getByText(/已记录换货原因：质量问题/)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '齐全' }));

    expect(await screen.findByTestId('exchange-summary')).toBeInTheDocument();
    expect(screen.getByTestId('exchange-reason-label')).toHaveTextContent('质量问题');
  });

  it('确认提交期间按钮具有可访问的禁用语义', async () => {
    let resolveConfirm: (value: unknown) => void = () => undefined;
    const pendingConfirm = new Promise((resolve) => {
      resolveConfirm = resolve;
    });
    const queue = [reasonStep, declarationStep, summaryResponse];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url === '/api/demo/session') {
          return jsonResponse(claimed);
        }
        if (url === '/api/chat/stream') {
          return sseResponse(queue.shift());
        }
        if (url === '/api/exchange/confirm') {
          return pendingConfirm;
        }
        throw new Error(`未预期的请求：${url}`);
      })
    );

    render(<App />);
    const user = userEvent.setup();
    const input = screen.getByLabelText('你的问题');

    await user.type(input, '我想换货');
    await user.click(screen.getByRole('button', { name: '查询' }));
    await screen.findByRole('button', { name: '质量问题' });
    await user.click(screen.getByRole('button', { name: '质量问题' }));
    await screen.findByRole('button', { name: '齐全' });
    await user.click(screen.getByRole('button', { name: '齐全' }));
    await screen.findByTestId('exchange-summary');

    const confirm = screen.getByRole('button', { name: '确认提交' });
    await user.click(confirm);

    // 确认请求未完成时按钮必须带原生 disabled，避免重复提交。
    expect(confirm).toBeDisabled();
    expect(confirm).toHaveAttribute('disabled');

    resolveConfirm(jsonResponse(submittedResponse));
    expect(await screen.findByTestId('exchange-receipt')).toHaveTextContent('已提交');
    expect(screen.getByTestId('exchange-application-id')).toHaveTextContent(
      'EX-AB12CD34EF56'
    );
  });

  it('自由文本无法判断商品现状时继续询问明确选择', async () => {
    const ineligible: ChatResponse = {
      status: 'exchange_flow',
      outcome: 'ineligible',
      reason: 'condition_not_met',
      message: '商品需保持完好，配件、赠品及原包装齐全且不影响二次销售才能申请换货。',
      sources: [sources[1]!]
    };
    const queue = [reasonStep, declarationStep, declarationStep, ineligible];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url === '/api/demo/session') {
          return jsonResponse(claimed);
        }
        if (url === '/api/chat/stream') {
          return sseResponse(queue.shift());
        }
        throw new Error(`未预期的请求：${url}`);
      })
    );

    render(<App />);
    const user = userEvent.setup();
    const input = screen.getByLabelText('你的问题');

    await user.type(input, '我想换货');
    await user.click(screen.getByRole('button', { name: '查询' }));
    await screen.findByRole('button', { name: '质量问题' });
    await user.click(screen.getByRole('button', { name: '质量问题' }));
    await screen.findByRole('button', { name: '齐全' });
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '查询' })).toBeEnabled());

    // 模糊自由文本不会生成摘要，助手继续展示二选一。
    const inputAfterStep = screen.getByLabelText('你的问题');
    await user.clear(inputAfterStep);
    await user.type(inputAfterStep, '商品不完好');
    expect(inputAfterStep).toHaveValue('商品不完好');
    await user.click(screen.getByRole('button', { name: '查询' }));
    expect(await screen.findByText('商品不完好')).toBeInTheDocument();
    // 模糊自由文本不会生成摘要，助手继续展示二选一。
    expect(screen.getAllByTestId('exchange-step-message').at(-1)).toHaveTextContent(
      '齐全或不齐全'
    );
    expect(screen.getAllByRole('button', { name: '齐全' }).length).toBeGreaterThan(0);
    expect(screen.getAllByRole('button', { name: '不齐全' }).length).toBeGreaterThan(0);
    expect(screen.queryByTestId('exchange-summary')).not.toBeInTheDocument();

    await user.click(screen.getAllByRole('button', { name: '不齐全' }).at(-1)!);
    expect(await screen.findByTestId('exchange-ineligible')).toHaveTextContent(
      '暂不能申请换货'
    );
    expect(screen.queryByTestId('exchange-summary')).not.toBeInTheDocument();
  });
});

describe('重复发起换货时同页只有一张可操作卡（1.2）', () => {
  function resumedStep(): ChatResponse {
    // reasonStep 是联合类型，展开后无法直接注解；先落成局部常量再按联合类型返回。
    const step = {
      ...reasonStep,
      interactionId: 'interaction-reason-2',
      // 服务端权威地指出这张卡替代了 A，页面据此让 A 只读、迁移草稿（草稿迁移属 2.2）。
      replacesInteractionId: 'interaction-reason-1'
    };
    return step as ChatResponse;
  }

  it('A 被 B 替代后 A 只读，B 是唯一可操作的新卡', async () => {
    vi.stubGlobal('fetch', mockConversation([
      reasonStep,
      answered,
      resumedStep()
    ]));
    render(<App />);
    const user = userEvent.setup();
    const input = screen.getByLabelText('你的问题');

    await user.type(input, '我想换货');
    await user.click(screen.getByRole('button', { name: '查询' }));
    await screen.findByRole('button', { name: '质量问题' });

    // 插问政策不影响 A；答复到达后 A 仍是一张卡。
    await user.clear(input);
    await user.type(input, '换货期限是多久？');
    await user.click(screen.getByRole('button', { name: '查询' }));
    await screen.findByTestId('answer-text');
    expect(screen.getAllByTestId('exchange-step')).toHaveLength(1);

    // 再说「我要换货」得到替代卡 B。
    await user.clear(input);
    await user.type(input, '我要换货');
    await user.click(screen.getByRole('button', { name: '查询' }));
    await waitFor(() => expect(screen.getAllByTestId('exchange-step')).toHaveLength(2));

    const qualityButtons = screen.getAllByRole('button', { name: '质量问题' });
    expect(qualityButtons).toHaveLength(2);
    // 旧卡 A 已被替代：按钮只读不可点，且标明已移至最新卡片。
    expect(qualityButtons[0]).toBeDisabled();
    expect(screen.getAllByTestId('exchange-step')[0]).toHaveTextContent('已移至最新卡片');
    // 新卡 B 是唯一可操作入口。
    expect(qualityButtons[1]).toBeEnabled();
    expect(screen.getAllByTestId('exchange-step')[1]).not.toHaveTextContent('已移至最新卡片');
  }, 10_000);

  it('同一交互标识重问只保留一张可操作卡', async () => {
    // 旧按钮被点击后服务端重问当前步骤，回传同一个标识，不应生成第二个可操作副本。
    vi.stubGlobal('fetch', mockConversation([reasonStep, reasonStep]));
    render(<App />);
    const user = userEvent.setup();
    const input = screen.getByLabelText('你的问题');

    await user.type(input, '继续换货');
    await user.click(screen.getByRole('button', { name: '查询' }));
    await screen.findByRole('button', { name: '质量问题' });

    await user.clear(input);
    await user.type(input, '继续换货');
    await user.click(screen.getByRole('button', { name: '查询' }));
    await waitFor(() => expect(screen.getAllByTestId('exchange-step')).toHaveLength(2));

    const qualityButtons = screen.getAllByRole('button', { name: '质量问题' });
    expect(qualityButtons.filter((button) => (button as HTMLButtonElement).disabled)).toHaveLength(1);
    expect(qualityButtons.at(-1)).toBeEnabled();
  });
});

describe('卡片内选填说明与双草稿（2.2）', () => {
  const declarationWithNote: ChatResponse = {
    ...declarationStep,
    reason: 'other',
    reasonNote: '尺码偏大',
    message: '已记录换货原因：其他原因。请选择商品现状：齐全或不齐全。'
  };
  const summaryWithNote: ChatResponse = {
    ...summaryResponse,
    summary: {
      ...summaryResponse.summary,
      reason: 'other',
      reasonLabel: '其他原因',
      reasonNote: '<b>尺码偏大</b>',
      shipping: { borneBy: 'customer', note: '因非质量问题换货，寄回运费由顾客承担。' }
    }
  };
  const submittedWithNote = {
    status: 'exchange_application',
    outcome: 'submitted',
    application: { applicationId: 'EX-AB12CD34EF56', status: 'submitted', reasonNote: '尺码偏大' }
  } as const;
  const answeredPolicy: ChatResponse = {
    ...answered,
    answer: '因商品质量问题换货的往返运费由商家承担。'
  };

  function chatBodies(fetchMock: ReturnType<typeof vi.fn>): Array<Record<string, unknown>> {
    return fetchMock.mock.calls
      .filter(([url]) => url === '/api/chat/stream')
      .map(([, init]) => JSON.parse(String(init?.body)) as Record<string, unknown>);
  }

  async function reachReasonStep(): Promise<ReturnType<typeof userEvent.setup>> {
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: '领取示例订单' }));
    await user.type(screen.getByLabelText('你的问题'), '我想换货');
    await user.click(screen.getByRole('button', { name: '查询' }));
    await screen.findByRole('button', { name: '其他原因' });
    return user;
  }

  it('点「其他原因」只展开独立说明框不发请求，留空点下一步仍进入申报', async () => {
    const fetchMock = mockConversation([reasonStep, declarationStep]);
    vi.stubGlobal('fetch', fetchMock);
    render(<App />);
    const user = await reachReasonStep();

    const before = fetchMock.mock.calls.filter(([url]) => url === '/api/chat/stream').length;
    await user.click(screen.getByRole('button', { name: '其他原因' }));
    expect(await screen.findByTestId('reason-note-input')).toBeInTheDocument();
    expect(screen.getByText('选填 · 将随申请保存 · 请勿填写个人信息')).toBeInTheDocument();
    expect(fetchMock.mock.calls.filter(([url]) => url === '/api/chat/stream')).toHaveLength(before);

    await user.click(screen.getByTestId('reason-note-next'));
    await waitFor(() =>
      expect(screen.getAllByTestId('exchange-step-message').at(-1)).toHaveTextContent('请选择商品现状'));
    const bodies = chatBodies(fetchMock);
    expect(bodies[1]).toEqual({
      action: { type: 'exchange_reason', interactionId: 'interaction-reason-1', value: 'other' }
    });
  }, 10_000);

  it('说明随下一步提交，聊天草稿与普通气泡都不拼入说明文字', async () => {
    const fetchMock = mockConversation([reasonStep, declarationStep]);
    vi.stubGlobal('fetch', fetchMock);
    render(<App />);
    const user = await reachReasonStep();

    const input = screen.getByLabelText('你的问题');
    await user.type(input, '运费问题留给聊天框');
    await user.click(screen.getByRole('button', { name: '其他原因' }));
    await user.type(screen.getByTestId('reason-note-input'), '尺码偏大');
    await user.click(screen.getByTestId('reason-note-next'));
    await screen.findByRole('button', { name: '齐全' });

    expect(chatBodies(fetchMock)[1]).toEqual({
      action: {
        type: 'exchange_reason',
        interactionId: 'interaction-reason-1',
        value: 'other',
        reasonNote: '尺码偏大'
      }
    });
    // 卡片提交不清空聊天草稿，用户气泡只显示选项名。
    expect(input).toHaveValue('运费问题留给聊天框');
    expect(userMessageTexts()).toEqual(expect.arrayContaining(['我想换货', '其他原因']));
    expect(userMessageTexts().some((text) => text.includes('尺码偏大'))).toBe(false);
  }, 10_000);

  it('说明框回车与输入法组合都不发送聊天消息，也不插入换行', async () => {
    const fetchMock = mockConversation([reasonStep]);
    vi.stubGlobal('fetch', fetchMock);
    render(<App />);
    const user = await reachReasonStep();
    await user.click(screen.getByRole('button', { name: '其他原因' }));
    const note = screen.getByTestId('reason-note-input') as HTMLTextAreaElement;

    await user.type(note, '尺码偏大{Enter}补充');
    expect(note).toHaveValue('尺码偏大补充');
    // 输入法组合期间的回车不视作提交。
    fireEvent.keyDown(note, { key: 'Enter', isComposing: true });
    expect(userMessageTexts()).toEqual(['我想换货']);
    expect(fetchMock.mock.calls.filter(([url]) => url === '/api/chat/stream')).toHaveLength(1);
  });

  it('质量问题仍一次点击提交，切换时清除未提交的说明草稿', async () => {
    const fetchMock = mockConversation([reasonStep, declarationStep]);
    vi.stubGlobal('fetch', fetchMock);
    render(<App />);
    const user = await reachReasonStep();

    await user.click(screen.getByRole('button', { name: '其他原因' }));
    await user.type(screen.getByTestId('reason-note-input'), '尺码偏大');
    await user.click(screen.getByRole('button', { name: '质量问题' }));
    await screen.findByRole('button', { name: '齐全' });

    expect(chatBodies(fetchMock)[1]).toEqual({
      action: { type: 'exchange_reason', interactionId: 'interaction-reason-1', value: 'quality' }
    });
    // 切回质量问题后说明框收起，旧草稿不在页面上残留。
    expect(screen.queryByTestId('reason-note-input')).not.toBeInTheDocument();
    expect(screen.queryByText('尺码偏大')).not.toBeInTheDocument();
  }, 10_000);

  it('政策插问不丢说明草稿，两处输入互不覆盖', async () => {
    const fetchMock = mockConversation([reasonStep, answeredPolicy, declarationStep]);
    vi.stubGlobal('fetch', fetchMock);
    render(<App />);
    const user = await reachReasonStep();

    await user.click(screen.getByRole('button', { name: '其他原因' }));
    await user.type(screen.getByTestId('reason-note-input'), '尺码偏大');
    const input = screen.getByLabelText('你的问题');
    await user.type(input, '换货期限是多久？');
    await user.click(screen.getByRole('button', { name: '查询' }));
    expect(await screen.findByTestId('answer-text')).toHaveTextContent(answeredPolicy.answer);

    // 政策答复到达后卡片草稿仍在，且可继续编辑。
    const note = screen.getByTestId('reason-note-input') as HTMLTextAreaElement;
    expect(note).toHaveValue('尺码偏大');
    await user.type(note, '，希望换小一号');
    expect(note).toHaveValue('尺码偏大，希望换小一号');
    expect(screen.getAllByTestId('exchange-step')).toHaveLength(1);
    expect(chatBodies(fetchMock)[1]).toEqual({
      question: '换货期限是多久？',
      policyResponseVersion: 2
    });
  }, 10_000);

  it('A 被 B 替代后草稿按 replacesInteractionId 只迁移一次，旧卡只读且当前卡可定位', async () => {
    const resumed: ChatResponse = {
      ...reasonStep,
      interactionId: 'interaction-reason-B',
      replacesInteractionId: 'interaction-reason-1'
    };
    const fetchMock = mockConversation([reasonStep, answeredPolicy, resumed]);
    vi.stubGlobal('fetch', fetchMock);
    render(<App />);
    const user = await reachReasonStep();

    await user.click(screen.getByRole('button', { name: '其他原因' }));
    await user.type(screen.getByTestId('reason-note-input'), '尺码偏大');
    const input = screen.getByLabelText('你的问题');
    await user.type(input, '换货期限是多久？');
    await user.click(screen.getByRole('button', { name: '查询' }));
    await screen.findByTestId('answer-text');
    expect(screen.getAllByTestId('exchange-step')).toHaveLength(1);

    await user.clear(input);
    await user.type(input, '我要换货');
    await user.click(screen.getByRole('button', { name: '查询' }));
    await waitFor(() => expect(screen.getAllByTestId('exchange-step')).toHaveLength(2));

    const cards = screen.getAllByTestId('exchange-step');
    const notes = screen.getAllByTestId('reason-note-input') as HTMLTextAreaElement[];
    expect(notes).toHaveLength(2);
    expect(cards[0]).toHaveTextContent('已移至最新卡片');
    expect(notes[0]).toBeDisabled();
    expect(notes[0]).toHaveValue('');
    expect(cards[1]).toHaveAttribute('data-current-step', 'true');
    expect(notes[1]).toBeEnabled();
    expect(notes[1]).toHaveValue('尺码偏大');
    expect(screen.getAllByRole('button', { name: '质量问题' })[0]).toBeDisabled();
    expect(screen.getAllByRole('button', { name: '质量问题' })[1]).toBeEnabled();

    // 旧卡上的定位入口把焦点交回当前卡，便于窄屏键盘操作。
    const locate = within(cards[0]!).getByRole('button', { name: '定位到最新卡片' });
    locate.focus();
    await user.keyboard('{Enter}');
    expect(document.activeElement).toBe(notes[1]);
  }, 10_000);

  it('摘要与回执按纯文本显示说明，未填时不出现空行', async () => {
    const fetchMock = mockConversation([reasonStep, declarationWithNote, summaryWithNote], submittedWithNote);
    vi.stubGlobal('fetch', fetchMock);
    render(<App />);
    const user = await reachReasonStep();

    await user.click(screen.getByRole('button', { name: '其他原因' }));
    await user.type(screen.getByTestId('reason-note-input'), '<b>尺码偏大</b>');
    await user.click(screen.getByTestId('reason-note-next'));
    await screen.findByRole('button', { name: '齐全' });
    // 原因已提交：原因卡只读，申报卡是唯一入口，不能从历史卡补填。
    expect(screen.getByTestId('reason-note-input')).toBeDisabled();
    expect(screen.getByTestId('reason-note-next')).toBeDisabled();
    expect(screen.getAllByTestId('exchange-step')[1]).toHaveAttribute('data-current-step', 'true');
    await user.click(screen.getByRole('button', { name: '齐全' }));
    expect(await screen.findByTestId('exchange-reason-note')).toHaveTextContent('<b>尺码偏大</b>');
    // React 默认转义：标记字符只是文本，不生成元素。
    expect(screen.queryByText('尺码偏大', { selector: 'b' })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '确认提交' }));
    expect(await screen.findByTestId('receipt-reason-note')).toHaveTextContent('尺码偏大');
    expect(screen.getByTestId('exchange-receipt')).toBeInTheDocument();
  }, 10_000);

  it('未填写说明的摘要与回执没有说明行', async () => {
    const fetchMock = mockConversation([reasonStep, declarationStep, summaryResponse]);
    vi.stubGlobal('fetch', fetchMock);
    render(<App />);
    const user = await reachReasonStep();

    await user.click(screen.getByRole('button', { name: '其他原因' }));
    await user.click(screen.getByTestId('reason-note-next'));
    await screen.findByRole('button', { name: '齐全' });
    await user.click(screen.getByRole('button', { name: '齐全' }));
    expect(await screen.findByTestId('exchange-summary')).toBeInTheDocument();
    expect(screen.queryByTestId('exchange-reason-note')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '确认提交' }));
    expect(await screen.findByTestId('exchange-receipt')).toBeInTheDocument();
    expect(screen.queryByTestId('receipt-reason-note')).not.toBeInTheDocument();
  }, 10_000);

  it('慢速 SSE 期间两处草稿仍可编辑，第二次发送被禁且不中断上一轮', async () => {
    let resolvePolicy: (value: Response) => void = () => undefined;
    const pendingPolicy = new Promise<Response>((resolve) => {
      resolvePolicy = resolve;
    });
    let policySignal: AbortSignal | undefined;
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/demo/session') return jsonResponse(claimed);
      if (url === '/api/chat/stream') {
        if (JSON.parse(String(init?.body)).question === '换货期限是多久？') {
          policySignal = init?.signal ?? undefined;
          return pendingPolicy;
        }
        return sseResponse(reasonStep);
      }
      throw new Error(`未预期的请求：${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<App />);
    const user = await reachReasonStep();

    await user.click(screen.getByRole('button', { name: '其他原因' }));
    await user.type(screen.getByTestId('reason-note-input'), '尺码偏大');
    const input = screen.getByLabelText('你的问题');
    await user.type(input, '换货期限是多久？');
    await user.click(screen.getByRole('button', { name: '查询' }));

    const note = screen.getByTestId('reason-note-input') as HTMLTextAreaElement;
    expect(note).toBeEnabled();
    await user.type(note, '，希望换小一号');
    expect(input).toBeEnabled();
    await user.clear(input);
    await user.type(input, '还没发出的补充');
    expect(screen.getByRole('button', { name: '质量问题' })).toBeDisabled();
    expect(screen.getByTestId('reason-note-next')).toBeDisabled();
    const before = fetchMock.mock.calls.filter(([url]) => url === '/api/chat/stream').length;
    fireEvent.click(screen.getByRole('button', { name: '质量问题' }));
    expect(fetchMock.mock.calls.filter(([url]) => url === '/api/chat/stream')).toHaveLength(before);
    expect(policySignal?.aborted).toBe(false);

    resolvePolicy(sseResponse(answeredPolicy));
    expect(await screen.findByTestId('answer-text')).toHaveTextContent(answeredPolicy.answer);
    expect(screen.getByTestId('reason-note-input')).toHaveValue('尺码偏大，希望换小一号');
    expect(input).toHaveValue('还没发出的补充');
    expect(screen.getByRole('button', { name: '质量问题' })).toBeEnabled();
  }, 10_000);

  it('字段校验失败在原卡提示修正，不提供重放被拒原文的按钮', async () => {
    let rejected = false;
    const rejectedNote = '尺码偏大 13800138000';
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/demo/session') return jsonResponse(claimed);
      if (url === '/api/chat/stream') {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        const action = body.action as { value?: string } | undefined;
        if (action?.value === 'other') {
          if (!rejected) {
            rejected = true;
            return {
              ok: false,
              status: 400,
              json: async () => ({
                status: 'invalid_request',
                message: '其他原因说明含有限制填写的个人信息，请删除后重试。'
              })
            };
          }
          return sseResponse(declarationStep);
        }
        return sseResponse(reasonStep);
      }
      throw new Error(`未预期的请求：${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<App />);
    const user = await reachReasonStep();

    await user.click(screen.getByRole('button', { name: '其他原因' }));
    await user.type(screen.getByTestId('reason-note-input'), rejectedNote);
    await user.click(screen.getByTestId('reason-note-next'));

    expect(await screen.findByTestId('reason-note-error')).toHaveTextContent('请删除后重试');
    const note = screen.getByTestId('reason-note-input') as HTMLTextAreaElement;
    expect(note).toHaveValue(rejectedNote);
    expect(note).toBeEnabled();
    expect(screen.queryByRole('button', { name: '重试' })).not.toBeInTheDocument();
    expect(userMessageTexts().some((text) => text.includes(rejectedNote))).toBe(false);

    await user.clear(note);
    await user.type(note, '尺码偏大');
    await user.click(screen.getByTestId('reason-note-next'));
    await waitFor(() => expect(chatBodies(fetchMock).length).toBe(3));
    expect(chatBodies(fetchMock)[2]).toEqual({
      action: {
        type: 'exchange_reason',
        interactionId: 'interaction-reason-1',
        value: 'other',
        reasonNote: '尺码偏大'
      }
    });
    // 被拒原文只在首次尝试里，修正后的新动作不重放它。
    expect(JSON.stringify(chatBodies(fetchMock)[2])).not.toContain('13800138000');
  }, 10_000);

  it('窄屏下用键盘填写说明并定位最新卡片（jsdom 视口模拟）', async () => {
    const originalWidth = window.innerWidth;
    const originalHeight = window.innerHeight;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 });
    try {
      const resumed: ChatResponse = {
        ...reasonStep,
        interactionId: 'interaction-reason-B',
        replacesInteractionId: 'interaction-reason-1'
      };
      vi.stubGlobal('fetch', mockConversation([reasonStep, resumed]));
      render(<App />);
      const user = await reachReasonStep();

      screen.getByRole('button', { name: '其他原因' }).focus();
      await user.keyboard('{Enter}');
      const note = await screen.findByTestId('reason-note-input');
      note.focus();
      await user.keyboard('尺码偏大');
      expect(note).toHaveValue('尺码偏大');
      screen.getByTestId('reason-note-next').focus();
      await user.keyboard('{Enter}');
      await waitFor(() => expect(screen.getAllByTestId('exchange-step')).toHaveLength(2));

      const current = screen.getAllByTestId('exchange-step')[1]!;
      expect(current).toHaveAttribute('data-current-step', 'true');
      const locate = within(screen.getAllByTestId('exchange-step')[0]!)
        .getByRole('button', { name: '定位到最新卡片' });
      locate.focus();
      await user.keyboard('{Enter}');
      // B 迁移了 A 的草稿与展开态，定位后优先聚焦可续填的说明框。
      expect(document.activeElement).toBe(within(current).getByTestId('reason-note-input'));
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: originalWidth });
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: originalHeight });
    }
  }, 10_000);
});

describe('返回修改原因入口（2.4）', () => {
  const editedReason: ChatResponse = {
    ...reasonStep,
    interactionId: 'interaction-reason-after-edit'
  };

  function chatBodies(fetchMock: ReturnType<typeof vi.fn>): Array<Record<string, unknown>> {
    return fetchMock.mock.calls
      .filter(([url]) => url === '/api/chat/stream')
      .map(([, init]) => JSON.parse(String(init?.body)));
  }

  async function startFlow(user: ReturnType<typeof userEvent.setup>) {
    await user.click(screen.getByRole('button', { name: '领取示例订单' }));
    await user.type(screen.getByLabelText('你的问题'), '我想换货');
    await user.click(screen.getByRole('button', { name: '查询' }));
    await screen.findByRole('button', { name: '质量问题' });
  }

  it('申报卡的返回修改只提交当前 interactionId，并提示原摘要将失效', async () => {
    const fetchMock = mockConversation([reasonStep, declarationStep, editedReason]);
    vi.stubGlobal('fetch', fetchMock);
    render(<App />);
    const user = userEvent.setup();
    await startFlow(user);
    await user.click(screen.getByRole('button', { name: '质量问题' }));
    await screen.findByRole('button', { name: '齐全' });

    const card = screen.getAllByTestId('exchange-step').at(-1)!;
    const edit = within(card).getByRole('button', { name: '返回修改原因' });
    expect(card).toHaveTextContent('修改后需重新申报，原摘要将失效');
    await user.click(edit);
    await waitFor(() => expect(chatBodies(fetchMock)).toHaveLength(3));
    expect(chatBodies(fetchMock)[2]).toEqual({
      action: {
        type: 'exchange_edit_reason',
        interactionId: 'interaction-declaration-1'
      }
    });
    expect(fetchMock.mock.calls.some(([url]) => url === '/api/exchange/confirm')).toBe(false);
    // 气泡展示动作标签「返回修改原因」，但动作载荷不含新的原因、说明或申报。
    expect(userMessageTexts()).toContain('返回修改原因');
  }, 10_000);

  it('有效摘要卡的返回修改只提交 confirmationId，不会顺手确认提交', async () => {
    const fetchMock = mockConversation([reasonStep, declarationStep, summaryResponse, editedReason]);
    vi.stubGlobal('fetch', fetchMock);
    render(<App />);
    const user = userEvent.setup();
    await startFlow(user);
    await user.click(screen.getByRole('button', { name: '质量问题' }));
    await screen.findByRole('button', { name: '齐全' });
    await user.click(screen.getByRole('button', { name: '齐全' }));
    const card = await screen.findByTestId('exchange-summary');

    const edit = within(card).getByRole('button', { name: '返回修改原因' });
    expect(card).toHaveTextContent('修改后需重新申报，原摘要将失效');
    await user.click(edit);
    await waitFor(() => expect(chatBodies(fetchMock)).toHaveLength(4));
    expect(chatBodies(fetchMock)[3]).toEqual({
      action: {
        type: 'exchange_edit_reason',
        confirmationId: 'confirm-abcdefghijklmnop'
      }
    });
    expect(fetchMock.mock.calls.some(([url]) => url === '/api/exchange/confirm')).toBe(false);
  }, 10_000);
});

describe('请求中断与人工暂停边界（2.3）', () => {
  function chatBodies(fetchMock: ReturnType<typeof vi.fn>): Array<Record<string, unknown>> {
    return fetchMock.mock.calls
      .filter(([url]) => url === '/api/chat/stream')
      .map(([, init]) => JSON.parse(String(init?.body)) as Record<string, unknown>);
  }

  async function reachReasonStep(user: ReturnType<typeof userEvent.setup>) {
    await user.click(screen.getByRole('button', { name: '领取示例订单' }));
    await user.type(screen.getByLabelText('你的问题'), '我想换货');
    await user.click(screen.getByRole('button', { name: '查询' }));
    await screen.findByRole('button', { name: '其他原因' });
  }

  it('多次失败只重试所点那一轮的原动作、原说明与原标识', async () => {
    const originalNote = '尺码偏大SYNTH-141';
    const changedNote = '临时改成小一号';
    let attempts = 0;
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/demo/session') return jsonResponse(claimed);
      if (url === '/api/chat/stream') {
        const body = JSON.parse(String(init?.body)) as { action?: { value?: string } };
        if (body.action?.value !== 'other') return sseResponse(reasonStep);
        attempts += 1;
        // 前两次说明动作响应丢失：结果未知，但载荷在发送时已经固定。
        if (attempts <= 2) throw new TypeError('network down');
        return sseResponse(declarationStep);
      }
      throw new Error(`未预期的请求：${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<App />);
    const user = userEvent.setup();
    await reachReasonStep(user);

    await user.click(screen.getByRole('button', { name: '其他原因' }));
    await user.type(screen.getByTestId('reason-note-input'), originalNote);
    await user.click(screen.getByTestId('reason-note-next'));
    expect(await screen.findByTestId('request-failed')).toHaveTextContent('未完成的问题');

    // 等待期间顾客改了草稿：重试必须忽略它，只重发第一次点击时的动作。
    await user.clear(screen.getByTestId('reason-note-input'));
    await user.type(screen.getByTestId('reason-note-input'), changedNote);
    await user.click(screen.getByTestId('reason-note-next'));
    await waitFor(() => expect(screen.getAllByTestId('request-failed')).toHaveLength(2));

    const bodies = chatBodies(fetchMock).filter((body) => 'action' in body);
    expect(bodies[0]).toEqual({
      action: {
        type: 'exchange_reason',
        interactionId: 'interaction-reason-1',
        value: 'other',
        reasonNote: originalNote
      }
    });
    expect((bodies[1]?.action as { reasonNote?: string }).reasonNote).toBe(changedNote);

    const firstFailure = screen.getAllByTestId('request-failed')[0]!;
    await user.click(within(firstFailure).getByRole('button', { name: '重试' }));
    await waitFor(() => expect(chatBodies(fetchMock).filter((body) => 'action' in body)).toHaveLength(3));
    expect(chatBodies(fetchMock).filter((body) => 'action' in body)[2]).toEqual(bodies[0]);
    // 重试不追加新的用户气泡，原草稿也保持在页面上。
    expect(userMessageTexts()).not.toContain(originalNote);
    expect(screen.getByTestId('reason-note-input')).toHaveValue(changedNote);
  }, 10_000);

  it('已知失效的动作失败不提供重试入口', async () => {
    let stage = 0;
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/demo/session') return jsonResponse(claimed);
      if (url === '/api/chat/stream') {
        const body = JSON.parse(String(init?.body)) as { action?: { type?: string } };
        if (body.action?.type === 'exchange_reason') return sseResponse(declarationStep);
        if (body.action?.type !== 'exchange_declaration') return sseResponse(reasonStep);
        stage += 1;
        expect(stage).toBe(1);
        return {
          ok: false,
          status: 400,
          json: async () => ({
            status: 'invalid_request',
            message: '该申报卡片已失效，请查看最新办理。'
          })
        };
      }
      throw new Error(`未预期的请求：${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<App />);
    const user = userEvent.setup();
    await reachReasonStep(user);
    await user.click(screen.getByRole('button', { name: '质量问题' }));
    await screen.findByRole('button', { name: '齐全' });
    await user.click(screen.getByRole('button', { name: '齐全' }));

    expect(await screen.findByTestId('request-failed')).toHaveTextContent('该申报卡片已失效');
    expect(screen.queryByRole('button', { name: '重试' })).not.toBeInTheDocument();
    // 非字段校验失败不误报「请在原卡片修改」。
    expect(screen.queryByTestId('failure-field-hint')).not.toBeInTheDocument();
    expect(chatBodies(fetchMock)).toHaveLength(3);
  }, 10_000);

  it('人工暂停时摘要不可操作，撤回或结单后只有本人恢复核对，失效摘要不能提交', async () => {
    const events = mockHandoffEventSources();
    const note = '<b>尺码偏大SYNTH-141</b>';
    const summaryWithNote: ChatResponse = {
      ...summaryResponse,
      summary: {
        ...summaryResponse.summary,
        reason: 'other',
        reasonLabel: '其他原因',
        reasonNote: note,
        shipping: { borneBy: 'customer', note: '因非质量问题换货，寄回运费由顾客承担。' }
      }
    };
    const closedTicket = {
      ticketId: 'HT-note-141',
state: 'closed',
closeReason: 'demo_completed',
      createdAt: 1,
claimedAt: 2,
closedAt: 3,
flowKind: 'exchange',
flowStep: 'confirmation'
    } as const;
    // 已进入处理中的工单是另一张票，不能把已结束的旧票倒退成处理中。
    const activeTicket = {
      ...closedTicket,
ticketId: 'HT-note-141-active',
      state: 'in_progress',
closedAt: null,
closeReason: null
    } as const;
    let valid = true;
    let ticket: Record<string, unknown> = { ...closedTicket };
    const actions: string[] = [];
    const fetchMock = vi.fn(async (url: string, options?: RequestInit) => {
      if (url === '/api/handoff/conversation') {
        return Response.json({ ticket, messages: [], cursor: 1 });
      }
      if (url === '/api/demo/session') return jsonResponse(claimed);
      if (url.endsWith('/actions')) {
        const action = JSON.parse(String(options?.body)).action as string;
        actions.push(action);
        if (action === 'withdraw' || action === 'close') {
          ticket = { ...activeTicket, state: 'closed', closedAt: 4, closeReason: 'visitor_withdrew' };
          return Response.json({ ticket, message: '已撤回模拟交接，可以继续使用助手。' });
        }
        if (valid) {
          return Response.json({ outcome: 'resumed', message: '已恢复原办理', response: summaryWithNote });
        }
        return Response.json({ outcome: 'needs_review', message: '原摘要已失效，请重新核对。' });
      }
      if (url === '/api/chat/stream') return sseResponse(summaryWithNote);
      if (url === '/api/exchange/confirm') return jsonResponse(submittedResponse);
      throw new Error(`未预期的请求：${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<App />);
    const user = userEvent.setup();

    await user.type(await screen.findByRole('textbox', { name: '发给 AI' }), '核对摘要');
    await user.click(screen.getByRole('button', { name: '发送' }));
    const summary = await screen.findByTestId('exchange-summary');
    expect(within(summary).getByTestId('exchange-reason-note')).toHaveTextContent(note);
    expect(within(summary).getByRole('button', { name: '确认提交' })).toBeEnabled();

    // 模拟坐席接单：本页立即进入暂停，原卡与确认都不能操作。
    act(() => events.emit({ type: 'ticket', sequence: 2, ticket: activeTicket }));
    await waitFor(() => expect(within(screen.getByTestId('exchange-summary'))
      .getByRole('button', { name: '确认提交' })).toBeDisabled());
    expect(within(screen.getByTestId('exchange-summary'))
      .getByRole('button', { name: '返回修改原因' })).toBeDisabled();
    expect(actions).toEqual([]);

    await user.click(screen.getByRole('button', { name: '撤回交接' }));
    await waitFor(() => expect(screen.getByTestId('handoff-current')).toHaveTextContent('已结束'));
    await user.click(screen.getByRole('button', { name: '继续原办理' }));
    await waitFor(() => expect(actions).toContain('resume'));
    // 恢复后的摘要仍显示同一说明（原摘要保留为历史只读卡）。
    expect(await screen.findAllByText(/尺码偏大SYNTH-141/u)).toHaveLength(2);
    expect(fetchMock.mock.calls.some(([url]) => url === '/api/exchange/confirm')).toBe(false);

    valid = false;
    await user.click(screen.getByRole('button', { name: '继续原办理' }));
    expect(await screen.findByText('原摘要已失效，请重新核对。')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '确认提交' })).not.toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([url]) => url === '/api/exchange/confirm')).toBe(false);
  }, 10_000);
});

describe('整页换货卡片生命周期与聊天互斥（#140/#138 复验）', () => {
  const cancelledResponse: ChatResponse = {
    status: 'exchange_flow', outcome: 'cancelled', message: '已取消本次换货。'
  };
  const alreadySubmittedResponse: ChatResponse = {
    status: 'exchange_flow',
outcome: 'already_submitted',
    application: { applicationId: 'EX-AB12CD34EF56', status: 'submitted' },
    message: '该订单已有换货申请。'
  };
  const expiredNotice: ChatResponse = {
    status: 'exchange_flow',
outcome: 'notice',
    message: '该换货摘要已过期，请重新核对。',
lifecycleReason: 'expired'
  };

  it('原因→申报→首次摘要：整页始终只有一张可操作卡，旧步骤只读', async () => {
    vi.stubGlobal('fetch', mockConversation([reasonStep, declarationStep, summaryResponse]));
    render(<App />);
    const user = userEvent.setup();

    await user.type(screen.getByLabelText('你的问题'), '我想换货');
    await user.click(screen.getByRole('button', { name: '查询' }));
    await screen.findByRole('button', { name: '质量问题' });
    expect(activeExchangeCardCount()).toBe(1);

    await user.click(screen.getByRole('button', { name: '质量问题' }));
    await screen.findByRole('button', { name: '齐全' });
    expect(activeExchangeCardCount()).toBe(1);

    await user.click(screen.getByRole('button', { name: '齐全' }));
    await screen.findByTestId('exchange-summary');
    expect(activeExchangeCardCount()).toBe(1);
    expect(exchangeCardStates()).toEqual(['superseded', 'superseded', 'active']);
  }, 10_000);

  it('返回修改原因后新原因与新摘要各只有一张可操作卡，旧摘要和申报只读', async () => {
    const edited: ChatResponse = { ...reasonStep, interactionId: 'reason-after-edit' };
    const declaration2: ChatResponse = { ...declarationStep, interactionId: 'declaration-after-edit' };
    const summary2: ChatResponse = { ...summaryResponse, confirmationId: 'confirm-after-edit-0001' };
    vi.stubGlobal('fetch', mockConversation([
      reasonStep, declarationStep, summaryResponse, edited, declaration2, summary2
    ]));
    render(<App />);
    const user = userEvent.setup();

    await reachSummary(user);
    await user.click(within(screen.getByTestId('exchange-summary'))
      .getByRole('button', { name: '返回修改原因' }));
    await waitFor(() => expect(screen.getAllByTestId('exchange-step')).toHaveLength(3));
    expect(activeExchangeCardCount()).toBe(1);

    await user.click(screen.getAllByRole('button', { name: '质量问题' }).at(-1)!);
    await waitFor(() => expect(screen.getAllByTestId('exchange-step')).toHaveLength(4));
    expect(activeExchangeCardCount()).toBe(1);

    await user.click(screen.getAllByRole('button', { name: '齐全' }).at(-1)!);
    await waitFor(() => expect(screen.getAllByTestId('exchange-summary')).toHaveLength(2));
    expect(activeExchangeCardCount()).toBe(1);
    expect(exchangeCardStates()).toEqual([
      'superseded', 'superseded', 'superseded', 'superseded', 'superseded', 'active'
    ]);
  }, 10_000);

  it('确认成功后可操作卡为 0，再次诉求返回同一回执仍为 0', async () => {
    vi.stubGlobal('fetch', mockConversation([
      reasonStep, declarationStep, summaryResponse, alreadySubmittedResponse
    ]));
    render(<App />);
    const user = userEvent.setup();
    const input = screen.getByLabelText('你的问题');

    await reachSummary(user);
    await user.click(screen.getByRole('button', { name: '确认提交' }));
    expect(await screen.findByTestId('exchange-receipt')).toBeInTheDocument();
    expect(activeExchangeCardCount()).toBe(0);
    expect(exchangeCardStates()).toEqual(['superseded', 'superseded', 'completed']);

    await user.clear(input);
    await user.type(input, '我要换货');
    await user.click(screen.getByRole('button', { name: '查询' }));
    expect(await screen.findByText('该订单已有换货申请。')).toBeInTheDocument();
    expect(activeExchangeCardCount()).toBe(0);
  }, 10_000);

  it('在摘要处说「取消换货」后整页可操作卡为 0', async () => {
    vi.stubGlobal('fetch', mockConversation([
      reasonStep, declarationStep, summaryResponse, cancelledResponse
    ]));
    render(<App />);
    const user = userEvent.setup();
    const input = screen.getByLabelText('你的问题');

    await reachSummary(user);
    await user.clear(input);
    await user.type(input, '取消换货');
    await user.click(screen.getByRole('button', { name: '查询' }));
    expect(await screen.findByText('已取消本次换货。')).toBeInTheDocument();
    expect(activeExchangeCardCount()).toBe(0);
    expect(exchangeCardStates()).toEqual(['superseded', 'superseded', 'expired']);
  }, 10_000);

  it('在原因步骤说「取消换货」后整页可操作卡为 0', async () => {
    vi.stubGlobal('fetch', mockConversation([reasonStep, cancelledResponse]));
    render(<App />);
    const user = userEvent.setup();
    const input = screen.getByLabelText('你的问题');

    await user.type(input, '我想换货');
    await user.click(screen.getByRole('button', { name: '查询' }));
    await screen.findByRole('button', { name: '质量问题' });
    expect(activeExchangeCardCount()).toBe(1);

    await user.clear(input);
    await user.type(input, '取消换货');
    await user.click(screen.getByRole('button', { name: '查询' }));
    expect(await screen.findByText('已取消本次换货。')).toBeInTheDocument();
    expect(activeExchangeCardCount()).toBe(0);
    expect(exchangeCardStates()).toEqual(['expired']);
  }, 10_000);

  it('「继续换货」重新展示同一有效摘要时只保留最新一张可操作卡', async () => {
    vi.stubGlobal('fetch', mockConversation([
      reasonStep, declarationStep, summaryResponse, summaryResponse
    ]));
    render(<App />);
    const user = userEvent.setup();
    const input = screen.getByLabelText('你的问题');

    await reachSummary(user);
    await user.clear(input);
    await user.type(input, '继续换货');
    await user.click(screen.getByRole('button', { name: '查询' }));
    await waitFor(() => expect(screen.getAllByTestId('exchange-summary')).toHaveLength(2));
    expect(activeExchangeCardCount()).toBe(1);
    expect(exchangeCardStates()).toEqual([
      'superseded', 'superseded', 'superseded', 'active'
    ]);
  }, 10_000);

  it('过期提示使全部历史换货卡失效，可操作卡为 0', async () => {
    vi.stubGlobal('fetch', mockConversation([
      reasonStep, declarationStep, summaryResponse, expiredNotice
    ]));
    render(<App />);
    const user = userEvent.setup();
    const input = screen.getByLabelText('你的问题');

    await reachSummary(user);
    await user.clear(input);
    await user.type(input, '继续换货');
    await user.click(screen.getByRole('button', { name: '查询' }));
    expect(await screen.findByText('该换货摘要已过期，请重新核对。')).toBeInTheDocument();
    expect(activeExchangeCardCount()).toBe(0);
    expect(exchangeCardStates()).toEqual(['superseded', 'superseded', 'expired']);
  }, 10_000);

  it('政策问题流式返回期间确认按钮禁用且不发出确认请求', async () => {
    let resolvePolicy: (value: Response) => void = () => undefined;
    const pendingPolicy = new Promise<Response>((resolve) => { resolvePolicy = resolve; });
    const queue = [reasonStep, declarationStep, summaryResponse];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/demo/session') return jsonResponse(claimed);
      if (url === '/api/chat/stream') {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        if (body.question === '换货期限是多久？') return pendingPolicy;
        return sseResponse(queue.shift());
      }
      if (url === '/api/exchange/confirm') return jsonResponse(submittedResponse);
      throw new Error(`未预期的请求：${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<App />);
    const user = userEvent.setup();
    const input = screen.getByLabelText('你的问题');

    await reachSummary(user);
    await user.type(input, '换货期限是多久？');
    await user.click(screen.getByRole('button', { name: '查询' }));
    await waitFor(() => {
      const submit = document.querySelector<HTMLButtonElement>('.composer-submit');
      expect(submit?.disabled).toBe(true);
    });

    const confirm = within(screen.getByTestId('exchange-summary'))
      .getByRole('button', { name: '确认提交' });
    expect(confirm).toBeDisabled();
    expect(activeExchangeCardCount()).toBe(0);
    expect(fetchMock.mock.calls.filter(([url]) => url === '/api/exchange/confirm')).toHaveLength(0);

    resolvePolicy(sseResponse(answered));
    expect(await screen.findByTestId('answer-text')).toHaveTextContent(answered.answer);
    await waitFor(() => expect(confirm).toBeEnabled());
    expect(activeExchangeCardCount()).toBe(1);
  }, 10_000);

  it('确认在途时聊天发送、快捷动作与重试全部锁定，草稿仍可编辑', async () => {
    let resolveConfirm: (value: unknown) => void = () => undefined;
    const pendingConfirm = new Promise((resolve) => { resolveConfirm = resolve; });
    let editFailed = false;
    const queue = [reasonStep, declarationStep, summaryResponse];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/demo/session') return jsonResponse(claimed);
      if (url === '/api/chat/stream') {
        const body = JSON.parse(String(init?.body)) as { action?: { type?: string } };
        if (body.action?.type === 'exchange_edit_reason' && !editFailed) {
          editFailed = true;
          throw new TypeError('network down');
        }
        return sseResponse(queue.shift());
      }
      if (url === '/api/exchange/confirm') return pendingConfirm;
      throw new Error(`未预期的请求：${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<App />);
    const user = userEvent.setup();

    await reachSummary(user);
    const summaryCard = screen.getByTestId('exchange-summary');
    await user.click(within(summaryCard).getByRole('button', { name: '返回修改原因' }));
    expect(await screen.findByTestId('request-failed')).toBeInTheDocument();
    const retry = screen.getByRole('button', { name: '重试' });
    expect(retry).toBeEnabled();

    const chatCallsBefore = fetchMock.mock.calls.filter(([url]) => url === '/api/chat/stream').length;
    await user.click(within(summaryCard).getByRole('button', { name: '确认提交' }));
    await waitFor(() => expect(summaryCard.parentElement).toHaveAttribute('data-card-state', 'submitting'));

    expect(document.querySelector<HTMLButtonElement>('.composer-submit')?.disabled).toBe(true);
    expect(screen.getByRole('button', { name: '发起退货' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '继续退货' })).toBeDisabled();
    expect(retry).toBeDisabled();
    expect(within(summaryCard).getByRole('button', { name: '返回修改原因' })).toBeDisabled();
    expect(activeExchangeCardCount()).toBe(0);

    const input = screen.getByLabelText('你的问题');
    await user.type(input, '还没发出的补充');
    expect(input).toHaveValue('还没发出的补充');

    // 绕过原生 disabled 直接派发事件，确认互斥由页面逻辑再次拦截。
    fireEvent.click(document.querySelector<HTMLButtonElement>('.composer-submit')!);
    fireEvent.click(retry);
    fireEvent.click(screen.getByRole('button', { name: '发起退货' }));
    fireEvent.click(within(summaryCard).getByRole('button', { name: '返回修改原因' }));
    expect(fetchMock.mock.calls.filter(([url]) => url === '/api/chat/stream')).toHaveLength(chatCallsBefore);

    resolveConfirm(jsonResponse(submittedResponse));
    expect(await screen.findByTestId('exchange-receipt')).toBeInTheDocument();
    expect(document.querySelector<HTMLButtonElement>('.composer-submit')?.disabled).toBe(false);
    expect(input).toHaveValue('还没发出的补充');
  }, 10_000);
});

describe('失效历史失败消息不可重放（复验）', () => {
  const NOTE = '尺码偏大STALE-SYNTH';
  const cancelled: ChatResponse = {
    status: 'exchange_flow', outcome: 'cancelled', message: '已取消本次换货。'
  };
  const replacementReason: ChatResponse = {
    ...reasonStep,
    interactionId: 'interaction-reason-2',
    replacesInteractionId: 'interaction-reason-1',
    message: '请重新选择换货原因。'
  };

  function exchangeActionBodies(fetchMock: ReturnType<typeof vi.fn>): Array<Record<string, unknown>> {
    return fetchMock.mock.calls
      .filter(([url]) => url === '/api/chat/stream')
      .map(([, init]) => JSON.parse(String(init?.body)) as Record<string, unknown>)
      .filter((body) => 'action' in body);
  }

  async function noteSubmitFails(user: ReturnType<typeof userEvent.setup>) {
    await user.click(screen.getByRole('button', { name: '领取示例订单' }));
    await user.type(screen.getByLabelText('你的问题'), '我想换货');
    await user.click(screen.getByRole('button', { name: '查询' }));
    await screen.findByRole('button', { name: '其他原因' });
    await user.click(screen.getByRole('button', { name: '其他原因' }));
    await user.type(screen.getByTestId('reason-note-input'), NOTE);
    await user.click(screen.getByTestId('reason-note-next'));
    return screen.findByTestId('request-failed');
  }

  function mockFailingNoteThen(followUp: ChatResponse) {
    let noteAttempts = 0;
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/demo/session') return jsonResponse(claimed);
      if (url === '/api/chat/stream') {
        const body = JSON.parse(String(init?.body)) as { action?: { type?: string }; question?: string };
        if (body.action?.type === 'exchange_reason') {
          noteAttempts += 1;
          throw new TypeError('network down');
        }
        if (body.question === '继续换货' || body.question === '取消换货') return sseResponse(followUp);
        return sseResponse(reasonStep);
      }
      throw new Error(`未预期的请求：${url}`);
    });
    return { fetchMock, noteAttempts: () => noteAttempts };
  }

  it('说明提交失败后继续换货生成新卡，历史失败消息的重试入口失效', async () => {
    const { fetchMock, noteAttempts } = mockFailingNoteThen(replacementReason);
    vi.stubGlobal('fetch', fetchMock);
    render(<App />);
    const user = userEvent.setup();
    const failure = await noteSubmitFails(user);

    // 结果未知且目标卡仍在：此刻重试合法。
    expect(within(failure).getByRole('button', { name: '重试' })).toBeEnabled();

    await user.type(screen.getByLabelText('你的问题'), '继续换货');
    await user.click(screen.getByRole('button', { name: '查询' }));
    expect(await screen.findByText('请重新选择换货原因。')).toBeInTheDocument();

    // 旧交互已由新卡替代：重试禁用并给出提示，绕过 disabled 也不再发送旧说明。
    expect(within(failure).getByRole('button', { name: '重试' })).toBeDisabled();
    expect(within(failure).getByTestId('failure-stale-hint')).toBeInTheDocument();
    fireEvent.click(within(failure).getByRole('button', { name: '重试' }));
    await waitFor(() => expect(exchangeActionBodies(fetchMock)).toHaveLength(1));
    expect(noteAttempts()).toBe(1);
  }, 10_000);

  it('说明提交失败后取消换货，历史失败消息的重试入口失效', async () => {
    const { fetchMock, noteAttempts } = mockFailingNoteThen(cancelled);
    vi.stubGlobal('fetch', fetchMock);
    render(<App />);
    const user = userEvent.setup();
    const failure = await noteSubmitFails(user);
    expect(within(failure).getByRole('button', { name: '重试' })).toBeEnabled();

    await user.type(screen.getByLabelText('你的问题'), '取消换货');
    await user.click(screen.getByRole('button', { name: '查询' }));
    expect(await screen.findByTestId('exchange-notice')).toHaveTextContent('已取消本次换货');

    expect(within(failure).getByRole('button', { name: '重试' })).toBeDisabled();
    fireEvent.click(within(failure).getByRole('button', { name: '重试' }));
    await waitFor(() => expect(exchangeActionBodies(fetchMock)).toHaveLength(1));
    expect(noteAttempts()).toBe(1);
  }, 10_000);

  it('正对照：结果未知且目标卡仍在时，历史失败消息仍可幂等重试', async () => {
    const { fetchMock, noteAttempts } = mockFailingNoteThen(replacementReason);
    vi.stubGlobal('fetch', fetchMock);
    render(<App />);
    const user = userEvent.setup();
    const failure = await noteSubmitFails(user);
    expect(within(failure).getByRole('button', { name: '重试' })).toBeEnabled();

    await user.click(within(failure).getByRole('button', { name: '重试' }));
    await waitFor(() => expect(noteAttempts()).toBe(2));
    const actions = exchangeActionBodies(fetchMock);
    expect(actions).toHaveLength(2);
    expect(actions[1]?.action).toEqual({
      type: 'exchange_reason', interactionId: 'interaction-reason-1', value: 'other', reasonNote: NOTE
    });
  }, 10_000);

  it('正对照：确认回包丢失后原 confirmationId 仍可重试，只生成一份申请', async () => {
    let confirmAttempts = 0;
    const queue = [reasonStep, declarationStep, summaryResponse];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/demo/session') return jsonResponse(claimed);
      if (url === '/api/chat/stream') {
        const next = queue.shift();
        if (!next) throw new Error('测试没有为这次问答准备响应');
        return sseResponse(next);
      }
      if (url === '/api/exchange/confirm') {
        confirmAttempts += 1;
        expect((JSON.parse(String(init?.body)) as { confirmationId: string }).confirmationId)
          .toBe('confirm-abcdefghijklmnop');
        if (confirmAttempts === 1) throw new TypeError('network down');
        return jsonResponse(submittedResponse);
      }
      throw new Error(`未预期的请求：${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<App />);
    const user = userEvent.setup();
    await reachSummary(user);

    const summary = screen.getByTestId('exchange-summary');
    await user.click(within(summary).getByRole('button', { name: '确认提交' }));
    const retry = await screen.findByRole('button', { name: '重试' });
    await user.click(retry);
    expect(await screen.findByTestId('exchange-receipt')).toBeInTheDocument();
    expect(confirmAttempts).toBe(2);
    expect(screen.getAllByTestId('exchange-receipt')).toHaveLength(1);
  }, 10_000);
});

it('重放已显示的切换结果保留新草稿和较新的提议', async () => {
  const item = { itemId: 'backpack-1', skuId: 'commuter-backpack', productName: demoOrder.productName, lineNumber: 1 };
  const target = { orderId: demoOrder.orderId, purchasedAt: Date.now(), item };
  const fromReturn = { ...target, operation: 'return' as const };
  const fromExchange = { ...target, operation: 'exchange' as const };
  const proposal: Extract<ChatResponse, { status: 'after_sales_switch'; outcome: 'proposal' }> = {
    status: 'after_sales_switch',
    outcome: 'proposal',
    proposalId: 'switch-first',
    expiresAt: Date.now() + 300_000,
    sourceFlow: { ...fromReturn, step: 'reason' },
    targetFlow: fromExchange,
    message: '切换会放弃原草稿。'
  };
  const result: ChatResponse = {
    status: 'after_sales_switch',
    outcome: 'switched',
    proposalId: proposal.proposalId,
    firstWrite: false,
    message: '已取消原办理并完成切换。',
    current: { operation: 'exchange', step: 'reason' },
    progress: { ...reasonStep, item }
  };
  const queue: Array<ChatResponse | 'dropped'> = [
    {
      status: 'return_flow',
      outcome: 'step',
      step: 'reason',
      interactionId: 'return-reason',
      orderId: demoOrder.orderId,
      item,
      message: '请选择退货原因。',
      options: [{ value: 'no_reason', label: '无理由退货' }]
    },
    proposal,
    'dropped',
    result,
    {
      ...proposal,
      proposalId: 'switch-second',
      sourceFlow: { ...fromExchange, step: 'reason' },
      targetFlow: fromReturn
    },
    result
  ];
  const fetchMock = vi.fn(async (url: string) => {
    if (url !== '/api/chat/stream') return new Response(null, { status: 404 });
    const next = queue.shift();
    if (next === 'dropped') throw new Error('模拟成功响应丢失');
    if (!next) throw new Error('多余的聊天请求');
    return sseResponse(next);
  });
  vi.stubGlobal('fetch', fetchMock);
  render(<App />);
  const user = userEvent.setup();
  await user.click(screen.getByRole('button', { name: '继续退货' }));
  await user.click(await screen.findByRole('button', { name: '改办换货' }));
  const firstOffer = await screen.findByTestId('after-sales-switch-proposal');
  const confirm = within(firstOffer).getByRole('button', { name: '取消原办理并切换' });
  await user.click(confirm);
  const retry = await screen.findByRole('button', { name: '重试' });
  await user.click(confirm);

  await user.click(await screen.findByRole('button', { name: '其他原因' }));
  const note = await screen.findByTestId('reason-note-input');
  await user.type(note, '新草稿');
  await user.click(screen.getByRole('button', { name: '改办退货' }));
  const [, secondOffer] = await screen.findAllByTestId('after-sales-switch-proposal');
  const keep = within(secondOffer!).getByRole('button', { name: '保留当前办理' });
  expect(keep).toBeEnabled();
  await user.click(retry);
  await waitFor(() => expect(screen.getAllByText('已取消原办理并完成切换。')).toHaveLength(2));
  expect(screen.getByTestId('reason-note-input')).toHaveValue('新草稿');
  expect(activeExchangeCardCount()).toBe(1);
  expect(keep).toBeEnabled();
}, 20_000);
