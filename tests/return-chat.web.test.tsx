// @vitest-environment jsdom
import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { App } from '../src/web/App';
import type { ChatResponse } from '../src/shared/chat';
import { sseResponse } from './support/sse-mock';
import { mockHandoffEventSources } from './support/handoff-events-mock';

const order = { orderId: 'SC-AB12CD34EF56', productName: '轻量通勤双肩包', status: '已签收' };
const sources = [
  { id: 'faq-return-window', title: '退货申请期限', excerpt: '含第 7 天', version: 'fixture' },
  { id: 'faq-return-shipping', title: '退货运费承担', excerpt: '由顾客承担', version: 'fixture' },
  { id: 'faq-return-condition', title: '退货商品条件', excerpt: '齐全', version: 'fixture' }
];
const confirmationId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const summaryResponse: ChatResponse = {
  status: 'return_flow',
outcome: 'summary',
interactionId: 'summary-step',
  confirmationId,
expiresAt: 1_900_000_000_000,
  summary: {
    ...order,
reason: 'no_reason',
reasonLabel: '无理由退货',
condition: '商品完好且齐全',
    shipping: '寄回运费由顾客承担。',
submissionNotice: '申请已提交表示已收到申请。',
sources
  }
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('同单两行由顾客选择，第二行贯穿退货步骤、摘要及回执', async () => {
  const [first, second] = [
    { itemId: 'earbuds-1', skuId: 'l1', productName: 'L1 蓝牙耳机', lineNumber: 1 },
    { itemId: 'earbuds-2', skuId: 'l1', productName: 'L1 蓝牙耳机', lineNumber: 2 }
  ] as const;
  const queue: ChatResponse[] = [
    {
      status: 'return_flow',
      outcome: 'step',
      step: 'order',
      interactionId: 'select-line',
      message: '请选择商品明细。',
      orders: [{ ...order, items: [first, second] }]
    },
    {
      status: 'return_flow',
      outcome: 'step',
      step: 'declaration',
      interactionId: 'declare-line',
      message: '核对商品现状',
      orderId: order.orderId,
      item: second,
      options: [{ value: 'complete', label: '商品齐全' }]
    },
    {
      ...summaryResponse,
      summary: { ...summaryResponse.summary, productName: second.productName, item: second }
    }
  ];
  const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(async (url) => {
    if (url === '/api/chat/stream') {
      const next = queue.shift();
      if (!next) throw new Error('多余的聊天请求');
      return sseResponse(next);
    }
    if (url === '/api/returns/confirm') {
      return Response.json({
        status: 'submitted',
        applicationId: 'RT-000000000000000002',
        orderId: order.orderId,
        item: second
      });
    }
    return new Response(null, { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);
  render(<App />);
  const user = userEvent.setup();
  await user.click(screen.getByRole('button', { name: '发起退货' }));
  expect(await screen.findByRole('button', { name: /第 1 项/u })).toBeEnabled();
  await user.click(screen.getByRole('button', { name: /第 2 项/u }));
  const secondStep = (await screen.findAllByTestId('return-step')).at(-1);
  expect(secondStep).toHaveTextContent('第 2 项 · L1 蓝牙耳机');
  await user.click(screen.getByRole('button', { name: '商品齐全' }));
  const preview = await screen.findByTestId('return-summary');
  expect(preview).toHaveTextContent('第 2 项 · L1 蓝牙耳机');
  await user.click(within(preview).getByRole('button', { name: '确认提交' }));
  expect(await screen.findByTestId('return-receipt')).toHaveTextContent('第 2 项 · L1 蓝牙耳机');
  expect(fetchMock.mock.calls.filter(([url]) => url === '/api/chat/stream')
    .map(([, request]) => JSON.parse(String(request?.body)))[1]).toEqual({
    action: { type: 'return_order', orderId: order.orderId, itemId: second.itemId, interactionId: 'select-line' }
  });
  expect(JSON.parse(String(fetchMock.mock.calls.find(([url]) => url === '/api/returns/confirm')?.[1]?.body)))
    .toEqual({ confirmationId });
}, 15_000);

it('顾客使用结构化按钮查看和取消退货摘要', async () => {
  const queue: ChatResponse[] = [
    {
      status: 'return_flow',
outcome: 'step',
step: 'order',
interactionId: 'order-step',
      message: '请选择要办理退货的示例订单。',
orders: [order]
    },
    {
      status: 'return_flow',
outcome: 'step',
step: 'reason',
interactionId: 'reason-step',
      orderId: order.orderId,
message: '请选择退货原因。',
      options: [{ value: 'no_reason', label: '无理由退货' }]
    },
    {
      status: 'return_flow',
outcome: 'step',
step: 'declaration',
interactionId: 'goods-step',
      orderId: order.orderId,
message: '请申报商品现状。',
      options: [{ value: 'complete', label: '商品完好，配件、赠品（如有）和原包装齐全' }]
    },
    summaryResponse,
    { status: 'return_flow', outcome: 'cancelled', message: '已取消退货办理。' }
  ];
  const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(async (url) => {
    if (url === '/api/demo/session') return Response.json({ status: 'claimed', order });
    if (url === '/api/chat/stream') {
      const result = queue.shift();
      if (!result) throw new Error('多余的聊天请求');
      return sseResponse(result);
    }
    return new Response(null, { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);
  render(<App />);
  const user = userEvent.setup();

  await user.click(screen.getByRole('button', { name: '领取示例订单' }));
  await user.click(screen.getByRole('button', { name: '发起退货' }));
  await user.click(await screen.findByRole('button', { name: new RegExp(order.orderId) }));
  await user.click(await screen.findByRole('button', { name: '无理由退货' }));
  await user.click(await screen.findByRole('button', { name: /原包装齐全/ }));

  const summary = await screen.findByTestId('return-summary');
  expect(summary).toHaveTextContent(order.orderId);
  expect(summary).toHaveTextContent('顾客承担');
  expect(within(summary).getByText('退货商品条件')).toBeVisible();
  await user.click(within(summary).getByRole('button', { name: '取消退货' }));
  expect(await screen.findByText('已取消退货办理。')).toBeVisible();
  expect(within(summary).queryByRole('button', { name: '取消退货' })).not.toBeInTheDocument();

  expect(fetchMock.mock.calls
    .filter(([url]) => url === '/api/chat/stream')
    .map(([, request]) => JSON.parse(String(request?.body)))).toEqual([
    { action: { type: 'return_start' } },
    { action: { type: 'return_order', interactionId: 'order-step', orderId: order.orderId } },
    { action: { type: 'return_reason', interactionId: 'reason-step', value: 'no_reason' } },
    { action: { type: 'return_declaration', interactionId: 'goods-step', value: 'complete' } },
    { action: { type: 'return_cancel', interactionId: 'summary-step' } }
  ]);
  expect(fetchMock.mock.calls.some(([url]) => url.startsWith('/api/returns'))).toBe(false);
}, 15_000);

it('只在顾客点击当前摘要的确认按钮后发送确认标识并显示退货回执', async () => {
  const queue: ChatResponse[] = [
    summaryResponse,
    { status: 'return_flow', outcome: 'notice', message: '请点击摘要中的确认按钮。' }
  ];
  let receiveConfirmation: (response: Response) => void = () => {};
  const confirmResponse = new Promise<Response>((resolve) => { receiveConfirmation = resolve; });
  const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(async (url) => {
    if (url === '/api/chat/stream') {
      const result = queue.shift();
      if (!result) throw new Error('多余的聊天请求');
      return sseResponse(result);
    }
    if (url === '/api/returns/confirm') return confirmResponse;
    return new Response(null, { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);
  render(<App />);
  const user = userEvent.setup();

  await user.click(screen.getByRole('button', { name: '继续退货' }));
  const summary = await screen.findByTestId('return-summary');
  await user.type(screen.getByRole('textbox', { name: '你的问题' }), '确认');
  await user.click(screen.getByRole('button', { name: '查询' }));
  expect(await screen.findByText('请点击摘要中的确认按钮。')).toBeVisible();
  const confirms = () => fetchMock.mock.calls.filter(([url]) => url === '/api/returns/confirm');
  expect(confirms()).toHaveLength(0);

  const confirm = within(summary).getByRole('button', { name: '确认提交' });
  await user.click(confirm);
  expect(confirm).toBeDisabled();
  expect(within(summary).getByRole('button', { name: '取消退货' })).toBeDisabled();
  const resume = screen.getByRole('button', { name: '继续退货' });
  expect(resume).toBeDisabled();
  await user.click(resume);
  expect(queue).toHaveLength(0);
  expect(fetchMock.mock.calls.filter(([url]) => url === '/api/chat/stream')).toHaveLength(2);
  await user.click(confirm);
  expect(confirms()).toHaveLength(1);
  const request = confirms()[0]![1];
  expect(request?.method).toBe('POST');
  expect(JSON.parse(String(request?.body))).toEqual({ confirmationId });
  expect(new Headers(request?.headers).get('x-shopcare-trace-id')).toBe('a'.repeat(32));

  receiveConfirmation(Response.json({ status: 'submitted', applicationId: 'RT-AB12CD34EF56' }));
  expect(await screen.findByTestId('return-receipt')).toHaveTextContent('退货申请已提交');
  expect(screen.getByTestId('return-receipt')).toHaveTextContent('RT-AB12CD34EF56');
  expect(screen.queryByRole('button', { name: '确认提交' })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '取消退货' })).not.toBeInTheDocument();
  expect(resume).toBeEnabled();
}, 15_000);

it('确认时订单已有换货申请，展示拒绝原因并移除原确认入口', async () => {
  const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(async (url) => {
    if (url === '/api/chat/stream') return sseResponse(summaryResponse);
    if (url === '/api/returns/confirm') {
      return Response.json({
        status: 'rejected', reason: 'exchange_exists', message: '这笔订单已有换货申请。'
      }, { status: 409 });
    }
    return new Response(null, { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);
  render(<App />);
  const user = userEvent.setup();

  await user.click(screen.getByRole('button', { name: '继续退货' }));
  await user.click(await screen.findByRole('button', { name: '确认提交' }));
  expect(await screen.findByText('这笔订单已有换货申请。')).toBeVisible();
  expect(screen.queryByRole('button', { name: '确认提交' })).not.toBeInTheDocument();
  expect(screen.queryByTestId('return-receipt')).not.toBeInTheDocument();
}, 15_000);

it('写入后回包丢失，刷新后继续退货可读回原回执，无须再次提交', async () => {
  const originalApplicationId = 'RT-AB12CD34EF56';
  const queue = [
    summaryResponse,
    { status: 'return_flow', outcome: 'receipt', applicationId: originalApplicationId, message: '退货申请已提交。' }
  ];
  const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(async (url) => {
    if (url === '/api/chat/stream') return sseResponse(queue.shift());
    if (url === '/api/returns/confirm') throw new TypeError('response lost');
    return new Response(null, { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);
  const firstPage = render(<App />);
  const user = userEvent.setup();
  const attempts = () => fetchMock.mock.calls.filter(([url]) => url === '/api/returns/confirm');

  await user.click(screen.getByRole('button', { name: '继续退货' }));
  await user.click(await screen.findByRole('button', { name: '确认提交' }));
  expect(await screen.findByRole('button', { name: '核对提交结果' })).toBeVisible();
  expect(attempts()).toHaveLength(1);

  firstPage.unmount();
  render(<App />);
  await user.click(screen.getByRole('button', { name: '继续退货' }));
  expect(await screen.findByTestId('return-receipt')).toHaveTextContent(originalApplicationId);
  expect(attempts()).toHaveLength(1);
  expect(screen.queryByRole('button', { name: '确认提交' })).not.toBeInTheDocument();
}, 15_000);

it('写入前超时，原确认待核对时不创建新摘要，刷新后仍用同一确认标识重试', async () => {
  const pendingMessage = '提交结果待确认，请核对原退货申请。';
  const queue = [
    summaryResponse, { status: 'return_flow', outcome: 'pending', confirmationId, message: pendingMessage }
  ];
  let confirms = 0;
  const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(async (url) => {
    if (url === '/api/chat/stream') return sseResponse(queue.shift());
    if (url === '/api/returns/confirm') {
      confirms += 1;
      return confirms === 1
        ? Response.json({ status: 'result_unknown', message: pendingMessage }, { status: 503 })
        : Response.json({ status: 'submitted', applicationId: 'RT-AB12CD34EF56' });
    }
    return new Response(null, { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);
  const firstPage = render(<App />);
  const user = userEvent.setup();

  await user.click(screen.getByRole('button', { name: '继续退货' }));
  await user.click(await screen.findByRole('button', { name: '确认提交' }));
  expect(await screen.findByText(pendingMessage)).toBeVisible();
  expect(screen.getByRole('button', { name: '发起退货' })).toBeDisabled();
  expect(screen.queryByRole('button', { name: '取消退货' })).not.toBeInTheDocument();
  expect(confirms).toBe(1);

  firstPage.unmount();
  render(<App />);
  await user.click(screen.getByRole('button', { name: '继续退货' }));
  expect(await screen.findByText(pendingMessage)).toBeVisible();
  expect(screen.getByRole('button', { name: '发起退货' })).toBeDisabled();
  expect(screen.queryByRole('button', { name: '取消退货' })).not.toBeInTheDocument();
  expect(confirms).toBe(1);
  await user.click(screen.getByRole('button', { name: '核对提交结果' }));
  expect(await screen.findByTestId('return-receipt')).toHaveTextContent('RT-AB12CD34EF56');

  expect(fetchMock.mock.calls
    .filter(([url]) => url === '/api/returns/confirm')
    .map(([, request]) => JSON.parse(String(request?.body)))).toEqual([{ confirmationId }, { confirmationId }]);
  expect(fetchMock.mock.calls
    .filter(([url]) => url === '/api/chat/stream')
    .map(([, request]) => JSON.parse(String(request?.body)))).toEqual([
    { action: { type: 'return_resume' } }, { action: { type: 'return_resume' } }
  ]);
}, 15_000);

it('恢复已绑定商品的退货时，质量原因卡可切换或由顾客发起人工', async () => {
  const item = { itemId: 'backpack-1', skuId: 'commuter-backpack', productName: order.productName, lineNumber: 1 };
  const queue: ChatResponse[] = [
    {
      status: 'return_flow',
outcome: 'step',
step: 'reason',
interactionId: 'restored',
      orderId: order.orderId,
message: '请选择退货原因。',
      options: [{ value: 'quality', label: '质量问题' }]
    },
    {
      status: 'return_flow',
outcome: 'manual',
interactionId: 'restored',
      orderId: order.orderId,
      item,
      message: '质量问题可选择转人工处理。',
sources: [sources[1]!]
    },
    {
      status: 'handoff',
outcome: 'ticket',
message: '已为你发起人工交接。',
      ticket: {
        ticketId: 'HO-AB12CD34EF56',
state: 'waiting',
createdAt: 1_900_000_000_000,
        closeReason: null,
claimedAt: null,
closedAt: null,
flowKind: null,
flowStep: null
      }
    }
  ];
  const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(async (url) => {
    if (url === '/api/chat/stream') {
      const result = queue.shift();
      if (!result) throw new Error('多余的聊天请求');
      return sseResponse(result);
    }
    return new Response(null, { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);
  render(<App />);
  const user = userEvent.setup();
  const requests = () => fetchMock.mock.calls
    .filter(([url]) => url === '/api/chat/stream')
    .map(([, request]) => JSON.parse(String(request?.body)));

  await user.click(screen.getByRole('button', { name: '继续退货' }));
  await user.click(await screen.findByRole('button', { name: '质量问题' }));
  expect(await screen.findByText('质量问题可选择转人工处理。')).toBeVisible();
  expect(screen.getByRole('button', { name: '改办换货' })).toBeEnabled();
  expect(screen.getByRole('button', { name: '换一件商品' })).toBeEnabled();
  expect(screen.queryByTestId('return-summary')).not.toBeInTheDocument();
  expect(requests()).toEqual([
    { action: { type: 'return_resume' } },
    { action: { type: 'return_reason', interactionId: 'restored', value: 'quality' } }
  ]);

  await user.click(screen.getByRole('button', { name: '转人工' }));
  expect(await screen.findByTestId('handoff-text')).toHaveTextContent('已为你发起人工交接。');
  expect(requests().at(-1)).toEqual({ question: '转人工', policyResponseVersion: 2 });
}, 15_000);

it('原退货摘要在人工交接和结单后保持失效，主动继续才展示重新核对步骤', async () => {
  const events = mockHandoffEventSources();
  const ticket = {
    ticketId: 'HT-return',
state: 'waiting',
closeReason: null,
createdAt: 1,
    claimedAt: null,
closedAt: null,
flowKind: 'return',
flowStep: 'confirmation'
  };
  const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(async (url) => {
    if (url === '/api/handoff/conversation') return Response.json({ ticket: null, messages: [], cursor: 0 });
    if (url === '/api/chat/stream') return sseResponse(summaryResponse);
    if (url === '/api/handoff/HT-return/actions') {
      return Response.json({
        outcome: 'resumed',
message: '已继续原办理。',
        response: {
          status: 'return_flow',
outcome: 'step',
step: 'declaration',
orderId: order.orderId,
          interactionId: 'renewed-step',
message: '原摘要已失效，请重新核对商品现状。',
          options: [{ value: 'complete', label: '商品完好且原包装齐全' }]
        }
      });
    }
    return new Response(null, { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);
  render(<App />);
  const user = userEvent.setup();

  await user.click(screen.getByRole('button', { name: '继续退货' }));
  expect(await screen.findByRole('button', { name: '确认提交' })).toBeVisible();

  act(() => events.emit({ type: 'ticket', sequence: 1, ticket }));
  expect(await screen.findByText('待接单')).toBeVisible();
  expect(screen.queryByRole('button', { name: '确认提交' })).not.toBeInTheDocument();
  act(() => events.emit({ type: 'ticket', sequence: 2, ticket: { ...ticket, state: 'in_progress', claimedAt: 2 } }));
  expect(await screen.findByText('处理中')).toBeVisible();
  expect(screen.queryByRole('button', { name: '取消退货' })).not.toBeInTheDocument();

  act(() => events.emit({
    type: 'ticket', sequence: 3, ticket: { ...ticket, state: 'closed', closeReason: 'demo_completed', claimedAt: 2, closedAt: 3 }
  }));
  const resume = await screen.findByRole('button', { name: '继续原办理' });
  expect(screen.queryByRole('button', { name: '确认提交' })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '取消退货' })).not.toBeInTheDocument();

  await user.click(resume);
  expect(await screen.findByText('原摘要已失效，请重新核对商品现状。')).toBeVisible();
  expect(screen.getByRole('button', { name: '商品完好且原包装齐全' })).toBeEnabled();
  expect(screen.queryByRole('button', { name: '确认提交' })).not.toBeInTheDocument();
  expect(fetchMock.mock.calls.filter(([url]) => url === '/api/returns/confirm')).toHaveLength(0);
  const actions = fetchMock.mock.calls.filter(([url]) => url === '/api/handoff/HT-return/actions');
  expect(actions).toHaveLength(1);
  expect(JSON.parse(String(actions[0]![1]?.body))).toEqual({ action: 'resume' });
}, 15_000);

it('换到新工单后不把旧工单迟到的退货接续结果插入对话', async () => {
  const events = mockHandoffEventSources();
  const original = {
    ticketId: 'HT-original-return',
state: 'closed',
closeReason: 'demo_completed',
    createdAt: 1,
claimedAt: 2,
closedAt: 3,
flowKind: 'return',
flowStep: 'confirmation'
  };
  let finishResume: (response: Response) => void = () => {};
  const pendingResume = new Promise<Response>((resolve) => { finishResume = resolve; });
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/handoff/conversation') return Response.json({ ticket: original, messages: [], cursor: 0 });
    if (url === '/api/handoff/HT-original-return/actions') return pendingResume;
    return new Response(null, { status: 404 });
  }));
  render(<App />);
  await userEvent.setup().click(await screen.findByRole('button', { name: '继续原办理' }));

  act(() => events.emit({
    type: 'ticket',
sequence: 1,
    ticket: {
      ticketId: 'HT-new',
state: 'waiting',
closeReason: null,
createdAt: 4,
      claimedAt: null,
closedAt: null,
flowKind: null,
flowStep: null
    }
  }));
  expect(await screen.findByText('HT-new')).toBeVisible();
  await act(async () => {
    finishResume(Response.json({
      outcome: 'resumed',
message: '旧退货已继续。',
      response: { status: 'return_flow', outcome: 'receipt', applicationId: 'RT-AB12CD34EF56', message: '退货申请已提交。' }
    }));
  });
  expect(screen.queryByText('旧退货已继续。')).not.toBeInTheDocument();
  expect(screen.queryByTestId('return-receipt')).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: '撤回交接' })).toBeEnabled();
}, 15_000);

it('继续已结单的原办理能回读已提交的退货，且不再次确认', async () => {
  mockHandoffEventSources();
  const ticket = {
    ticketId: 'HT-submitted-return',
state: 'closed',
closeReason: 'demo_completed',
    createdAt: 1,
claimedAt: 2,
closedAt: 3,
flowKind: 'return',
flowStep: 'confirmation'
  };
  const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(async (url) => {
    if (url === '/api/handoff/conversation') return Response.json({ ticket, messages: [], cursor: 0 });
    if (url === '/api/handoff/HT-submitted-return/actions') {
      return Response.json({
        outcome: 'resumed',
message: '已继续原办理。',
        response: { status: 'return_flow', outcome: 'receipt', applicationId: 'RT-AB12CD34EF56', message: '退货申请已提交。' }
      });
    }
    return new Response(null, { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);
  render(<App />);

  await userEvent.setup().click(await screen.findByRole('button', { name: '继续原办理' }));
  expect(await screen.findByTestId('return-receipt')).toHaveTextContent('RT-AB12CD34EF56');
  expect(screen.queryByRole('button', { name: '确认提交' })).not.toBeInTheDocument();
  expect(fetchMock.mock.calls.some(([url]) => url === '/api/returns/confirm')).toBe(false);
}, 15_000);
