import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { FastifyInstance } from 'fastify';
import { expect, it } from 'vitest';
import { buildApp } from '../src/server/app';
import { openDatabase } from '../src/server/db/database';
import { createOrderToolClient, createReturnToolClient } from '../src/server/orders-mcp/client';
import { buildOrdersMcpApp } from '../src/server/orders-mcp/server';
import { openProductCatalog } from '../src/server/products/catalog';
import { chatResponseSchema } from '../src/shared/chat';
import { commerceParent, commerceParentHost, writeCommerceParentFixture } from './support/commerce-parent';
import { removeTempDir } from './support/temp';

const HOST = commerceParentHost;
const ORIGIN = `http://${HOST}`;
const NOW = commerceParent.now;
const INTERNAL_TOKEN = 'return-migration-test-token';
const DELEGATION_SECRET = 'return-migration-test-signing-secret';
const HANDOFF_TEXT = '这是升级前保存的演示工单消息。';

function post(app: FastifyInstance, url: string, payload: object, cookie?: string) {
  return app.inject({
    method: 'POST', url, payload, headers: { host: HOST, origin: ORIGIN, ...(cookie ? { cookie } : {}) }
  });
}

function freezeV10Schema(databasePath: string) {
  // 还原 v10 的工单列和业务表。旧业务数据由上面的公开入口生成，删表会一并移除附属触发器。
  const volume = new DatabaseSync(databasePath);
  try {
    volume.exec(`
      ALTER TABLE handoff_tickets DROP COLUMN return_bound;
      ALTER TABLE exchange_flows DROP COLUMN reason_note;
      ALTER TABLE exchange_summaries DROP COLUMN reason_note;
      ALTER TABLE exchange_applications DROP COLUMN reason_note;
      DROP TABLE return_applications;
      DROP TABLE return_authorizations;
      DROP TABLE return_flows;
      DROP TABLE production_feedback_review;
      DROP TABLE production_feedback;
      DELETE FROM schema_migrations WHERE version > 10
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
    writeCommerceParentFixture(databasePath);
    const { exchangeDone, handoff } = commerceParent;
    freezeV10Schema(databasePath);
    expect(readReturnMigrations(databasePath)).toEqual([]);

    // 升级和重启均先启动监听真实 MCP HTTP 的服务，再构造聊天应用。
    async function bootAndVerify() {
      const mcp = buildOrdersMcpApp({
        databasePath,
        internalToken: INTERNAL_TOKEN,
        delegationSecret: DELEGATION_SECRET,
        now: () => NOW
      });
      let app: FastifyInstance | undefined;
      try {
        const mcpAddress = await mcp.listen({ host: '127.0.0.1', port: 0 });
        const applied = readReturnMigrations(databasePath);
        expect(applied.map(({ version }) => version)).toEqual([11, 12, 13]);

        let realMcpCalls = 0;
        const tools = createOrderToolClient({
          endpoint: `${mcpAddress}/mcp`,
internalToken: INTERNAL_TOKEN,
delegationSecret: DELEGATION_SECRET,
          now: () => NOW,
          async fetchImpl(input, init) {
            if (typeof init?.body === 'string' && init.body.includes('orders_get_status')) realMcpCalls += 1;
            return fetch(input, init);
          }
        });
        app = buildApp({ config: { chatMode: 'preset', databasePath }, orderToolClient: tools, now: () => NOW });

        const lookup = await post(
          app, '/api/chat', { question: `查订单 ${exchangeDone.order.orderId}` }, exchangeDone.cookie
        );
        expect(lookup.json()).toMatchObject({
          status: 'order_query',
          outcome: 'found',
          order: exchangeDone.order,
          exchange: { applicationId: exchangeDone.applicationId }
        });
        expect(realMcpCalls).toBe(1);

        const address = await post(app, '/api/address/confirm',
          { confirmationId: commerceParent.address.confirmationId }, commerceParent.address.cookie);
        expect(address.json()).toMatchObject({ outcome: 'submitted', change: { changeId: commerceParent.address.changeId } });

        const headers = { host: HOST, cookie: handoff.cookie };
        const history = await app.inject({ url: '/api/handoff/history', headers });
        const closedTicket = { ticketId: handoff.ticketId, state: 'closed' };
        expect(history.json()).toMatchObject({ tickets: [closedTicket] });
        const messages = await app.inject({ url: handoff.messages, headers });
        const legacyMessage = { ticketId: handoff.ticketId, text: HANDOFF_TEXT };
        expect(messages.json()).toMatchObject({ messages: [legacyMessage] });
        return applied;
      } finally {
        await app?.close();
        await mcp.close();
      }
    }
    const firstMigrationLedger = await bootAndVerify();
    expect(await bootAndVerify()).toEqual(firstMigrationLedger);
  } finally {
    removeTempDir(dir);
  }
}, 20_000);

const COMMERCE_DEPENDENCIES = [
  'exchange_summaries', 'exchange_applications', 'exchange_flows',
  'return_flows', 'return_authorizations', 'return_applications'
] as const;

function migrationState(db: DatabaseSync) {
  return db.prepare('SELECT version, applied_at FROM schema_migrations ORDER BY version').all();
}

function legacyCounts(db: DatabaseSync) {
  return Object.fromEntries([...COMMERCE_DEPENDENCIES, 'demo_orders', 'demo_sessions', 'handoff_tickets', 'handoff_messages']
    .map((table) => [table, Number(db.prepare(`SELECT count(*) AS count FROM ${table}`).get()?.count)]));
}

it('升级保留已写原操作，撤销未落单的旧确认与仍在有效期的旧委托', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'shopcare-commerce-return-upgrade-'));
  const databasePath = join(dir, 'shopcare.sqlite');
  const { other, returnAuthorized, returnWritten } = commerceParent;
  let mcp: FastifyInstance | undefined;
  let app: FastifyInstance | undefined;
  try {
    writeCommerceParentFixture(databasePath);
    mcp = buildOrdersMcpApp({
      databasePath,
      internalToken: INTERNAL_TOKEN,
      delegationSecret: DELEGATION_SECRET,
      now: () => NOW
    });
    const endpoint = `${await mcp.listen({ host: '127.0.0.1', port: 0 })}/mcp`;
    const tools = createReturnToolClient({
      endpoint, internalToken: INTERNAL_TOKEN, delegationSecret: DELEGATION_SECRET, now: () => NOW
    });
    app = buildApp({ config: { chatMode: 'preset', databasePath }, returnToolClient: tools, now: () => NOW });
    function oldOperation(value: typeof returnWritten | typeof returnAuthorized) {
      return {
        visitorId: value.visitorId,
        orderId: value.order.orderId,
        operationId: value.operationId,
        fingerprint: value.fingerprint
      };
    }
    function confirm(confirmationId: string, cookie: string) {
      return post(app!, '/api/returns/confirm', { confirmationId }, cookie);
    }
    function receipt(applicationId: string, cookie: string) {
      return app!.inject({ url: `/api/returns/receipts/${applicationId}`, headers: { host: HOST, cookie } });
    }
    expect(await tools.submit(oldOperation(returnWritten))).toEqual({
      resultCode: 'submitted', applicationId: returnWritten.applicationId
    });
    const readback = (await confirm(returnWritten.confirmationId, returnWritten.cookie)).json();
    expect(readback).toMatchObject({
      status: 'submitted',
      applicationId: returnWritten.applicationId,
      orderId: returnWritten.order.orderId,
      item: { itemId: 'legacy', skuId: 'commuter-backpack', lineNumber: 1 }
    });
    const ownReceipt = await receipt(returnWritten.applicationId, returnWritten.cookie);
    expect(ownReceipt.json()).toEqual(readback);
    expect((await receipt(returnWritten.applicationId, other.cookie)).statusCode).toBe(404);
    expect((await confirm(returnWritten.confirmationId, other.cookie)).json())
      .toMatchObject({ reason: 'confirmation_unavailable' });

    expect((await confirm(returnAuthorized.confirmationId, returnAuthorized.cookie)).json())
      .toMatchObject({ status: 'rejected', reason: 'confirmation_unavailable' });
    expect(await tools.submit(oldOperation(returnAuthorized))).toEqual({ resultCode: 'confirmation_unavailable' });
    const checked = (await post(app, '/api/chat', { action: { type: 'return_resume' } }, returnAuthorized.cookie)).json();
    expect(checked).toMatchObject({
      outcome: 'step',
      step: 'declaration',
      orderId: returnAuthorized.order.orderId,
      item: { itemId: 'legacy' },
      message: expect.stringContaining('重新核对')
    });
    const updated = (await post(app, '/api/chat', {
      action: { type: 'return_declaration', interactionId: checked.interactionId, value: 'complete' }
    }, returnAuthorized.cookie)).json();
    expect(updated).toMatchObject({ outcome: 'summary', summary: { item: { itemId: 'legacy' } } });
    expect(updated.confirmationId).not.toBe(returnAuthorized.confirmationId);
    const fresh = (await confirm(updated.confirmationId, returnAuthorized.cookie)).json();
    expect(fresh).toMatchObject({ status: 'submitted', item: { itemId: 'legacy' } });
    expect((await confirm(updated.confirmationId, returnAuthorized.cookie)).json()).toEqual(fresh);

    const db = new DatabaseSync(databasePath, { readOnly: true });
    try {
      expect(db.prepare('SELECT fingerprint, revoked_at FROM return_authorizations WHERE operation_id = ?')
        .get(returnAuthorized.operationId)).toEqual({
        fingerprint: returnAuthorized.fingerprint,
        revoked_at: expect.any(Number)
      });
      expect(db.prepare('SELECT operation_id, item_id FROM return_applications WHERE order_id = ?')
        .all(returnWritten.order.orderId)).toEqual([{ operation_id: returnWritten.operationId, item_id: 'legacy' }]);
      const created = db.prepare('SELECT operation_id, item_id FROM return_applications WHERE order_id = ?')
        .all(returnAuthorized.order.orderId);
      expect(created).toHaveLength(1);
      expect(created[0]).toMatchObject({ operation_id: expect.not.stringMatching(returnAuthorized.operationId), item_id: 'legacy' });
    } finally {
      db.close();
    }
  } finally {
    await app?.close();
    await mcp?.close();
    removeTempDir(dir);
  }
}, 30_000);

it('v15 迁移仅绑定旧明细，保留原会话和回执，且第二次启动不再迁移', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'shopcare-commerce-v15-'));
  const databasePath = join(dir, 'shopcare.sqlite');
  const { pending, paused, returnAuthorized, returnWritten, dual, unknownProduct } = commerceParent;
  try {
    writeCommerceParentFixture(databasePath);
    const old = new DatabaseSync(databasePath, { readOnly: true });
    let previousLedger: ReturnType<typeof migrationState>;
    let previousCounts: ReturnType<typeof legacyCounts>;
    let previousSession: unknown;
    let previousOrder: unknown;
    try {
      previousLedger = migrationState(old);
      previousCounts = legacyCounts(old);
      previousSession = old.prepare('SELECT * FROM demo_sessions WHERE order_id = ?').get(pending.order.orderId);
      previousOrder = old.prepare('SELECT * FROM demo_orders WHERE order_id = ?').get(pending.order.orderId);
    } finally {
      old.close();
    }
    expect(previousLedger.at(-1)).toMatchObject({ version: 15 });
    expect(previousSession).toMatchObject({ expires_at: NOW + 86_400_000, pending_order_query: 1 });
    expect(previousOrder).toMatchObject({ signed_at: NOW });

    const mcp = buildOrdersMcpApp({
      databasePath,
      internalToken: INTERNAL_TOKEN,
      delegationSecret: DELEGATION_SECRET,
      now: () => NOW
    });
    const catalog = openProductCatalog();
    let app: FastifyInstance | undefined;
    let currentLedger: ReturnType<typeof migrationState>;
    try {
      const endpoint = `${await mcp.listen({ host: '127.0.0.1', port: 0 })}/mcp`;
      const renamedCatalog = {
        ...catalog,
        products: catalog.products.map((product) => (
          product.skuId === 'commuter-backpack' ? { ...product, name: '通勤双肩包（目录新版）' } : product
        )),
        product(skuId: string) {
          return this.products.find((product) => product.skuId === skuId);
        }
      };
      expect(renamedCatalog.product('commuter-backpack')?.name).toBe('通勤双肩包（目录新版）');
      app = buildApp({
        config: {
          chatMode: 'preset',
          databasePath,
          orderMcpUrl: endpoint,
          mcpInternalToken: INTERNAL_TOKEN,
          delegationSecret: DELEGATION_SECRET
        },
        productCatalog: renamedCatalog,
        now: () => NOW
      });
      const db = new DatabaseSync(databasePath);
      try {
        currentLedger = migrationState(db);
        expect(currentLedger.slice(0, -2)).toEqual(previousLedger);
        expect(currentLedger.slice(-2)).toMatchObject([{ version: 16 }, { version: 17 }]);
        expect(legacyCounts(db)).toEqual(previousCounts);
        expect(db.prepare('SELECT * FROM demo_sessions WHERE order_id = ?').get(pending.order.orderId)).toEqual(previousSession);
        expect(db.prepare('SELECT * FROM demo_orders WHERE order_id = ?').get(pending.order.orderId)).toEqual(previousOrder);
        expect(db.prepare('SELECT count(*) AS n FROM demo_order_items').get()?.n).toBe(previousCounts.demo_orders);
        for (const table of COMMERCE_DEPENDENCIES) {
          expect(db.prepare(`SELECT DISTINCT item_id FROM ${table}`).all()).toEqual([{ item_id: 'legacy' }]);
        }
        expect(db.prepare('SELECT fingerprint, expires_at, revoked_at FROM return_authorizations WHERE operation_id = ?')
          .get(returnAuthorized.operationId as string)).toEqual({
          fingerprint: returnAuthorized.fingerprint,
          expires_at: returnAuthorized.expiresAt,
          revoked_at: expect.any(Number)
        });
        expect(db.prepare('SELECT fingerprint, revoked_at FROM return_authorizations WHERE operation_id = ?')
          .get(returnWritten.operationId as string)).toEqual({
          fingerprint: returnWritten.fingerprint,
          revoked_at: null
        });
        expect(db.prepare(`
          SELECT flow.paused_handoff_id, flow.confirmation_id, flow.condition, flow.needs_review, ticket.state
          FROM return_flows flow JOIN handoff_tickets ticket ON ticket.ticket_id = flow.paused_handoff_id
          WHERE ticket.ticket_id = ?
        `).get(paused.ticketId)).toEqual({
          paused_handoff_id: paused.ticketId,
          confirmation_id: paused.confirmationId,
          condition: 'complete',
          needs_review: 1,
          state: 'in_progress'
        });
        expect(() => db.prepare('UPDATE return_flows SET updated_at = updated_at + 1 WHERE paused_handoff_id = ?')
          .run(paused.ticketId)).toThrow('handoff_active');
        expect(() => db.prepare('DELETE FROM return_flows WHERE paused_handoff_id = ?')
          .run(paused.ticketId)).toThrow('handoff_active');
        expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      } finally {
        db.close();
      }

      const oldLookup = await post(app, '/api/chat', { question: pending.order.orderId }, pending.cookie);
      expect(oldLookup.json()).toMatchObject({
        outcome: 'found',
        order: {
          ...pending.order,
          signedAt: NOW,
          items: [{ itemId: 'legacy', productName: pending.order.productName, skuId: 'commuter-backpack', lineNumber: 1 }]
        }
      });
      const dualLookup = await post(app, '/api/chat', { question: `查订单 ${dual.order.orderId}` }, dual.cookie);
      expect(chatResponseSchema.parse(dualLookup.json())).toMatchObject({
        outcome: 'found', exchange: { applicationId: dual.exchangeApplicationId }
      });
      const dualReturn = await app.inject({ url: `/api/returns/receipts/${dual.applicationId}`, headers: { host: HOST, cookie: dual.cookie } });
      expect(dualReturn.json()).toMatchObject({ status: 'submitted', applicationId: dual.applicationId });
      const oldProduct = await post(app, '/api/chat', {
        question: `查订单 ${unknownProduct.order.orderId}`
      }, unknownProduct.cookie);
      expect(oldProduct.json()).toMatchObject({
        outcome: 'found',
        order: { items: [{ itemId: 'legacy', skuId: null, productName: '已下架的旧款合成商品' }] }
      });
      const reclaims = await Promise.all([
        post(app, '/api/demo/session', {}, pending.cookie),
        post(app, '/api/demo/session', {}, pending.cookie)
      ]);
      for (const reclaim of reclaims) {
        expect(reclaim.statusCode).toBe(200);
        expect(reclaim.headers['set-cookie']).toBeUndefined();
        expect(reclaim.json()).toEqual({ status: 'claimed', order: pending.order });
      }
    } finally {
      await app?.close();
      catalog.close();
      await mcp.close();
    }
    const restarted = openDatabase(databasePath);
    try {
      expect(migrationState(restarted)).toEqual(currentLedger);
      expect(restarted.prepare(`
        SELECT o.order_id, i.item_id, i.sku_id FROM demo_orders o JOIN demo_order_items i USING (order_id)
        WHERE o.visitor_id = (SELECT visitor_id FROM demo_orders WHERE order_id = ?)
        ORDER BY COALESCE(o.signed_at, o.created_at) DESC, o.order_id = ? DESC, i.line_number
      `).all(pending.order.orderId, pending.order.orderId)).toMatchObject([
        { order_id: pending.order.orderId, item_id: 'legacy', sku_id: 'commuter-backpack' },
        { sku_id: 'l1' }, { sku_id: 'l1-pro' }, { sku_id: 'l1' }
      ]);
      expect(restarted.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally {
      restarted.close();
    }
  } finally {
    removeTempDir(dir);
  }
}, 20_000);

it.each([
  {
    reason: '悬空原操作',
    error: 'foreign_keys',
    alter(db: DatabaseSync) {
      db.exec('PRAGMA foreign_keys = OFF');
      db.prepare('UPDATE return_applications SET operation_id = ? WHERE application_id = ?')
        .run('missing-operation', commerceParent.returnWritten.applicationId as string);
    }
  },
  {
    reason: '订单归属冲突',
    error: 'return_authorizations',
    alter(db: DatabaseSync) {
      db.prepare('UPDATE return_authorizations SET order_id = ? WHERE operation_id = ?')
        .run(commerceParent.other.order.orderId, commerceParent.returnAuthorized.operationId);
    }
  },
  {
    reason: '重建事务中断',
    error: 'commerce_v15_return_applications',
    alter(db: DatabaseSync) {
      db.exec('CREATE TABLE commerce_v15_return_applications (fixture_collision TEXT)');
    }
  }
])('v15 $reason 时撤回版本、表结构和既有行', ({ error, alter }) => {
  const dir = mkdtempSync(join(tmpdir(), 'shopcare-commerce-invalid-v15-'));
  const path = join(dir, 'shopcare.sqlite');
  try {
    writeCommerceParentFixture(path);
    function snapshot(db: DatabaseSync) {
      return {
        ledger: migrationState(db),
        objects: db.prepare('SELECT name, sql FROM sqlite_schema ORDER BY name').all(),
        rows: [...COMMERCE_DEPENDENCIES, 'demo_orders', 'demo_sessions', 'handoff_tickets']
          .map((table) => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all())
      };
    }
    const old = new DatabaseSync(path);
    let before: ReturnType<typeof snapshot>;
    try {
      alter(old);
      before = snapshot(old);
    } finally {
      old.close();
    }
    expect(() => openDatabase(path)).toThrow(error);
    const after = new DatabaseSync(path, { readOnly: true });
    try {
      expect(snapshot(after)).toEqual(before);
      expect(migrationState(after).at(-1)).toMatchObject({ version: 15 });
    } finally {
      after.close();
    }
  } finally {
    removeTempDir(dir);
  }
});
