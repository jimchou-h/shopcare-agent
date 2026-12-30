import { DatabaseSync, StatementSync } from 'node:sqlite';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { buildApp } from '../src/server/app';
import type { IntentClassifier } from '../src/server/chat/handoff';
import type { PurchaseRecord } from '../src/shared/orders';
import { removeTempDir } from './support/temp';

const HOST = 'shopcare.test';
const NOW = Date.UTC(2026, 11, 28, 10);
const ORIGIN = { host: HOST, origin: `http://${HOST}` };

function deferred<T>() {
  let finish: ((value: T) => void) | undefined;
  const promise = new Promise<T>((resolve) => { finish = resolve; });
  return { promise, resolve: (value: T) => finish?.(value) };
}

function cookieOf(value?: string | string[]): string {
  return (Array.isArray(value) ? value[0] : value)?.split(';')[0] ?? '';
}

function fixture(classifier?: IntentClassifier) {
  const folder = mkdtempSync(join(tmpdir(), 'shopcare-switch-race-'));
  const databasePath = join(folder, 'shopcare.sqlite');
  const time = { now: NOW };
  const app = buildApp({
    config: { chatMode: classifier ? 'deepseek' : 'preset', deepseekApiKey: 'sk-test-fixture', databasePath },
    handoffClassifier: classifier,
    generate: { generate: vi.fn() },
    rateLimit: { limit: 100 },
    now: () => time.now
  });
  type Headers = Record<string, string>;
  const post = (url: string, payload = {}, headers: Headers = {}) =>
    app.inject({ method: 'POST', url, headers: { ...ORIGIN, ...headers }, payload });
  const makeAction = (type: string, data: object = {}) => ({ action: { type, ...data } });
  async function claim() {
    const response = await post('/api/demo/session');
    expect(response.statusCode).toBe(200);
    return { cookie: cookieOf(response.headers['set-cookie']), orderId: response.json().order.orderId as string };
  }
  async function page(cookie: string) {
    const response = await post('/api/chat/context', {}, { cookie });
    expect(response.statusCode).toBe(201);
    const contextCookie = cookieOf(response.headers['set-cookie']);
    const headers = { cookie: [cookie, contextCookie].filter(Boolean).join('; '),
      'x-shopcare-context': response.json().contextId as string };
    return {
      headers,
      ask(question: string) {
        return post('/api/chat', { question }, headers).then((reply) => reply.json());
      },
      act(type: string, data: object = {}) {
        return post('/api/chat', makeAction(type, data), headers).then((reply) => reply.json());
      },
      async stream(payload: object) {
        const reply = await post('/api/chat/stream', payload, { ...headers, accept: 'text/event-stream' });
        expect(reply.headers['cache-control']).toContain('no-store');
        const events = reply.body.split(/\r?\n/).filter((line) => line.startsWith('data: '))
          .map((line) => JSON.parse(line.slice(6)));
        const terminal = events.find((event) => event.type === 'final' || event.type === 'error');
        return terminal?.response ?? terminal?.error;
      }
    };
  }
  function read<T>(operation: (db: DatabaseSync) => T): T {
    const db = new DatabaseSync(databasePath);
    try {
      return operation(db);
    } finally {
      db.close();
    }
  }
  return {
    post,
    claim,
    page,
    makeAction,
    read,
    time,
    databasePath,
    async close() { await app.close(); removeTempDir(folder); }
  };
}

