import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import { buildApp } from '../src/server/app';
import { removeTempDir } from './support/temp';

const ORIGIN = 'http://shopcare.test';
const NOW = Date.UTC(2026, 11, 28, 10);

it('仅经有效页的明确切换才能替换换货，保留不改摘要，旧确认不能提交', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'shopcare-switch-'));
  const databasePath = join(dir, 'shopcare.sqlite');
  const classify = vi.fn(async () => 'return_request' as const);
  const app = buildApp({
    config: { chatMode: 'deepseek', deepseekApiKey: 'sk-test-fixture', databasePath },
    handoffClassifier: { classify },
    generate: { generate: vi.fn() },
    now: () => NOW
  });
  const headers: Record<string, string> = { host: 'shopcare.test', origin: ORIGIN };
  const post = (url: string, payload = {}) => app.inject({ method: 'POST', url, headers, payload });
  function setCookie(value: string | string[] | undefined) {
    const cookie = (Array.isArray(value) ? value[0] : value)?.split(';')[0];
    if (!cookie) throw new Error('缺少测试会话 Cookie');
    headers.cookie = headers.cookie ? [headers.cookie, cookie].join('; ') : cookie;
  }

  try {
    const session = await post('/api/demo/session');
    setCookie(session.headers['set-cookie']);
    const page = await post('/api/chat/context');
    setCookie(page.headers['set-cookie']);
    headers['x-shopcare-context'] = page.json().contextId;
    const ask = async (question: string) => (await post('/api/chat', { question })).json();
    const act = async (type: string, proposalId: string) =>
      (await post('/api/chat', { action: { type, proposalId } })).json();

    expect(await ask('我想换货')).toMatchObject({ status: 'exchange_flow', step: 'reason' });
    expect(await ask('质量问题')).toMatchObject({ step: 'declaration' });
    const summary = await ask('齐全');
    expect(summary).toMatchObject({ outcome: 'summary' });

    const propose = async () => {
      const response = await ask('帮我申请退货');
      expect(response).toMatchObject({
        status: 'after_sales_switch',
        outcome: 'proposal',
        sourceFlow: { operation: 'exchange', orderId: summary.summary.orderId, item: summary.summary.item },
        targetFlow: { operation: 'return', orderId: summary.summary.orderId, item: summary.summary.item }
      });
      return response.proposalId as string;
    };

    const first = await propose();
    expect(classify).toHaveBeenCalledTimes(1);
    expect(await act('after_sales_switch_keep', first)).toMatchObject({ outcome: 'kept' });
    const db = new DatabaseSync(databasePath);
    try {
      expect(db.prepare('SELECT superseded_at, expires_at FROM exchange_summaries WHERE confirmation_id = ?')
        .get(summary.confirmationId)).toEqual({ superseded_at: null, expires_at: summary.expiresAt });
      expect(await act('after_sales_switch_confirm', first)).toMatchObject({ outcome: 'unavailable' });
      const second = await propose();
      expect(await act('after_sales_switch_confirm', second)).toMatchObject({ outcome: 'switched' });
      expect(await act('after_sales_switch_confirm', second)).toMatchObject({ outcome: 'switched' });
      expect(classify).toHaveBeenCalledTimes(2);
      expect(db.prepare('SELECT * FROM exchange_flows').all()).toHaveLength(0);
      expect(db.prepare('SELECT order_id, item_id, step, reason FROM return_flows').get()).toMatchObject({
        order_id: summary.summary.orderId, item_id: summary.summary.item.itemId, step: 'reason', reason: null
      });
      const old = await post('/api/exchange/confirm', { confirmationId: summary.confirmationId });
      expect(old.json()).toMatchObject({ outcome: 'superseded' });
      expect(db.prepare('SELECT * FROM exchange_applications').all()).toHaveLength(0);
      expect(db.prepare('SELECT * FROM return_applications').all()).toHaveLength(0);
      expect(db.prepare('SELECT * FROM return_authorizations').all()).toHaveLength(0);
    } finally {
      db.close();
    }
  } finally {
    await app.close();
    removeTempDir(dir);
  }
});
