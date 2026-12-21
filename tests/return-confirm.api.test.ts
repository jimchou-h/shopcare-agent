import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { buildApp } from '../src/server/app';
import { createReturnToolClient } from '../src/server/orders-mcp/client';
import { buildOrdersMcpApp } from '../src/server/orders-mcp/server';
import { signDelegation, signReturnDelegation } from '../src/server/orders-mcp/delegation';
import { MCP_TOKEN_HEADER, ORDER_DELEGATION_META_KEY } from '../src/shared/order-tool';
import { createRecordingTracer, TRACE_HEADER, type TraceRecord } from '../src/server/tracing/index';
import { removeTempDir } from './support/temp';

const HOST = 'shopcare.test';
const ORIGIN = `http://${HOST}`;
const TOKEN = 'return-internal-token-for-tests';
const SECRET = 'separate-return-delegation-key';
const START = Date.UTC(2026, 11, 12, 2);
const ALL_DECLARED = { itemIntact: true, accessoriesComplete: true, originalPackaging: true, giftComplete: true };

let directory: string;
let databasePath: string;
let now: number;
let toolClockOffset: number;
let toolEndpoint: string;
let app: ReturnType<typeof buildApp>;
let mcp: ReturnType<typeof buildOrdersMcpApp>;
let httpTraces: TraceRecord[];
let toolTraces: TraceRecord[];
let timeOutBeforeWrite: boolean;
let attemptedOperationIds: string[];

beforeEach(async () => {
  now = START;
  toolClockOffset = 0;
  directory = mkdtempSync(join(tmpdir(), 'shopcare-return-confirm-'));
  databasePath = join(directory, 'shopcare.sqlite');
  httpTraces = [];
  toolTraces = [];
  timeOutBeforeWrite = false;
  attemptedOperationIds = [];
  mcp = buildOrdersMcpApp({
    databasePath,
internalToken: TOKEN,
delegationSecret: SECRET,
now: () => now + toolClockOffset,
    tracer: createRecordingTracer({ sink: { record: (trace) => toolTraces.push(trace) } })
  });
  toolEndpoint = `${await mcp.listen({ host: '127.0.0.1', port: 0 })}/mcp`;
  app = buildApp({
    now: () => now,
    returnToolClient: createReturnToolClient({
      endpoint: toolEndpoint,
      internalToken: TOKEN,
      delegationSecret: SECRET,
      now: () => now,
      async fetchImpl(input, init) {
        if (typeof init?.body === 'string') {
          const request = JSON.parse(init.body);
          if (request.method === 'tools/call' && request.params?.name === 'returns_submit') {
            attemptedOperationIds.push(request.params.arguments.operationId);
            if (timeOutBeforeWrite) throw new DOMException('模拟写入前传输超时', 'TimeoutError');
          }
        }
        return fetch(input, init);
      }
    }),
    tracer: createRecordingTracer({ sink: { record: (trace) => httpTraces.push(trace) } }),
    config: {
      chatMode: 'preset',
      databasePath,
      orderMcpUrl: toolEndpoint,
      mcpInternalToken: TOKEN,
      delegationSecret: SECRET
    }
  });
});

afterEach(async () => {
  await app?.close();
  await mcp?.close();
  removeTempDir(directory);
});

function post(url: string, payload: object, cookie?: string, origin = ORIGIN) {
  return app.inject({
    method: 'POST',
    url,
    headers: { host: HOST, origin, ...(cookie ? { cookie } : {}) },
    payload
  });
}

async function claim() {
  const response = await post('/api/demo/session', {});
  expect(response.statusCode).toBe(200);
  const raw = response.headers['set-cookie'];
  const cookie = (Array.isArray(raw) ? raw[0] : raw)?.split(';')[0];
  if (!cookie) throw new Error('演示订单没有当前会话');
  return { cookie, orderId: response.json<{ order: { orderId: string } }>().order.orderId };
}

async function preview({ cookie, orderId }: Awaited<ReturnType<typeof claim>>) {
  const action = async (type: string, fields: object = {}) =>
    (await post('/api/chat', { action: { type, ...fields } }, cookie)).json<{
      interactionId: string; confirmationId: string; outcome: string;
    }>();
  const order = await action('return_start');
  const reason = await action('return_order', { interactionId: order.interactionId, orderId });
  const declaration = await action('return_reason', { interactionId: reason.interactionId, value: 'no_reason' });
  const summary = await action('return_declaration', { interactionId: declaration.interactionId, value: 'complete' });
  expect(summary.outcome).toBe('summary');
  return summary;
}

