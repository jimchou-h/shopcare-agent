import { mkdtempSync } from 'node:fs';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/server/app';
import { removeTempDir } from './support/temp';

const headers = { host: 'shopcare.test', origin: 'http://shopcare.test' };

it('另一连接持锁期间换货明细确认到期，锁释放后首次写入被拒绝', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'shopcare-exchange-lock-'));
  const databasePath = join(directory, 'orders.sqlite');
  const initial = Date.UTC(2026, 10, 25, 6);
  const signal = new Int32Array(new SharedArrayBuffer(3 * Int32Array.BYTES_PER_ELEMENT));
  let deadline: number | undefined;
  let beforeDeadline = initial;
  const app = buildApp({
    config: { chatMode: 'preset', databasePath },
    now: () => (deadline !== undefined && Atomics.load(signal, 2) === 1 ? deadline : beforeDeadline)
  });
  const db = new DatabaseSync(databasePath);
  let worker: Worker | undefined;
  try {
    const claimed = await app.inject({ method: 'POST', url: '/api/demo/session', headers });
    const raw = claimed.headers['set-cookie'];
    const cookie = (Array.isArray(raw) ? raw[0] : raw)?.split(';')[0];
    if (!cookie) throw new Error('缺少当前演示会话');
    const defaultOrder = claimed.json().order.orderId;
    const target = db.prepare(`
      SELECT o.order_id, i.item_id FROM demo_orders o JOIN demo_order_items i USING (order_id)
      WHERE i.sku_id = 'l1-pro' AND o.visitor_id = (SELECT visitor_id FROM demo_orders WHERE order_id = ?)
    `).get(defaultOrder);
    if (!target) throw new Error('合成订单缺少 L1 Pro 明细');
    const post = (url: string, payload: object) => app.inject({ method: 'POST', url, headers: { ...headers, cookie }, payload });
    const payload = {
      orderId: String(target.order_id),
      itemId: String(target.item_id),
      reason: 'quality',
      declaration: {
        itemIntact: true, accessoriesComplete: true, originalPackaging: true, giftComplete: true
      }
    };
    const preview = (await post('/api/exchange/preview', payload)).json();
    expect(preview).toMatchObject({ outcome: 'eligible', summary: { item: { itemId: target.item_id } } });
    deadline = preview.expiresAt as number;
    beforeDeadline = deadline - 1;
    worker = new Worker(`
      const { parentPort, workerData } = require('node:worker_threads');
      const { DatabaseSync } = require('node:sqlite');
      const signal = new Int32Array(workerData.buffer);
      const db = new DatabaseSync(workerData.databasePath);
      db.exec('BEGIN IMMEDIATE');
      try {
        Atomics.store(signal, 0, 1);
        parentPort.postMessage('locked');
        if (Atomics.wait(signal, 1, 0, 1500) === 'timed-out') throw new Error('确认入口未尝试取得写锁');
        // 主线程随即进入真实 SQLite BEGIN，独立线程继续持锁并推进业务时钟。
        Atomics.wait(signal, 2, 0, 100);
        Atomics.store(signal, 2, 1);
        db.exec('COMMIT');
      } finally {
        db.close();
      }
    `, { eval: true, workerData: { databasePath, buffer: signal.buffer } });
    expect(await once(worker, 'message')).toEqual(['locked']);
    const finished = once(worker, 'exit');
    const { exec } = DatabaseSync.prototype;
    let waitingTime = 0;
    const spy = vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (this: DatabaseSync, sql) {
      if (sql !== 'BEGIN IMMEDIATE') return exec.call(this, sql);
      expect(Atomics.load(signal, 0)).toBe(1);
      expect(Atomics.load(signal, 2)).toBe(0);
      const entered = performance.now();
      Atomics.store(signal, 1, 1);
      Atomics.notify(signal, 1);
      exec.call(this, sql);
      waitingTime = performance.now() - entered;
    });
    const result = await post('/api/exchange/confirm', { confirmationId: preview.confirmationId })
      .finally(() => spy.mockRestore());
    expect(await finished).toEqual([0]);
    expect(waitingTime).toBeGreaterThan(50);
    expect(result.json()).toMatchObject({ outcome: 'expired' });
    expect(db.prepare('SELECT * FROM exchange_applications').all()).toEqual([]);
    expect(db.prepare('SELECT consumed_at FROM exchange_summaries WHERE confirmation_id = ?').get(preview.confirmationId))
      .toEqual({ consumed_at: null });

    const fresh = (await post('/api/exchange/preview', payload)).json();
    expect((await post('/api/exchange/confirm', { confirmationId: fresh.confirmationId })).json())
      .toMatchObject({ outcome: 'submitted', application: { item: { itemId: target.item_id } } });
    expect(db.prepare('SELECT order_id, item_id FROM exchange_applications').all()).toEqual([
      { order_id: target.order_id, item_id: target.item_id }
    ]);
  } finally {
    await worker?.terminate();
    db.close();
    await app.close();
    removeTempDir(directory);
  }
});

