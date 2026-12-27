import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { buildApp } from '../src/server/app';
import { createReturnToolClient } from '../src/server/orders-mcp/client';
import { buildOrdersMcpApp } from '../src/server/orders-mcp/server';
import { removeTempDir } from './support/temp';

const HOST = 'shopcare.test';
const TOKEN = 'return-replay-test-internal-token';
const SECRET = 'separate-return-replay-signing-key';
const START = Date.UTC(2026, 11, 12, 15, 59, 59);

it('真实工具写入后丢失回包，原会话在第 8 天及重启后仍可找到唯一退货回执', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'shopcare-return-recovery-'));
  const databasePath = join(directory, 'shopcare.sqlite');
  let now = START;
  let lostReply: string | undefined;
  let submittedCalls = 0;

  async function start(dropFirstReply = false) {
    const mcp = buildOrdersMcpApp({ databasePath, internalToken: TOKEN, delegationSecret: SECRET, now: () => now });
    try {
      const endpoint = `${await mcp.listen({ host: '127.0.0.1', port: 0 })}/mcp`;
      const returnToolClient = createReturnToolClient({
        endpoint,
        internalToken: TOKEN,
        delegationSecret: SECRET,
        now: () => now,
        fetchImpl: async (input, init) => {
          const response = await fetch(input, init);
          const call = typeof init?.body === 'string'
            ? JSON.parse(init.body) as { method?: string; params?: { name?: string } }
            : undefined;
          if (call?.method === 'tools/call' && call.params?.name === 'returns_submit') {
            submittedCalls++;
            if (dropFirstReply && submittedCalls === 1) {
              // 等真实工具返回响应体，确定故障发生在写入之后。
              lostReply = await response.text();
              throw new Error('测试丢弃内网提交回包');
            }
          }
          return response;
        }
      });
      const app = buildApp({
        config: {
          chatMode: 'preset',
databasePath,
orderMcpUrl: endpoint,
          mcpInternalToken: TOKEN,
delegationSecret: SECRET
        },
        now: () => now,
        returnToolClient
      });
      return {
        app,
        async close() {
          try {
            await app.close();
          } finally {
            await mcp.close();
          }
        }
      };
    } catch (error) {
      await mcp.close();
      throw error;
    }
  }

  function applicationIds(): string[] {
    const db = new DatabaseSync(databasePath);
    try {
      return db.prepare('SELECT application_id FROM return_applications').all()
        .map((row) => String(row.application_id));
    } finally {
      db.close();
    }
  }

  let running: Awaited<ReturnType<typeof start>> | undefined;
  const post = (url: string, payload: object, cookie?: string) => running!.app.inject({
    method: 'POST',
url,
    headers: { host: HOST, origin: `http://${HOST}`, ...(cookie ? { cookie } : {}) },
    payload
  });
  const action = async (cookie: string, type: string, fields: object = {}) =>
    (await post('/api/chat', { action: { type, ...fields } }, cookie)).json<{
      status: string; outcome: string; interactionId: string; confirmationId: string; applicationId?: string;
    }>();
  const readReceipt = (applicationId: string, cookie: string) => running!.app.inject({
    method: 'GET', url: `/api/returns/receipts/${applicationId}`, headers: { host: HOST, cookie }
  });
  async function claim() {
    const response = await post('/api/demo/session', {});
    expect(response.statusCode).toBe(200);
    const raw = response.headers['set-cookie'];
    const cookie = (Array.isArray(raw) ? raw[0] : raw)?.split(';')[0];
    if (!cookie) throw new Error('缺少演示会话 Cookie');
    return { cookie, orderId: response.json<{ order: { orderId: string } }>().order.orderId };
  }

  try {
    running = await start(true);
    const owner = await claim();
    const other = await claim();
    const db = new DatabaseSync(databasePath);
    try {
      db.prepare('UPDATE demo_orders SET signed_at = ? WHERE order_id = ?')
        .run(Date.UTC(2026, 11, 5, 16), owner.orderId);
    } finally {
      db.close();
    }
    const select = await action(owner.cookie, 'return_start');
    const reason = await action(owner.cookie, 'return_order', { interactionId: select.interactionId, orderId: owner.orderId });
    const declare = await action(owner.cookie, 'return_reason', { interactionId: reason.interactionId, value: 'no_reason' });
    const summary = await action(owner.cookie, 'return_declaration', { interactionId: declare.interactionId, value: 'complete' });
    expect(summary.outcome).toBe('summary');
    expect(applicationIds()).toHaveLength(0);

    const confirm = () => post('/api/returns/confirm', { confirmationId: summary.confirmationId }, owner.cookie);
    const unknown = await confirm();
    expect(unknown.json()).toMatchObject({ status: 'result_unknown' });
    const [applicationId] = applicationIds();
    if (!applicationId) throw new Error('工具返回前尚未保存退货回执');
    expect(applicationId).toEqual(expect.stringMatching(/^RT-/));
    expect(lostReply).toContain(applicationId);
    expect(submittedCalls).toBe(1);

    now += 1000;
    expect(await action(owner.cookie, 'return_resume')).toMatchObject({
      status: 'return_flow', outcome: 'receipt', applicationId
    });
    const retried = (await confirm()).json();
    expect(retried).toMatchObject({ status: 'submitted', applicationId, orderId: owner.orderId, item: { skuId: 'commuter-backpack' } });
    expect(applicationIds()).toEqual([applicationId]);

    await running.close();
    running = undefined;
    running = await start();
    const own = await readReceipt(applicationId, owner.cookie);
    expect(own.statusCode).toBe(200);
    expect(own.json()).toEqual(retried);
    expect(await action(owner.cookie, 'return_resume')).toMatchObject({
      status: 'return_flow', outcome: 'receipt', applicationId
    });
    const foreign = await readReceipt(applicationId, other.cookie);
    expect(foreign.statusCode).toBe(404);
    expect(foreign.json()).toMatchObject({ status: 'receipt_unavailable' });
    expect(foreign.body).not.toContain(applicationId);
    now += 24 * 60 * 60 * 1000;
    const expired = await readReceipt(applicationId, owner.cookie);
    expect(expired.statusCode).toBe(404);
    expect(expired.json()).toEqual(foreign.json());
    expect(applicationIds()).toEqual([applicationId]);
  } finally {
    await running?.close();
    removeTempDir(directory);
  }
});
