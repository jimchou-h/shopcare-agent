import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { removeTempDir } from './support/temp';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/server/app';
import type { ChatResponse } from '../src/shared/chat';
import type { DemoSessionResponse } from '../src/shared/orders';

const HOST = 'shopcare.test';
const ORIGIN = `http://${HOST}`;
const START = 1_700_000_000_000;
const DECLARATION = {
  itemIntact: true,
  accessoriesComplete: true,
  originalPackaging: true,
  giftComplete: false
};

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

async function ask(
  app: ReturnType<typeof buildApp>,
  question: string,
  cookie?: string
) {
  return post(app, '/api/chat', { question }, cookie);
}

describe('换货申请在数据卷重建后恢复', () => {
  it('保留数据库重建后原会话查单返回同一申请，独立会话看不到', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'shopcare-exchange-db-'));
    const databasePath = join(directory, 'shopcare.sqlite');
    const now = START;

    try {
      const first = buildApp({
        config: { chatMode: 'preset', databasePath },
        now: () => now
      });
      let cookie: string;
      let orderId: string;
      let confirmationId: string;
      let applicationId: string;

      try {
        const claimed = await post(first, '/api/demo/session', {});
        expect(claimed.statusCode).toBe(200);
        cookie = readCookie(claimed.headers);
        orderId = claimed.json<DemoSessionResponse>().order.orderId;

        const preview = await post(
          first,
          '/api/exchange/preview',
          { orderId, reason: 'quality', declaration: DECLARATION },
          cookie
        );
        expect(preview.json()).toMatchObject({ outcome: 'eligible' });
        confirmationId = preview.json().confirmationId;

        const confirmed = await post(
          first,
          '/api/exchange/confirm',
          { confirmationId },
          cookie
        );
        expect(confirmed.json()).toMatchObject({ outcome: 'submitted' });
        applicationId = confirmed.json().application.applicationId;
      } finally {
        await first.close();
      }

      // 使用同一数据文件重建应用，等价于容器保留数据卷重建。
      const rebuilt = buildApp({
        config: { chatMode: 'preset', databasePath },
        now: () => now
      });
      try {
        expect((await rebuilt.inject({ method: 'GET', url: '/healthz' })).statusCode).toBe(200);

        // 响应丢失后的重试在重建后仍返回原申请编号。
        const retried = await post(
          rebuilt,
          '/api/exchange/confirm',
          { confirmationId },
          cookie
        );
        expect(retried.json()).toMatchObject({
          status: 'exchange_application',
          outcome: 'submitted',
          application: { applicationId, status: 'submitted' }
        });

        const resumed = await ask(rebuilt, `查订单 ${orderId}`, cookie);
        expect(resumed.json<ChatResponse>()).toEqual({
          status: 'order_query',
          outcome: 'found',
          order: { orderId, productName: '轻量通勤双肩包', status: '已签收' },
          exchange: { applicationId, status: 'submitted' }
        });

        // 独立浏览器会话领取自己的订单，看不到原访客的申请。
        const strangerClaim = await post(rebuilt, '/api/demo/session', {});
        const strangerCookie = readCookie(strangerClaim.headers);
        const strangerOrderId = strangerClaim.json<DemoSessionResponse>().order.orderId;

        const strangerOwn = await ask(rebuilt, `查订单 ${strangerOrderId}`, strangerCookie);
        expect(strangerOwn.json()).toMatchObject({ outcome: 'found' });
        expect(strangerOwn.json()).not.toHaveProperty('exchange');

        const strangerForeign = await ask(rebuilt, `查订单 ${orderId}`, strangerCookie);
        expect(strangerForeign.json()).toEqual({
          status: 'order_query',
          outcome: 'not_found',
          message: '未找到可查询的订单。'
        });
      } finally {
        await rebuilt.close();
      }
    } finally {
      removeTempDir(directory);
    }
  });

  it('旧数据卷升级后历史空说明不生成字段，新说明仍可写入回读', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'shopcare-exchange-note-migration-'));
    const databasePath = join(directory, 'shopcare.sqlite');
    const now = START;

    try {
      let cookie: string;
      let orderId: string;

      // 先用当前版本生成一笔不含说明的历史申请。
      const seed = buildApp({ config: { chatMode: 'preset', databasePath }, now: () => now });
      try {
        const claimed = await post(seed, '/api/demo/session', {});
        cookie = readCookie(claimed.headers);
        orderId = claimed.json<DemoSessionResponse>().order.orderId;
        const preview = await post(
          seed, '/api/exchange/preview',
          { orderId, reason: 'quality', declaration: DECLARATION }, cookie
        );
        const confirmationId = preview.json().confirmationId;
        expect((await post(seed, '/api/exchange/confirm', { confirmationId }, cookie)).json())
          .toMatchObject({ outcome: 'submitted' });
      } finally {
        await seed.close();
      }

      // 冻结到迁移 13：移除说明列并删除对应迁移记录，复刻升级前的数据卷。
      const legacy = new DatabaseSync(databasePath);
      try {
        legacy.exec(`
          ALTER TABLE exchange_flows DROP COLUMN reason_note;
          ALTER TABLE exchange_summaries DROP COLUMN reason_note;
          ALTER TABLE exchange_applications DROP COLUMN reason_note;
          DELETE FROM schema_migrations WHERE version = 14;
        `);
        expect(legacy.prepare('SELECT MAX(version) AS version FROM schema_migrations').get()?.version)
          .toBe(13);
      } finally {
        legacy.close();
      }

      const upgraded = buildApp({ config: { chatMode: 'preset', databasePath }, now: () => now });
      try {
        const migrated = new DatabaseSync(databasePath, { readOnly: true });
        try {
          expect(migrated.prepare('SELECT 1 FROM schema_migrations WHERE version = 14').get())
            .toBeDefined();
          for (const table of ['exchange_flows', 'exchange_summaries', 'exchange_applications']) {
            const columns = migrated.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
            expect(columns.map((column) => column.name)).toContain('reason_note');
          }
          expect(migrated.prepare('SELECT reason_note FROM exchange_applications').get())
            .toEqual({ reason_note: null });
        } finally {
          migrated.close();
        }

        // 历史申请回读不出现说明字段。
        const old = await ask(upgraded, `查订单 ${orderId}`, cookie);
        expect(old.json().exchange).not.toHaveProperty('reasonNote');

        // 升级后新办理仍能提交并回读带说明的申请。
        const nextClaim = await post(upgraded, '/api/demo/session', {});
        const nextCookie = readCookie(nextClaim.headers);
        const start = await post(upgraded, '/api/chat', { question: '我想换货' }, nextCookie);
        const reasonId = start.json<{ interactionId: string }>().interactionId;
        const reason = await post(upgraded, '/api/chat', {
          action: { type: 'exchange_reason', interactionId: reasonId, value: 'other', reasonNote: '尺码偏大' }
        }, nextCookie);
        const declarationId = reason.json<{ interactionId: string }>().interactionId;
        const summary = await post(upgraded, '/api/chat', {
          action: { type: 'exchange_declaration', interactionId: declarationId, value: 'complete' }
        }, nextCookie);
        expect(summary.json()).toMatchObject({ summary: { reasonNote: '尺码偏大' } });
        const submitted = await post(upgraded, '/api/exchange/confirm', {
          confirmationId: summary.json().confirmationId
        }, nextCookie);
        expect(submitted.json()).toMatchObject({
          outcome: 'submitted', application: { reasonNote: '尺码偏大' }
        });
        const nextOrderId = nextClaim.json<DemoSessionResponse>().order.orderId;
        const receipt = await ask(upgraded, `查订单 ${nextOrderId}`, nextCookie);
        expect(receipt.json().exchange).toMatchObject({ reasonNote: '尺码偏大' });
      } finally {
        await upgraded.close();
      }
    } finally {
      removeTempDir(directory);
    }
  });

  it('返回修改后重建数据卷仍不能提交旧确认，新原因可继续办理', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'shopcare-exchange-edit-reason-'));
    const databasePath = join(directory, 'shopcare.sqlite');
    const now = START;

    try {
      let cookie: string;
      let confirmationId: string;
      let editedId: string;

      const first = buildApp({ config: { chatMode: 'preset', databasePath }, now: () => now });
      try {
        cookie = readCookie((await post(first, '/api/demo/session', {})).headers);
        const reasonId = (await ask(first, '我想换货', cookie)).json<{ interactionId: string }>().interactionId;
        const declaration = await post(first, '/api/chat', {
          action: { type: 'exchange_reason', interactionId: reasonId, value: 'other', reasonNote: '旧说明' }
        }, cookie);
        const declarationId = declaration.json<{ interactionId: string }>().interactionId;
        const summary = await post(first, '/api/chat', {
          action: { type: 'exchange_declaration', interactionId: declarationId, value: 'complete' }
        }, cookie);
        confirmationId = summary.json<{ confirmationId: string }>().confirmationId;
        const edited = await post(first, '/api/chat', {
          action: { type: 'exchange_edit_reason', confirmationId }
        }, cookie);
        expect(edited.json()).toMatchObject({ outcome: 'step', step: 'reason' });
        editedId = edited.json<{ interactionId: string }>().interactionId;
      } finally {
        await first.close();
      }

      const rebuilt = buildApp({ config: { chatMode: 'preset', databasePath }, now: () => now });
      try {
        const stale = await post(rebuilt, '/api/exchange/confirm', { confirmationId }, cookie);
        expect(['superseded', 'invalid_confirmation']).toContain(stale.json().outcome);
        expect(stale.json()).not.toHaveProperty('application');

        const reason = await post(rebuilt, '/api/chat', {
          action: { type: 'exchange_reason', interactionId: editedId, value: 'quality' }
        }, cookie);
        expect(reason.json()).toMatchObject({ outcome: 'step', step: 'declaration', reason: 'quality' });
        const summary = await post(rebuilt, '/api/chat', {
          action: {
            type: 'exchange_declaration',
            interactionId: reason.json<{ interactionId: string }>().interactionId,
            value: 'complete'
          }
        }, cookie);
        expect(summary.json().summary).not.toHaveProperty('reasonNote');
        expect((await post(rebuilt, '/api/exchange/confirm', {
          confirmationId: summary.json<{ confirmationId: string }>().confirmationId
        }, cookie)).json()).toMatchObject({ outcome: 'submitted' });
      } finally {
        await rebuilt.close();
      }
    } finally {
      removeTempDir(directory);
    }
  });
});
