import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { removeTempDir } from './support/temp';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/server/app';
import { DEFAULT_SESSION_TTL_MS } from '../src/server/demo-session/repository';
import type { ChatResponse } from '../src/shared/chat';
import type { DemoSessionResponse } from '../src/shared/orders';

const HOST = 'shopcare.test';
const ORIGIN = `http://${HOST}`;
const START = 1_700_000_000_000;

interface TempDatabase {
  directory: string;
  databasePath: string;
  cleanup: () => void;
}

function createTempDatabase(): TempDatabase {
  const directory = mkdtempSync(join(tmpdir(), 'shopcare-db-'));
  return {
    directory,
    databasePath: join(directory, 'shopcare.sqlite'),
    cleanup() {
      removeTempDir(directory);
    }
  };
}

function readCookie(headers: Record<string, unknown>): string {
  const raw = headers['set-cookie'];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== 'string') {
    throw new Error('领取响应缺少演示会话 Cookie');
  }
  return value.split(';')[0] ?? '';
}

async function claim(app: ReturnType<typeof buildApp>, cookie?: string) {
  const response = await app.inject({
    method: 'POST',
    url: '/api/demo/session',
    headers: { host: HOST, origin: ORIGIN, ...(cookie ? { cookie } : {}) }
  });
  return response;
}

async function ask(
  app: ReturnType<typeof buildApp>,
  question: string,
  cookie?: string
) {
  return app.inject({
    method: 'POST',
    url: '/api/chat',
    headers: { host: HOST, ...(cookie ? { cookie } : {}) },
    payload: { question }
  });
}

function groupRows(db: DatabaseSync, defaultOrderId: string) {
  return db.prepare(`
    SELECT o.order_id, o.signed_at, i.item_id, i.sku_id, i.line_number
    FROM demo_orders o JOIN demo_order_items i USING (order_id)
    WHERE o.visitor_id = (SELECT visitor_id FROM demo_orders WHERE order_id = ?)
    ORDER BY o.signed_at DESC, o.order_id = ? DESC, i.line_number
  `).all(defaultOrderId, defaultOrderId);
}

function tableCounts(db: DatabaseSync) {
  return Object.fromEntries(['demo_orders', 'demo_order_items', 'demo_sessions', 'demo_order_collections']
    .map((table) => [table, db.prepare(`SELECT count(*) AS count FROM ${table}`).get()?.count]));
}

