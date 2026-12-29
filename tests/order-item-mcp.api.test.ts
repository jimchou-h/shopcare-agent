import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { buildApp } from '../src/server/app';
import { createOrderItemToolClient } from '../src/server/orders-mcp/client';
import { signDelegation, signItemReadDelegation, signReturnDelegation } from '../src/server/orders-mcp/delegation';
import { buildOrdersMcpApp } from '../src/server/orders-mcp/server';
import { createRecordingTracer, type TraceRecord } from '../src/server/tracing/index';
import { MCP_TOKEN_HEADER, ORDER_DELEGATION_META_KEY } from '../src/shared/order-tool';
import { commerceParent, writeCommerceParentFixture } from './support/commerce-parent';
import { removeTempDir } from './support/temp';

const HOST = 'shopcare.test';
const TOKEN = 'item-mcp-test-identity';
const SECRET = 'item-mcp-test-signing';
const STATUS_TOOL = 'orders_get_item_after_sales';
const NOW = Date.parse('2026-12-27T04:00:00Z');
const noData = { resultCode: 'not_found' };
const denied = { resultCode: 'invalid_delegation' };
const unavailable = { resultCode: 'unavailable' };

let directory: string;
let databasePath: string;
let mcp: FastifyInstance;
let app: FastifyInstance;
let endpoint: string;
let now: number;
let toolTraces: TraceRecord[];
let owner: Awaited<ReturnType<typeof claim>>;
let stranger: Awaited<ReturnType<typeof claim>>;

beforeEach(async () => {
  now = NOW;
  directory = mkdtempSync(join(tmpdir(), 'shopcare-item-mcp-'));
  databasePath = join(directory, 'shopcare.sqlite');
  toolTraces = [];
  mcp = startMcp(databasePath);
  endpoint = `${await mcp.listen({ host: '127.0.0.1', port: 0 })}/mcp`;
  app = buildApp({
    config: { chatMode: 'preset', databasePath, orderMcpUrl: endpoint, mcpInternalToken: TOKEN, delegationSecret: SECRET },
    now: () => now
  });
  owner = await claim();
  stranger = await claim();
});

afterEach(async () => {
  await app?.close();
  mcp?.server.closeAllConnections();
  await mcp?.close();
  removeTempDir(directory);
});

function setTime(time: number) {
  now = time;
}

function startMcp(path: string, clock = () => now) {
  return buildOrdersMcpApp({
    databasePath: path,
    internalToken: TOKEN,
    delegationSecret: SECRET,
    now: clock,
    tracer: createRecordingTracer({ sink: { record: (trace) => toolTraces.push(trace) } })
  });
}

function useDb<T>(run: (db: DatabaseSync) => T, readOnly = true): T {
  const db = new DatabaseSync(databasePath, { readOnly });
  try {
    return run(db);
  } finally {
    db.close();
  }
}

async function claim() {
  const response = await app.inject({
    method: 'POST', url: '/api/demo/session', headers: { host: HOST, origin: 'http://shopcare.test' }
  });
  expect(response.statusCode).toBe(200);
  const { orderId } = response.json<{ order: { orderId: string } }>().order;
  const cookieHeader = response.headers['set-cookie'];
  const cookie = (Array.isArray(cookieHeader) ? cookieHeader[0] : cookieHeader)!.split(';')[0]!;
  return useDb((db) => {
    const row = db.prepare(`
      SELECT visitor_id AS visitorId, expires_at AS expiresAt FROM demo_sessions WHERE order_id = ?
    `).get(orderId) as { visitorId: string; expiresAt: number };
    const items = db.prepare(`
      SELECT o.order_id AS orderId, i.item_id AS itemId, i.line_number AS lineNumber, i.sku_id AS skuId
      FROM demo_orders o JOIN demo_order_items i USING (order_id)
      WHERE o.visitor_id = ? ORDER BY o.signed_at DESC, i.line_number
    `).all(row.visitorId) as Array<{ orderId: string; itemId: string; lineNumber: number; skuId: string }>;
    const backpack = items.find((item) => item.orderId === orderId)!;
    const headphones = items.find((item) => item.skuId === 'l1-pro')!;
    const sibling = items.find((item) => (
      item.orderId === headphones.orderId && item.lineNumber === 1
    ))!;
    return { cookie, session: row, backpack, headphones, sibling };
  });
}

function client(overrides: Partial<Parameters<typeof createOrderItemToolClient>[0]> = {}) {
  return createOrderItemToolClient({
    endpoint,
    internalToken: TOKEN,
    delegationSecret: SECRET,
    now: () => now,
    ...overrides
  });
}

function statusProjection(
  target: Target, afterSales: null | { operation: string; status: string }
) {
  const { orderId, itemId } = target;
  return { resultCode: 'ok', orderId, itemId, status: '已签收', afterSales };
}

it('真实回环按同一订单的独立明细返回已提交换货或空记录，仅返回允许字段', async () => {
  const { orderId, itemId } = owner.headphones;
  const preview = await app.inject({
    method: 'POST',
    url: '/api/exchange/preview',
    headers: { host: HOST, origin: 'http://shopcare.test', cookie: owner.cookie },
    payload: {
      orderId,
      itemId,
      reason: 'other',
      reasonNote: '仅测试写入说明',
      declaration: COMPLETE
    }
  });
  expect(preview.json()).toMatchObject({ outcome: 'eligible' });
  const confirm = await app.inject({
    method: 'POST',
    url: '/api/exchange/confirm',
    headers: { host: HOST, origin: 'http://shopcare.test', cookie: owner.cookie },
    payload: { confirmationId: preview.json().confirmationId }
  });
  expect(confirm.json()).toMatchObject({ outcome: 'submitted' });
  const before = snapshot();
  const results = await Promise.all([
    client().getItemAfterSales({ session: owner.session, orderId, itemId }),
    client().getItemAfterSales({ session: owner.session, orderId, itemId: owner.sibling.itemId })
  ]);
  expect(results).toEqual([
    statusProjection(owner.headphones, { operation: 'exchange', status: 'submitted' }),
    statusProjection(owner.sibling, null)
  ]);
  expect(snapshot()).toEqual(before);
  const recorded = JSON.stringify(toolTraces);
  expect(recorded).not.toContain('仅测试写入说明');
  expect(recorded).not.toContain('itemIntact');
});