function counts() {
  const db = new DatabaseSync(databasePath);
  try {
    const count = (name: 'return_applications' | 'exchange_applications') =>
      (db.prepare('SELECT 1 FROM sqlite_master WHERE type = ? AND name = ?').get('table', name)
        ? db.prepare(`SELECT COUNT(*) AS count FROM ${name}`).get()?.count : 0);
    return { returns: count('return_applications'), exchanges: count('exchange_applications') };
  } finally {
    db.close();
  }
}

function exchangePreview(session: Awaited<ReturnType<typeof claim>>) {
  return post('/api/exchange/preview', {
    orderId: session.orderId, reason: 'other', declaration: ALL_DECLARED
  }, session.cookie);
}

function exchangeConfirm(cookie: string, confirmationId: string) {
  return post('/api/exchange/confirm', { confirmationId }, cookie);
}

function returnConfirm(cookie: string, confirmationId: string) {
  return post('/api/returns/confirm', { confirmationId }, cookie);
}

async function rawReturnTool(operationId: string, delegation: unknown) {
  const client = new Client({ name: 'return-boundary-test', version: '0.1.0' });
  const transport = new StreamableHTTPClientTransport(new URL(toolEndpoint), {
    requestInit: { headers: { [MCP_TOKEN_HEADER]: TOKEN } }
  });
  try {
    await client.connect(transport);
    return (await client.callTool({
      name: 'returns_submit',
      arguments: { operationId },
      _meta: { [ORDER_DELEGATION_META_KEY]: delegation }
    })).structuredContent;
  } finally {
    await client.close();
  }
}

it('同一有效会话能直接回读已提交回执，其他访客和未知编号收到同样的结果', async () => {
  const owner = await claim();
  const other = await claim();
  const { confirmationId } = await preview(owner);
  const submitted = (await returnConfirm(owner.cookie, confirmationId)).json<{ status: string; applicationId: string }>();
  expect(submitted.status).toBe('submitted');

  function readReceipt(applicationId: string, cookie: string) {
    return app.inject({ url: `/api/returns/receipts/${applicationId}`, headers: { host: HOST, cookie } });
  }

  const found = await readReceipt(submitted.applicationId, owner.cookie);
  expect(found.statusCode).toBe(200);
  expect(found.headers['cache-control']).toBe('private, no-store');
  expect(found.json()).toEqual(submitted);
  const missing = await readReceipt('RT-000000000000000000', owner.cookie);
  const foreign = await readReceipt(submitted.applicationId, other.cookie);
  expect(foreign.statusCode).toBe(404);
  expect(foreign.json()).toEqual(missing.json());
  expect(foreign.json()).toMatchObject({ status: 'receipt_unavailable' });
  expect(counts()).toEqual({ returns: 1, exchanges: 0 });
});

it('写入前超时可恢复并原样重试，取消或重开发起不会替换待确认操作', async () => {
  const owner = await claim();
  const summary = await preview(owner);
  timeOutBeforeWrite = true;
  expect((await returnConfirm(owner.cookie, summary.confirmationId)).json()).toMatchObject({ status: 'result_unknown' });
  expect(counts()).toEqual({ returns: 0, exchanges: 0 });

  const pending = { status: 'return_flow', outcome: 'pending', confirmationId: summary.confirmationId };
  for (const action of [
    { type: 'return_resume' },
    { type: 'return_cancel', interactionId: summary.interactionId },
    { type: 'return_start' }
  ]) {
    expect((await post('/api/chat', { action }, owner.cookie)).json()).toMatchObject(pending);
  }
  expect(attemptedOperationIds).toHaveLength(1);
  timeOutBeforeWrite = false;
  const retried = (await returnConfirm(owner.cookie, summary.confirmationId)).json<{ applicationId: string }>();
  expect(retried).toMatchObject({ status: 'submitted', applicationId: expect.stringMatching(/^RT-/) });
  expect(attemptedOperationIds).toEqual([attemptedOperationIds[0], attemptedOperationIds[0]]);
  expect((await post('/api/chat', { action: { type: 'return_resume' } }, owner.cookie)).json()).toMatchObject({
    status: 'return_flow', outcome: 'receipt', applicationId: retried.applicationId
  });
  expect(counts()).toEqual({ returns: 1, exchanges: 0 });
});