it.each(['exchange', 'return'] as const)('新页无咨询焦点时从 %s 恢复卡选择精确的同类商品，跨页和旧表单不可写', async (operation) => {
  const f = fixture();
  try {
    const owner = await f.claim();
    const originalPage = await f.page(owner.cookie);
    const step = operation === 'exchange' ? await originalPage.ask('我想换货') : await originalPage.act('return_start');
    const order = operation === 'return' ? step.orders.find((item: PurchaseRecord) => item.orderId === owner.orderId) : undefined;
    const source = operation === 'exchange' ? step : await originalPage.act('return_order', {
      orderId: owner.orderId, interactionId: step.interactionId, itemId: order.items[0].itemId
    });
    expect(source).toMatchObject({ step: 'reason', orderId: owner.orderId });
    const secondPage = await f.page(originalPage.headers.cookie);
    const restored = operation === 'exchange' ? await secondPage.ask('继续换货') : await secondPage.act('return_resume');
    const records = await secondPage.act('after_sales_switch_items', { sourceActionId: restored.interactionId });
    expect(records).toMatchObject({ status: 'purchase_query', outcome: 'matches', switchOperation: operation });
    const l1 = records.records.filter((entry: PurchaseRecord) => entry.item.skuId === 'l1');
    expect(l1).toHaveLength(2);
    const target = l1[0] as PurchaseRecord;
    const expired = l1[1] as PurchaseRecord;
    const choose = (entry: PurchaseRecord) => ({
      orderId: entry.orderId, itemId: entry.item.itemId, operation, interactionId: records.interactionId
    });
    const otherPage = await originalPage.act('purchase_select', choose(target));
    expect(otherPage).toMatchObject({ status: 'invalid_request' });
    expect(await secondPage.act('purchase_select', choose(expired))).toMatchObject({ outcome: 'ineligible' });
    const draft = f.read((db) => db.prepare(`SELECT * FROM ${operation}_flows`).get());
    expect(draft).toMatchObject({ order_id: owner.orderId, step: 'reason' });
    const proposal = await secondPage.act('purchase_select', choose(target));
    expect(proposal).toMatchObject({ outcome: 'proposal', targetFlow: { orderId: target.orderId, item: target.item } });
    expect(f.read((db) => db.prepare(`SELECT * FROM ${operation}_flows`).get())).toEqual(draft);
    const switched = await secondPage.act('after_sales_switch_confirm', { proposalId: proposal.proposalId });
    expect(switched).toMatchObject({ outcome: 'switched', firstWrite: true, progress: { orderId: target.orderId, item: target.item, step: 'reason' } });
    const beforeLate = f.read((db) => db.prepare(`SELECT * FROM ${operation}_flows`).get());
    expect(beforeLate).toMatchObject({ item_id: target.item.itemId, reason: null });
    await originalPage.act(`${operation}_reason`, {
      interactionId: restored.interactionId, value: operation === 'exchange' ? 'other' : 'no_reason'
    });
    if (operation === 'return') await originalPage.act('return_cancel', { interactionId: restored.interactionId });
    expect(f.read((db) => db.prepare(`SELECT * FROM ${operation}_flows`).get())).toEqual(beforeLate);
  } finally {
    await f.close();
  }
});

type SwitchFixture = ReturnType<typeof fixture>;
type SwitchOperation = 'exchange' | 'return';

function draftReadSql(operation: SwitchOperation) {
  return `SELECT f.*, r.revision FROM ${operation}_flows f JOIN after_sales_flow_revisions r USING (visitor_id)
    WHERE r.operation = ?`;
}

/** 独立应用先签发提议；收到原请求到达写入边界的信号后才确认切换并快照新办理。 */
function switchWorker(
  f: SwitchFixture, cookie: string, signal: Int32Array,
  selection?: { operation: SwitchOperation; sourceActionId: string }
) {
  return new Worker(`
    import { parentPort, workerData } from 'node:worker_threads';
    import { tsImport } from 'tsx/esm/api';
    import { DatabaseSync } from 'node:sqlite';
    const { buildApp } = await tsImport(workerData.entry, import.meta.url);
    const { databasePath, now, cookie, origin, selection } = workerData;
    const signal = new Int32Array(workerData.buffer);
    const app = buildApp({ config: { chatMode: 'preset', databasePath }, now: () => now });
    const headers = { ...origin, cookie };
    const post = (url, payload) => app.inject({ method: 'POST', url, headers, payload });
    const act = async (type, data) => (await post('/api/chat', { action: { type, ...data } })).json();
    async function choose() {
      const { operation, sourceActionId } = selection;
      const { records, interactionId } = await act('after_sales_switch_items', { sourceActionId });
      const { orderId, item } = records.find((record) => record.item.skuId === 'l1' && record.signedAt === now);
      return act('purchase_select', { operation, interactionId, orderId, itemId: item.itemId });
    }
    try {
      const page = await post('/api/chat/context', {});
      headers.cookie += '; ' + page.headers['set-cookie'].split(';')[0];
      headers['x-shopcare-context'] = page.json().contextId;
      let proposal = selection ? await choose() : undefined;
      if (selection && proposal.outcome !== 'proposal') throw new Error('无法签发测试用切换提议');
      parentPort.postMessage('ready');
      if (Atomics.wait(signal, 0, 0, 10000) === 'timed-out') throw new Error('旧操作尚未到达写入边界');
      if (!proposal) {
        const source = (await post('/api/chat', { question: '我想换货' })).json();
        proposal = await act('after_sales_switch_request', { sourceActionId: source.interactionId });
      }
      const result = await act('after_sales_switch_confirm', { proposalId: proposal.proposalId });
      let draft;
      if (selection) {
        const db = new DatabaseSync(databasePath, { readOnly: true });
        try { draft = JSON.stringify(db.prepare(workerData.draftSql).all(selection.operation)); }
        finally { db.close(); }
      }
      parentPort.postMessage({ result, draft });
    } catch (error) {
      parentPort.postMessage({ error: String(error) });
    } finally {
      Atomics.store(signal, 1, 1);
      Atomics.notify(signal, 1);
      await app.close();
    }
  `, {
    eval: true,
    workerData: {
      databasePath: f.databasePath,
      now: f.time.now,
      cookie,
      origin: ORIGIN,
      entry: new URL('../src/server/app.ts', import.meta.url).href,
      buffer: signal.buffer,
      selection,
      draftSql: selection && draftReadSql(selection.operation)
    }
  });
}