describe.each(['exchange', 'address'] as const)('%s 首次确认时间边界', (kind) => {
  const sessionDenied = kind === 'exchange' ? 'session_required' : 'invalid_confirmation';
  const cases = [
    { name: '到期前用锁后时间写入，过期重试仍返回原回执', target: 'summary', before: -2, after: -1, expected: 'submitted' },
    { name: '入站恰好到期', target: 'summary', before: 0, after: 0, expected: 'expired' },
    { name: '取得写锁恰好到期', target: 'summary', before: -1, after: 0, expected: 'expired' },
    { name: '取得写锁跨过摘要截止', target: 'summary', before: -1, after: 1, expected: 'expired' },
    { name: '等待写锁期间会话到期', target: 'session', before: -1, after: 0, expected: sessionDenied },
    { name: '回读原回执仍须核验锁后会话', target: 'replay', before: -1, after: 1, expected: sessionDenied }
  ];
  if (kind === 'exchange') {
    cases.push({ name: '跨上海时区第八天', target: 'order', before: -1, after: 0, expected: 'ineligible' });
  }
  it.each(cases)('$name', async ({ target, before, after, expected }) => {
    // 上海 11 月 26 日零点为 19 日签收订单的第八天，摘要和会话此时仍有效。
    const midnight = Date.UTC(2026, 10, 25, 16);
    let now = midnight - 60_000;
    const dir = mkdtempSync(join(tmpdir(), 'shopcare-clock-'));
    const databasePath = join(dir, 'clock.sqlite');
    const app = buildApp({
      config: { chatMode: 'preset', databasePath, demoAccess: 'restricted' },
      now: () => now
    });
    const db = new DatabaseSync(databasePath);
    try {
      const claim = await app.inject({ method: 'POST', url: '/api/demo/session', headers });
      const raw = claim.headers['set-cookie'];
      const cookie = (Array.isArray(raw) ? raw[0] : raw)?.split(';')[0];
      if (!cookie) throw new Error('未获得演示会话');
      async function post(url: string, payload: object) {
        const response = await app.inject({ method: 'POST', url, headers: { ...headers, cookie }, payload });
        expect(response.statusCode).toBe(200);
        return response.json();
      }

      let confirmationId: string;
      if (kind === 'exchange') {
        if (target === 'order') {
          db.prepare('UPDATE demo_orders SET signed_at = ? WHERE order_id = ?')
            .run(Date.UTC(2026, 10, 19, 2), claim.json().order.orderId);
        }
        const preview = await post('/api/exchange/preview', {
          orderId: claim.json().order.orderId,
          reason: 'quality',
          declaration: {
            itemIntact: true,
            accessoriesComplete: true,
            originalPackaging: true,
            giftComplete: true
          }
        });
        confirmationId = preview.confirmationId;
      } else {
        const start = await post('/api/chat', { question: '我要改地址' });
        const preview = await post('/api/chat', {
          action: {
            type: 'address_select_demo',
            interactionId: start.interactionId,
            optionId: start.options[0].id
          }
        });
        confirmationId = preview.confirmationId;
      }
      const summary = db
        .prepare(`SELECT expires_at FROM ${kind}_summaries WHERE confirmation_id = ?`)
        .get(confirmationId);
      const confirm = () => post(`/api/${kind}/confirm`, { confirmationId });
      const createdAt = now;
      if (target === 'replay') expect(await confirm()).toMatchObject({ outcome: 'submitted' });
      const readAddress = () => db.prepare('SELECT address FROM shipping_orders').get()?.address;
      const original = kind === 'address' ? readAddress() : undefined;
      if (kind === 'address') expect(original).toBeDefined();
      const deadline = target === 'summary' ? Number(summary?.expires_at) : midnight;
      if (target === 'session' || target === 'replay') {
        db.prepare('UPDATE demo_sessions SET expires_at = ?').run(deadline);
      }
      expect(deadline).toBeGreaterThan(now);
      now = deadline + before;

      // 执行真实 SQLite 事务，在取得写锁返回给仓储前推进注入时钟，不依赖线程调度或真实睡眠。
      const { exec } = DatabaseSync.prototype;
      let locks = 0;
      const spy = vi
        .spyOn(DatabaseSync.prototype, 'exec')
        .mockImplementation(function (this: DatabaseSync, sql: string) {
          exec.call(this, sql);
          if (sql === 'BEGIN IMMEDIATE') {
            locks++;
            now = deadline + after;
          }
        });

      const result = await confirm().finally(() => spy.mockRestore());
      expect(locks).toBe(1);
      expect(now).toBe(deadline + after);
      const table = kind === 'exchange' ? 'exchange_applications' : 'address_changes';
      const readWrites = () => db.prepare(`SELECT created_at FROM ${table}`).all();
      const written = expected === 'submitted' || target === 'replay';
      const timestamp = target === 'replay' ? createdAt : deadline + after;
      expect.soft(result.outcome).toBe(expected);
      expect.soft(readWrites()).toEqual(written ? [{ created_at: timestamp }] : []);
      const stored = db.prepare(`SELECT consumed_at FROM ${kind}_summaries WHERE confirmation_id = ?`).get(confirmationId);
      expect.soft(stored?.consumed_at).toBe(written ? timestamp : null);
      if (target === 'order') expect.soft(result.reason).toBe('overdue');
      if (kind === 'address' && expected !== 'submitted') expect.soft(readAddress()).toBe(original);
      if (target === 'replay') {
        expect(result).not.toHaveProperty('application');
        expect(result).not.toHaveProperty('change');
      }
      now = deadline + 100;
      if (expected === 'submitted') {
        expect(await Promise.all([confirm(), confirm()])).toEqual([result, result]);
      } else {
        expect(await confirm()).toEqual(result);
      }
      expect(readWrites()).toHaveLength(written ? 1 : 0);
    } finally {
      db.close();
      await app.close();
      removeTempDir(dir);
    }
  });
});