it.each(['重试确认', '继续退货'])('退货等待结果时换货先提交，%s后可办理改地址', async (entry) => {
  const owner = await claim();
  const exchange = (await exchangePreview(owner)).json<{ confirmationId: string }>();
  expect(exchange.confirmationId).toBeTruthy();
  const summary = await preview(owner);
  timeOutBeforeWrite = true;
  expect((await returnConfirm(owner.cookie, summary.confirmationId)).statusCode).toBe(503);

  const original = (await exchangeConfirm(owner.cookie, exchange.confirmationId)).json();
  expect(original).toMatchObject({ outcome: 'submitted' });
  timeOutBeforeWrite = false;
  if (entry === '重试确认') {
    const denied = await returnConfirm(owner.cookie, summary.confirmationId);
    expect(denied.statusCode).toBe(409);
    expect(denied.json()).toMatchObject({ status: 'rejected', reason: 'exchange_exists' });
  } else {
    const recovered = await post('/api/chat', { action: { type: 'return_resume' } }, owner.cookie);
    expect(recovered.json()).toMatchObject({ status: 'return_flow', outcome: 'ineligible', reason: 'exchange_exists' });
  }

  expect((await post('/api/chat', { question: '我要改地址' }, owner.cookie)).json()).toMatchObject({
    status: 'address_flow', outcome: 'step'
  });
  expect((await exchangeConfirm(owner.cookie, exchange.confirmationId)).json()).toEqual(original);
  expect(counts()).toEqual({ returns: 0, exchanges: 1 });
});

it('写入前超时跨至第 8 天后显示已逾期，原操作也不能首次写入', async () => {
  now = Date.UTC(2026, 11, 12, 15, 59, 59);
  const owner = await claim();
  const db = new DatabaseSync(databasePath);
  try {
    db.prepare('UPDATE demo_orders SET signed_at = ? WHERE order_id = ?')
      .run(Date.UTC(2026, 11, 5, 16), owner.orderId);
  } finally {
    db.close();
  }
  const { confirmationId } = await preview(owner);
  timeOutBeforeWrite = true;
  expect((await returnConfirm(owner.cookie, confirmationId)).json()).toMatchObject({ status: 'result_unknown' });
  now += 1000;
  expect((await post('/api/chat', { action: { type: 'return_resume' } }, owner.cookie)).json()).toMatchObject({
    status: 'return_flow', outcome: 'ineligible', reason: 'overdue'
  });
  timeOutBeforeWrite = false;
  expect((await returnConfirm(owner.cookie, confirmationId)).json()).toMatchObject({ status: 'rejected', reason: 'overdue' });
  expect(attemptedOperationIds).toEqual([attemptedOperationIds[0], attemptedOperationIds[0]]);
  expect(counts()).toEqual({ returns: 0, exchanges: 0 });
});

it('结果未知且摘要超过十分钟后须重新申报，旧确认不能写入', async () => {
  const owner = await claim();
  const { confirmationId } = await preview(owner);
  timeOutBeforeWrite = true;
  expect((await returnConfirm(owner.cookie, confirmationId)).json()).toMatchObject({ status: 'result_unknown' });
  now += 10 * 60 * 1000;
  timeOutBeforeWrite = false;
  const resumed = (await post('/api/chat', { action: { type: 'return_resume' } }, owner.cookie)).json<{
    interactionId: string;
  }>();
  expect(resumed).toMatchObject({ status: 'return_flow', outcome: 'step', step: 'declaration' });
  expect((await returnConfirm(owner.cookie, confirmationId)).json()).toMatchObject({
    status: 'rejected', reason: 'confirmation_unavailable'
  });
  expect(counts()).toEqual({ returns: 0, exchanges: 0 });

  const freshSummary = (await post('/api/chat', {
    action: { type: 'return_declaration', interactionId: resumed.interactionId, value: 'complete' }
  }, owner.cookie)).json<{ confirmationId: string }>();
  expect(freshSummary).toMatchObject({ outcome: 'summary' });
  expect(freshSummary.confirmationId).not.toBe(confirmationId);
  expect((await returnConfirm(owner.cookie, freshSummary.confirmationId)).json()).toMatchObject({ status: 'submitted' });
  expect(counts()).toEqual({ returns: 1, exchanges: 0 });
});

