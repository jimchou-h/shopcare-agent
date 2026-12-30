import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { removeTempDir } from './support/temp';
import { commerceParent, writeCommerceParentFixture } from './support/commerce-parent';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/server/app';
import { createExchangeStore } from '../src/server/exchange/store';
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
        expect(resumed.json<ChatResponse>()).toMatchObject({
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
    const { now } = commerceParent;

    try {
      writeCommerceParentFixture(databasePath);
      const { cookie, order: { orderId } } = commerceParent.exchangeDone;

      // 冻结到迁移 13：移除说明列并删除对应迁移记录，复刻升级前的数据卷。
      const legacy = new DatabaseSync(databasePath);
      try {
        legacy.exec(`
          ALTER TABLE exchange_flows DROP COLUMN reason_note;
          ALTER TABLE exchange_summaries DROP COLUMN reason_note;
          ALTER TABLE exchange_applications DROP COLUMN reason_note;
          DROP TABLE production_feedback_review;
          DROP TABLE production_feedback;
          DELETE FROM schema_migrations WHERE version IN (14, 15);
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
            const columns = migrated.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
            expect(columns.map((column) => column.name)).toContain('reason_note');
          }
          expect(migrated.prepare('SELECT reason_note FROM exchange_applications WHERE order_id = ?').get(orderId))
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

  it('迁移后只回读已完成的旧确认，原草稿携本人历史明细重新核对后可提交', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'shopcare-exchange-v15-confirm-'));
    const databasePath = join(directory, 'shopcare.sqlite');
    try {
      writeCommerceParentFixture(databasePath);
      const { exchangeDone, exchangeDraft, exchangeFlowConfirmation, other } = commerceParent;
      const app = buildApp({ config: { chatMode: 'preset', databasePath }, now: () => commerceParent.now });
      const db = new DatabaseSync(databasePath, { readOnly: true });
      try {
        const confirmation = (confirmationId: string, cookie: string) =>
          post(app, '/api/exchange/confirm', { confirmationId }, cookie);
        const count = () => db.prepare('SELECT COUNT(*) AS n FROM exchange_applications').get()?.n;
        expect(count()).toBe(2);
        const previous = await confirmation(exchangeDone.confirmationId, exchangeDone.cookie);
        expect(previous.json()).toMatchObject({
          outcome: 'submitted',
          application: {
            applicationId: exchangeDone.applicationId,
            orderId: exchangeDone.order.orderId,
            item: { itemId: 'legacy', skuId: 'commuter-backpack' }
          }
        });
        const states = await Promise.all([
          confirmation(exchangeDone.confirmationId, other.cookie),
          confirmation(exchangeDraft.confirmationId, exchangeDraft.cookie),
          confirmation(exchangeDraft.confirmationId, other.cookie),
          confirmation(exchangeFlowConfirmation.confirmationId, exchangeFlowConfirmation.cookie),
          confirmation(exchangeFlowConfirmation.confirmationId, other.cookie)
        ]);
        expect(states.map((state) => state.json().outcome)).toEqual([
          'invalid_confirmation', 'superseded', 'invalid_confirmation', 'superseded',
          'invalid_confirmation'
        ]);
        expect(count()).toBe(2);
        expect(db.prepare('SELECT step, reason, item_id, item_intact, needs_review FROM exchange_flows WHERE order_id = ?')
          .get(exchangeFlowConfirmation.order.orderId)).toEqual({
          step: 'confirmation', reason: 'quality', item_id: 'legacy', item_intact: 1, needs_review: 1
        });
        const resumed = await ask(app, '继续换货', exchangeFlowConfirmation.cookie);
        const recheck = resumed.json();
        expect(recheck).toMatchObject({
          outcome: 'step', step: 'declaration', reason: 'quality', item: { itemId: 'legacy' }
        });
        const fresh = (await post(app, '/api/chat', {
          action: { type: 'exchange_declaration', interactionId: recheck.interactionId, value: 'complete' }
        }, exchangeFlowConfirmation.cookie)).json();
        expect(fresh).toMatchObject({ outcome: 'summary', summary: { item: { itemId: 'legacy' }, reason: 'quality' } });
        expect(fresh.confirmationId).not.toBe(exchangeFlowConfirmation.confirmationId);
        const accepted = await confirmation(fresh.confirmationId, exchangeFlowConfirmation.cookie);
        expect(accepted.json()).toMatchObject({
          outcome: 'submitted', application: { item: { itemId: 'legacy' } }
        });
        expect(count()).toBe(3);
        expect(db.prepare('SELECT item_id FROM exchange_applications WHERE order_id = ?')
          .all(exchangeFlowConfirmation.order.orderId)).toEqual([{ item_id: 'legacy' }]);
      } finally {
        db.close();
        await app.close();
      }
    } finally {
      removeTempDir(directory);
    }
  });
});

describe('中断重试与过期清理后的说明边界（2.3）', () => {
  const marker = 'SYNTH-MARK-141-尺码偏大';

  /** 通过对话完成原因与申报，得到含合成标记的待确认摘要。 */
  async function reachNotedSummary(
    app: ReturnType<typeof buildApp>,
    cookie: string
  ): Promise<string> {
    const start = await ask(app, '我想换货', cookie);
    const reasonId = start.json<{ interactionId: string }>().interactionId;
    const reason = await post(app, '/api/chat', {
      action: { type: 'exchange_reason', interactionId: reasonId, value: 'other', reasonNote: marker }
    }, cookie);
    const declarationId = reason.json<{ interactionId: string }>().interactionId;
    const summary = await post(app, '/api/chat', {
      action: { type: 'exchange_declaration', interactionId: declarationId, value: 'complete' }
    }, cookie);
    expect(summary.json()).toMatchObject({ summary: { reasonNote: marker } });
    return summary.json<{ confirmationId: string }>().confirmationId;
  }

  it('确认中断重试与并发只产生一笔申请，重建后本人仍可回读同一说明', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'shopcare-exchange-retry-'));
    const databasePath = join(directory, 'shopcare.sqlite');
    const now = START;

    try {
      let cookie: string;
      let orderId: string;
      let confirmationId: string;
      let applicationId: string;

      const first = buildApp({ config: { chatMode: 'preset', databasePath }, now: () => now });
      try {
        const claimed = await post(first, '/api/demo/session', {});
        cookie = readCookie(claimed.headers);
        orderId = claimed.json<DemoSessionResponse>().order.orderId;
        confirmationId = await reachNotedSummary(first, cookie);

        // 响应丢失后的重试、同一确认的并发提交都只认同一份摘要。
        const results = await Promise.all([
          post(first, '/api/exchange/confirm', { confirmationId }, cookie),
          post(first, '/api/exchange/confirm', { confirmationId }, cookie),
          post(first, '/api/exchange/confirm', { confirmationId }, cookie)
        ]);
        for (const result of results) {
          expect(result.json()).toMatchObject({
            status: 'exchange_application',
outcome: 'submitted',
            application: { reasonNote: marker }
          });
        }
        applicationId = results[0]!.json<{ application: { applicationId: string } }>()
          .application.applicationId;
        expect(new Set(results.map((result) =>
          result.json<{ application: { applicationId: string } }>().application.applicationId)).size).toBe(1);
      } finally {
        await first.close();
      }

      const rebuilt = buildApp({ config: { chatMode: 'preset', databasePath }, now: () => now });
      try {
        const retried = await post(rebuilt, '/api/exchange/confirm', { confirmationId }, cookie);
        expect(retried.json()).toMatchObject({
          outcome: 'submitted',
          application: { applicationId, reasonNote: marker }
        });
        const receipt = await ask(rebuilt, `查订单 ${orderId}`, cookie);
        expect(receipt.json()).toMatchObject({
          outcome: 'found',
          exchange: { applicationId, reasonNote: marker }
        });

        const db = new DatabaseSync(databasePath, { readOnly: true });
        try {
          expect(db.prepare('SELECT COUNT(*) AS n FROM exchange_applications').get()?.n).toBe(1);
          expect(db.prepare('SELECT reason_note FROM exchange_applications').get())
            .toEqual({ reason_note: marker });
        } finally {
          db.close();
        }
      } finally {
        await rebuilt.close();
      }
    } finally {
      removeTempDir(directory);
    }
  });

  it('过期订单清理会级联删除进度、摘要与申请中的说明', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'shopcare-exchange-expiry-'));
    const databasePath = join(directory, 'shopcare.sqlite');
    let now = START;

    try {
      const app = buildApp({ config: { chatMode: 'preset', databasePath }, now: () => now });
      try {
        const claimed = await post(app, '/api/demo/session', {});
        const cookie = readCookie(claimed.headers);
        const confirmationId = await reachNotedSummary(app, cookie);
        expect((await post(app, '/api/exchange/confirm', { confirmationId }, cookie)).json())
          .toMatchObject({ outcome: 'submitted', application: { reasonNote: marker } });

        const dbBefore = new DatabaseSync(databasePath, { readOnly: true });
        try {
          const stored = dbBefore.prepare('SELECT reason_note FROM exchange_applications').get();
          expect(stored).toEqual({ reason_note: marker });
        } finally {
          dbBefore.close();
        }

        // 会话过期后由下一次领取触发既有清理，不需要新增清理入口。
        now += 24 * 60 * 60 * 1000 + 1;
        const next = await post(app, '/api/demo/session', {});
        expect(next.statusCode).toBe(200);

        const dbAfter = new DatabaseSync(databasePath, { readOnly: true });
        try {
          for (const table of ['exchange_flows', 'exchange_summaries', 'exchange_applications']) {
            expect(dbAfter.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n).toBe(0);
          }
          for (const table of ['exchange_flows', 'exchange_summaries', 'exchange_applications']) {
            expect(dbAfter.prepare(`SELECT reason_note FROM ${table}`).all()).toEqual([]);
          }
        } finally {
          dbAfter.close();
        }
        const stale = await post(app, '/api/exchange/confirm', { confirmationId }, cookie);
        // 原会话已过期，旧确认既没有申请也没有可回读的说明。
        expect(stale.json()).toMatchObject({ outcome: 'session_required' });
        expect(JSON.stringify(stale.json())).not.toContain(marker);
      } finally {
        await app.close();
      }
    } finally {
      removeTempDir(directory);
    }
  });
});

describe('失效与消费后的摘要不再保留说明（P2 #139/#142）', () => {
  const note = 'SYNTH-MARK-P2-尺码偏大';

  interface StoreHarness {
    app: ReturnType<typeof buildApp>;
    databasePath: string;
    claim: () => Promise<{ cookie: string; orderId: string }>;
    read: <T>(sql: string, ...params: unknown[]) => T[];
    setNow: (value: number) => void;
  }

  async function withStoreHarness(run: (harness: StoreHarness) => Promise<void>): Promise<void> {
    const directory = mkdtempSync(join(tmpdir(), 'shopcare-exchange-note-cleanup-'));
    const databasePath = join(directory, 'shopcare.sqlite');
    let now = START;
    const app = buildApp({
      config: { chatMode: 'preset', databasePath },
      now: () => now
    });
    const read = <T>(sql: string, ...params: unknown[]): T[] => {
      const db = new DatabaseSync(databasePath, { readOnly: true });
      try {
        return db.prepare(sql).all(...(params as never[])) as T[];
      } finally {
        db.close();
      }
    };
    try {
      await run({
        app,
        databasePath,
        async claim() {
          const response = await post(app, '/api/demo/session', {});
          return {
            cookie: readCookie(response.headers),
            orderId: response.json<DemoSessionResponse>().order.orderId
          };
        },
        read,
        setNow(value) {
          now = value;
        }
      });
    } finally {
      await app.close();
      removeTempDir(directory);
    }
  }

  /** 用对话动作生成带说明的待确认摘要。 */
  async function reachNotedSummary(
    app: StoreHarness['app'],
    cookie: string
  ): Promise<{ confirmationId: string; interactionId: string }> {
    const started = await ask(app, '我想换货', cookie);
    const reasonId = started.json<{ interactionId: string }>().interactionId;
    const reason = await post(app, '/api/chat', {
      action: { type: 'exchange_reason', interactionId: reasonId, value: 'other', reasonNote: note }
    }, cookie);
    const summary = await post(app, '/api/chat', {
      action: {
        type: 'exchange_declaration',
        interactionId: reason.json<{ interactionId: string }>().interactionId,
        value: 'complete'
      }
    }, cookie);
    expect(summary.json()).toMatchObject({ outcome: 'summary', summary: { reasonNote: note } });
    return summary.json<{ confirmationId: string; interactionId: string }>();
  }

  it('取消、返回修改、替换、消费与过期恢复后摘要说明均为空，申请与回执仍可回读', async () => {
    await withStoreHarness(async (harness) => {
      const { app, read } = harness;
      interface SummaryRow {
        confirmation_id: string; visitor_id: string; order_id: string;
        reason_note: string | null; superseded_at: number | null; consumed_at: number | null;
        token_hash: string;
      }
      const summaryOf = (confirmationId: string): SummaryRow =>
        read<SummaryRow>(
          'SELECT confirmation_id, visitor_id, order_id, reason_note, superseded_at, consumed_at, token_hash FROM exchange_summaries WHERE confirmation_id = ?',
          confirmationId
        )[0]!;

      // 1. 明确取消：摘要作废且清空说明。
      const cancelled = await harness.claim();
      const cancelledSummary = await reachNotedSummary(app, cancelled.cookie);
      expect((await ask(app, '取消换货', cancelled.cookie)).json()).toMatchObject({
        outcome: 'cancelled'
      });
      expect(summaryOf(cancelledSummary.confirmationId)).toMatchObject({ reason_note: null });
      expect(summaryOf(cancelledSummary.confirmationId).superseded_at).not.toBeNull();

      // 2. 返回修改：旧摘要作废且清空说明，流程回到原因步骤。
      const edited = await harness.claim();
      const editedSummary = await reachNotedSummary(app, edited.cookie);
      expect((await post(app, '/api/chat', {
        action: { type: 'exchange_edit_reason', confirmationId: editedSummary.confirmationId }
      }, edited.cookie)).json()).toMatchObject({ outcome: 'step', step: 'reason' });
      expect(summaryOf(editedSummary.confirmationId)).toMatchObject({ reason_note: null });
      expect(summaryOf(editedSummary.confirmationId).superseded_at).not.toBeNull();

      // 3. 独立预览不能替换聊天摘要。明确取消后，首份独立摘要仍可被下一份独立摘要替换并清除说明。
      const replaced = await harness.claim();
      const replacedSummary = await reachNotedSummary(app, replaced.cookie);
      const previous = summaryOf(replacedSummary.confirmationId);
      const db = new DatabaseSync(harness.databasePath);
      try {
        const store = createExchangeStore(db);
        const input = {
          tokenHash: previous.token_hash,
          visitorId: previous.visitor_id,
          orderId: previous.order_id,
          reason: 'other' as const,
          declaration: DECLARATION,
          now: START + 1000,
          reasonNote: note
        };
        expect(store.replacePreview(input)).toBeNull();
        expect(summaryOf(replacedSummary.confirmationId)).toMatchObject({ reason_note: note, superseded_at: null });
        expect((await ask(app, '取消换货', replaced.cookie)).json()).toMatchObject({ outcome: 'cancelled' });
        const independent = store.replacePreview(input);
        expect(independent).not.toBeNull();
        expect(store.replacePreview({ ...input, reasonNote: 'SYNTH-MARK-P2-替换说明' })).not.toBeNull();
        expect(summaryOf(independent!.confirmationId)).toMatchObject({ reason_note: null });
        expect(summaryOf(independent!.confirmationId).superseded_at).not.toBeNull();
      } finally {
        db.close();
      }
      expect(read<{ reason_note: string | null }>(
        'SELECT reason_note FROM exchange_summaries WHERE reason_note IS NOT NULL'
      )).toContainEqual({ reason_note: 'SYNTH-MARK-P2-替换说明' });

      // 4. 消费：摘要说明清空，申请与回执保留原说明。
      const consumed = await harness.claim();
      const consumedSummary = await reachNotedSummary(app, consumed.cookie);
      const submitted = await post(app, '/api/exchange/confirm', {
        confirmationId: consumedSummary.confirmationId
      }, consumed.cookie);
      expect(submitted.json()).toMatchObject({
        outcome: 'submitted', application: { reasonNote: note }
      });
      expect(summaryOf(consumedSummary.confirmationId)).toMatchObject({
        reason_note: null, consumed_at: START
      });
      expect(read<{ reason_note: string | null }>(
        'SELECT reason_note FROM exchange_applications WHERE confirmation_id = ?',
        consumedSummary.confirmationId
      )).toEqual([{ reason_note: note }]);
      const receipt = await ask(app, `查订单 ${consumed.orderId}`, consumed.cookie);
      expect(receipt.json()).toMatchObject({ exchange: { reasonNote: note } });

      // 幂等重试仍从申请读回同一说明，不依赖已消费摘要。
      const retried = await post(app, '/api/exchange/confirm', {
        confirmationId: consumedSummary.confirmationId
      }, consumed.cookie);
      expect(retried.json()).toMatchObject({
        outcome: 'submitted', application: { reasonNote: note }
      });

      // 5. 过期后明确恢复：摘要说明清空、进度重置，旧确认不能写申请。
      const expired = await harness.claim();
      const expiredSummary = await reachNotedSummary(app, expired.cookie);
      harness.setNow(START + 11 * 60 * 1000);
      const recovered = await ask(app, '我要换货', expired.cookie);
      expect(recovered.json()).toMatchObject({ outcome: 'step', step: 'reason' });
      expect(summaryOf(expiredSummary.confirmationId)).toMatchObject({ reason_note: null });
      expect(summaryOf(expiredSummary.confirmationId).superseded_at).not.toBeNull();
      expect(read<{ step: string; reason: string | null; reason_note: string | null; confirmation_id: string | null; expires_at: number | null }>(
        'SELECT step, reason, reason_note, confirmation_id, expires_at FROM exchange_flows WHERE visitor_id = ?',
        summaryOf(expiredSummary.confirmationId).visitor_id
      )).toEqual([{
        step: 'reason',
reason: null,
reason_note: null,
        confirmation_id: null,
expires_at: null
      }]);
      expect((await post(app, '/api/exchange/confirm', {
        confirmationId: expiredSummary.confirmationId
      }, expired.cookie)).json()).toMatchObject({ outcome: 'superseded' });
      expect(read('SELECT * FROM exchange_applications WHERE order_id = ?', expired.orderId)).toEqual([]);

      // 所有失效摘要都不再持有说明；只有申请行与原回执持有。
      expect(read<{ reason_note: string | null }>(
        'SELECT reason_note FROM exchange_summaries WHERE reason_note IS NOT NULL'
      )).toEqual([{ reason_note: 'SYNTH-MARK-P2-替换说明' }]);
      // 取消/返回修改/过期恢复三段进度都不再持有说明；直接替换摘要的对照段未走
      // 聊天进度重置，因此不作为本项断言对象。
      const invalidatedVisitors = [
        cancelledSummary, editedSummary, expiredSummary
      ].map(({ confirmationId }) => summaryOf(confirmationId).visitor_id);
      const invalidatedFlows = read<{ visitor_id: string; reason_note: string | null }>(
        'SELECT visitor_id, reason_note FROM exchange_flows WHERE visitor_id IN (?, ?, ?)',
        ...invalidatedVisitors
      );
      expect(invalidatedFlows.every((row) => row.reason_note === null)).toBe(true);
    });
  });
});
