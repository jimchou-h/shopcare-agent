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
/** 合成地址示例：收货人,电话,地区,详细地址。 */
const FULL_ADDRESS = '张三,13812345678,上海市浦东新区,世纪大道100号';

function readCookie(headers: Record<string, unknown>): string {
  const raw = headers['set-cookie'];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== 'string') {
    throw new Error('领取响应缺少演示会话 Cookie');
  }
  return value.split(';')[0] ?? '';
}

async function post(
  app: ReturnType<typeof buildApp>,
  url: string,
  payload: unknown,
  cookie?: string
) {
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
  expect(response.statusCode).toBe(200);
  return {
    cookie: readCookie(response.headers),
    orderId: response.json<DemoSessionResponse>().order.orderId
  };
}

function countChanges(databasePath: string, orderId: string): number {
  const db = new DatabaseSync(databasePath);
  try {
    const row = db
      .prepare('SELECT COUNT(*) AS total FROM address_changes WHERE order_id = ?')
      .get(orderId) as { total: number } | undefined;
    return Number(row?.total ?? 0);
  } finally {
    db.close();
  }
}

function readShippingAddress(databasePath: string, orderId: string): string | null {
  const db = new DatabaseSync(databasePath);
  try {
    const row = db
      .prepare('SELECT address FROM shipping_orders WHERE order_id = ?')
      .get(orderId) as { address: string } | undefined;
    return row?.address ?? null;
  } finally {
    db.close();
  }
}

withHarness();

function withHarness() {
  describe('POST /api/chat 对话内改地址', () => {
    it('发起改地址时展示当前访客的未发货订单，确认前订单无改动', async () => {
      const directory = mkdtempSync(join(tmpdir(), 'shopcare-address-start-'));
      const databasePath = join(directory, 'shopcare.sqlite');
      const app = buildApp({ config: { chatMode: 'preset', databasePath }, now: () => NOW });
      try {
        const { cookie } = await claim(app);
        const start = await ask(app, '我要改地址', cookie);
        expect(start.json()).toMatchObject({
          status: 'address_flow',
          outcome: 'step',
          step: 'address'
        });
        const body = start.json<{ order: { orderId: string; status: string } }>();
        expect(body.order.orderId).toMatch(/^SC-[A-Z0-9]{12}$/);
        expect(body.order.status).toContain('待发货');

        expect(countChanges(databasePath, body.order.orderId)).toBe(0);
      } finally {
        await app.close();
        removeTempDir(directory);
      }
    });

    it('地址不完整时提示补齐，补齐后展示遮盖联系方式的摘要', async () => {
      const directory = mkdtempSync(join(tmpdir(), 'shopcare-address-collect-'));
      const databasePath = join(directory, 'shopcare.sqlite');
      const app = buildApp({ config: { chatMode: 'preset', databasePath }, now: () => NOW });
      try {
        const { cookie } = await claim(app);
        await ask(app, '我要改地址', cookie);

        const incomplete = await ask(app, '张三,上海市浦东新区,世纪大道100号', cookie);
        expect(incomplete.json()).toMatchObject({
          status: 'address_flow',
          outcome: 'step',
          step: 'address'
        });
        expect(incomplete.json<{ message: string }>().message).toContain('电话');

        const summary = await ask(app, FULL_ADDRESS, cookie);
        expect(summary.json()).toMatchObject({ status: 'address_flow', outcome: 'summary' });
        const text = JSON.stringify(summary.json());
        expect(text).toContain('138****5678');
        expect(text).not.toContain('13812345678');
      } finally {
        await app.close();
        removeTempDir(directory);
      }
    });

    it('确认前零写入，确认后更新一次并返回结果，重复确认返回原结果', async () => {
      const directory = mkdtempSync(join(tmpdir(), 'shopcare-address-confirm-'));
      const databasePath = join(directory, 'shopcare.sqlite');
      const app = buildApp({ config: { chatMode: 'preset', databasePath }, now: () => NOW });
      try {
        const { cookie } = await claim(app);
        const start = await ask(app, '我要改地址', cookie);
        const orderId = start.json<{ order: { orderId: string } }>().order.orderId;
        const originalAddress = readShippingAddress(databasePath, orderId);
        expect(originalAddress).toBeTruthy();

        const summary = await ask(app, FULL_ADDRESS, cookie);
        const confirmationId = summary.json<{ confirmationId: string }>().confirmationId;
        expect(confirmationId).toBeTruthy();
        expect(countChanges(databasePath, orderId)).toBe(0);
        expect(readShippingAddress(databasePath, orderId)).toBe(originalAddress);

        const first = await post(app, '/api/address/confirm', { confirmationId }, cookie);
        expect(first.json()).toMatchObject({
          status: 'address_application',
          outcome: 'submitted'
        });
        const changeId = first.json<{ change: { changeId: string } }>().change.changeId;
        expect(countChanges(databasePath, orderId)).toBe(1);

        const repeat = await post(app, '/api/address/confirm', { confirmationId }, cookie);
        expect(repeat.json()).toMatchObject({
          status: 'address_application',
          outcome: 'submitted'
        });
        expect(repeat.json<{ change: { changeId: string } }>().change.changeId).toBe(changeId);
        expect(countChanges(databasePath, orderId)).toBe(1);
      } finally {
        await app.close();
        removeTempDir(directory);
      }
    });

    it('其他访客无法办理或确认他人的地址变更', async () => {
      const directory = mkdtempSync(join(tmpdir(), 'shopcare-address-isolation-'));
      const databasePath = join(directory, 'shopcare.sqlite');
      const app = buildApp({ config: { chatMode: 'preset', databasePath }, now: () => NOW });
      try {
        const owner = await claim(app);
        const ownerStart = await ask(app, '我要改地址', owner.cookie);
        const ownerOrderId = ownerStart.json<{ order: { orderId: string } }>().order.orderId;
        const summary = await ask(app, FULL_ADDRESS, owner.cookie);
        const confirmationId = summary.json<{ confirmationId: string }>().confirmationId;

        const stranger = await claim(app);
        const strangerStart = await ask(app, '我要改地址', stranger.cookie);
        expect(strangerStart.json<{ order: { orderId: string } }>().order.orderId).not.toBe(
          ownerOrderId
        );

        const denied = await post(
          app,
          '/api/address/confirm',
          { confirmationId },
          stranger.cookie
        );
        expect(denied.json()).toMatchObject({ outcome: 'invalid_confirmation' });
        expect(countChanges(databasePath, ownerOrderId)).toBe(0);
      } finally {
        await app.close();
        removeTempDir(directory);
      }
    });
  });
}