it('本人从当前摘要明确确认，经真实内网 MCP 创建一笔退货并返回原回执', async () => {
  const session = await claim();
  const { confirmationId } = await preview(session);
  expect(counts()).toEqual({ returns: 0, exchanges: 0 });
  const confirm = () => post('/api/returns/confirm', { confirmationId }, session.cookie);
  const [result, concurrent] = await Promise.all([confirm(), confirm()]);
  expect(result.statusCode, JSON.stringify({ http: httpTraces.at(-1), tool: toolTraces.at(-1) })).toBe(200);
  expect(result.json()).toMatchObject({ status: 'submitted', applicationId: expect.stringMatching(/^RT-/) });
  expect(concurrent.json()).toEqual(result.json());
  expect((await confirm()).json()).toEqual(result.json());
  expect(counts()).toEqual({ returns: 1, exchanges: 0 });
  const traceId = result.headers[TRACE_HEADER];
  expect(traceId).toEqual(expect.any(String));
  expect(httpTraces.find((trace) => trace.traceId === traceId)).toMatchObject({
    route: 'return_confirm',
    spans: [{ name: 'business.return_confirm', attributes: { toolName: 'returns_submit', resultCode: 'submitted' } }]
  });
  expect(toolTraces.find((trace) => trace.traceId === traceId)).toMatchObject({
    route: 'mcp_tool',
    spans: [{ name: 'tool.returns_submit', attributes: { toolName: 'returns_submit', resultCode: 'submitted' } }]
  });
  const traces = JSON.stringify([...httpTraces, ...toolTraces]);
  for (const value of [session.orderId, confirmationId, session.cookie, TOKEN, SECRET, '原包装齐全']) {
    expect(traces).not.toContain(value);
  }
});

it('自由文本、跨来源、跨访客、旧摘要和人工接待期间均不能授权写入', async () => {
  const session = await claim();
  const other = await claim();
  const summary = await preview(session);
  await post('/api/chat', { question: '确认' }, session.cookie);
  expect(counts()).toEqual({ returns: 0, exchanges: 0 });
  const foreign = await post('/api/returns/confirm', { confirmationId: summary.confirmationId }, session.cookie, 'http://elsewhere.test');
  expect(foreign.statusCode).toBe(403);
  expect(foreign.json()).toMatchObject({ status: 'rejected', reason: 'origin_not_allowed' });
  const injected = await post('/api/returns/confirm', { confirmationId: summary.confirmationId, orderId: other.orderId }, session.cookie);
  expect(injected.statusCode).toBe(400);
  const foreignVisitor = await returnConfirm(other.cookie, summary.confirmationId);
  const unknownId = await returnConfirm(other.cookie, randomUUID());
  expect(foreignVisitor.json()).toEqual(unknownId.json());
  expect(foreignVisitor.json()).toMatchObject({ status: 'rejected', reason: 'confirmation_unavailable' });
  await post('/api/chat', { action: { type: 'return_cancel', interactionId: summary.interactionId } }, session.cookie);
  const fresh = await preview(session);
  expect((await returnConfirm(session.cookie, summary.confirmationId)).json()).toMatchObject({
    status: 'rejected', reason: 'confirmation_unavailable'
  });
  await post('/api/chat', { question: '转人工' }, session.cookie);
  expect((await returnConfirm(session.cookie, fresh.confirmationId)).json()).toMatchObject({
    status: 'rejected', reason: 'handoff_active'
  });
  expect(counts()).toEqual({ returns: 0, exchanges: 0 });
  expect(toolTraces).toHaveLength(0);
});