function releaseSwitchWorker(signal: Int32Array) {
  Atomics.store(signal, 0, 1);
  Atomics.notify(signal, 0);
  expect(Atomics.wait(signal, 1, 0, 10000)).not.toBe('timed-out');
}

type StaleOperation = 'form' | 'cancel' | 'rotate';

function pauseBeforeWriteTransaction(release: () => void) {
  const { exec } = DatabaseSync.prototype;
  return vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (this: DatabaseSync, sql) {
    if (sql === 'BEGIN IMMEDIATE') release();
    return exec.call(this, sql);
  });
}

function pauseOldWrite(operation: SwitchOperation, action: StaleOperation, release: () => void) {
  // 取消在显式写事务内复核，屏障必须放在获取写锁之前。
  if (operation === 'exchange' && action === 'cancel') return pauseBeforeWriteTransaction(release);
  const prefix = operation === 'exchange' ? 'UPDATE exchange_flows' : 'UPDATE return_flows AS f';
  const statement = {
    form: `${prefix} SET step = `,
    cancel: 'DELETE FROM return_flows AS f WHERE visitor_id = ? AND interaction_id = ?',
    rotate: `${prefix} SET interaction_id = `
  }[action];
  // 单语句写入已通过入口的交互校验，暂停在 SQLite 执行该语句之前。
  const { run } = StatementSync.prototype;
  return vi.spyOn(StatementSync.prototype, 'run').mockImplementation(function (this: StatementSync, ...args: unknown[]) {
    if (this.sourceSQL.trim().replace(/\s+/gu, ' ').startsWith(statement)) release();
    return Reflect.apply(run, this, args);
  });
}

async function reachOriginalReason(
  page: Awaited<ReturnType<SwitchFixture['page']>>,
  operation: SwitchOperation,
  orderId: string
) {
  if (operation === 'exchange') return page.ask('我想换货');
  const start = await page.act('return_start');
  const order = start.orders.find((candidate: PurchaseRecord) => candidate.orderId === orderId);
  return page.act('return_order', { orderId, itemId: order.items[0].itemId, interactionId: start.interactionId });
}

const staleWriteCases = (['exchange', 'return'] as const).flatMap((operation) =>
  (['form', 'cancel', 'rotate'] as const).map((action) => ({ operation, action })));

it.each(staleWriteCases)(
  '同类切换先写入后，迟到的 $operation $action 不改变新行',
  async ({ operation, action }) => {
    const f = fixture();
    let worker: Worker | undefined;
    try {
      const owner = await f.claim();
      const oldPage = await f.page(owner.cookie);
      const source = await reachOriginalReason(oldPage, operation, owner.orderId);
      expect(source).toMatchObject({ step: 'reason', orderId: owner.orderId });
      const signal = new Int32Array(new SharedArrayBuffer(2 * Int32Array.BYTES_PER_ELEMENT));
      worker = switchWorker(f, owner.cookie, signal, { operation, sourceActionId: source.interactionId });
      expect(await once(worker, 'message')).toEqual(['ready']);
      const result = once(worker, 'message');
      const oldAction = {
        exchange: {
          form: f.makeAction('exchange_reason', { interactionId: source.interactionId, value: 'other', reasonNote: '旧行说明' }),
          cancel: { question: '取消换货' },
          rotate: { question: '继续换货' }
        },
        return: {
          form: f.makeAction('return_reason', { interactionId: source.interactionId, value: 'no_reason' }),
          cancel: f.makeAction('return_cancel', { interactionId: source.interactionId }),
          rotate: f.makeAction('return_resume')
        }
      }[operation][action];
      let paused = false;
      const hook = pauseOldWrite(operation, action, () => {
        if (paused) return;
        paused = true;
        releaseSwitchWorker(signal);
      });
      const late = await f.post('/api/chat', oldAction, oldPage.headers).finally(() => hook.mockRestore());
      expect(paused).toBe(true);
      const [winner] = await result;
      expect(winner.result).toMatchObject({
        outcome: 'switched', firstWrite: true, progress: { status: `${operation}_flow`, step: 'reason' }
      });
      const { orderId, item, interactionId } = winner.result.progress;
      expect(item.itemId).not.toBe(source.item.itemId);
      const emptyFields = operation === 'exchange'
        ? { reason_note: null, item_intact: 0, accessories_complete: 0, original_packaging: 0, gift_complete: 0 }
        : { condition: null, manual_reason: null, token_hash: null };
      expect(JSON.parse(winner.draft)).toMatchObject([{
        ...emptyFields,
        order_id: orderId,
        item_id: item.itemId,
        step: 'reason',
        reason: null,
        interaction_id: interactionId,
        confirmation_id: null,
        expires_at: null
      }]);
      const after = f.read((db) => JSON.stringify(db.prepare(draftReadSql(operation)).all(operation)));
      expect(after).toBe(winner.draft);
      expect(late.json()).toMatchObject({ step: 'reason', orderId, item, interactionId });
      for (const previous of [oldPage, await f.page(owner.cookie)]) {
        const current = operation === 'exchange' ? await previous.ask('继续换货') : await previous.act('return_resume');
        expect(current).toMatchObject({ step: 'reason', orderId, item });
      }
    } finally {
      await worker?.terminate();
      await f.close();
    }
  },
  30_000
);

