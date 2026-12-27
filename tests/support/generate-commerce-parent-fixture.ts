import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { buildApp } from '../../src/server/app';
import { createOrderToolClient, createReturnToolClient } from '../../src/server/orders-mcp/client';
import { buildOrdersMcpApp } from '../../src/server/orders-mcp/server';

// 在隔离的 6af737c 源码中运行，输出供后续版本反复装入的合成 v15 数据卷。
const directory = process.argv[2];
if (!directory) throw new Error('需要新建的本机夹具输出目录。');
const databasePath = join(directory, 'parent.sqlite');
if (existsSync(databasePath)) throw new Error('已有父版夹具，请另选空目录。');
const host = 'commerce-fixture.test';
const now = Date.UTC(2026, 11, 12, 2);
const internalToken = 'synthetic-commerce-internal-token';
const delegationSecret = 'synthetic-commerce-delegation-secret';
const mcp = buildOrdersMcpApp({ databasePath, internalToken, delegationSecret, now: () => now });
const endpoint = `${await mcp.listen({ host: '127.0.0.1', port: 0 })}/mcp`;
let readCalls = 0;
let writeCalls = 0;
let fault: 'before' | 'after' | undefined;
const connection = { endpoint, internalToken, delegationSecret, now: () => now };
const orderToolClient = createOrderToolClient({
  ...connection,
  async fetchImpl(input, init) {
    const call = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
    if (call?.method === 'tools/call' && call.params?.name === 'orders_get_status') readCalls++;
    return fetch(input, init);
  }
});
const returnToolClient = createReturnToolClient({
  ...connection,
  async fetchImpl(input, init) {
    const call = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
    if (call?.method !== 'tools/call' || call.params?.name !== 'returns_submit') return fetch(input, init);
    writeCalls++;
    if (fault === 'before') throw new DOMException('Synthetic fault before write', 'TimeoutError');
    const response = await fetch(input, init);
    if (fault === 'after') {
      assert.match(await response.text(), /RT-[A-Z0-9]+/u);
      throw new DOMException('Synthetic fault after write', 'TimeoutError');
    }
    return response;
  }
});
let classifyCalls = 0;
let generationCalls = 0;
const app = buildApp({
  config: { chatMode: 'deepseek', databasePath, deepseekApiKey: 'synthetic-fixture-placeholder' },
  now: () => now,
  orderToolClient,
  returnToolClient,
  handoffClassifier: {
    async classify(input) {
      classifyCalls++;
      const question = typeof input === 'string' ? input : input.question;
      assert.doesNotMatch(question, /SC-[A-Z0-9]{12}/u);
      return 'handoff';
    }
  },
  generate: { async generate() { generationCalls++; throw new Error('夹具不执行生成'); } }
});

const post = (url: string, payload: object, cookie?: string) => app.inject({
  method: 'POST', url, payload, headers: { host, origin: `http://${host}`, ...(cookie ? { cookie } : {}) }
});
const ask = (cookie: string, question: string) => post('/api/chat', { question }, cookie);

async function claim() {
  const result = await post('/api/demo/session', {});
  assert.equal(result.statusCode, 200);
  const header = result.headers['set-cookie'];
  const raw = Array.isArray(header) ? header[0] : header;
  assert.ok(raw);
  const record = result.json<{ status: string; order: { orderId: string; productName: string; status: string } }>();
  assert.equal(record.status, 'claimed');
  return { cookie: raw.split(';', 1)[0]!, ...record };
}

async function exchangePreview(session: Awaited<ReturnType<typeof claim>>) {
  const result = (await post('/api/exchange/preview', {
    orderId: session.order.orderId,
    reason: 'quality',
    declaration: { itemIntact: true, accessoriesComplete: true, originalPackaging: true, giftComplete: true }
  }, session.cookie)).json<{ outcome: string; confirmationId: string }>();
  assert.equal(result.outcome, 'eligible');
  return result.confirmationId;
}