it('真实 MCP 拒绝过期写委托、查单委托及与授权不符的指纹，原确认仍可提交', async () => {
  const session = await claim();
  const summary = await preview(session);
  toolClockOffset = 60_000;
  expect((await returnConfirm(session.cookie, summary.confirmationId)).json()).toMatchObject({ status: 'result_unknown' });
  expect(toolTraces.at(-1)?.spans[0]?.attributes.resultCode).toBe('invalid_delegation');
  expect(counts()).toEqual({ returns: 0, exchanges: 0 });
  const db = new DatabaseSync(databasePath);
  let binding;
  try {
    const row = db.prepare(`
      SELECT operation_id AS operationId, visitor_id AS visitorId, order_id AS orderId
      FROM return_authorizations WHERE confirmation_id = ?
    `).get(summary.confirmationId);
    if (!row) throw new Error('缺少原确认授权');
    binding = { visitorId: String(row.visitorId), orderId: String(row.orderId), operationId: String(row.operationId) };
  } finally {
    db.close();
  }
  toolClockOffset = 0;
  const readOnly = signDelegation({ visitorId: binding.visitorId, orderId: binding.orderId, secret: SECRET, now });
  expect(await rawReturnTool(binding.operationId, readOnly)).toEqual({ resultCode: 'invalid_delegation' });
  const mismatched = signReturnDelegation({ ...binding, fingerprint: '0'.repeat(64) }, { secret: SECRET, now });
  expect(await rawReturnTool(binding.operationId, mismatched)).toEqual({ resultCode: 'confirmation_unavailable' });
  expect(counts()).toEqual({ returns: 0, exchanges: 0 });
  expect((await returnConfirm(session.cookie, summary.confirmationId)).json()).toMatchObject({ status: 'submitted' });
  expect(counts()).toEqual({ returns: 1, exchanges: 0 });
});

it('第 7 天生成摘要后跨午夜才首次确认会被拒绝，摘要还未超过十分钟', async () => {
  now = Date.UTC(2026, 11, 12, 15, 59, 59);
  const session = await claim();
  const db = new DatabaseSync(databasePath);
  try {
    db.prepare('UPDATE demo_orders SET signed_at = ? WHERE order_id = ?')
      .run(Date.UTC(2026, 11, 5, 16), session.orderId);
  } finally {
    db.close();
  }
  const summary = await preview(session);
  now += 1000;
  expect((await returnConfirm(session.cookie, summary.confirmationId)).json()).toMatchObject({
    status: 'rejected', reason: 'overdue'
  });
  expect(counts()).toEqual({ returns: 0, exchanges: 0 });
});

it('退货已提交后，换货的 HTTP 预览、先前摘要和对话预览都拒绝同一订单', async () => {
  const session = await claim();
  const oldExchange = (await exchangePreview(session)).json<{ confirmationId: string }>();
  const summary = await preview(session);
  expect((await returnConfirm(session.cookie, summary.confirmationId)).json()).toMatchObject({ status: 'submitted' });

  expect((await exchangePreview(session)).json()).toMatchObject({ outcome: 'ineligible', reason: 'return_exists' });
  expect((await exchangeConfirm(session.cookie, oldExchange.confirmationId)).json()).toMatchObject({
    outcome: 'ineligible', reason: 'return_exists'
  });

  const ask = (question: string) => post('/api/chat', { question }, session.cookie);
  await ask('我要换货');
  await ask('其他原因');
  expect((await ask('齐全')).json()).toMatchObject({ status: 'exchange_flow', outcome: 'ineligible', reason: 'return_exists' });
  expect(counts()).toEqual({ returns: 1, exchanges: 0 });
});

it('同一订单退货和换货并发，两个写入口最终只允许一笔申请', async () => {
  const session = await claim();
  const oldExchange = (await exchangePreview(session)).json<{ confirmationId: string }>();
  const summary = await preview(session);
  const [returned, exchanged] = await Promise.all([
    returnConfirm(session.cookie, summary.confirmationId),
    exchangeConfirm(session.cookie, oldExchange.confirmationId)
  ]);
  const successful = [returned.json(), exchanged.json()].filter(
    (result) => result.status === 'submitted' || result.outcome === 'submitted'
  );
  expect(successful).toHaveLength(1);
  const applications = counts();
  expect(Number(applications.returns) + Number(applications.exchanges)).toBe(1);
  if (applications.exchanges === 1) {
    expect(returned.json()).toMatchObject({ status: 'rejected', reason: 'exchange_exists' });
    expect((await exchangeConfirm(session.cookie, oldExchange.confirmationId)).json()).toEqual(exchanged.json());
  } else {
    expect(exchanged.json()).toMatchObject({ outcome: 'ineligible', reason: 'return_exists' });
  }
});