it.each(['exchange', 'return'] as const)('原 %s 字段先写入时，另一连接拒绝旧切换确认', async (operation) => {
  const f = fixture();
  let worker: Worker | undefined;
  try {
    const owner = await f.claim();
    const page = await f.page(owner.cookie);
    const source = await reachOriginalReason(page, operation, owner.orderId);
    expect(source).toMatchObject({ step: 'reason', orderId: owner.orderId });
    const signal = new Int32Array(new SharedArrayBuffer(2 * Int32Array.BYTES_PER_ELEMENT));
    worker = switchWorker(f, owner.cookie, signal, { operation, sourceActionId: source.interactionId });
    expect(await once(worker, 'message')).toEqual(['ready']);
    const result = once(worker, 'message');
    const written = operation === 'exchange'
      ? await page.act('exchange_reason', { interactionId: source.interactionId, value: 'other', reasonNote: '原行已保存说明' })
      : await page.act('return_reason', { interactionId: source.interactionId, value: 'no_reason' });
    expect(written).toMatchObject({ step: 'declaration', orderId: owner.orderId, item: source.item });
    const original = f.read((db) => JSON.stringify(db.prepare(draftReadSql(operation)).all(operation)));
    expect(JSON.parse(original)).toMatchObject([{
      order_id: owner.orderId,
      item_id: source.item.itemId,
      step: 'declaration',
      reason: operation === 'exchange' ? 'other' : 'no_reason',
      ...(operation === 'exchange' ? { reason_note: '原行已保存说明' } : {}),
      interaction_id: written.interactionId,
      expires_at: null
    }]);
    releaseSwitchWorker(signal);
    const [rejected] = await result;
    expect(rejected.result).toMatchObject({ outcome: 'unavailable' });
    expect(rejected.draft).toBe(original);
  } finally {
    await worker?.terminate();
    await f.close();
  }
}, 30_000);

it('换货预览通过路由初检后，独立应用提交切换，迟到预览在写锁内失效', async () => {
  const f = fixture();
  let worker: Worker | undefined;
  try {
    const owner = await f.claim();
    const payload = {
      orderId: owner.orderId,
      reason: 'quality',
      declaration: { itemIntact: true, accessoriesComplete: true, originalPackaging: true, giftComplete: true }
    };
    const original = (await f.post('/api/exchange/preview', payload, { cookie: owner.cookie })).json();
    expect(original).toMatchObject({ outcome: 'eligible' });
    const signal = new Int32Array(new SharedArrayBuffer(2 * Int32Array.BYTES_PER_ELEMENT));
    worker = switchWorker(f, owner.cookie, signal);
    expect(await once(worker, 'message')).toEqual(['ready']);
    const result = once(worker, 'message');
    let paused = false;
    const hook = pauseBeforeWriteTransaction(() => {
      if (paused) return;
      paused = true;
      releaseSwitchWorker(signal);
    });
    const late = await f.post('/api/exchange/preview', payload, { cookie: owner.cookie }).finally(() => hook.mockRestore());
    expect(paused).toBe(true);
    expect(await result).toMatchObject([{ result: { outcome: 'switched', firstWrite: true } }]);
    expect(late.json()).not.toHaveProperty('confirmationId');
    expect((await f.post('/api/exchange/preview', payload, { cookie: owner.cookie })).json())
      .toMatchObject({ outcome: 'active_flow_in_progress' });
    expect((await f.post('/api/exchange/confirm', { confirmationId: original.confirmationId }, { cookie: owner.cookie })).json())
      .toMatchObject({ outcome: 'superseded' });
    f.read((db) => {
      expect(db.prepare('SELECT confirmation_id FROM exchange_summaries').all()).toEqual([
        { confirmation_id: original.confirmationId }
      ]);
      expect(db.prepare('SELECT order_id, step, reason FROM return_flows').get())
        .toEqual({ order_id: owner.orderId, step: 'reason', reason: null });
    });
  } finally {
    await worker?.terminate();
    await f.close();
  }
}, 30_000);