interface Target {
  orderId: string;
  itemId: string;
}

function select(target: Target, visitor = owner) {
  return { orderId: target.orderId, itemId: target.itemId, session: visitor.session };
}

function signedRead(target: Target, caller = owner, signedAt = now) {
  const signing = { secret: SECRET, now: signedAt };
  return signItemReadDelegation(target, caller.session, signing, { name: STATUS_TOOL });
}

async function rawMcp<T>(method: string, params?: object): Promise<T> {
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { [MCP_TOKEN_HEADER]: TOKEN, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method,
      params
    })
  });
  expect(response.status).toBe(200);
  const event = (await response.text()).split(/\r?\n/).find((line) => line.startsWith('data: '));
  if (!event) throw new Error('MCP 工具响应缺少 SSE 数据');
  return JSON.parse(event.slice(6)).result as T;
}

function rawCall(name: string, args: Record<string, string>, delegation?: unknown) {
  return rawMcp<{ structuredContent?: unknown; isError?: boolean }>('tools/call', {
    name, arguments: args, _meta: { [ORDER_DELEGATION_META_KEY]: delegation }
  });
}

function snapshot() {
  return useDb((db) => Object.fromEntries([
    'demo_sessions', 'demo_orders', 'demo_order_items', 'exchange_flows', 'exchange_summaries',
    'exchange_applications', 'return_flows', 'return_authorizations', 'return_applications',
    'after_sales_flow_revisions', 'after_sales_switch_proposals'
  ].map((table) => [table, db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()])));
}

it('状态读取在服务及委托范围内生效，跨访客、跨单与不存在的目标返回同形结果', async () => {
  const before = snapshot();
  const valid = select(owner.headphones);
  const tool = client();
  expect(await tool.getItemAfterSales(valid)).toEqual(statusProjection(valid, null));
  const targets = [
    { orderId: stranger.headphones.orderId, itemId: stranger.headphones.itemId },
    { orderId: 'SC-XXXXXXXXXXXX', itemId: valid.itemId },
    { orderId: valid.orderId, itemId: owner.backpack.itemId },
    { orderId: valid.orderId, itemId: 'missing-item' }
  ];
  const requests = targets.map((target) => tool.getItemAfterSales(select(target)));
  const foreignReads = await Promise.all(requests);
  expect(foreignReads).toEqual(targets.map(() => noData));

  const { orderId, itemId } = valid;
  const delegation = signedRead(valid);
  expect(delegation?.expiresAt).toBe(NOW + 60_000);
  const accepted = await rawCall(STATUS_TOOL, { orderId, itemId }, delegation);
  expect(accepted.structuredContent).toEqual(statusProjection(valid, null));

  const write = signReturnDelegation({
    visitorId: valid.session.visitorId, orderId, itemId, operationId: randomUUID(), fingerprint: 'a'.repeat(64)
  }, { secret: SECRET, now });
  const wholeOrder = signDelegation({
    visitorId: valid.session.visitorId, orderId, secret: SECRET, now
  });
  const invalidDelegations = [undefined, wholeOrder, write, signedRead(valid, owner, now - 60_000)];
  const targetArgs = { orderId, itemId };
  const invalidCalls = invalidDelegations.map((invalid) => (
    rawCall(STATUS_TOOL, targetArgs, invalid)
  ));
  const deniedCalls = await Promise.all(invalidCalls);
  expect(deniedCalls.map((call) => call.structuredContent))
    .toEqual(invalidDelegations.map(() => denied));
  const siblingArgs = { orderId, itemId: owner.sibling.itemId };
  expect(await rawCall(STATUS_TOOL, siblingArgs, delegation))
    .toMatchObject({ structuredContent: denied });
  const anotherOrder = { orderId: owner.backpack.orderId, itemId };
  expect(await rawCall(STATUS_TOOL, anotherOrder, delegation))
    .toMatchObject({ structuredContent: denied });
  const substitutedVisitor = { ...delegation, visitorId: stranger.session.visitorId };
  expect(await rawCall(STATUS_TOOL, { orderId, itemId }, substitutedVisitor))
    .toMatchObject({ structuredContent: denied });
  expect((await rawCall(STATUS_TOOL, { orderId }, delegation)).isError).toBe(true);
  expect((await rawCall('orders_get_status', { orderId }, delegation)).structuredContent)
    .toEqual(denied);
  expect((await rawCall('returns_submit', { operationId: write.operationId }, delegation)).structuredContent)
    .toEqual(denied);

  const noService = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
  });
  expect(noService.status).toBe(401);
  expect(await noService.json()).toEqual({ status: 'unauthorized' });
  expect(await client({ internalToken: 'invalid-service-identity' }).getItemAfterSales(valid))
    .toEqual({ resultCode: 'forbidden' });

  const noExpiry = { ...valid, session: { visitorId: valid.session.visitorId } };
  expect(await tool.getItemAfterSales(noExpiry)).toEqual(denied);
  const shortSession = { ...valid.session, expiresAt: now + 50 };
  const short = signItemReadDelegation(valid, shortSession, { secret: SECRET, now }, {
    name: STATUS_TOOL
  });
  expect(short?.expiresAt).toBe(now + 50);
  now += 50;
  expect((await rawCall(STATUS_TOOL, { orderId, itemId }, short)).structuredContent)
    .toEqual(denied);

  expect(snapshot()).toEqual(before);
  // 保留有效签名，由工具只读边界发现数据库已缩短或结束会话。
  const shortenedExpiry = now + 5_000;
  useDb((db) => db.prepare('UPDATE demo_sessions SET expires_at = ? WHERE visitor_id = ?')
    .run(shortenedExpiry, valid.session.visitorId), false);
  const shortened = snapshot();
  expect(shortened).not.toEqual(before);
  expect((await rawCall(STATUS_TOOL, { orderId, itemId }, delegation)).structuredContent)
    .toEqual(denied);
  setTime(shortenedExpiry);
  expect((await rawCall(STATUS_TOOL, { orderId, itemId }, delegation)).structuredContent)
    .toEqual(denied);

  // 应用仍处于委托时刻，工具时钟已经到达已知会话到期时刻。
  setTime(valid.session.expiresAt);
  const staleSigner = client({ now: () => now - 1_000 });
  expect(await staleSigner.getItemAfterSales(valid)).toEqual(denied);
  expect(snapshot()).toEqual(shortened);
});

