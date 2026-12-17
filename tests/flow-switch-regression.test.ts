import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { removeTempDir } from './support/temp';
import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/server/app';
import type { IntentClassifier } from '../src/server/chat/handoff';
import type { DemoSessionResponse } from '../src/shared/orders';

const HOST = 'shopcare.test';
const ORIGIN = `http://${HOST}`;
const NOW = Date.UTC(2026, 11, 1, 10, 0, 0);
const FULL_ADDRESS = '张三,13812345678,上海市浦东新区,世纪大道100号';

interface ChatBody {
  status: string;
  outcome?: string;
  step?: string;
  message?: string;
  confirmationId?: string;
}

function readCookie(headers: Record<string, unknown>): string {
  const raw = headers['set-cookie'];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== 'string') {
    throw new Error('缺少 Cookie');
  }
  return value.split(';')[0] ?? '';
}

function withDb(
  run: (app: ReturnType<typeof buildApp>, db: DatabaseSync, dir: string) => Promise<void>,
  options: { handoffClassifier?: IntentClassifier } = {}
) {
  const directory = mkdtempSync(join(tmpdir(), 'shopcare-flow-switch-'));
  const databasePath = join(directory, 'shopcare.sqlite');
  const app = buildApp({
    config: { chatMode: options.handoffClassifier ? 'deepseek' : 'preset', databasePath, ...(options.handoffClassifier ? { deepseekApiKey: 'sk-flow-switch' } : {}) },
    handoffClassifier: options.handoffClassifier,
    now: () => NOW
  });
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

async function post(app: ReturnType<typeof buildApp>, url: string, payload: unknown, cookie?: string) {
  return app.inject({
    method: 'POST',
    url,
    headers: { host: HOST, origin: ORIGIN, ...(cookie ? { cookie } : {}) },
    payload: payload as object
  });
}

function ask(app: ReturnType<typeof buildApp>, question: string, cookie: string) {
  return post(app, '/api/chat', { question }, cookie);
}

async function claim(app: ReturnType<typeof buildApp>) {
  const response = await post(app, '/api/demo/session', {});
  return {
    cookie: readCookie(response.headers),
    orderId: response.json<DemoSessionResponse>().order.orderId
  };
}

async function startAddressFlow(app: ReturnType<typeof buildApp>, cookie: string) {
  const response = await ask(app, '我要改地址', cookie);
  expect(response.json<ChatBody>().status).toBe('address_flow');
}

describe('流程切换回归：命令识别必须共用同一套判定', () => {
  it('改地址办理中，带句末标点的换货启动命令被拦，原流程可恢复', async () => {
    await withDb(async (app) => {
      const { cookie } = await claim(app);
      await startAddressFlow(app, cookie);

      const blocked = await ask(app, '我想换货！', cookie);
      const blockedBody = blocked.json<ChatBody>();
      expect(blockedBody.status).toBe('address_flow');
      expect(blockedBody.outcome).toBe('notice');
      expect(blockedBody.message).toMatch(/先完成|取消改地址/);

      const resumed = await ask(app, '继续改地址', cookie);
      const resumedBody = resumed.json<ChatBody>();
      expect(resumedBody.status).toBe('address_flow');
      expect(resumedBody.outcome).toBe('step');
      expect(resumedBody.step).toBe('address');
    });
  });

  it.each(['我想换货！', '我要换货。', '换货  ', '请帮我换货！', '申请换货啦'])(
    '启动命令变体 %s 同样被互斥拦截',
    async (command) => {
      await withDb(async (app) => {
        const { cookie } = await claim(app);
        await startAddressFlow(app, cookie);

        const response = await ask(app, command, cookie);
        const body = response.json<ChatBody>();
        expect(body.status).toBe('address_flow');
        expect(body.outcome).toBe('notice');
        expect(body.message).toMatch(/先完成|取消改地址/);
      });
    }
  );

  it('换货政策问句不被互斥误拦', async () => {
    await withDb(async (app) => {
      const { cookie } = await claim(app);
      await startAddressFlow(app, cookie);

      const response = await ask(app, '换货期限是多久？', cookie);
      expect(response.json<ChatBody>().status).toBe('answered');
    });
  });

  it('没有改地址办理时，带标点的换货命令仍可正常发起', async () => {
    await withDb(async (app) => {
      const { cookie } = await claim(app);

      const response = await ask(app, '我想换货！', cookie);
      const body = response.json<ChatBody>();
      expect(body.status).toBe('exchange_flow');
      expect(body.outcome).toBe('step');
      expect(body.step).toBe('reason');
    });
  });

  it('拒绝切换后原地址办理可继续收集并确认', async () => {
    await withDb(async (app) => {
      const { cookie } = await claim(app);
      await startAddressFlow(app, cookie);

      const blocked = await ask(app, '我想换货！', cookie);
      expect(blocked.json<ChatBody>().outcome).toBe('notice');

      const resumed = await ask(app, '继续改地址', cookie);
      expect(resumed.json<ChatBody>().outcome).toBe('step');

      const summary = await ask(app, FULL_ADDRESS, cookie);
      const summaryBody = summary.json<ChatBody>();
      expect(summaryBody.status).toBe('address_flow');
      expect(summaryBody.outcome).toBe('summary');
      expect(summaryBody.confirmationId).toBeTruthy();

      const confirmed = await post(
        app,
        '/api/address/confirm',
        { confirmationId: summaryBody.confirmationId },
        cookie
      );
      expect(confirmed.json<{ outcome: string }>().outcome).toBe('submitted');
    });
  });
});

describe('重复发起换货接续而非重置', () => {
  it('同一订单办理中重复发起保留原因，旧按钮不能推进新一轮', async () => {
    await withDb(async (app, db) => {
      const { cookie } = await claim(app);
      await ask(app, '我想换货', cookie);
      await ask(app, '质量问题', cookie);
      const before = await ask(app, '继续换货', cookie);
      const beforeBody = before.json<ChatBody & { interactionId: string }>();

      const repeat = await ask(app, '我想换货', cookie);
      const repeatBody = repeat.json<ChatBody & { interactionId: string; replacesInteractionId?: string }>();
      expect(repeatBody).toMatchObject({ status: 'exchange_flow', outcome: 'step', step: 'declaration' });
      expect(repeatBody.interactionId).not.toBe(beforeBody.interactionId);
      expect(repeatBody.replacesInteractionId).toBe(beforeBody.interactionId);

      const flow = db.prepare('SELECT step, reason FROM exchange_flows').get() as { step: string; reason: string };
      expect(flow).toEqual({ step: 'declaration', reason: 'quality' });
    });
  });

  it('改地址办理中的换货启动仍被互斥拦截，不受换货接续变化影响', async () => {
    await withDb(async (app) => {
      const { cookie } = await claim(app);
      await startAddressFlow(app, cookie);
      const blocked = await ask(app, '我想换货', cookie);
      expect(blocked.json<ChatBody>()).toMatchObject({ status: 'address_flow', outcome: 'notice' });
      const resumed = await ask(app, '继续改地址', cookie);
      expect(resumed.json<ChatBody>()).toMatchObject({ status: 'address_flow', outcome: 'step', step: 'address' });
    });
  });

  it('换货办理中发起退货仍先提示结束，进度不被重置', async () => {
    const classify = vi.fn(async () => 'return_request' as const);
    await withDb(async (app, db) => {
      const { cookie } = await claim(app);
      await ask(app, '我想换货', cookie);
      await ask(app, '质量问题', cookie);
      const blocked = await ask(app, '帮我申请退货', cookie);
      expect(blocked.json<ChatBody>().status).toBe('return_flow');
      expect(blocked.json<ChatBody>().message).toMatch(/先完成|取消/);
      expect(db.prepare('SELECT step, reason FROM exchange_flows').get()).toEqual({ step: 'declaration', reason: 'quality' });
    }, { handoffClassifier: { classify } });
  });
});
