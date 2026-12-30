/* eslint-disable no-await-in-loop -- 每次故障须完成结算，下一次请求才可触发下一阶段。 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { buildApp } from '../src/server/app';
import {
  createOrderItemToolClient,
  createOrderToolClient,
  createReturnToolClient,
  type OrderToolClientOptions
} from '../src/server/orders-mcp/client';
import { signItemReadDelegation } from '../src/server/orders-mcp/delegation';
import { ITEM_AFTER_SALES_TOOL_NAME as AFTER_SALES, ITEM_ELIGIBILITY_TOOL_NAME as ELIGIBILITY } from '../src/server/orders-mcp/item-read-tool';
import { buildOrdersMcpApp } from '../src/server/orders-mcp/server';
import { createServiceCircuits, type ServiceCircuitEvent, type ServiceCircuits } from '../src/server/service-circuit';
import { ORDER_DELEGATION_META_KEY, ORDER_TOOL_NAME } from '../src/shared/order-tool';
import { removeTempDir } from './support/temp';

const HOST = 'shopcare.test';
const HEADERS = { host: HOST, origin: `http://${HOST}` };
const TOKEN = 'order-circuit-synthetic-service';
const SECRET = 'order-circuit-synthetic-delegation';
const NOW = Date.parse('2026-12-27T04:00:00Z');
const UNAVAILABLE_ORDER = {
  status: 'order_query',
  outcome: 'tool_unavailable',
  message: '订单查询服务暂时不可用，请稍后重试。'
};
const UNAVAILABLE_ITEM = { resultCode: 'unavailable' };
const NO_DATA = { resultCode: 'not_found' };
const DENIED = { resultCode: 'invalid_delegation' };

let folder: string;
let databasePath: string;
let app: FastifyInstance;
let mcp: FastifyInstance;
let endpoint: string;
let circuits: ServiceCircuits;
let circuitEvents: ServiceCircuitEvent[];
let elapsed: number;
let seen: string[];
type Fault = number | 'disconnect' | undefined;
let serviceFault: ((stage: string) => Fault | Promise<Fault>) | undefined;
let releaseWaiters: Array<() => void>;
let submittedCalls: number;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  folder = mkdtempSync(join(tmpdir(), 'shopcare-order-circuit-'));
  databasePath = join(folder, 'shopcare.sqlite');
  seen = [];
  serviceFault = undefined;
  elapsed = 0;
  circuitEvents = [];
  releaseWaiters = [];
  submittedCalls = 0;
  circuits = createServiceCircuits({
    now: () => elapsed, onEvent: (event) => circuitEvents.push(event)
  });
  mcp = buildOrdersMcpApp({
    databasePath, internalToken: TOKEN, delegationSecret: SECRET, now: () => NOW
  });
  mcp.addHook('preHandler', async (request, reply) => {
    const message = request.body as { method?: string; params?: { name?: string } } | undefined;
    const stage = message?.method === 'tools/call' ? message.params?.name ?? 'tools/call'
      : message?.method ?? request.method;
    seen.push(stage);
    const status = await serviceFault?.(stage);
    if (status === 'disconnect') {
      reply.hijack();
      reply.raw.destroy();
      return;
    }
    if (status !== undefined) return reply.code(status).send({ status: 'synthetic_failure' });
  });
  endpoint = `${await mcp.listen({ host: '127.0.0.1', port: 0 })}/mcp`;
  app = buildApp({
    config: { chatMode: 'preset', databasePath },
    now: () => NOW,
    rateLimit: { limit: 100 },
    orderToolClient: createOrderToolClient(toolOptions({ timeoutMs: 120_000 })),
    returnToolClient: createReturnToolClient(toolOptions({
      async fetchImpl(resource, init) {
        const response = await fetch(resource, init);
        const message = typeof init?.body === 'string'
          ? JSON.parse(init.body) as { method?: string; params?: { name?: string } }
          : undefined;
        if (message?.method === 'tools/call' && message.params?.name === 'returns_submit') {
          submittedCalls++;
          if (submittedCalls === 1) {
            // 读完内网回包，再模拟回包遗失，确保实际写入已经完成。
            await response.text();
            throw new Error('模拟内网写入后回包丢失');
          }
        }
        return response;
      }
    }))
  });
});

afterEach(async () => {
  releaseWaiters.forEach((release) => release());
  circuits?.close();
  vi.useRealTimers();
  await app?.close();
  mcp?.server.closeAllConnections();
  await mcp?.close();
  removeTempDir(folder);
});

async function claim() {
  const response = await app.inject({
    method: 'POST', url: '/api/demo/session', headers: HEADERS
  });
  expect(response.statusCode).toBe(200);
  const raw = response.headers['set-cookie'];
  const cookie = (Array.isArray(raw) ? raw[0] : raw)?.split(';')[0];
  if (!cookie) throw new Error('缺少合成演示会话');
  const { orderId } = response.json<{ order: { orderId: string } }>().order;
  return useDb((db) => {
    const session = db.prepare(`
      SELECT visitor_id AS visitorId, expires_at AS expiresAt FROM demo_sessions WHERE order_id = ?
    `).get(orderId) as { visitorId: string; expiresAt: number };
    const { itemId } = db.prepare(`
      SELECT item_id AS itemId FROM demo_order_items WHERE order_id = ?
    `).get(orderId) as { itemId: string };
    return { cookie, orderId, itemId, session };
  });
}

async function lookup(cookie: string, orderId: string, runtime = app) {
  const response = await runtime.inject({
    method: 'POST',
    url: '/api/chat',
    headers: { host: HOST, cookie },
    payload: { question: `查订单 ${orderId}` }
  });
  expect(response.statusCode).toBe(200);
  return response.json();
}

function calls(stage: string) {
  return seen.filter((value) => value === stage).length;
}

function toolOptions(overrides: Partial<OrderToolClientOptions> = {}): OrderToolClientOptions {
  return {
    endpoint,
    internalToken: TOKEN,
    delegationSecret: SECRET,
    now: () => NOW,
    serviceCircuits: circuits,
    ...overrides
  };
}

async function advance(ms: number) {
  elapsed += ms;
  await vi.advanceTimersByTimeAsync(ms);
}

function useDb<T>(run: (db: DatabaseSync) => T, readOnly = true): T {
  const db = new DatabaseSync(databasePath, { readOnly });
  try {
    return run(db);
  } finally {
    db.close();
  }
}

function snapshot() {
  return useDb((db) => Object.fromEntries([
    'exchange_flows', 'exchange_summaries', 'exchange_applications',
    'return_flows', 'return_authorizations', 'return_applications',
    'after_sales_flow_revisions', 'after_sales_switch_proposals'
  ].map((table) => [table, db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()])));
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((finish) => { resolve = finish; });
  return { promise, resolve };
}

function holdTool(name: string) {
  const entered = deferred<undefined>();
  const held = deferred<Fault>();
  releaseWaiters.push(() => held.resolve(undefined));
  serviceFault = (stage) => {
    if (stage !== name) return undefined;
    entered.resolve(undefined);
    return held.promise;
  };
  return { entered: entered.promise, release: (fault?: Fault) => held.resolve(fault) };
}

function failStage(name: string, fault: Fault) {
  serviceFault = (stage) => (stage === name ? fault : undefined);
}

async function openOrder(cookie: string, orderId: string, failureStage = ORDER_TOOL_NAME) {
  failStage(failureStage, 503);
  for (let index = 0; index < 3; index++) {
    expect(await lookup(cookie, orderId)).toEqual(UNAVAILABLE_ORDER);
  }
}

it('整单读取的第三次上游故障后，聊天仍给同一重试提示且没有新握手或工具请求', async () => {
  const owner = await claim();
  for (const status of [408, 429, 503]) {
    failStage(ORDER_TOOL_NAME, status);
    expect(await lookup(owner.cookie, owner.orderId)).toEqual(UNAVAILABLE_ORDER);
  }
  const outboundCount = seen.length;
  expect(await lookup(owner.cookie, owner.orderId)).toEqual(UNAVAILABLE_ORDER);
  expect(seen).toHaveLength(outboundCount);
  expect(calls('initialize')).toBe(3);
  expect(calls(ORDER_TOOL_NAME)).toBe(3);
  expect(circuitEvents.map(({ settlement }) => settlement)).toEqual([
    'failure', 'failure', 'failure', 'short_circuit'
  ]);
  const observed = circuitEvents.reduce((sum, event) => sum + event.outboundCount, 0);
  expect(observed).toBe(outboundCount);
  const disabled = createOrderToolClient(toolOptions({ serviceCircuits: undefined }));
  expect(await disabled.getStatus({ orderId: owner.orderId, visitorId: owner.session.visitorId }))
    .toEqual({ status: 'error', reason: 'unavailable' });
  expect(calls('initialize')).toBe(4);
  expect(calls(ORDER_TOOL_NAME)).toBe(4);
});

it('应用装配的远端整单客户端在 JSON 与 SSE 共用许可，不影响另一应用实例', async () => {
  const owner = await claim();
  const makeRuntime = () => buildApp({
    config: {
      chatMode: 'preset',
      databasePath,
      orderMcpUrl: endpoint,
      mcpInternalToken: TOKEN,
      delegationSecret: SECRET
    },
    now: () => NOW,
    serviceCircuit: { now: () => elapsed }
  });
  const runtime = makeRuntime();
  const other = makeRuntime();
  async function streamLookup() {
    const response = await runtime.inject({
      method: 'POST',
      url: '/api/chat/stream',
      headers: { ...HEADERS, cookie: owner.cookie, accept: 'text/event-stream' },
      payload: { question: `查订单 ${owner.orderId}` }
    });
    expect(response.statusCode).toBe(200);
    const events = response.body.split(/\r?\n/).filter((line) => line.startsWith('data: '));
    return events.map((line) => JSON.parse(line.slice(6)))
      .find((event) => event.type === 'final')?.response;
  }
  try {
    failStage(ORDER_TOOL_NAME, 503);
    expect(await lookup(owner.cookie, owner.orderId, runtime)).toEqual(UNAVAILABLE_ORDER);
    expect(await streamLookup()).toEqual(UNAVAILABLE_ORDER);
    expect(await lookup(owner.cookie, owner.orderId, runtime)).toEqual(UNAVAILABLE_ORDER);
    serviceFault = undefined;
    expect(await streamLookup()).toEqual(UNAVAILABLE_ORDER);
    expect(calls(ORDER_TOOL_NAME)).toBe(3);
    expect(calls('initialize')).toBe(3);
    expect(await lookup(owner.cookie, owner.orderId, other)).toMatchObject({ outcome: 'found' });
    expect(calls(ORDER_TOOL_NAME)).toBe(4);
    expect(calls('initialize')).toBe(4);
  } finally {
    await runtime.close();
    await other.close();
  }
});

it('整单 RPC 等不到结果时按原工具超时返回，迟到回包不会第二次结算', async () => {
  const owner = await claim();
  const client = createOrderToolClient(toolOptions({ timeoutMs: 5_000 }));
  const target = { orderId: owner.orderId, visitorId: owner.session.visitorId };
  for (let index = 0; index < 3; index++) {
    const gate = holdTool(ORDER_TOOL_NAME);
    const pending = client.getStatus(target);
    await gate.entered;
    await advance(5_000);
    expect(await pending).toEqual({ status: 'error', reason: 'timeout' });
    gate.release();
  }
  expect(await client.getStatus(target)).toEqual({ status: 'error', reason: 'unavailable' });
  expect(circuitEvents.map(({ settlement }) => settlement)).toEqual([
    'failure', 'failure', 'failure', 'short_circuit'
  ]);
  expect(calls(ORDER_TOOL_NAME)).toBe(3);
});

it('半开时初始化通知也受原时限约束，通知在途取消不计故障', async () => {
  const owner = await claim();
  const client = createOrderToolClient(toolOptions({ timeoutMs: 1_000 }));
  const target = { orderId: owner.orderId, visitorId: owner.session.visitorId };
  await openOrder(owner.cookie, owner.orderId);
  await advance(30_000);

  const notification = 'notifications/initialized';
  const stalled = holdTool(notification);
  const pending = client.getStatus(target);
  await stalled.entered;
  await advance(1_000);
  const nextTurn = new Promise((resolve) => setImmediate(() => resolve('pending')));
  expect(await Promise.race([pending, nextTurn])).toEqual({ status: 'error', reason: 'timeout' });
  expect(circuitEvents.at(-1)).toMatchObject({ settlement: 'failure', transition: 'reopened' });
  expect(calls(ORDER_TOOL_NAME)).toBe(3);
  stalled.release();

  await advance(30_000);
  const waiting = holdTool(notification);
  const controller = new AbortController();
  const cancelled = client.getStatus({ ...target, signal: controller.signal });
  await waiting.entered;
  controller.abort();
  expect(await cancelled).toMatchObject({ status: 'error' });
  expect(circuitEvents.at(-1)).toMatchObject({ settlement: 'neutral', state: 'half_open' });
  waiting.release();
  serviceFault = undefined;
  expect(await client.getStatus(target)).toMatchObject({ status: 'ok' });
  expect(circuitEvents.at(-1)).toMatchObject({ settlement: 'success', transition: 'closed' });
  expect(calls(ORDER_TOOL_NAME)).toBe(4);
});

it('整单恢复只放一笔探测，迟到成功不提前恢复，失败再冷却且取消能立即让出名额', async () => {
  const owner = await claim();
  const oldGate = holdTool(ORDER_TOOL_NAME);
  const old = lookup(owner.cookie, owner.orderId);
  await oldGate.entered;

  failStage(ORDER_TOOL_NAME, 503);
  for (let index = 0; index < 3; index++) {
    if (index !== 0) await advance(1000);
    expect(await lookup(owner.cookie, owner.orderId)).toEqual(UNAVAILABLE_ORDER);
  }
  expect(calls(ORDER_TOOL_NAME)).toBe(4);
  await advance(30_000);
  expect(calls(ORDER_TOOL_NAME)).toBe(4);

  const probeGate = holdTool(ORDER_TOOL_NAME);
  const probe = lookup(owner.cookie, owner.orderId);
  await probeGate.entered;
  const challengers = Array.from({ length: 9 }, () => lookup(owner.cookie, owner.orderId));
  const blocked = await Promise.all(challengers);
  expect(blocked).toEqual(Array.from({ length: 9 }, () => UNAVAILABLE_ORDER));
  expect(calls('initialize')).toBe(5);
  expect(calls(ORDER_TOOL_NAME)).toBe(5);
  oldGate.release();
  expect(await old).toMatchObject({ outcome: 'found', order: { orderId: owner.orderId } });
  expect(await lookup(owner.cookie, owner.orderId)).toEqual(UNAVAILABLE_ORDER);

  probeGate.release(503);
  expect(await probe).toEqual(UNAVAILABLE_ORDER);
  expect(circuitEvents.at(-1)).toMatchObject({ settlement: 'failure', transition: 'reopened' });
  serviceFault = undefined;
  await advance(29_999);
  expect(await lookup(owner.cookie, owner.orderId)).toEqual(UNAVAILABLE_ORDER);
  expect(calls(ORDER_TOOL_NAME)).toBe(5);

  await advance(1);
  const cancelGate = holdTool(ORDER_TOOL_NAME);
  const controller = new AbortController();
  const cancelled = createOrderToolClient(toolOptions()).getStatus({
    orderId: owner.orderId, visitorId: owner.session.visitorId, signal: controller.signal
  });
  await cancelGate.entered;
  controller.abort();
  expect(await cancelled).toMatchObject({ status: 'error' });
  expect(circuitEvents.at(-1)).toMatchObject({ settlement: 'neutral', state: 'half_open' });
  cancelGate.release();
  serviceFault = undefined;
  expect(await lookup(owner.cookie, owner.orderId)).toMatchObject({ outcome: 'found' });
  expect(circuitEvents.at(-1)).toMatchObject({ settlement: 'success', transition: 'closed' });
  expect(await lookup(owner.cookie, owner.orderId)).toMatchObject({ outcome: 'found' });
  expect(calls(ORDER_TOOL_NAME)).toBe(8);
  expect(calls('initialize')).toBe(8);
});

it('半开整单先拒绝本地过期会话，远端才可发现的异访客以同形无数据恢复熔断器', async () => {
  const owner = await claim();
  const stranger = await claim();
  const expired = await claim();
  useDb((db) => db.prepare('UPDATE demo_sessions SET expires_at = ? WHERE visitor_id = ?')
    .run(NOW, expired.session.visitorId), false);
  const before = snapshot();

  const missing = await lookup(stranger.cookie, 'SC-XXXXXXXXXXXX');
  expect(missing).toMatchObject({ outcome: 'not_found' });
  await openOrder(owner.cookie, owner.orderId, 'initialize');
  const baseline = { init: calls('initialize'), tool: calls(ORDER_TOOL_NAME) };
  expect(baseline).toEqual({ init: 4, tool: 1 });
  await advance(30_000);
  expect(await lookup(expired.cookie, owner.orderId)).toMatchObject({ outcome: 'session_required' });
  expect(calls('initialize')).toBe(baseline.init);

  const gate = holdTool(ORDER_TOOL_NAME);
  const foreign = lookup(stranger.cookie, owner.orderId);
  await gate.entered;
  expect(await lookup(owner.cookie, owner.orderId)).toEqual(UNAVAILABLE_ORDER);
  expect(calls('initialize')).toBe(baseline.init + 1);
  expect(calls(ORDER_TOOL_NAME)).toBe(baseline.tool + 1);
  gate.release();
  expect(await foreign).toEqual(missing);
  expect(circuitEvents.at(-1)).toMatchObject({ settlement: 'success', transition: 'closed' });
  serviceFault = undefined;
  expect(await lookup(owner.cookie, owner.orderId)).toMatchObject({ outcome: 'found', order: { orderId: owner.orderId } });
  expect(calls('initialize')).toBe(baseline.init + 2);
  expect(calls(ORDER_TOOL_NAME)).toBe(baseline.tool + 2);
  expect(snapshot()).toEqual(before);
});

it('两种明细只读独立熔断，远端委托拒绝中立，合法无数据和资格阻塞可以恢复', async () => {
  const owner = await claim();
  const stranger = await claim();
  const client = createOrderItemToolClient(toolOptions());
  const eligibility = { ...owner, operation: 'return' as const };
  // 保留真实历史状态，资格初筛应按已核实的超期结算并保留原始阻塞原因。
  useDb((db) => db.prepare('UPDATE demo_orders SET signed_at = ? WHERE order_id = ?')
    .run(NOW - 8 * 86_400_000, owner.orderId), false);
  const before = snapshot();
  const blocked = {
    resultCode: 'blocked', operation: 'return', reason: 'overdue', orderId: owner.orderId, itemId: owner.itemId
  };

  for (const fault of [502, 429, 'disconnect'] as const) {
    failStage(AFTER_SALES, fault);
    expect(await client.getItemAfterSales(owner)).toEqual(UNAVAILABLE_ITEM);
    expect(await client.checkItemEligibility(eligibility)).toEqual(blocked);
  }
  expect(circuitEvents.filter((event) => event.operation === 'order_item_after_sales')
    .map(({ settlement }) => settlement)).toEqual(['failure', 'failure', 'failure']);

  for (let index = 0; index < 3; index++) {
    failStage(ELIGIBILITY, 503);
    expect(await client.checkItemEligibility(eligibility)).toEqual(UNAVAILABLE_ITEM);
  }
  const initialHandshakes = calls('initialize');
  expect(await client.getItemAfterSales(owner)).toEqual(UNAVAILABLE_ITEM);
  expect(await client.checkItemEligibility(eligibility)).toEqual(UNAVAILABLE_ITEM);
  expect(calls('initialize')).toBe(initialHandshakes);
  expect(calls(AFTER_SALES)).toBe(3);
  expect(calls(ELIGIBILITY)).toBe(6);

  serviceFault = undefined;
  await advance(30_000);
  const expired = { ...owner, session: { ...owner.session, expiresAt: NOW } };
  expect(await client.getItemAfterSales(expired)).toEqual(DENIED);
  expect(calls('initialize')).toBe(initialHandshakes);
  expect(await client.getItemAfterSales({ ...owner, session: stranger.session })).toEqual(NO_DATA);
  expect(circuitEvents.at(-1)).toMatchObject({
    operation: 'order_item_after_sales', settlement: 'success', transition: 'closed'
  });
  expect(await client.getItemAfterSales(owner)).toMatchObject({ resultCode: 'ok', afterSales: null });

  const expiredClient = createOrderItemToolClient(toolOptions({ now: () => NOW - 60_000 }));
  expect(await expiredClient.checkItemEligibility(eligibility)).toEqual(DENIED);
  const neutralEligibility = { operation: 'order_item_eligibility', state: 'half_open', settlement: 'neutral' };
  expect(circuitEvents.at(-1)).toMatchObject(neutralEligibility);

  const wrongPurpose = signItemReadDelegation(
    owner, owner.session, { secret: SECRET, now: NOW }, { name: AFTER_SALES }
  );
  const wrongScopeClient = createOrderItemToolClient(toolOptions({
    async fetchImpl(resource, init) {
      if (typeof init?.body !== 'string') return fetch(resource, init);
      const message = JSON.parse(init.body) as {
        method?: string;
        params?: { name?: string; _meta?: Record<string, unknown> };
      };
      if (message.method !== 'tools/call' || message.params?.name !== ELIGIBILITY) {
        return fetch(resource, init);
      }
      message.params._meta = { [ORDER_DELEGATION_META_KEY]: wrongPurpose };
      return fetch(resource, { ...init, body: JSON.stringify(message) });
    }
  }));
  expect(await wrongScopeClient.checkItemEligibility(eligibility)).toEqual(DENIED);
  expect(circuitEvents.at(-1)).toMatchObject(neutralEligibility);
  expect(await client.checkItemEligibility(eligibility)).toEqual(blocked);
  expect(circuitEvents.at(-1)).toMatchObject({
    operation: 'order_item_eligibility', settlement: 'success', transition: 'closed'
  });
  expect(await client.checkItemEligibility(eligibility)).toEqual(blocked);
  expect(calls(AFTER_SALES)).toBe(5);
  expect(calls(ELIGIBILITY)).toBe(10);
  expect(snapshot()).toEqual(before);
});

it('明细调用预算、协议和鉴权失败不计连续传输故障，且没有失败结果中的订单数据', async () => {
  const owner = await claim();
  const client = createOrderItemToolClient(toolOptions());
  const timed = createOrderItemToolClient(toolOptions({ timeoutMs: 2_000 }));
  const unauthenticated = createOrderItemToolClient(toolOptions({
    internalToken: 'invalid-service-identity'
  }));
  const malformed = createOrderItemToolClient(toolOptions({
    async fetchImpl(resource, init) {
      const message = typeof init?.body === 'string'
        ? JSON.parse(init.body) as { method?: string; id?: number }
        : undefined;
      if (message?.method !== 'tools/call') return fetch(resource, init);
      return Response.json({
        jsonrpc: '2.0',
        id: message.id,
        result: {
          content: [],
          structuredContent: {
            resultCode: 'ok', orderId: owner.orderId, itemId: 'wrong-item', status: '已签收', afterSales: null
          }
        }
      });
    }
  }));
  for (let index = 0; index < 3; index++) {
    const waiting = holdTool(AFTER_SALES);
    const request = timed.getItemAfterSales(owner);
    await waiting.entered;
    await advance(2_000);
    expect(await request).toEqual(UNAVAILABLE_ITEM);
    expect(circuitEvents.at(-1)).toMatchObject({
      operation: 'order_item_after_sales', settlement: 'neutral'
    });
    waiting.release();
    serviceFault = undefined;
    expect(await malformed.getItemAfterSales(owner)).toEqual(UNAVAILABLE_ITEM);
    expect(circuitEvents.at(-1)).toMatchObject({ settlement: 'neutral' });
    expect(await unauthenticated.getItemAfterSales(owner)).toEqual({ resultCode: 'forbidden' });
    expect(circuitEvents.at(-1)).toMatchObject({ settlement: 'auth_rejected', outboundCount: 1 });
  }
  expect(await client.getItemAfterSales(owner)).toMatchObject({ resultCode: 'ok', afterSales: null });
  expect(circuitEvents.at(-1)).toMatchObject({ settlement: 'success', state: 'closed' });
  expect(calls(AFTER_SALES)).toBe(4);
});

it('三种读取均已熔断时，原确认写入丢失回包后仍回读同一份申请和回执', async () => {
  const owner = await claim();
  const stranger = await claim();
  const client = createOrderItemToolClient(toolOptions());
  const page = await app.inject({
    method: 'POST', url: '/api/chat/context', payload: {}, headers: { ...HEADERS, cookie: owner.cookie }
  });
  expect(page.statusCode).toBe(201);
  const raw = page.headers['set-cookie'];
  const pageCookie = (Array.isArray(raw) ? raw[0] : raw)?.split(';')[0];
  if (!pageCookie) throw new Error('缺少合成聊天页 Cookie');
  const headers = {
    ...HEADERS,
    cookie: `${owner.cookie}; ${pageCookie}`,
    'x-shopcare-context': page.json<{ contextId: string }>().contextId
  };
  async function post(url: string, payload: object) {
    return (await app.inject({ method: 'POST', url, payload, headers })).json();
  }
  const act = (type: string, input: object = {}) => post('/api/chat', { action: { type, ...input } });
  const ask = (question: string) => post('/api/chat', { question });
  expect(await ask('我想换货')).toMatchObject({ step: 'reason' });
  expect(await ask('质量问题')).toMatchObject({ step: 'declaration' });
  const original = await ask('齐全');
  expect(original).toMatchObject({
    outcome: 'summary', summary: { orderId: owner.orderId, item: { itemId: owner.itemId } }
  });
  const proposal = await act('after_sales_switch_request', { sourceActionId: original.confirmationId });
  expect(proposal).toMatchObject({ outcome: 'proposal' });
  const before = snapshot();

  await openOrder(owner.cookie, owner.orderId);
  serviceFault = (stage) => (stage === AFTER_SALES || stage === ELIGIBILITY ? 503 : undefined);
  for (let index = 0; index < 3; index++) {
    expect(await client.getItemAfterSales(owner)).toEqual(UNAVAILABLE_ITEM);
    expect(await client.checkItemEligibility({ ...owner, operation: 'return' })).toEqual(UNAVAILABLE_ITEM);
  }
  serviceFault = undefined;
  const handshakes = calls('initialize');
  expect(await lookup(owner.cookie, owner.orderId)).toEqual(UNAVAILABLE_ORDER);
  expect(await client.checkItemEligibility({ ...owner, operation: 'return' })).toEqual(UNAVAILABLE_ITEM);
  const foreignTarget = { ...owner, session: stranger.session };
  expect(await client.getItemAfterSales(foreignTarget)).toEqual(UNAVAILABLE_ITEM);
  expect(calls('initialize')).toBe(handshakes);
  expect(snapshot()).toEqual(before);
  expect(calls('returns_submit')).toBe(0);
  const priorCircuitEvents = circuitEvents.length;

  expect(await act('after_sales_switch_confirm', { proposalId: proposal.proposalId })).toMatchObject({
    outcome: 'switched', progress: { orderId: owner.orderId, item: { itemId: owner.itemId } }
  });
  expect(await post('/api/exchange/confirm', { confirmationId: original.confirmationId }))
    .toMatchObject({ outcome: 'superseded' });
  expect(snapshot().exchange_applications).toHaveLength(0);
  expect(snapshot().return_applications).toHaveLength(0);
  const resumed = await act('return_resume');
  const declare = await act('return_reason', { interactionId: resumed.interactionId, value: 'no_reason' });
  const summary = await act('return_declaration', { interactionId: declare.interactionId, value: 'complete' });
  expect(summary).toMatchObject({
    outcome: 'summary', summary: { orderId: owner.orderId, item: { itemId: owner.itemId } }
  });
  const confirm = () => post('/api/returns/confirm', { confirmationId: summary.confirmationId });
  expect(await confirm()).toMatchObject({ status: 'result_unknown' });
  expect(calls('returns_submit')).toBe(1);
  const applications = () => useDb((db) => db.prepare(`
    SELECT application_id AS applicationId FROM return_applications
  `).all());
  expect(applications()).toHaveLength(1);
  const [application] = applications();
  const receipt = await confirm();
  expect(receipt).toMatchObject({ status: 'submitted', applicationId: application?.applicationId, orderId: owner.orderId });
  const readReceipt = (cookie: string) => app.inject({
    method: 'GET', url: `/api/returns/receipts/${receipt.applicationId}`, headers: { host: HOST, cookie }
  });
  expect((await readReceipt(owner.cookie)).json()).toEqual(receipt);
  const foreign = await readReceipt(stranger.cookie);
  expect(foreign.statusCode).toBe(404);
  expect(foreign.json()).toMatchObject({ status: 'receipt_unavailable' });
  expect(applications()).toEqual([application]);
  expect(calls('returns_submit')).toBe(2);
  expect(submittedCalls).toBe(2);
  expect(calls('initialize')).toBe(handshakes + 2);
  expect(circuitEvents).toHaveLength(priorCircuitEvents);
});