it('同一只读响应中的订单状态与申请来自同一个已提交快照', async () => {
  const selected = select(owner.headphones);
  const before = snapshot();
  const writer = new DatabaseSync(databasePath);
  const tool = client();
  try {
    writer.exec('BEGIN IMMEDIATE');
    writer.prepare('UPDATE demo_orders SET status = ? WHERE order_id = ?').run('签收信息已更新', selected.orderId);
    writer.prepare(`
      INSERT INTO exchange_applications
        (application_id, confirmation_id, visitor_id, order_id, item_id, reason, status, created_at)
      VALUES (?, ?, ?, ?, ?, 'quality', 'submitted', ?)
    `).run(randomUUID(), randomUUID(), selected.session.visitorId, selected.orderId, selected.itemId, now);
    const reads = await Promise.all([
      tool.getItemAfterSales(selected), tool.getItemAfterSales(selected)
    ]);
    expect(reads).toEqual([statusProjection(selected, null), statusProjection(selected, null)]);
    expect(snapshot()).toEqual(before);
    writer.exec('COMMIT');
    const committed = snapshot();
    expect(await tool.getItemAfterSales(selected)).toEqual({
      ...statusProjection(selected, { operation: 'exchange', status: 'submitted' }), status: '签收信息已更新'
    });
    expect(snapshot()).toEqual(committed);
  } finally {
    writer.close();
  }
});

it('旧卷迁移后读取无 SKU 的已提交退货，拒绝缺失明细和无法唯一核实的历史申请', async () => {
  const legacyPath = join(directory, 'legacy.sqlite');
  writeCommerceParentFixture(legacyPath);
  const { returnWritten, dual } = commerceParent;
  const legacyDb = new DatabaseSync(legacyPath);
  try {
    legacyDb.prepare('UPDATE demo_orders SET product_name = ? WHERE order_id = ?')
      .run('已下架的旧款合成商品', returnWritten.order.orderId);
  } finally {
    legacyDb.close();
  }
  const legacyMcp = startMcp(legacyPath, () => commerceParent.now);
  try {
    const legacyTool = client({
      endpoint: `${await legacyMcp.listen({ host: '127.0.0.1', port: 0 })}/mcp`,
      now: () => commerceParent.now
    });
    const selected = {
      orderId: returnWritten.order.orderId,
      itemId: 'legacy',
      session: { visitorId: returnWritten.visitorId, expiresAt: commerceParent.now + 86_400_000 }
    };
    expect(await legacyTool.getItemAfterSales(selected)).toEqual(statusProjection(selected, { operation: 'return', status: 'submitted' }));
    expect(await legacyTool.getItemAfterSales({ ...selected, itemId: '' })).toEqual(denied);
    const ambiguous = {
      orderId: dual.order.orderId,
      itemId: 'legacy',
      session: { visitorId: dual.visitorId, expiresAt: commerceParent.now + 86_400_000 }
    };
    expect(await legacyTool.getItemAfterSales(ambiguous)).toEqual(unavailable);
  } finally {
    await legacyMcp.close();
  }
});

interface ProtocolContent {
  content: unknown[];
  structuredContent?: object;
  isError?: boolean;
}

function protocolReply(channel: 'structured' | 'text', payload: object, isError = false): ProtocolContent {
  return {
    content: [{ type: 'text', text: channel === 'text' ? JSON.stringify(payload) : 'tool response' }],
    ...(channel === 'structured' ? { structuredContent: payload } : {}),
    isError
  };
}

function controlledClient(reply: (name: string) => ProtocolContent | undefined) {
  return client({
    async fetchImpl(input, init) {
      const message = toolMessage(init);
      if (!message) return fetch(input, init);
      const result = reply(message.params.name);
      if (!result) return fetch(input, init);
      return Response.json({ jsonrpc: '2.0', id: message.id, result });
    }
  });
}

function toolMessage(init?: RequestInit) {
  if (typeof init?.body !== 'string') return undefined;
  const value = JSON.parse(init.body);
  return value.method === 'tools/call'
    ? value as { id: number; params: { name: string } }
    : undefined;
}