it('两页并发确认不同切换提议时，只执行已签发的最新提议', async () => {
  const f = fixture();
  let worker: Worker | undefined;
  try {
    const owner = await f.claim();
    const first = await f.page(owner.cookie);
    const source = await first.ask('我想换货');
    const old = await first.act('after_sales_switch_request', { sourceActionId: source.interactionId });
    expect(old).toMatchObject({ outcome: 'proposal', targetFlow: { operation: 'return' } });
    const signal = new Int32Array(new SharedArrayBuffer(2 * Int32Array.BYTES_PER_ELEMENT));
    worker = switchWorker(f, owner.cookie, signal, { operation: 'exchange', sourceActionId: source.interactionId });
    expect(await once(worker, 'message')).toEqual(['ready']);
    const result = once(worker, 'message');
    let paused = false;
    const hook = pauseBeforeWriteTransaction(() => {
      if (paused) return;
      paused = true;
      releaseSwitchWorker(signal);
    });
    const rejected = await first.act('after_sales_switch_confirm', { proposalId: old.proposalId })
      .finally(() => hook.mockRestore());
    expect(paused).toBe(true);
    expect(rejected).toMatchObject({ outcome: 'unavailable' });
    const [winner] = await result;
    expect(winner.result).toMatchObject({
      outcome: 'switched', firstWrite: true, progress: { status: 'exchange_flow', step: 'reason', item: { skuId: 'l1' } }
    });
    f.read((db) => {
      const records = db.prepare('SELECT state FROM after_sales_switch_proposals ORDER BY sequence').all();
      expect(records).toEqual([{ state: 'superseded' }, { state: 'switched' }]);
      expect(JSON.stringify(db.prepare(draftReadSql('exchange')).all('exchange'))).toBe(winner.draft);
      expect(db.prepare('SELECT * FROM return_flows').all()).toHaveLength(0);
    });
  } finally {
    await worker?.terminate();
    await f.close();
  }
}, 30_000);

it('确认等待独立 SQLite 写锁跨过提议时限后拒绝，原办理保持可用', async () => {
  const f = fixture();
  let worker: Worker | undefined;
  try {
    const owner = await f.claim();
    const first = await f.page(owner.cookie);
    const source = await first.ask('我想换货');
    const proposal = await first.act('after_sales_switch_request', { sourceActionId: source.interactionId });
    expect(proposal).toMatchObject({ outcome: 'proposal' });
    const signal = new Int32Array(new SharedArrayBuffer(2 * Int32Array.BYTES_PER_ELEMENT));
    worker = new Worker(`
      const { parentPort, workerData } = require('node:worker_threads');
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(workerData.path);
      const signal = new Int32Array(workerData.buffer);
      try {
        db.exec('BEGIN IMMEDIATE');
        parentPort.postMessage('locked');
        if (Atomics.wait(signal, 0, 0, 5000) === 'timed-out') throw new Error('确认尚未尝试取得锁');
        Atomics.wait(signal, 1, 0, 100);
        db.exec('COMMIT');
      } finally {
        db.close();
      }
    `, { eval: true, workerData: { path: f.databasePath, buffer: signal.buffer } });
    expect(await once(worker, 'message')).toEqual(['locked']);
    const { exec } = DatabaseSync.prototype;
    let delay = 0;
    const hook = vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (this: DatabaseSync, sql) {
      if (sql !== 'BEGIN IMMEDIATE') return exec.call(this, sql);
      Atomics.store(signal, 0, 1);
      Atomics.notify(signal, 0);
      const began = performance.now();
      exec.call(this, sql);
      delay = performance.now() - began;
      f.time.now = proposal.expiresAt;
    });
    const rejected = await first.act('after_sales_switch_confirm', { proposalId: proposal.proposalId })
      .finally(() => hook.mockRestore());
    expect(delay).toBeGreaterThan(50);
    expect(rejected).toMatchObject({ outcome: 'unavailable' });
    expect(await first.act('exchange_reason', { interactionId: source.interactionId, value: 'quality' }))
      .toMatchObject({ outcome: 'step', step: 'declaration' });
    expect(f.read((db) => db.prepare('SELECT * FROM return_flows').all())).toHaveLength(0);
  } finally {
    await worker?.terminate();
    await f.close();
  }
}, 30_000);