describe('演示状态在数据库重建后恢复', () => {
  it('并发领取和重启持有同一组购买，过期时按访客全量清理', async () => {
    const temp = createTempDatabase();
    let now = START;
    const makeApp = () => buildApp({
      config: { chatMode: 'preset', databasePath: temp.databasePath }, now: () => now
    });
    let app = makeApp();
    try {
      const first = await claim(app);
      const cookie = readCookie(first.headers);
      const expected = first.json<DemoSessionResponse>();
      const { orderId } = expected.order;
      const initial = new DatabaseSync(temp.databasePath);
      let rows: ReturnType<typeof groupRows>;
      let visitorId: string;
      let historyOrderId: string;
      try {
        rows = groupRows(initial, orderId);
        expect(rows.map((row) => row.sku_id)).toEqual(['commuter-backpack', 'l1', 'l1-pro', 'l1']);
        const historyDate = START - 14 * 24 * 60 * 60 * 1000;
        expect(rows.map((row) => row.signed_at)).toEqual([START, START, START, historyDate]);
        expect(new Set(rows.map((row) => row.item_id)).size).toBe(4);
        expect(tableCounts(initial)).toEqual({
          demo_orders: 3, demo_order_items: 4, demo_sessions: 1, demo_order_collections: 1
        });
        visitorId = String(initial.prepare('SELECT visitor_id FROM demo_orders WHERE order_id = ?').get(orderId)?.visitor_id);
        historyOrderId = String(rows.at(-1)?.order_id);
        // 从非默认订单挂起的售后记录也随整组回收；人工单与改址沿旧生命周期。
        initial.prepare(`
          INSERT INTO exchange_flows (visitor_id, order_id, item_id, step, updated_at)
          VALUES (?, ?, ?, 'reason', ?)
        `).run(visitorId, historyOrderId, String(rows.at(-1)?.item_id), now);
        initial.prepare(`
          INSERT INTO shipping_orders (order_id, visitor_id, product_name, status, address, created_at)
          VALUES ('fixture-shipping-order', ?, '演示改址订单', '待发货', '{}', ?)
        `).run(visitorId, now);
      } finally {
        initial.close();
      }
      const parallel = await Promise.all([
        claim(app, cookie), claim(app, cookie), claim(app, cookie)
      ]);
      for (const result of parallel) {
        expect(result.statusCode).toBe(200);
        expect(result.headers['set-cookie']).toBeUndefined();
        expect(result.json()).toEqual(expected);
      }
      now += 60_000;
      const visitorB = await claim(app);
      const visitorBCookie = readCookie(visitorB.headers);
      const visitorBOrder = visitorB.json<DemoSessionResponse>().order.orderId;

      await app.close();
      app = makeApp();
      expect((await claim(app, cookie)).json()).toEqual(expected);
      const volume = new DatabaseSync(temp.databasePath);
      try {
        expect(groupRows(volume, orderId)).toEqual(rows);
        expect(tableCounts(volume)).toEqual({
          demo_orders: 6, demo_order_items: 8, demo_sessions: 2, demo_order_collections: 2
        });
        const orderIds = [...new Set(rows.map((row) => String(row.order_id)))];
        const orders = await Promise.all(orderIds.map((id) => ask(app, `查订单 ${id}`, cookie)));
        expect(orders.map((order) => order.json())).toMatchObject(orderIds.map((id) => ({
          outcome: 'found', order: { orderId: id }
        })));

        volume.prepare(`
          INSERT INTO handoff_tickets (ticket_id, visitor_id, order_id, state, created_at)
          VALUES ('HT-expiry-fixture', ?, ?, 'waiting', ?)
        `).run(visitorId, orderId, now);
        now = START + DEFAULT_SESSION_TTL_MS + 1;
        expect((await ask(app, `查订单 ${historyOrderId}`, cookie)).json()).toMatchObject({ outcome: 'session_required' });
        const renewed = await claim(app, cookie);
        expect(renewed.statusCode).toBe(200);
        expect(readCookie(renewed.headers)).not.toBe(cookie);
        expect(groupRows(volume, orderId)).toEqual([]);
        for (const table of ['demo_orders', 'demo_sessions', 'demo_order_collections', 'shipping_orders', 'exchange_flows', 'handoff_tickets']) {
          expect(volume.prepare(`SELECT 1 FROM ${table} WHERE visitor_id = ?`).get(visitorId)).toBeUndefined();
        }
        expect(volume.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
        expect(tableCounts(volume)).toEqual({
          demo_orders: 6, demo_order_items: 8, demo_sessions: 2, demo_order_collections: 2
        });
        expect((await ask(app, `查订单 ${visitorBOrder}`, visitorBCookie)).json())
          .toMatchObject({ outcome: 'found', order: { orderId: visitorBOrder } });
      } finally {
        volume.close();
      }
    } finally {
      await app.close();
      temp.cleanup();
    }
  });

  it.each([
    {
      fault: '模拟建单号冲突',
      failedTable: 'demo_order_items',
      when: "NEW.sku_id = 'l1-pro'",
      error: 'UNIQUE constraint failed: demo_orders.order_id'
    },
    { fault: '写会话前模拟中断', failedTable: 'demo_sessions', when: '1', error: 'synthetic write interruption' }
  ])('$fault 后领取无半组，复原后只产生一组', async ({ failedTable, when, error }) => {
    const temp = createTempDatabase();
    const app = buildApp({ config: { chatMode: 'preset', databasePath: temp.databasePath }, now: () => START });
    const volume = new DatabaseSync(temp.databasePath);
    try {
      volume.exec(`
        CREATE TRIGGER fail_claim BEFORE INSERT ON ${failedTable} WHEN ${when}
        BEGIN SELECT RAISE(ABORT, '${error}'); END;
      `);
      const failed = await claim(app);
      expect(failed.statusCode).toBe(503);
      expect(failed.headers['set-cookie']).toBeUndefined();
      expect(failed.json()).toMatchObject({ status: 'unavailable' });
      expect(tableCounts(volume)).toEqual({
        demo_orders: 0, demo_order_items: 0, demo_sessions: 0, demo_order_collections: 0
      });
      volume.exec('DROP TRIGGER fail_claim');
      const recovered = await claim(app);
      expect(recovered.statusCode).toBe(200);
      const repeated = await claim(app, readCookie(recovered.headers));
      expect(repeated.json()).toEqual(recovered.json());
      expect(tableCounts(volume)).toEqual({
        demo_orders: 3, demo_order_items: 4, demo_sessions: 1, demo_order_collections: 1
      });
    } finally {
      volume.close();
      await app.close();
      temp.cleanup();
    }
  });

  it('保留数据库时原浏览器可继续补单号，新浏览器不能读取原会话', async () => {
    const temp = createTempDatabase();
    const now = START;

    try {
      const first = buildApp({
        config: { chatMode: 'preset', databasePath: temp.databasePath },
        now: () => now
      });
      const claimed = await claim(first);
      expect(claimed.statusCode).toBe(200);
      const cookie = readCookie(claimed.headers);
      const { orderId } = claimed.json<DemoSessionResponse>().order;

      const pending = await ask(first, '查订单', cookie);
      expect(pending.json<ChatResponse>()).toMatchObject({
        status: 'order_query',
        outcome: 'number_required'
      });
      await first.close();

      // 使用同一数据文件重建应用，等价于容器保留数据卷重建。
      const rebuilt = buildApp({
        config: { chatMode: 'preset', databasePath: temp.databasePath },
        now: () => now
      });
      try {
        expect((await rebuilt.inject({ method: 'GET', url: '/healthz' })).statusCode).toBe(200);

        const stranger = await ask(rebuilt, `查订单 ${orderId}`);
        expect(stranger.json<ChatResponse>()).toMatchObject({
          status: 'order_query',
          outcome: 'session_required'
        });

        const resumed = await ask(rebuilt, orderId, cookie);
        expect(resumed.json<ChatResponse>()).toMatchObject({
          status: 'order_query',
          outcome: 'found',
          order: { orderId, productName: '轻量通勤双肩包', status: '已签收' }
        });
      } finally {
        await rebuilt.close();
      }
    } finally {
      temp.cleanup();
    }
  });

  it('过期会话拒绝查单，重新领取后可以查询新订单', async () => {
    const temp = createTempDatabase();
    let now = START;

    try {
      const app = buildApp({
        config: { chatMode: 'preset', databasePath: temp.databasePath },
        now: () => now
      });
      try {
        const first = await claim(app);
        const cookie = readCookie(first.headers);
        const oldOrderId = first.json<DemoSessionResponse>().order.orderId;

        now += DEFAULT_SESSION_TTL_MS + 1;

        const expired = await ask(app, `查订单 ${oldOrderId}`, cookie);
        expect(expired.json<ChatResponse>()).toEqual({
          status: 'order_query',
          outcome: 'session_required',
          message: '请先领取示例订单，再查询订单状态。'
        });

        const reclaimed = await claim(app, cookie);
        expect(reclaimed.statusCode).toBe(200);
        expect(reclaimed.headers['set-cookie']).toBeDefined();
        const newOrderId = reclaimed.json<DemoSessionResponse>().order.orderId;
        expect(newOrderId).not.toBe(oldOrderId);

        const newCookie = readCookie(reclaimed.headers);
        expect(newCookie).not.toBe(cookie);

        // 旧凭证必须持续失效：即使新订单已建立，旧 Cookie 也不能查询它。
        const staleAttempt = await ask(app, `查订单 ${newOrderId}`, cookie);
        expect(staleAttempt.json<ChatResponse>()).toEqual({
          status: 'order_query',
          outcome: 'session_required',
          message: '请先领取示例订单，再查询订单状态。'
        });

        const fresh = await ask(app, `查订单 ${newOrderId}`, newCookie);
        expect(fresh.json<ChatResponse>()).toMatchObject({
          status: 'order_query',
          outcome: 'found',
          order: { orderId: newOrderId }
        });
      } finally {
        await app.close();
      }
    } finally {
      temp.cleanup();
    }
  });
});