it.each(['structured', 'text'] as const)('MCP %s 协议错误优先于合法业务负载，恢复后保留三种分类且零写入', async (channel) => {
  const before = snapshot();
  const input = select(owner.headphones);
  const eligibility = { ...input, operation: 'return' as const };
  await Promise.all([statusProjection(input, null), noData, denied].map(async (payload) => {
    let isError = true;
    const tool = controlledClient(() => protocolReply(channel, payload, isError));
    expect(await tool.getItemAfterSales(input)).toEqual(unavailable);
    isError = false;
    expect(await tool.getItemAfterSales(input)).toEqual(payload);
  }));
  const eligibilityPayloads = [eligibilityProjection(input, 'return'), noData, denied];
  await Promise.all(eligibilityPayloads.map(async (payload) => {
    let isError = true;
    const tool = controlledClient(() => protocolReply(channel, payload, isError));
    expect(await tool.checkItemEligibility(eligibility)).toEqual(unavailable);
    isError = false;
    expect(await tool.checkItemEligibility(eligibility)).toEqual(payload);
  }));
  expect(snapshot()).toEqual(before);
});

it('状态故障只给不可用，重启和重试后恢复且 Trace 只保留允许字段', async () => {
  const input = select(owner.headphones);
  const before = snapshot();
  const callerTrace: TraceRecord[] = [];
  const trace = createRecordingTracer({ sink: { record: (record) => callerTrace.push(record) } }).start({ route: 'mcp_tool' });
  const valid = statusProjection(input, null);
  const unhealthy = [
    { ...valid, itemId: owner.sibling.itemId },
    { ...valid, visitorId: input.session.visitorId },
    { ...valid, afterSales: { operation: 'return', status: 'submitted', applicationId: 'unneeded-value' } },
    { ...noData, orderId: input.orderId },
    { ...valid, resultCode: 'unknown' }
  ];
  await Promise.all(unhealthy.map(async (payload) => {
    const tool = controlledClient(() => protocolReply('structured', payload));
    expect(await tool.getItemAfterSales({ ...input, trace })).toEqual(unavailable);
  }));
  let attempts = 0;
  const timed = client({
    timeoutMs: 150,
    async fetchImpl(resource, init) {
      if (toolMessage(init)?.params.name === STATUS_TOOL) {
        attempts += 1;
        await new Promise((resolve) => setTimeout(resolve, 350));
      }
      return fetch(resource, init);
    }
  });
  expect(await timed.getItemAfterSales({ ...input, trace })).toEqual(unavailable);
  expect(attempts).toBe(1);
  const failedPort = new URL(endpoint);
  const stopped = mcp;
  mcp = startMcp(databasePath);
  stopped.server.closeAllConnections();
  await stopped.close();
  expect(await client().getItemAfterSales({ ...input, trace })).toEqual(unavailable);
  await mcp.listen({ host: failedPort.hostname, port: Number(failedPort.port) });
  expect(await client().getItemAfterSales({ ...input, trace })).toEqual(valid);
  trace.end();
  expect(callerTrace[0]?.spans.at(-1)?.attributes).toEqual({ toolName: STATUS_TOOL, resultCode: 'ok' });
  const recorded = toolTraces.find((record) => record.traceId === trace.traceId);
  expect(recorded?.spans[0]).toMatchObject({
    name: 'tool.orders_get_item_after_sales',
    durationMs: expect.any(Number),
    attributes: { toolName: STATUS_TOOL, resultCode: 'ok' }
  });
  const serialized = JSON.stringify([...toolTraces, ...callerTrace]);
  for (const omitted of [TOKEN, SECRET, input.session.visitorId, input.orderId, input.itemId, owner.cookie, 'unneeded-value']) {
    expect(serialized).not.toContain(omitted);
  }
  expect(snapshot()).toEqual(before);
});

const ELIGIBILITY_TOOL = 'orders_check_item_eligibility';
const LAST_MILLISECOND = Date.parse('2026-12-27T15:59:59.999Z');
const SIGNED_ON_DAY_ONE = Date.parse('2026-12-21T04:00:00Z');
const COMPLETE = {
  itemIntact: true,
  accessoriesComplete: true,
  originalPackaging: true,
  giftComplete: true
};
const OPERATIONS = ['return', 'exchange'] as const;

function eligibilityProjection(target: Target, operation: string, reason?: string) {
  const { orderId, itemId } = target;
  return reason
    ? { resultCode: 'blocked', orderId, itemId, operation, reason }
    : { resultCode: 'needs_review', orderId, itemId, operation };
}

async function checkOperations(
  tool: ReturnType<typeof client>,
  target: ReturnType<typeof select>,
  reason?: string
) {
  const cases = OPERATIONS.map((operation) => ({ ...target, operation }));
  const requests = cases.map((input) => tool.checkItemEligibility(input));
  const expected = OPERATIONS.map((operation) => eligibilityProjection(target, operation, reason));
  expect(await Promise.all(requests)).toEqual(expected);
}

function post(
  url: string, payload: object, cookie = owner.cookie, extraHeaders: Record<string, string> = {}
) {
  return app.inject({ method: 'POST', url, headers: { host: HOST, origin: 'http://shopcare.test', cookie, ...extraHeaders }, payload });
}

function exchangePreview(target: Target) {
  const { orderId, itemId } = target;
  return post('/api/exchange/preview', { orderId, itemId, reason: 'quality', declaration: COMPLETE });
}