it.each([{ kept: false, sse: false }, { kept: true, sse: true }])(
  '另一页提议已处置为 kept=$kept 时迟到分类不得覆盖（SSE=$sse）',
  async ({ kept, sse }) => {
    const entered = deferred<undefined>();
    const release = deferred<'return_request'>();
    const classify = vi.fn(async () => {
      entered.resolve(undefined);
      return release.promise;
    });
    const f = fixture({ classify });
    try {
      const owner = await f.claim();
      const first = await f.page(owner.cookie);
      const second = await f.page(first.headers.cookie);
      const source = await first.ask('我想换货');
      const question = '帮我申请退货';
      const late = sse ? first.stream({ question }) : first.ask(question);
      await entered.promise;
      const current = await second.act('after_sales_switch_request', { sourceActionId: source.interactionId });
      expect(current).toMatchObject({ outcome: 'proposal' });
      if (kept) {
        expect(await second.act('after_sales_switch_keep', { proposalId: current.proposalId })).toMatchObject({ outcome: 'kept' });
      }
      release.resolve('return_request');
      expect(await late).toMatchObject({ status: 'after_sales_switch', outcome: 'unavailable' });
      expect(classify).toHaveBeenCalledTimes(1);
      expect(f.read((db) => db.prepare('SELECT state FROM after_sales_switch_proposals').all()))
        .toEqual([{ state: kept ? 'kept' : 'open' }]);
      const confirmation = await second.act('after_sales_switch_confirm', { proposalId: current.proposalId });
      expect(confirmation).toMatchObject({ outcome: kept ? 'unavailable' : 'switched' });
    } finally {
      release.resolve('return_request');
      await f.close();
    }
  }
);

it('两种传输拒绝串页、跨访客、混传和过期；合法反向重试只回读', async () => {
  const f = fixture();
  try {
    const owner = await f.claim();
    const a = await f.page(owner.cookie);
    const b = await f.page(a.headers.cookie);
    const other = await f.page((await f.claim()).cookie);
    const start = await a.act('return_start');
    const order = start.orders.find((entry: PurchaseRecord) => entry.orderId === owner.orderId);
    const reason = await a.act('return_order', {
      orderId: owner.orderId, interactionId: start.interactionId, itemId: order.items[0].itemId
    });
    const declaration = await a.act('return_reason', { interactionId: reason.interactionId, value: 'no_reason' });
    const summary = await a.act('return_declaration', { interactionId: declaration.interactionId, value: 'complete' });
    const proposal = await a.stream(f.makeAction('after_sales_switch_request', { sourceActionId: summary.confirmationId }));
    expect(proposal).toMatchObject({ outcome: 'proposal', sourceFlow: { operation: 'return' }, targetFlow: { operation: 'exchange' } });
    const confirm = f.makeAction('after_sales_switch_confirm', { proposalId: proposal.proposalId });
    for (const page of [b, other]) {
      const denied = await page.stream(confirm);
      expect(denied).toMatchObject({ outcome: 'unavailable' });
      expect(JSON.stringify(denied)).not.toContain(owner.orderId);
    }
    expect((await f.post('/api/chat', confirm, { ...a.headers, origin: 'https://other.test' })).statusCode).toBe(403);
    expect(await a.stream({ ...confirm, question: '确认' })).toMatchObject({ status: 'invalid_request' });
    expect(await a.act('after_sales_switch_confirm', { proposalId: proposal.proposalId, orderId: owner.orderId }))
      .toMatchObject({ status: 'invalid_request' });
    f.time.now = proposal.expiresAt;
    expect(await a.stream(confirm)).toMatchObject({ outcome: 'unavailable' });
    const fresh = await a.act('after_sales_switch_request', { sourceActionId: summary.confirmationId });
    expect(fresh).toMatchObject({ outcome: 'proposal' });
    const confirmed = await a.stream(f.makeAction('after_sales_switch_confirm', { proposalId: fresh.proposalId }));
    expect(confirmed).toMatchObject({ outcome: 'switched', firstWrite: true, progress: { status: 'exchange_flow', step: 'reason' } });
    expect(await a.act('after_sales_switch_confirm', { proposalId: fresh.proposalId }))
      .toMatchObject({ outcome: 'switched', firstWrite: false, progress: confirmed.progress });
    expect((await f.post('/api/returns/confirm', { confirmationId: summary.confirmationId }, a.headers)).json())
      .toMatchObject({ status: 'rejected', reason: 'confirmation_unavailable' });
    expect(f.read((db) => db.prepare('SELECT * FROM return_authorizations').all())).toHaveLength(0);
    const exchangeDecl = await a.act('exchange_reason', { interactionId: confirmed.progress.interactionId, value: 'quality' });
    const exchangeSummary = await a.act('exchange_declaration', { interactionId: exchangeDecl.interactionId, value: 'complete' });
    expect((await f.post('/api/exchange/confirm', { confirmationId: exchangeSummary.confirmationId }, a.headers)).json())
      .toMatchObject({ outcome: 'submitted', application: { orderId: owner.orderId, item: reason.item } });
    expect(await a.act('after_sales_switch_confirm', { proposalId: fresh.proposalId }))
      .not.toHaveProperty('progress');
  } finally {
    await f.close();
  }
});

