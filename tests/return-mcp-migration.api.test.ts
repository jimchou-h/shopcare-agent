import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { FastifyInstance } from 'fastify';
import { expect, it } from 'vitest';
import { buildApp } from '../src/server/app';
import { createOrderToolClient } from '../src/server/orders-mcp/client';
import { buildOrdersMcpApp } from '../src/server/orders-mcp/server';
import type { DemoSessionResponse } from '../src/shared/orders';
import { removeTempDir } from './support/temp';

const HOST = 'shopcare.test';
const ORIGIN = `http://${HOST}`;
const NOW = Date.UTC(2026, 11, 12, 10);
const INTERNAL_TOKEN = 'return-migration-test-token';
const DELEGATION_SECRET = 'return-migration-test-signing-secret';
const DECLARATION = {
  itemIntact: true, accessoriesComplete: true, originalPackaging: true, giftComplete: false
};
const HANDOFF_TEXT = '这是升级前保存的演示工单消息。';

function post(app: FastifyInstance, url: string, payload: object, cookie?: string) {
  return app.inject({
    method: 'POST', url, payload, headers: { host: HOST, origin: ORIGIN, ...(cookie ? { cookie } : {}) }
  });
}

async function claim(app: FastifyInstance) {
  const result = await post(app, '/api/demo/session', {});
  expect(result.statusCode).toBe(200);
  const header = result.headers['set-cookie'];
  const value = Array.isArray(header) ? header[0] : header;
  if (!value) throw new Error('领取示例订单未设置会话 Cookie');
  return { cookie: value.split(';', 1)[0]!, order: result.json<DemoSessionResponse>().order };
}

async function seedLegacyRecords(databasePath: string) {
  const app = buildApp({ config: { chatMode: 'preset', databasePath }, now: () => NOW });
  try {
    const exchange = await claim(app);
    const exchangePreview = await post(app, '/api/exchange/preview', {
      orderId: exchange.order.orderId, reason: 'quality', declaration: DECLARATION
    }, exchange.cookie);
    expect(exchangePreview.json()).toMatchObject({ outcome: 'eligible' });
    const exchangeConfirmation = exchangePreview.json<{ confirmationId: string }>().confirmationId;
    const exchangeResult = await post(app, '/api/exchange/confirm', { confirmationId: exchangeConfirmation }, exchange.cookie);
    expect(exchangeResult.json()).toMatchObject({ outcome: 'submitted' });
    const exchangeApplication = exchangeResult.json<{ application: { applicationId: string } }>().application;

    const address = await claim(app);
    const addressStart = await post(app, '/api/chat', { question: '我要改地址' }, address.cookie);
    expect(addressStart.json()).toMatchObject({ status: 'address_flow', outcome: 'step' });
    const addressPreview = await post(app, '/api/chat', {
      question: '张三,13812345678,上海市浦东新区,世纪大道100号'
    }, address.cookie);
    expect(addressPreview.json()).toMatchObject({ status: 'address_flow', outcome: 'summary' });
    const addressConfirmation = addressPreview.json<{ confirmationId: string }>().confirmationId;
    const addressResult = await post(app, '/api/address/confirm', { confirmationId: addressConfirmation }, address.cookie);
    expect(addressResult.json()).toMatchObject({ outcome: 'submitted' });
    const addressChange = addressResult.json<{ change: { changeId: string } }>().change;

    const handoff = await claim(app);
    const ticket = await post(app, '/api/chat', { question: '帮我转人工' }, handoff.cookie);
    expect(ticket.json()).toMatchObject({ status: 'handoff', outcome: 'ticket' });
    const { ticketId } = ticket.json<{ ticket: { ticketId: string } }>().ticket;
    const actions = `/api/handoff/${ticketId}/actions`;
    const messages = `/api/handoff/${ticketId}/messages`;
    expect((await post(app, actions, { action: 'claim' }, handoff.cookie)).statusCode).toBe(200);
    const recorded = await post(app, messages, {
      clientMessageId: 'migration-v10-message', text: HANDOFF_TEXT
    }, handoff.cookie);
    expect(recorded.statusCode).toBe(200);
    expect((await post(app, actions, { action: 'close' }, handoff.cookie)).statusCode).toBe(200);

    return { exchange, exchangeApplication, address, addressConfirmation, addressChange, handoff, ticketId, messages };
  } finally {
    await app.close();
  }
}

