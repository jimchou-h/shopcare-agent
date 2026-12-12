import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { removeTempDir } from './support/temp';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/server/app';
import type { DemoSessionResponse } from '../src/shared/orders';

const HOST = 'shopcare.test';
const ORIGIN = `http://${HOST}`;
const NOW = Date.UTC(2026, 10, 26, 10, 0, 0);
const FULL_ADDRESS = '张三,13812345678,上海市浦东新区,世纪大道100号';

function readCookie(headers: Record<string, unknown>): string {
  const raw = headers['set-cookie'];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== 'string') {
    throw new Error('缺少 Cookie');
  }
  return value.split(';')[0] ?? '';
}

async function post(app: ReturnType<typeof buildApp>, url: string, payload: unknown, cookie?: string) {
  return app.inject({
    method: 'POST',
    url,
    headers: { host: HOST, origin: ORIGIN, ...(cookie ? { cookie } : {}) },
    payload: payload as object
  });
}

function ask(app: ReturnType<typeof buildApp>, question: string, cookie?: string) {
  return post(app, '/api/chat', { question }, cookie);
}

async function claim(app: ReturnType<typeof buildApp>) {
  const response = await post(app, '/api/demo/session', {});
  return {
    cookie: readCookie(response.headers),
    orderId: response.json<DemoSessionResponse>().order.orderId
  };
}

function withDb(run: (app: ReturnType<typeof buildApp>, db: DatabaseSync, directory: string) => Promise<void>) {
  const directory = mkdtempSync(join(tmpdir(), 'shopcare-address-guard-'));
  const databasePath = join(directory, 'shopcare.sqlite');
  const app = buildApp({ config: { chatMode: 'preset', databasePath }, now: () => NOW });
  const db = new DatabaseSync(databasePath);
  return (async () => {
    try {
      await run(app, db, directory);
    } finally {
      db.close();
      await app.close();
      removeTempDir(directory);
    }
  })();
}