function setSigned(target: Target, signedAt: number | null, status = '已签收') {
  useDb((db) => db.prepare('UPDATE demo_orders SET status = ?, signed_at = ? WHERE order_id = ?')
    .run(status, signedAt, target.orderId), false);
}

it('真实初筛每种办理只调用一次，分清未签收、第七日末和第八日初', async () => {
  const attempted: string[] = [];
  const tool = client({
    async fetchImpl(resource, init) {
      const message = toolMessage(init);
      if (message) attempted.push(message.params.name);
      return fetch(resource, init);
    }
  });
  const input = select(owner.headphones);
  setSigned(input, null, '待签收');
  const before = snapshot();
  await checkOperations(tool, input, 'not_signed');
  expect(snapshot()).toEqual(before);
  expect((await exchangePreview(input)).json()).toMatchObject({ outcome: 'ineligible', reason: 'not_signed' });
  await expectReturnFacts(input, { outcome: 'ineligible', reason: 'not_signed' });
  setSigned(input, SIGNED_ON_DAY_ONE);
  now = LAST_MILLISECOND;
  await checkOperations(tool, input);
  expect((await exchangePreview(input)).json()).toMatchObject({ outcome: 'eligible' });
  await expectReturnFacts(input, { outcome: 'step', step: 'reason' });
  now += 1;
  await checkOperations(tool, input, 'overdue');
  expect((await exchangePreview(input)).json()).toMatchObject({ outcome: 'ineligible', reason: 'overdue' });
  await expectReturnFacts(input, { outcome: 'ineligible', reason: 'overdue' });
  expect(attempted).toEqual(Array.from({ length: 6 }, () => ELIGIBILITY_TOOL));
});

function returnAct(
  type: string, fields: object = {}, cookie = owner.cookie, headers: Record<string, string> = {}
) {
  return post('/api/chat', { action: { type, ...fields } }, cookie, headers).then((response) => response.json());
}

async function returnSelect(target: Target) {
  const order = await returnAct('return_start');
  expect(order).toMatchObject({ step: 'order' });
  const result = await returnAct('return_order', { orderId: target.orderId, itemId: target.itemId, interactionId: order.interactionId });
  return { result, interactionId: result.interactionId ?? order.interactionId };
}

async function expectReturnFacts(target: Target, expected: object) {
  const { result, interactionId } = await returnSelect(target);
  expect(result).toMatchObject(expected);
  expect(await returnAct('return_cancel', { interactionId })).toMatchObject({ outcome: 'cancelled' });
}

async function returnSummary(
  interactionId: string, cookie = owner.cookie, headers: Record<string, string> = {}
) {
  const declaration = await returnAct('return_reason', { interactionId, value: 'no_reason' }, cookie, headers);
  expect(declaration).toMatchObject({ step: 'declaration' });
  const summary = await returnAct('return_declaration', { interactionId: declaration.interactionId, value: 'complete' }, cookie, headers);
  expect(summary).toMatchObject({ outcome: 'summary' });
  return summary;
}

it('初筛限定办理类型和工具用途，越界对象同形，拒绝后办理与访客记录保持原样', async () => {
  const tool = client();
  const before = snapshot();
  const target = select(owner.headphones);
  const { orderId, itemId } = target;
  const args = { orderId, itemId, operation: 'return' } as const;
  const valid = signItemReadDelegation(args, owner.session, { secret: SECRET, now }, { name: ELIGIBILITY_TOOL, operation: 'return' });
  expect((await rawCall(ELIGIBILITY_TOOL, args, valid)).structuredContent).toEqual(eligibilityProjection(target, 'return'));
  expect((await rawCall(ELIGIBILITY_TOOL, { ...args, operation: 'exchange' }, valid)).structuredContent)
    .toEqual(denied);
  expect((await rawCall(ELIGIBILITY_TOOL, args, signedRead(target))).structuredContent)
    .toEqual(denied);
  expect((await rawCall(STATUS_TOOL, { orderId, itemId }, valid)).structuredContent)
    .toEqual(denied);
  expect((await rawCall('returns_submit', { operationId: randomUUID() }, valid)).structuredContent)
    .toEqual(denied);
  const siblingArgs = { ...args, itemId: owner.sibling.itemId };
  expect(await rawCall(ELIGIBILITY_TOOL, siblingArgs, valid))
    .toMatchObject({ structuredContent: denied });
  expect((await rawCall(ELIGIBILITY_TOOL, { orderId, itemId }, valid)).isError).toBe(true);
  const targets = [
    select(stranger.sibling),
    select({ orderId: 'SC-XXXXXXXXXXXX', itemId }),
    select({ orderId, itemId: owner.backpack.itemId }),
    select({ orderId, itemId: 'missing-item' })
  ];
  const requests = targets.map((other) => tool.checkItemEligibility({ ...other, operation: 'return' }));
  const foreignReads = await Promise.all(requests);
  expect(foreignReads).toEqual(targets.map(() => noData));
  expect(snapshot()).toEqual(before);
});