async function returnPreview(session: Awaited<ReturnType<typeof claim>>, stopAfter?: 'order' | 'reason' | 'declaration') {
  const action = async (type: string, fields: object = {}) =>
    (await post('/api/chat', { action: { type, ...fields } }, session.cookie))
      .json<{ interactionId: string; outcome: string; confirmationId: string }>();
  const order = await action('return_start');
  if (stopAfter === 'order') return order;
  const reason = await action('return_order', { interactionId: order.interactionId, orderId: session.order.orderId });
  if (stopAfter === 'reason') return reason;
  const declaration = await action('return_reason', { interactionId: reason.interactionId, value: 'no_reason' });
  if (stopAfter === 'declaration') return declaration;
  const summary = await action('return_declaration', { interactionId: declaration.interactionId, value: 'complete' });
  assert.equal(summary.outcome, 'summary');
  return summary;
}

async function returnConfirm(session: Awaited<ReturnType<typeof claim>>, confirmationId: string) {
  return (await post('/api/returns/confirm', { confirmationId }, session.cookie))
    .json<{ status: string; applicationId?: string }>();
}

function quote(value: SQLInputValue): string {
  if (value === null) return 'NULL';
  if (typeof value === 'string') return `'${value.replaceAll("'", "''")}'`;
  if (typeof value === 'number' || typeof value === 'bigint') return String(value);
  throw new Error('合成用户数据不应包含二进制字段。');
}