it('退货授权先持久化时，两页保留待核实状态，摘要和提议过期后也不能切换或改写', async () => {
  const f = fixture();
  try {
    const owner = await f.claim();
    const first = await f.page(owner.cookie);
    const start = await first.act('return_start');
    const order = start.orders.find((entry: PurchaseRecord) => entry.orderId === owner.orderId);
    const reason = await first.act('return_order', {
      orderId: owner.orderId, interactionId: start.interactionId, itemId: order.items[0].itemId
    });
    const declaration = await first.act('return_reason', { interactionId: reason.interactionId, value: 'no_reason' });
    const summary = await first.act('return_declaration', { interactionId: declaration.interactionId, value: 'complete' });
    const proposal = await first.act('after_sales_switch_request', { sourceActionId: summary.confirmationId });
    expect(proposal).toMatchObject({ outcome: 'proposal' });
    const confirmation = await f.post('/api/returns/confirm', { confirmationId: summary.confirmationId }, first.headers);
    expect(confirmation.json()).toMatchObject({ status: 'result_unknown' });
    expect(await first.act('after_sales_switch_confirm', { proposalId: proposal.proposalId })).toMatchObject({ outcome: 'pending' });
    const saved = f.read((db) => ({
      authorization: db.prepare('SELECT * FROM return_authorizations').all(),
      draft: db.prepare('SELECT * FROM return_flows').get()
    }));
    expect(saved.authorization).toHaveLength(1);
    f.time.now = summary.expiresAt + 1;
    const second = await f.page(first.headers.cookie);
    const expected = { status: 'return_flow', outcome: 'pending', confirmationId: summary.confirmationId };
    expect(await second.act('return_resume')).toMatchObject(expected);
    expect(await second.act('return_cancel', { interactionId: summary.interactionId })).toMatchObject(expected);
    expect(await second.act('return_declaration', { interactionId: summary.interactionId, value: 'complete' })).toMatchObject(expected);
    expect(await first.act('after_sales_switch_confirm', { proposalId: proposal.proposalId })).toMatchObject({ outcome: 'unavailable' });
    expect(await second.act('after_sales_switch_request', { sourceActionId: summary.confirmationId })).toMatchObject({ outcome: 'pending' });
    expect(f.read((db) => ({
      authorization: db.prepare('SELECT * FROM return_authorizations').all(),
      draft: db.prepare('SELECT * FROM return_flows').get()
    }))).toEqual(saved);
    expect(f.read((db) => db.prepare('SELECT * FROM exchange_flows').all())).toHaveLength(0);
    expect(f.read((db) => db.prepare('SELECT * FROM return_applications').all())).toHaveLength(0);
  } finally {
    await f.close();
  }
});

it('切换写事务回滚时保留原摘要，原提交先成功时旧切换不能覆盖回执', async () => {
  const f = fixture();
  try {
    const owner = await f.claim();
    const first = await f.page(owner.cookie);
    await first.ask('我想换货');
    await first.ask('质量问题');
    const summary = await first.ask('齐全');
    const proposal = await first.act('after_sales_switch_request', { sourceActionId: summary.confirmationId });
    expect(proposal).toMatchObject({ outcome: 'proposal' });
    f.read((db) => db.exec(`CREATE TRIGGER fail_switch_start BEFORE INSERT ON return_flows
      BEGIN SELECT RAISE(ABORT, 'test rollback'); END;`));
    const rejected = await first.act('after_sales_switch_confirm', { proposalId: proposal.proposalId });
    expect(rejected).toMatchObject({ status: 'upstream_error' });
    f.read((db) => {
      expect(db.prepare('SELECT state FROM after_sales_switch_proposals').get()).toEqual({ state: 'open' });
      expect(db.prepare('SELECT confirmation_id FROM exchange_flows').get()).toEqual({ confirmation_id: summary.confirmationId });
      expect(db.prepare('SELECT superseded_at FROM exchange_summaries').get()).toEqual({ superseded_at: null });
      expect(db.prepare('SELECT * FROM return_flows').all()).toHaveLength(0);
      db.exec('DROP TRIGGER fail_switch_start');
    });
    const original = await f.post('/api/exchange/confirm', { confirmationId: summary.confirmationId }, first.headers);
    expect(original.json()).toMatchObject({ outcome: 'submitted' });
    expect(await first.act('after_sales_switch_confirm', { proposalId: proposal.proposalId })).toMatchObject({ outcome: 'unavailable' });
    expect((await f.post('/api/exchange/confirm', { confirmationId: summary.confirmationId }, first.headers)).json())
      .toEqual(original.json());
    expect(f.read((db) => db.prepare('SELECT * FROM exchange_applications').all())).toHaveLength(1);
  } finally {
    await f.close();
  }
});