it('初筛和状态在旧服务缺工具、初筛超时或结果无法核对时给出不可用，正常重试无写入', async () => {
  const target = select(owner.headphones);
  const input = { ...target, operation: 'exchange' as const };
  const before = snapshot();
  const oldShape = client({
    async fetchImpl(resource, init) {
      const message = toolMessage(init);
      if (!message) return fetch(resource, init);
      const { name } = message.params;
      if (name !== STATUS_TOOL && name !== ELIGIBILITY_TOOL) return fetch(resource, init);
      return Response.json({
        jsonrpc: '2.0', id: message.id, error: { code: -32602, message: 'Tool not found' }
      });
    }
  });
  expect(await oldShape.getItemAfterSales(target)).toEqual(unavailable);
  expect(await oldShape.checkItemEligibility(input)).toEqual(unavailable);

  const callerTrace: TraceRecord[] = [];
  const trace = createRecordingTracer({ sink: { record: (record) => callerTrace.push(record) } }).start({ route: 'mcp_tool' });
  const invalidPayloads = [
    eligibilityProjection(input, 'return'),
    eligibilityProjection(owner.sibling, 'exchange'),
    { ...eligibilityProjection(input, 'exchange'), confirmationId: 'unexpected-confirmation' },
    { ...eligibilityProjection(input, 'exchange'), resultCode: 'blocked', reason: 'unknown-reason' }
  ];
  await Promise.all(invalidPayloads.map(async (payload) => {
    const result = await controlledClient(() => protocolReply('text', payload))
      .checkItemEligibility({ ...input, trace });
    expect(result).toEqual(unavailable);
  }));
  let attempts = 0;
  const timed = client({
    timeoutMs: 150,
    async fetchImpl(resource, init) {
      if (toolMessage(init)?.params.name === ELIGIBILITY_TOOL) {
        attempts += 1;
        await new Promise((resolve) => setTimeout(resolve, 350));
      }
      return fetch(resource, init);
    }
  });
  expect(await timed.checkItemEligibility({ ...input, trace })).toEqual(unavailable);
  expect(attempts).toBe(1);
  expect(snapshot()).toEqual(before);

  async function checkInvalidSigningTime(invalid: number | null) {
    setSigned(input, invalid);
    const sourceState = snapshot();
    expect(await client().checkItemEligibility({ ...input, trace })).toEqual(unavailable);
    expect(snapshot()).toEqual(sourceState);
  }
  await checkInvalidSigningTime(null);
  await checkInvalidSigningTime(now + 1);
  await checkInvalidSigningTime(-1);
  setSigned(input, NOW);
  expect(await client().checkItemEligibility({ ...input, trace })).toEqual(eligibilityProjection(input, 'exchange'));
  trace.end();
  expect(callerTrace[0]?.spans.every((span) => span.name === 'tool.orders_check_item_eligibility'
    && span.attributes.toolName === ELIGIBILITY_TOOL)).toBe(true);
  const recorded = toolTraces.filter((record) => record.traceId === trace.traceId);
  expect(recorded.flatMap((record) => record.spans.map((span) => span.attributes))).toEqual([
    { toolName: ELIGIBILITY_TOOL, resultCode: 'unavailable' },
    { toolName: ELIGIBILITY_TOOL, resultCode: 'unavailable' },
    { toolName: ELIGIBILITY_TOOL, resultCode: 'unavailable' },
    { toolName: ELIGIBILITY_TOOL, resultCode: 'needs_review' }
  ]);
  const serialized = JSON.stringify([...toolTraces, ...callerTrace]);
  for (const omitted of [TOKEN, SECRET, input.session.visitorId, input.orderId, input.itemId, owner.cookie, 'unexpected-confirmation']) {
    expect(serialized).not.toContain(omitted);
  }
  expect(snapshot()).toEqual(before);
});

it.each(OPERATIONS)('初筛后先提交 %s，另一类型由原事务拒绝，同单另一行与重复回读独立', async (winner) => {
  const target = select(owner.headphones);
  const oldExchange = (await exchangePreview(target)).json();
  expect(oldExchange).toMatchObject({ outcome: 'eligible' });
  const selectedReturn = await returnSelect(target);
  expect(selectedReturn.result).toMatchObject({ step: 'reason' });
  const draft = await returnSummary(selectedReturn.interactionId);
  const tool = client();
  const before = snapshot();
  await checkOperations(tool, target);
  expect(await tool.getItemAfterSales(target)).toEqual(statusProjection(target, null));
  expect(snapshot()).toEqual(before);

  const operations = {
    return: { url: '/api/returns/confirm', payload: { confirmationId: draft.confirmationId } },
    exchange: { url: '/api/exchange/confirm', payload: { confirmationId: oldExchange.confirmationId } }
  };
  const confirm = (operation: typeof OPERATIONS[number]) => {
    const { url, payload } = operations[operation];
    return post(url, payload).then((response) => response.json());
  };
  const loser = winner === 'return' ? 'exchange' : 'return';
  const first = await confirm(winner);
  const resultItem = { orderId: target.orderId, item: { itemId: target.itemId } };
  expect(first).toMatchObject(winner === 'return'
    ? { status: 'submitted', ...resultItem }
    : { outcome: 'submitted', application: resultItem });
  const afterSubmit = snapshot();
  expect(await tool.getItemAfterSales(target)).toEqual(statusProjection(target, { operation: winner, status: 'submitted' }));
  expect(await tool.checkItemEligibility({ ...target, operation: winner }))
    .toEqual(eligibilityProjection(target, winner, 'already_submitted'));
  expect(await tool.checkItemEligibility({ ...target, operation: loser }))
    .toEqual(eligibilityProjection(target, loser, 'conflicting_application'));
  const sibling = select(owner.sibling);
  await checkOperations(tool, sibling);
  expect(snapshot()).toEqual(afterSubmit);
  expect(await confirm(loser)).toMatchObject(loser === 'exchange'
    ? { outcome: 'ineligible', reason: 'return_exists' }
    : { status: 'rejected', reason: 'exchange_exists' });
  expect(await confirm(winner)).toEqual(first);
  expect(snapshot()[winner === 'return' ? 'return_applications' : 'exchange_applications']).toHaveLength(1);
  expect(snapshot()[loser === 'return' ? 'return_applications' : 'exchange_applications']).toHaveLength(0);
});