try {
  const pending = await claim();
  const other = await claim();
  const reClaim = await post('/api/demo/session', {}, pending.cookie);
  assert.deepEqual(reClaim.json(), { status: pending.status, order: pending.order });
  assert.equal(reClaim.headers['set-cookie'], undefined);
  const missingNumber = (await ask(pending.cookie, '查订单')).json<{ outcome: string }>();
  assert.equal(missingNumber.outcome, 'number_required');
  const bare = (await ask(pending.cookie, pending.order.orderId)).json<{ outcome: string }>();
  assert.equal(bare.outcome, 'found');
  const foreign = await ask(other.cookie, `查订单 ${pending.order.orderId}`);
  const missing = await ask(other.cookie, '查订单 SC-XXXXXXXXXXXX');
  assert.equal(foreign.statusCode, missing.statusCode);
  assert.deepEqual(foreign.json(), missing.json());
  assert.deepEqual({ readCalls, classifyCalls, generationCalls }, { readCalls: 3, classifyCalls: 0, generationCalls: 0 });
  const mixed = await ask(pending.cookie, `订单号 ${pending.order.orderId}，我现在想找人工客服`);
  assert.equal(mixed.json<{ status: string }>().status, 'handoff');
  assert.deepEqual({ readCalls, classifyCalls, generationCalls }, { readCalls: 3, classifyCalls: 1, generationCalls: 0 });
  const pendingSession = await claim();
  assert.equal((await ask(pendingSession.cookie, '查订单')).json<{ outcome: string }>().outcome, 'number_required');
  const expired = await claim();
  const unknownProduct = await claim();

  const exchangeDone = await claim();
  const exchangeDoneConfirmation = await exchangePreview(exchangeDone);
  const exchangeDoneResult = (await post('/api/exchange/confirm', {
    confirmationId: exchangeDoneConfirmation
  }, exchangeDone.cookie)).json<{ outcome: string; application: { applicationId: string } }>();
  assert.equal(exchangeDoneResult.outcome, 'submitted');
  const exchangeDraft = await claim();
  const exchangeDraftConfirmation = await exchangePreview(exchangeDraft);
  const exchangeFlowDraft = await claim();
  assert.equal((await ask(exchangeFlowDraft.cookie, '我要换货')).json<{ outcome: string }>().outcome, 'step');
  const exchangeFlowDeclaration = await claim();
  await ask(exchangeFlowDeclaration.cookie, '我想换货');
  assert.equal((await ask(exchangeFlowDeclaration.cookie, '质量问题')).json<{ step: string }>().step, 'declaration');
  const exchangeFlowConfirmation = await claim();
  await ask(exchangeFlowConfirmation.cookie, '我想换货');
  await ask(exchangeFlowConfirmation.cookie, '质量问题');
  const exchangeFlowSummary = (await ask(exchangeFlowConfirmation.cookie, '齐全'))
    .json<{ outcome: string; confirmationId: string }>();
  assert.equal(exchangeFlowSummary.outcome, 'summary');

  const address = await claim();
  assert.equal((await ask(address.cookie, '我要改地址')).json<{ status: string }>().status, 'address_flow');
  // 合成地址、号码只用于本机场景，沿原业务入口留证。
  const addressPreview = (await ask(address.cookie, '张三,13812345678,上海市浦东新区,世纪大道100号'))
    .json<{ outcome: string; confirmationId: string }>();
  assert.equal(addressPreview.outcome, 'summary');
  const addressApplication = (await post('/api/address/confirm', { confirmationId: addressPreview.confirmationId }, address.cookie))
    .json<{ outcome: string; change: { changeId: string } }>();
  assert.equal(addressApplication.outcome, 'submitted');

  const handoff = await claim();
  const handoffTicket = (await ask(handoff.cookie, '帮我转人工')).json<{ ticket: { ticketId: string } }>().ticket;
  const actions = `/api/handoff/${handoffTicket.ticketId}/actions`;
  const messages = `/api/handoff/${handoffTicket.ticketId}/messages`;
  assert.equal((await post(actions, { action: 'claim' }, handoff.cookie)).statusCode, 200);
  assert.equal((await post(messages, {
    clientMessageId: 'commerce-parent-history-fixture', text: '这是升级前保存的演示工单消息。'
  }, handoff.cookie)).statusCode, 200);
  assert.equal((await post(actions, { action: 'close' }, handoff.cookie)).statusCode, 200);

  const returnDraft = await claim();
  const returnDraftSummary = await returnPreview(returnDraft);
  const returnWaitingOrder = await claim();
  await returnPreview(returnWaitingOrder, 'order');
  const returnWaitingReason = await claim();
  await returnPreview(returnWaitingReason, 'reason');
  const returnWaitingDeclaration = await claim();
  await returnPreview(returnWaitingDeclaration, 'declaration');
  const returnAuthorized = await claim();
  const returnAuthorizedSummary = await returnPreview(returnAuthorized);
  fault = 'before';
  assert.equal((await returnConfirm(returnAuthorized, returnAuthorizedSummary.confirmationId)).status, 'result_unknown');
  const returnWritten = await claim();
  const returnWrittenSummary = await returnPreview(returnWritten);
  fault = 'after';
  assert.equal((await returnConfirm(returnWritten, returnWrittenSummary.confirmationId)).status, 'result_unknown');
  const dual = await claim();
  const dualExchangeConfirmation = await exchangePreview(dual);
  const dualReturnSummary = await returnPreview(dual);
  fault = undefined;
  assert.equal((await returnConfirm(dual, dualReturnSummary.confirmationId)).status, 'submitted');
  const paused = await claim();
  const pausedSummary = await returnPreview(paused);
  const pause = (await post('/api/chat', { question: '转人工' }, paused.cookie))
    .json<{ outcome: string; ticket: { ticketId: string; state: string } }>();
  assert.equal(pause.outcome, 'ticket');
  await post(`/api/handoff/${pause.ticket.ticketId}/actions`, { action: 'claim' }, paused.cookie);
  const recorded = await post(`/api/handoff/${pause.ticket.ticketId}/messages`, {
    clientMessageId: 'commerce-parent-fixture', text: '升级前合成会话消息。'
  }, paused.cookie);
  assert.equal(recorded.statusCode, 200);

  const db = new DatabaseSync(databasePath);
  try {
    const version = db.prepare('SELECT max(version) AS version FROM schema_migrations').get()?.version;
    assert.equal(version, 15, '只能用父版实际创建夹具');
    db.prepare('UPDATE demo_sessions SET expires_at = ? WHERE order_id = ?').run(now - 1, expired.order.orderId);
    db.prepare('UPDATE demo_orders SET product_name = ? WHERE order_id = ?')
      .run('已下架的旧款合成商品', unknownProduct.order.orderId);
    // 旧结构允许同单两类历史回执共存。该反例有意注入，不通过现行互斥入口构造。
    db.prepare(`
      INSERT INTO exchange_applications (application_id, confirmation_id, visitor_id, order_id, reason, status, created_at)
      SELECT 'EX-LEGACYDUAL12', confirmation_id, visitor_id, order_id, reason, 'submitted', ? FROM exchange_summaries
      WHERE confirmation_id = ?
    `).run(now, dualExchangeConfirmation);
    db.prepare('UPDATE exchange_summaries SET consumed_at = ? WHERE confirmation_id = ?')
      .run(now, dualExchangeConfirmation);
    const auth = (confirmationId: string) => db.prepare(`
      SELECT ra.operation_id AS operationId, ra.visitor_id AS visitorId, ra.fingerprint, ra.expires_at AS expiresAt,
        app.application_id AS applicationId
      FROM return_authorizations ra LEFT JOIN return_applications app USING (operation_id)
      WHERE ra.confirmation_id = ?
    `).get(confirmationId);
    const authorized = auth(returnAuthorizedSummary.confirmationId);
    const written = auth(returnWrittenSummary.confirmationId);
    assert.equal(authorized?.applicationId, null);
    assert.match(String(written?.applicationId), /^RT-/u);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    const objects = db.prepare(`
      SELECT type, name, sql FROM sqlite_schema WHERE sql IS NOT NULL
      ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 ELSE 2 END, rowid
    `).all() as Array<{ type: string; name: string; sql: string }>;
    const tables = objects.filter((entry) => entry.type === 'table');
    const data = tables.flatMap(({ name }) => db.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all()
      .map((row) => `INSERT INTO ${name} VALUES (${Object.values(row).map((field) => quote(field as SQLInputValue)).join(', ')});`));
    const schema = [...tables.map(({ sql }) => `${sql};`), ...data,
      ...objects.filter((entry) => entry.type !== 'table').map(({ sql }) => `${sql};`)].join('\n\n');
    writeFileSync(join(directory, 'parent-v15.sql'), `-- Synthetic SQLite snapshot captured from ShopCare 6af737c.\n${schema}\n`);
    writeFileSync(join(directory, 'parent-v15.json'), JSON.stringify({
      parent: '6af737c',
      now,
      counts: { readCalls, writeCalls, classifyCalls, generationCalls },
      routes: { claim: reClaim.json(), pending: missingNumber, bare, foreign: foreign.json() },
      other,
      pending: pendingSession,
      expired,
      unknownProduct,
      exchangeFlowDraft,
      exchangeFlowDeclaration,
      exchangeFlowConfirmation: { ...exchangeFlowConfirmation, confirmationId: exchangeFlowSummary.confirmationId },
      address: { ...address, confirmationId: addressPreview.confirmationId, ...addressApplication.change },
      handoff: { ...handoff, ticketId: handoffTicket.ticketId, messages },
      exchangeDone: { ...exchangeDone, confirmationId: exchangeDoneConfirmation, ...exchangeDoneResult.application },
      exchangeDraft: { ...exchangeDraft, confirmationId: exchangeDraftConfirmation },
      returnDraft: { ...returnDraft, confirmationId: returnDraftSummary.confirmationId },
      returnWaitingOrder,
      returnWaitingReason,
      returnWaitingDeclaration,
      returnAuthorized: { ...returnAuthorized, confirmationId: returnAuthorizedSummary.confirmationId, ...authorized },
      returnWritten: { ...returnWritten, confirmationId: returnWrittenSummary.confirmationId, ...written },
      dual: {
        ...dual,
        confirmationId: dualReturnSummary.confirmationId,
        exchangeConfirmationId: dualExchangeConfirmation,
        exchangeApplicationId: 'EX-LEGACYDUAL12',
        ...auth(dualReturnSummary.confirmationId)
      },
      paused: { ...paused, confirmationId: pausedSummary.confirmationId, ...pause.ticket }
    }, null, 2) + '\n');
  } finally {
    db.close();
  }
} finally {
  await app.close();
  await mcp.close();
}