function freezeV10Schema(databasePath: string) {
  // 还原 v10 的工单列和业务表。旧业务数据由上面的公开入口生成，删表会一并移除附属触发器。
  const volume = new DatabaseSync(databasePath);
  try {
    volume.exec(`
      ALTER TABLE handoff_tickets DROP COLUMN return_bound;
      DROP TABLE return_applications;
      DROP TABLE return_authorizations;
      DROP TABLE return_flows;
      DELETE FROM schema_migrations WHERE version BETWEEN 11 AND 13
    `);
    expect(volume.prepare('SELECT MAX(version) AS version FROM schema_migrations').get()?.version).toBe(10);
    const returnObjects = volume.prepare("SELECT name FROM sqlite_schema WHERE tbl_name LIKE 'return_%'").all();
    expect(returnObjects).toEqual([]);
  } finally {
    volume.close();
  }
}

function readReturnMigrations(databasePath: string) {
  const volume = new DatabaseSync(databasePath, { readOnly: true });
  try {
    return volume.prepare(
      'SELECT version, applied_at FROM schema_migrations WHERE version BETWEEN 11 AND 13 ORDER BY version'
    ).all();
  } finally {
    volume.close();
  }
}

it('MCP 先启动时升级 v10 数据卷，保留原订单、换货回执、改址及历史工单', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'shopcare-return-v10-'));
  const databasePath = join(dir, 'shopcare.sqlite');
  try {
    const legacy = await seedLegacyRecords(databasePath);
    freezeV10Schema(databasePath);
    expect(readReturnMigrations(databasePath)).toEqual([]);

    let firstMigrationLedger: ReturnType<typeof readReturnMigrations> | undefined;
    // 升级和重启均先启动监听真实 MCP HTTP 的服务，再构造聊天应用。
    for (const attempt of ['upgrade', 'restart']) {
      const mcp = buildOrdersMcpApp({ databasePath, internalToken: INTERNAL_TOKEN,
        delegationSecret: DELEGATION_SECRET, now: () => NOW });
      let app: FastifyInstance | undefined;
      try {
        const mcpAddress = await mcp.listen({ host: '127.0.0.1', port: 0 });
        const applied = readReturnMigrations(databasePath);
        expect(applied.map(({ version }) => version)).toEqual([11, 12, 13]);
        if (attempt === 'upgrade') firstMigrationLedger = applied;
        else expect(applied).toEqual(firstMigrationLedger);

        let realMcpCalls = 0;
        const tools = createOrderToolClient({
          endpoint: `${mcpAddress}/mcp`, internalToken: INTERNAL_TOKEN, delegationSecret: DELEGATION_SECRET,
          now: () => NOW,
          async fetchImpl(input, init) {
            if (typeof init?.body === 'string' && init.body.includes('orders_get_status')) realMcpCalls += 1;
            return fetch(input, init);
          }
        });
        app = buildApp({ config: { chatMode: 'preset', databasePath }, orderToolClient: tools, now: () => NOW });

        const lookup = await post(app, '/api/chat', { question: `查订单 ${legacy.exchange.order.orderId}` },
          legacy.exchange.cookie);
        expect(lookup.json()).toMatchObject({
          status: 'order_query', outcome: 'found', order: legacy.exchange.order, exchange: legacy.exchangeApplication
        });
        expect(realMcpCalls).toBe(1);

        const address = await post(app, '/api/address/confirm',
          { confirmationId: legacy.addressConfirmation }, legacy.address.cookie);
        expect(address.json()).toMatchObject({ outcome: 'submitted', change: legacy.addressChange });

        const history = await app.inject({ url: '/api/handoff/history', headers: { host: HOST, cookie: legacy.handoff.cookie } });
        expect(history.json()).toMatchObject({ tickets: [{ ticketId: legacy.ticketId, state: 'closed' }] });
        const messages = await app.inject({ url: legacy.messages, headers: { host: HOST, cookie: legacy.handoff.cookie } });
        expect(messages.json()).toMatchObject({ messages: [{ ticketId: legacy.ticketId, text: HANDOFF_TEXT }] });
      } finally {
        await app?.close();
        await mcp.close();
      }
    }
  } finally {
    removeTempDir(dir);
  }
}, 20_000);