it.each(OPERATIONS)('初筛 %s 通过时间检查后跨第八天，原确认仍拒绝首次写入', async (operation) => {
  const input = select(owner.headphones);
  setSigned(input, SIGNED_ON_DAY_ONE);
  now = LAST_MILLISECOND;
  const draft = operation === 'exchange'
    ? (await exchangePreview(input)).json()
    : await returnSummary((await returnSelect(input)).interactionId);
  expect(draft.confirmationId).toEqual(expect.any(String));
  const before = snapshot();
  expect(await client().checkItemEligibility({ ...input, operation }))
    .toEqual(eligibilityProjection(input, operation));
  now += 1;
  expect(await client().checkItemEligibility({ ...input, operation })).toEqual(eligibilityProjection(input, operation, 'overdue'));
  expect(snapshot()).toEqual(before);
  const confirmation = (await post(
    operation === 'exchange' ? '/api/exchange/confirm' : '/api/returns/confirm', { confirmationId: draft.confirmationId }
  )).json();
  expect(confirmation).toMatchObject({ reason: 'overdue' });
  expect(snapshot().exchange_applications).toHaveLength(0);
  expect(snapshot().return_applications).toHaveLength(0);
});

it('初筛保留原确认与切换提议，明确切换后旧确认失效，新流程仍提交原明细', async () => {
  const page = await post('/api/chat/context', {});
  expect(page.statusCode).toBe(201);
  const pageHeader = page.headers['set-cookie'];
  const pageCookie = (Array.isArray(pageHeader) ? pageHeader[0] : pageHeader)!.split(';')[0]!;
  const cookie = [owner.cookie, pageCookie].join('; ');
  const headers = { 'x-shopcare-context': page.json().contextId as string };
  function ask(question: string) {
    return post('/api/chat', { question }, cookie, headers).then((result) => result.json());
  }
  expect(await ask('我想换货')).toMatchObject({ step: 'reason' });
  expect(await ask('质量问题')).toMatchObject({ step: 'declaration' });
  const original = await ask('齐全');
  expect(original).toMatchObject({ outcome: 'summary', summary: { orderId: owner.backpack.orderId, item: { itemId: owner.backpack.itemId } } });
  const propose = await returnAct('after_sales_switch_request', { sourceActionId: original.confirmationId }, cookie, headers);
  expect(propose).toMatchObject({ outcome: 'proposal', targetFlow: { orderId: owner.backpack.orderId, item: { itemId: owner.backpack.itemId } } });
  const target = select(owner.backpack);
  const before = snapshot();
  expect(await client().checkItemEligibility({ ...target, operation: 'return' })).toEqual(eligibilityProjection(target, 'return'));
  expect(snapshot()).toEqual(before);
  const switched = await returnAct('after_sales_switch_confirm', { proposalId: propose.proposalId }, cookie, headers);
  expect(switched).toMatchObject({ outcome: 'switched', firstWrite: true, progress: { orderId: target.orderId, item: { itemId: target.itemId } } });
  expect(await returnAct('after_sales_switch_confirm', { proposalId: propose.proposalId }, cookie, headers))
    .toMatchObject({ outcome: 'switched', firstWrite: false });
  expect((await post('/api/exchange/confirm', { confirmationId: original.confirmationId }, cookie, headers)).json())
    .toMatchObject({ outcome: 'superseded' });
  const active = await returnAct('return_resume', {}, cookie, headers);
  const returnDraft = await returnSummary(active.interactionId, cookie, headers);
  expect(returnDraft).toMatchObject({
    summary: { orderId: target.orderId, item: { itemId: target.itemId } }
  });
  const confirmed = (await post('/api/returns/confirm', { confirmationId: returnDraft.confirmationId }, cookie, headers)).json();
  expect(confirmed).toMatchObject({ status: 'submitted', orderId: target.orderId, item: { itemId: target.itemId } });
  expect(await client().checkItemEligibility({ ...target, operation: 'return' }))
    .toEqual(eligibilityProjection(target, 'return', 'already_submitted'));
  expect(snapshot().return_applications).toHaveLength(1);
  expect(snapshot().exchange_applications).toHaveLength(0);
});

it.each([
  ['initialize', 'initialize', 450, 0],
  ['notification', 'notifications/initialized', 450, 0],
  ['cumulative', 'initialize', 180, 180],
  ['tool', 'tools/call', 450, 0]
] as const)('明细读取对 %s 阶段使用同一预算并取消在途请求', async (_, stage, delayMs, subsequentDelayMs) => {
  const target = select(owner.headphones);
  const observed: string[] = [];
  const sent: string[] = [];
  const completedStages: string[] = [];
  const signals: AbortSignal[] = [];
  const delayed: Array<Promise<unknown>> = [];
  const tool = client({
    timeoutMs: subsequentDelayMs > 0 ? 300 : 150,
    async fetchImpl(resource, init) {
      const request = typeof init?.body === 'string' ? JSON.parse(init.body) as { method: string } : undefined;
      if (!request) return fetch(resource, init);
      observed.push(request.method);
      const toolDelay = request.method === 'tools/call' ? subsequentDelayMs : 0;
      const stageDelay = request.method === stage ? delayMs : toolDelay;
      if (stageDelay > 0) {
        if (init?.signal) signals.push(init.signal);
        // 替身在延迟结束后才尝试发请求，仍应收到已经取消的实际传输信号。
        const wait = new Promise((resume) => setTimeout(resume, stageDelay));
        delayed.push(wait);
        await wait;
        completedStages.push(request.method);
      }
      init?.signal?.throwIfAborted();
      sent.push(request.method);
      return fetch(resource, init);
    }
  });

  const before = snapshot();
  const result = await (stage === 'notifications/initialized'
    ? tool.checkItemEligibility({ ...target, operation: 'return' })
    : tool.getItemAfterSales(target));
  expect(result).toEqual(unavailable);
  expect(signals.some((signal) => signal.aborted)).toBe(true);
  expect(completedStages).not.toContain(subsequentDelayMs > 0 ? 'tools/call' : stage);
  await Promise.all(delayed);
  expect(observed).toContain(stage);
  expect(sent).not.toContain('tools/call');
  if (subsequentDelayMs > 0) expect(observed).toContain('tools/call');
  else if (stage !== 'tools/call') expect(observed).not.toContain('tools/call');
  expect(await client().getItemAfterSales(target)).toEqual(statusProjection(target, null));
  expect(snapshot()).toEqual(before);
});