describe('改地址办理的恢复、取消与越界防护', () => {
  it('服务器演示用绑定本轮交互的合成地址选项完成提交', async () => {
    const app = buildApp({ config: { chatMode: 'preset', databasePath: ':memory:', demoAccess: 'restricted' }, now: () => NOW });
    try {
      const owner = await claim(app);
      const stranger = await claim(app);
      const start = (await ask(app, '我要改地址', owner.cookie)).json<{
        interactionId: string;
        options: Array<{ id: string; label: string }>;
      }>();
      expect(start.options).toHaveLength(2);
      const action = { type: 'address_select_demo', interactionId: start.interactionId, optionId: start.options[0]!.id };
      const pasted = await ask(app, FULL_ADDRESS, owner.cookie);
      expect(pasted.json()).toMatchObject({ outcome: 'step', interactionId: start.interactionId });
      expect(pasted.body).not.toContain('13812345678');

      const choose = (cookie: string, payload = action) => post(app, '/api/chat', { action: payload }, cookie);
      const outsider = await choose(stranger.cookie);
      expect(outsider.json()).toMatchObject({ outcome: 'notice' });
      expect((await choose(owner.cookie, { ...action, optionId: 'unknown' })).json()).toMatchObject({ outcome: 'step' });
      const selected = await choose(owner.cookie);
      expect(selected.json()).toMatchObject({ outcome: 'summary' });
      const { confirmationId } = selected.json<{ confirmationId: string }>();
      const confirm = () => post(app, '/api/address/confirm', { confirmationId }, owner.cookie);
      const completed = await confirm();
      expect(completed.json()).toMatchObject({ outcome: 'submitted' });
      expect((await confirm()).json()).toEqual(completed.json());
    } finally {
      await app.close();
    }
  });


  it('会话到期按访客清理改址数据，有效访客仍可恢复', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'shopcare-address-lifecycle-'));
    const databasePath = join(directory, 'shopcare.sqlite');
    let now = NOW;
    const app = buildApp({ config: { chatMode: 'preset', databasePath, demoAccess: 'restricted' }, now: () => now });
    try {
      const old = await claim(app);
      const oldStep = (await ask(app, '我要改地址', old.cookie)).json();
      await post(app, '/api/chat', {
        action: { type: 'address_select_demo', interactionId: oldStep.interactionId, optionId: oldStep.options[0].id }
      }, old.cookie);
      now += 60_000;
      const current = await claim(app);
      await ask(app, '我要改地址', current.cookie);
      now = NOW + 24 * 60 * 60_000 + 1;
      await claim(app);
      expect((await ask(app, '继续改地址', current.cookie)).json()).toMatchObject({ outcome: 'step' });
      const db = new DatabaseSync(databasePath, { readOnly: true });
      try {
        expect(db.prepare('SELECT count(*) AS total FROM address_summaries').get()).toMatchObject({ total: 0 });
        expect(db.prepare('SELECT count(*) AS total FROM address_flows').get()).toMatchObject({ total: 1 });
      } finally {
        db.close();
      }
    } finally {
      await app.close();
      removeTempDir(directory);
    }
  });

  it('服务器启动检查拒绝含自由地址的旧数据卷并保留旧卷', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'shopcare-address-existing-'));
    const databasePath = join(directory, 'shopcare.sqlite');
    try {
      const legacy = buildApp({ config: { chatMode: 'preset', databasePath }, now: () => NOW });
      try {
        const { cookie } = await claim(legacy);
        await ask(legacy, '我要改地址', cookie);
        expect((await ask(legacy, FULL_ADDRESS, cookie)).json()).toMatchObject({ outcome: 'summary' });
      } finally {
        await legacy.close();
      }
      expect(() => buildApp({ config: { chatMode: 'preset', databasePath, demoAccess: 'restricted' } }))
        .toThrow('演示数据卷存在来源未确认的地址记录');
      const db = new DatabaseSync(databasePath, { readOnly: true });
      try {
        expect(db.prepare('SELECT count(*) AS total FROM address_summaries').get()).toMatchObject({ total: 1 });
      } finally {
        db.close();
      }
    } finally {
      removeTempDir(directory);
    }
  });

  it('刷新或服务重建后继续改地址仍在原步骤', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'shopcare-address-resume-'));
    const databasePath = join(directory, 'shopcare.sqlite');
    try {
      const first = buildApp({ config: { chatMode: 'preset', databasePath }, now: () => NOW });
      let cookie = '';
      try {
        cookie = (await claim(first)).cookie;
        expect((await ask(first, '我要改地址', cookie)).json()).toMatchObject({
          status: 'address_flow',
          outcome: 'step'
        });
      } finally {
        await first.close();
      }

      const rebuilt = buildApp({ config: { chatMode: 'preset', databasePath }, now: () => NOW });
      try {
        // 办理途中插问政策不推进改地址步骤。
        const policy = await ask(rebuilt, '换货期限是多久？', cookie);
        expect(policy.json()).toMatchObject({ status: 'answered' });

        const resumed = await ask(rebuilt, '继续改地址', cookie);
        expect(resumed.json()).toMatchObject({ status: 'address_flow', outcome: 'step' });
      } finally {
        await rebuilt.close();
      }
    } finally {
      removeTempDir(directory);
    }
  });

  it('取消后旧确认失效，订单地址不变', async () => {
    await withDb(async (app, db) => {
      const { cookie } = await claim(app);
      await ask(app, '我要改地址', cookie);
      const summary = await ask(app, FULL_ADDRESS, cookie);
      const confirmationId = summary.json<{ confirmationId: string }>().confirmationId;

      const cancelled = await ask(app, '取消改地址', cookie);
      expect(cancelled.json()).toMatchObject({ status: 'address_flow', outcome: 'cancelled' });

      const stale = await post(app, '/api/address/confirm', { confirmationId }, cookie);
      expect(stale.json()).toMatchObject({ outcome: 'superseded' });

      const before = db.prepare('SELECT address FROM shipping_orders LIMIT 1').get() as { address: string };
      expect(before.address).toContain('李梅');
      expect(db.prepare('SELECT COUNT(*) AS n FROM address_changes').get()).toMatchObject({ n: 0 });
    });
  });

  it('确认时订单已发货则拒绝写入', async () => {
    await withDb(async (app, db) => {
      const { cookie } = await claim(app);
      await ask(app, '我要改地址', cookie);
      const summary = await ask(app, FULL_ADDRESS, cookie);
      const confirmationId = summary.json<{ confirmationId: string }>().confirmationId;

      // 确认前把未发货订单改成已发货，模拟资格变化。
      db.prepare("UPDATE shipping_orders SET status = '已发货'").run();
      const denied = await post(app, '/api/address/confirm', { confirmationId }, cookie);
      expect(denied.json()).toMatchObject({ outcome: 'ineligible' });
      expect(db.prepare('SELECT COUNT(*) AS n FROM address_changes').get()).toMatchObject({ n: 0 });
    });
  });

  it('换货办理中发起改地址时提示先结束当前流程', async () => {
    await withDb(async (app) => {
      const { cookie } = await claim(app);
      await ask(app, '我要换货', cookie);
      const switchAttempt = await ask(app, '我要改地址', cookie);
      expect(switchAttempt.json()).toMatchObject({ status: 'exchange_flow' });
      const text = JSON.stringify(switchAttempt.json());
      expect(text).toMatch(/先|完成|取消/);
    });
  });

  it('评测报告不包含地址原文', async () => {
    await withDb(async (app, db) => {
      const { cookie } = await claim(app);
      await ask(app, '我要改地址', cookie);
      const summary = await ask(app, FULL_ADDRESS, cookie);
      expect(summary.json()).toMatchObject({ outcome: 'summary' });
      // 摘要只含掩码，不含明文联系方式。
      expect(JSON.stringify(summary.json())).not.toContain('13812345678');
      expect(JSON.stringify(summary.json())).toContain('138****5678');
      expect(db.prepare('SELECT COUNT(*) AS n FROM address_changes').get()).toMatchObject({ n: 0 });
    });
  });
});