it('同一办理的迟到分类跨过已有切换提议时限后不能重新签发', async () => {
  const entered = deferred<undefined>();
  const release = deferred<'return_request'>();
  const classify = vi.fn(async () => {
    entered.resolve(undefined);
    return release.promise;
  });
  const f = fixture({ classify });
  try {
    const owner = await f.claim();
    const first = await f.page(owner.cookie);
    const second = await f.page(first.headers.cookie);
    const source = await first.ask('我想换货');
    const oldProposal = await second.act('after_sales_switch_request', { sourceActionId: source.interactionId });
    expect(oldProposal).toMatchObject({ outcome: 'proposal' });
    const late = first.stream({ question: '帮我申请退货' });
    await entered.promise;
    f.time.now = oldProposal.expiresAt;
    release.resolve('return_request');
    expect(await late).toMatchObject({ outcome: 'unavailable' });
    expect(classify).toHaveBeenCalledTimes(1);
    expect(f.read((db) => db.prepare('SELECT proposal_id FROM after_sales_switch_proposals').all()))
      .toEqual([{ proposal_id: oldProposal.proposalId }]);
    const fresh = await second.act('after_sales_switch_request', { sourceActionId: source.interactionId });
    expect(fresh).toMatchObject({ outcome: 'proposal' });
    expect(fresh.proposalId).not.toBe(oldProposal.proposalId);
  } finally {
    release.resolve('return_request');
    await f.close();
  }
});

it.each(['withdraw', 'close'] as const)('换货工单 %s 后主动接续前禁止新切换，原摘要保持有效', async (action) => {
  const f = fixture();
  try {
    const owner = await f.claim();
    const first = await f.page(owner.cookie);
    await first.ask('我想换货');
    await first.ask('质量问题');
    const summary = await first.ask('齐全');
    const binding = { sourceActionId: summary.confirmationId };
    const old = await first.act('after_sales_switch_request', binding);
    expect(old).toMatchObject({ outcome: 'proposal' });
    const sent = await first.ask('转人工');
    expect(sent).toMatchObject({ status: 'handoff', outcome: 'ticket' });
    const path = `/api/handoff/${sent.ticket.ticketId}/actions`;
    if (action === 'close') {
      expect((await f.post(path, { action: 'claim' }, first.headers)).json()).toMatchObject({
        ticket: { state: 'in_progress' }
      });
    }
    expect((await f.post(path, { action }, first.headers)).json()).toMatchObject({ ticket: { state: 'closed' } });
    const recoveredPage = await f.page(first.headers.cookie);
    expect(await recoveredPage.act('after_sales_switch_request', binding)).toMatchObject({ outcome: 'unavailable' });
    expect(await first.act('after_sales_switch_confirm', { proposalId: old.proposalId })).toMatchObject({ outcome: 'unavailable' });
    const resumed = action === 'withdraw'
      ? await recoveredPage.ask('继续换货')
      : (await f.post(path, { action: 'resume' }, recoveredPage.headers)).json().response;
    expect(resumed).toMatchObject({
      outcome: 'summary', confirmationId: summary.confirmationId, expiresAt: summary.expiresAt
    });
    const fresh = await recoveredPage.act('after_sales_switch_request', binding);
    expect(fresh).toMatchObject({ outcome: 'proposal' });
    expect(fresh.proposalId).not.toBe(old.proposalId);
    expect(await first.act('after_sales_switch_confirm', { proposalId: old.proposalId })).toMatchObject({ outcome: 'unavailable' });
    expect((await f.post('/api/exchange/confirm', { confirmationId: summary.confirmationId }, first.headers)).json())
      .toMatchObject({ outcome: 'submitted' });
  } finally {
    await f.close();
  }
});