it('工具清单和真实回包遵守相同的严格成功、阻塞和失败分支', async () => {
  const { tools } = await rawMcp<{
    tools: Array<{ name: string; outputSchema: Parameters<typeof z.fromJSONSchema>[0] }>
  }>('tools/list');
  expect(tools.map(({ name }) => name)).toEqual([
    'orders_get_status', 'returns_submit', STATUS_TOOL, ELIGIBILITY_TOOL
  ]);
  const target = select(owner.headphones);
  const { orderId, itemId } = target;
  const args = { orderId, itemId };
  const eligibility = { ...args, operation: 'return' } as const;
  const stateTool = tools.find(({ name }) => name === STATUS_TOOL);
  const eligibilityTool = tools.find(({ name }) => name === ELIGIBILITY_TOOL);
  const stateSchema = z.fromJSONSchema(stateTool!.outputSchema);
  const scoreSchema = z.fromJSONSchema(eligibilityTool!.outputSchema);
  const eligibilityDelegation = signItemReadDelegation(
    args, owner.session, { secret: SECRET, now }, { name: ELIGIBILITY_TOOL, operation: 'return' }
  );
  const actualStatus = await rawCall(STATUS_TOOL, args, signedRead(args));
  const actualEligibility = await rawCall(ELIGIBILITY_TOOL, eligibility, eligibilityDelegation);
  expect(stateSchema.safeParse(actualStatus.structuredContent).success).toBe(true);
  expect(scoreSchema.safeParse(actualEligibility.structuredContent).success).toBe(true);
  expect(stateSchema.safeParse(noData).success).toBe(true);
  expect(scoreSchema.safeParse(denied).success).toBe(true);
  expect(scoreSchema.safeParse(eligibilityProjection(args, 'return', 'overdue')).success).toBe(true);

  const invalidState = [
    { resultCode: 'ok', ...args, status: '已签收' },
    { ...statusProjection(args, null), afterSales: { operation: 'return', status: 'draft' } },
    { ...noData, itemId }
  ];
  const invalidScore = [
    { resultCode: 'blocked', ...eligibility },
    { ...eligibilityProjection(args, 'return'), reason: 'overdue' },
    { ...denied, operation: 'return' }
  ];
  expect(invalidState.map((value) => stateSchema.safeParse(value).success))
    .toEqual([false, false, false]);
  expect(invalidScore.map((value) => scoreSchema.safeParse(value).success))
    .toEqual([false, false, false]);

  setSigned(target, NOW, '');
  const corruptStatus = await rawCall(STATUS_TOOL, args, signedRead(args));
  const corruptScore = await rawCall(ELIGIBILITY_TOOL, eligibility, eligibilityDelegation);
  expect(corruptStatus.structuredContent).toEqual(unavailable);
  expect(corruptScore.structuredContent).toEqual(unavailable);
  expect(stateSchema.safeParse(corruptStatus.structuredContent).success).toBe(true);
  expect(scoreSchema.safeParse(corruptScore.structuredContent).success).toBe(true);
});

it('超时丢弃已经发出但迟到的合法工具结果，后续调用仍可成功', async () => {
  const target = select(owner.headphones);
  const callerTrace: TraceRecord[] = [];
  const tracer = createRecordingTracer({ sink: { record: (record) => callerTrace.push(record) } });
  const trace = tracer.start({ route: 'mcp_tool' });
  const exchanges: Array<Promise<Response>> = [];
  const deliveries: Response[] = [];
  const tool = client({
    timeoutMs: 250,
    async fetchImpl(resource, init) {
      if (toolMessage(init)?.params.name !== STATUS_TOOL) return fetch(resource, init);
      const lateReply = async () => {
        const actual = await fetch(resource, init);
        const body = await actual.text();
        await new Promise((resume) => setTimeout(resume, 500));
        // 模拟传输在超时后仍交付已缓冲的合法应答。
        const buffered = new Response(body, { status: actual.status, headers: actual.headers });
        deliveries.push(buffered);
        return buffered;
      };
      const result = lateReply();
      exchanges.push(result);
      return result;
    }
  });

  const before = snapshot();
  expect(await tool.getItemAfterSales({ ...target, trace })).toEqual(unavailable);
  expect(exchanges).toHaveLength(1);
  expect(deliveries).toHaveLength(0);
  await Promise.all(exchanges);
  expect(deliveries).toHaveLength(1);
  trace.end();
  expect(callerTrace[0]?.spans.map(({ attributes }) => attributes.resultCode)).toEqual(['unavailable']);
  expect(await client().getItemAfterSales(target)).toEqual(statusProjection(target, null));
  expect(snapshot()).toEqual(before);
});
