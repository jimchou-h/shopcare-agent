import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { buildApp } from '../src/server/app';
import { buildOrdersMcpApp } from '../src/server/orders-mcp/server';
import { createReturnToolClient } from '../src/server/orders-mcp/client';
import { removeTempDir } from './support/temp';

const HOST = 'shopcare.test';
const ORIGIN = `http://${HOST}`;
const START = Date.UTC(2026, 11, 12, 2);
const INTERNAL_TOKEN = 'return-handoff-fixture-internal';
const DELEGATION_SECRET = 'return-handoff-fixture-delegation';

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

async function makeHarness(fault?: { waitAt: 'before' | 'after'; entered: () => void; release: Promise<void> }) {
  const directory = mkdtempSync(join(tmpdir(), 'shopcare-return-handoff-'));
  const databasePath = join(directory, 'shopcare.sqlite');
  let now = START;
  let waitForFirstTool = Boolean(fault);
  const operationIds: string[] = [];
  const mcp = fault ? buildOrdersMcpApp({
    databasePath, internalToken: INTERNAL_TOKEN, delegationSecret: DELEGATION_SECRET, now: () => now
  }) : undefined;
  const endpoint = mcp ? `${await mcp.listen({ host: '127.0.0.1', port: 0 })}/mcp` : undefined;
  const returnToolClient = endpoint ? createReturnToolClient({
    endpoint,
internalToken: INTERNAL_TOKEN,
delegationSecret: DELEGATION_SECRET,
now: () => now,
timeoutMs: 10000,
    async fetchImpl(input, init) {
      const request = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
      if (request?.method !== 'tools/call' || request.params?.name !== 'returns_submit') return fetch(input, init);
      operationIds.push(request.params.arguments.operationId);
      if (!waitForFirstTool || !fault) return fetch(input, init);
      waitForFirstTool = false;
      if (fault.waitAt === 'after') {
        const response = await fetch(input, init);
        fault.entered();
        await fault.release;
        return response;
      }
      fault.entered();
      await fault.release;
      return fetch(input, init);
    }
  }) : undefined;
  const app = buildApp({
    now: () => now,
returnToolClient,
    config: { chatMode: 'preset', databasePath }
  });
  function post(url: string, payload: object, cookie?: string) {
    return app.inject({
      method: 'POST',
url,
payload,
      headers: { host: HOST, origin: ORIGIN, ...(cookie ? { cookie } : {}) }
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
  async function selectOrder({ cookie, orderId }: Awaited<ReturnType<typeof claim>>) {
    const start = (await post('/api/chat', { action: { type: 'return_start' } }, cookie)).json();
    return (await post('/api/chat', { action: { type: 'return_order', interactionId: start.interactionId, orderId } }, cookie)).json();
  }
  async function preview(session: Awaited<ReturnType<typeof claim>>) {
    const reason = await selectOrder(session);
    const declaration = (await post('/api/chat', { action: {
      type: 'return_reason', interactionId: reason.interactionId, value: 'no_reason'
    } }, session.cookie)).json();
    const summary = (await post('/api/chat', { action: {
      type: 'return_declaration', interactionId: declaration.interactionId, value: 'complete'
    } }, session.cookie)).json();
    expect(summary.outcome).toBe('summary');
    return summary;
  }
  async function ticket(cookie: string) {
    return (await post('/api/chat', { question: '转人工' }, cookie)).json().ticket;
  }
  async function closeTicket(cookie: string, ticketId: string) {
    const url = `/api/handoff/${ticketId}/actions`;
    expect((await post(url, { action: 'claim' }, cookie)).statusCode).toBe(200);
    expect((await post(url, { action: 'close' }, cookie)).statusCode).toBe(200);
    return url;
  }
  return {
    app,
post,
claim,
selectOrder,
preview,
ticket,
closeTicket,
operationIds,
    advanceTime(milliseconds: number) { now += milliseconds; },
    applications() {
      const db = new DatabaseSync(databasePath, { readOnly: true });
      try {
        return db.prepare('SELECT application_id FROM return_applications').all();
      } finally {
        db.close();
      }
    },
    async close() {
      await app.close();
      await mcp?.close();
      removeTempDir(directory);
    }
  };
}

it('非默认订单的商品行转人工后，结单继续仍显示原行和质量问题', async () => {
  const { app, post, claim, ticket, closeTicket, close } = await makeHarness();
  try {
    const session = await claim();
    const { cookie } = session;
    const offered = (await post('/api/chat', { action: { type: 'return_start' } }, cookie)).json();
    const { orders }: { orders: Array<{
      orderId: string;
      items: Array<{ itemId: string; lineNumber: number }>;
    }> } = offered;
    const recent = orders.find((order) => order.items.length === 2);
    if (!recent || !recent.items[1]) throw new Error('缺少合成多明细订单');
    expect(recent.orderId).not.toBe(session.orderId);
    const item = recent.items[1];
    const reason = (await post('/api/chat', { action: {
      type: 'return_order', orderId: recent.orderId, itemId: item.itemId, interactionId: offered.interactionId
    } }, cookie)).json();
    const manual = (await post('/api/chat', { action: {
      type: 'return_reason', interactionId: reason.interactionId, value: 'quality'
    } }, cookie)).json();
    expect(manual).toMatchObject({ status: 'return_flow', outcome: 'manual', orderId: recent.orderId, item });
    const open = await ticket(cookie);
    expect(open).toMatchObject({ flowKind: 'return', flowStep: 'reason' });
    const snapshot = (await app.inject({
      url: '/api/handoff/conversation', headers: { host: HOST, cookie }
    })).json();
    expect(snapshot.ticket).toEqual(open);
    expect(snapshot.ticket).not.toHaveProperty('flowBinding');
    const actionUrl = await closeTicket(cookie, open.ticketId);
    const resumed = await post(actionUrl, { action: 'resume' }, cookie);
    expect(resumed.json()).toMatchObject({
      outcome: 'resumed',
      response: {
        status: 'return_flow', outcome: 'manual', orderId: recent.orderId, item, message: expect.stringMatching(/质量/)
      }
    });
    expect(resumed.json().response.interactionId).not.toBe(reason.interactionId);
  } finally {
    await close();
  }
});

it('人工接待期间与结单后旧确认均被冻结，恢复时重新核对过期摘要', async () => {
  const harness = await makeHarness();
  try {
    const session = await harness.claim();
    const { cookie } = session;
    const summary = await harness.preview(session);
    const open = await harness.ticket(cookie);
    expect(open).toMatchObject({ flowKind: 'return', flowStep: 'confirmation' });
    const streamed = await harness.app.inject({
      method: 'POST',
url: '/api/chat/stream',
      headers: { host: HOST, origin: ORIGIN, cookie, accept: 'text/event-stream' },
      payload: { action: { type: 'return_cancel', interactionId: summary.interactionId } }
    });
    expect(streamed.body).toContain('"status":"handoff"');
    expect((await harness.post('/api/chat', { question: '确认' }, cookie)).json()).toMatchObject({ status: 'handoff' });
    expect((await harness.post('/api/returns/confirm', { confirmationId: summary.confirmationId }, cookie)).json())
      .toMatchObject({ status: 'rejected', reason: 'handoff_active' });

    const actionUrl = await harness.closeTicket(cookie, open.ticketId);
    const outsider = await harness.claim();
    expect((await harness.post(actionUrl, { action: 'resume' }, outsider.cookie)).statusCode).toBe(404);
    expect((await harness.post('/api/chat', { action: { type: 'return_resume' } }, cookie)).json())
      .toMatchObject({ status: 'return_flow', outcome: 'notice', message: expect.stringMatching(/继续原办理/) });
    expect((await harness.post('/api/returns/confirm', { confirmationId: summary.confirmationId }, cookie)).statusCode).toBe(409);
    harness.advanceTime(11 * 60 * 1000);
    const resumed = await harness.post(actionUrl, { action: 'resume' }, cookie);
    expect(resumed.json()).toMatchObject({ outcome: 'resumed', response: { outcome: 'step', step: 'declaration' } });
    expect(resumed.json().response.interactionId).not.toBe(summary.interactionId);
    expect((await harness.post('/api/returns/confirm', { confirmationId: summary.confirmationId }, cookie)).json())
      .toMatchObject({ status: 'rejected', reason: 'confirmation_unavailable' });
    expect(harness.applications()).toEqual([]);
  } finally {
    await harness.close();
  }
});

it('工单先于 MCP 写入时，原授权等待顾客接续后显式重试', async () => {
  const reached = gate();
  const writing = gate();
  const harness = await makeHarness({ waitAt: 'before', entered: reached.release, release: writing.promise });
  try {
    const session = await harness.claim();
    const { cookie } = session;
    const summary = await harness.preview(session);
    const confirmation = { confirmationId: summary.confirmationId };
    const pending = Promise.resolve(harness.post('/api/returns/confirm', confirmation, cookie));
    await reached.promise;
    const open = await harness.ticket(cookie);
    writing.release();
    expect((await pending).json()).toMatchObject({ status: 'rejected', reason: 'handoff_active' });
    expect(harness.applications()).toEqual([]);
    const actionUrl = await harness.closeTicket(cookie, open.ticketId);
    expect((await harness.post('/api/returns/confirm', confirmation, cookie)).statusCode).toBe(409);
    const resumed = await harness.post(actionUrl, { action: 'resume' }, cookie);
    expect(resumed.json()).toMatchObject({ outcome: 'resumed',
response: {
      status: 'return_flow', outcome: 'pending', ...confirmation
    } });
    expect(harness.applications()).toEqual([]);
    const submitted = (await harness.post('/api/returns/confirm', confirmation, cookie)).json();
    expect(submitted).toMatchObject({ status: 'submitted', applicationId: expect.stringMatching(/^RT-/) });
    expect(harness.operationIds).toHaveLength(2);
    expect(harness.operationIds[1]).toBe(harness.operationIds[0]);
    expect(harness.applications()).toEqual([{ application_id: submitted.applicationId }]);
  } finally {
    writing.release();
    await harness.close();
  }
}, 15000);

it('MCP 已提交稍后回包时，回执在人工接待期间及结单后仍可读', async () => {
  const committed = gate();
  const replying = gate();
  const harness = await makeHarness({ waitAt: 'after', entered: committed.release, release: replying.promise });
  try {
    const session = await harness.claim();
    const { cookie } = session;
    const summary = await harness.preview(session);
    const pending = Promise.resolve(harness.post('/api/returns/confirm', { confirmationId: summary.confirmationId }, cookie));
    await committed.promise;
    const applicationId = String(harness.applications()[0]?.application_id);
    expect(applicationId).toMatch(/^RT-/);
    const open = await harness.ticket(cookie);
    const receipt = await harness.app.inject({
      url: `/api/returns/receipts/${applicationId}`, headers: { host: HOST, cookie }
    });
    expect(receipt.json()).toMatchObject({ status: 'submitted', applicationId, item: { skuId: 'commuter-backpack' } });
    replying.release();
    expect((await pending).json()).toEqual(receipt.json());
    await harness.closeTicket(cookie, open.ticketId);
    expect((await harness.post('/api/chat', { action: { type: 'return_resume' } }, cookie)).json())
      .toMatchObject({ status: 'return_flow', outcome: 'receipt', applicationId });
    expect(harness.applications()).toEqual([{ application_id: applicationId }]);
  } finally {
    replying.release();
    await harness.close();
  }
}, 15000);

it('同一退货草稿转人工两次后，仅最近工单可恢复并更换未经授权的旧确认', async () => {
  const harness = await makeHarness();
  try {
    const session = await harness.claim();
    const { cookie } = session;
    const summary = await harness.preview(session);
    const first = await harness.ticket(cookie);
    const firstUrl = await harness.closeTicket(cookie, first.ticketId);
    const second = await harness.ticket(cookie);
    expect(second.ticketId).not.toBe(first.ticketId);
    const secondUrl = await harness.closeTicket(cookie, second.ticketId);
    expect((await harness.post(firstUrl, { action: 'resume' }, cookie)).json()).toMatchObject({ outcome: 'chat_only' });
    const restored = (await harness.post(secondUrl, { action: 'resume' }, cookie)).json();
    expect(restored).toMatchObject({ outcome: 'resumed',
response: {
      outcome: 'summary', expiresAt: summary.expiresAt, summary: summary.summary
    } });
    expect(restored.response.interactionId).not.toBe(summary.interactionId);
    expect(restored.response.confirmationId).not.toBe(summary.confirmationId);
    const stale = await harness.post('/api/returns/confirm', { confirmationId: summary.confirmationId }, cookie);
    expect(stale.json()).toMatchObject({ status: 'rejected', reason: 'confirmation_unavailable' });
    expect(harness.applications()).toEqual([]);
  } finally {
    await harness.close();
  }
});
