import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import { buildApp, type BuildAppOptions } from '../src/server/app';
import { createHandoffClassifier } from '../src/server/chat/handoff-classifier';
import type { DemoSessionResponse } from '../src/shared/orders';
import { chatStreamEventSchema } from '../src/shared/chat-stream';
import { removeTempDir } from './support/temp';

const HOST = 'shopcare.test';
const ORIGIN = `http://${HOST}`;
const NOW = Date.UTC(2026, 11, 12, 10, 0, 0);

type App = ReturnType<typeof buildApp>;

function post(app: App, url: string, payload: object, cookie?: string, accept?: string) {
  return app.inject({
    method: 'POST',
    url,
    headers: { host: HOST, origin: ORIGIN, ...(cookie ? { cookie } : {}), ...(accept ? { accept } : {}) },
    payload
  });
}

async function claim(app: App) {
  const response = await post(app, '/api/demo/session', {});
  expect(response.statusCode).toBe(200);
  const raw = response.headers['set-cookie'];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== 'string') {
    throw new Error('领取响应缺少演示会话 Cookie');
  }
  const cookie = value.split(';')[0];
  if (!cookie) throw new Error('演示会话 Cookie 为空');
  return { cookie, order: response.json<DemoSessionResponse>().order };
}

async function withApp(
  run: (app: App, databasePath: string) => Promise<void>,
  options: BuildAppOptions = {}
) {
  const directory = mkdtempSync(join(tmpdir(), 'shopcare-return-'));
  const databasePath = join(directory, 'shopcare.sqlite');
  const app = buildApp({
    ...options,
    config: { chatMode: 'preset', ...options.config, databasePath },
    now: options.now ?? (() => NOW)
  });
  try {
    await run(app, databasePath);
  } finally {
    await app.close();
    removeTempDir(directory);
  }
}

it('从对话按钮发起退货时只显示当前访客可选的订单', async () => {
  await withApp(async (app) => {
    const current = await claim(app);
    const other = await claim(app);
    const response = await post(app, '/api/chat', { action: { type: 'return_start' } }, current.cookie);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      status: 'return_flow',
      outcome: 'step',
      step: 'order',
      interactionId: expect.any(String),
      orders: [
        { orderId: current.order.orderId, items: [{ skuId: 'commuter-backpack' }] },
        { items: [{ skuId: 'l1' }, { skuId: 'l1-pro' }] },
        { items: [{ skuId: 'l1' }] }
      ]
    });
    expect(response.body).not.toContain(other.order.orderId);
  });
});

function returnAction(app: App, cookie: string, action: object) {
  return post(app, '/api/chat', { action }, cookie);
}

function ask(app: App, cookie: string, question: string) {
  return post(app, '/api/chat', { question }, cookie);
}

async function chooseReason(app: App, cookie: string, orderId: string) {
  const start = await returnAction(app, cookie, { type: 'return_start' });
  const selected = await returnAction(app, cookie, {
    type: 'return_order',
    orderId,
    interactionId: start.json<{ interactionId: string }>().interactionId
  });
  expect(selected.json()).toMatchObject({ status: 'return_flow', outcome: 'step', step: 'reason' });
  return selected.json<{ interactionId: string }>().interactionId;
}

async function declareGoods(app: App, cookie: string, orderId: string) {
  const interactionId = await chooseReason(app, cookie, orderId);
  const reason = await returnAction(app, cookie, {
    type: 'return_reason', value: 'no_reason', interactionId
  });
  expect(reason.json()).toMatchObject({ status: 'return_flow', outcome: 'step', step: 'declaration' });
  return reason.json<{ interactionId: string }>().interactionId;
}

function setDelivery(databasePath: string, orderId: string, status: string, signedAt: number | null) {
  const db = new DatabaseSync(databasePath);
  try {
    db.prepare('UPDATE demo_orders SET status = ?, signed_at = ? WHERE order_id = ?').run(status, signedAt, orderId);
  } finally {
    db.close();
  }
}

function expectNoApplications(databasePath: string) {
  const db = new DatabaseSync(databasePath);
  try {
    // 摘要先于提交能力交付。提交表上线后，此测试继续核对操作未产生申请。
    const hasApplicationTable = db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'return_applications'").get();
    if (hasApplicationTable) {
      expect(db.prepare('SELECT COUNT(*) AS total FROM return_applications').get()).toEqual({ total: 0 });
    }
  } finally {
    db.close();
  }
}

function gate() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => { open = resolve; });
  return { open, wait };
}

it('第七天的结构化申报通过 SSE 展示运费、条件与政策出处', async () => {
  await withApp(async (app, databasePath) => {
    const { cookie, order } = await claim(app);
    setDelivery(databasePath, order.orderId, '已签收', Date.UTC(2026, 11, 5, 16, 0, 0));
    const interactionId = await declareGoods(app, cookie, order.orderId);
    const streamed = await post(
      app, '/api/chat/stream', { action: { type: 'return_declaration', value: 'complete', interactionId } },
      cookie, 'text/event-stream'
    );
    expect(streamed.headers['content-type']).toContain('text/event-stream');
    const final = streamed.body.split('\n').filter((line) => line.startsWith('data:')).at(-1);
    expect(chatStreamEventSchema.parse(JSON.parse(final!.slice(5)))).toMatchObject({
      type: 'final',
      response: {
        status: 'return_flow',
        outcome: 'summary',
        confirmationId: expect.any(String),
        summary: {
          orderId: order.orderId,
          reason: 'no_reason',
          condition: expect.stringContaining('原包装'),
          shipping: expect.stringContaining('顾客承担'),
          sources: [
            { id: 'faq-return-window' },
            { id: 'faq-return-shipping' },
            { id: 'faq-return-condition' }
          ]
        }
      }
    });
    expectNoApplications(databasePath);
  });
});

it.each([
  { label: '第八天', status: '已签收', signedAt: Date.UTC(2026, 11, 5, 15, 59, 59), reason: 'overdue' },
  { label: '未签收', status: '待发货', signedAt: null, reason: 'not_signed' }
])('$label 的订单显示资格原因及期限出处，没有摘要', async ({ status, signedAt, reason }) => {
  await withApp(async (app, databasePath) => {
    const { cookie, order } = await claim(app);
    setDelivery(databasePath, order.orderId, status, signedAt);
    const start = await returnAction(app, cookie, { type: 'return_start' });
    const selected = await returnAction(app, cookie, {
      type: 'return_order',
orderId: order.orderId,
      interactionId: start.json<{ interactionId: string }>().interactionId
    });
    expect(selected.json()).toMatchObject({
      outcome: 'ineligible', reason, sources: [{ id: 'faq-return-window' }]
    });
    expect(selected.json()).not.toHaveProperty('confirmationId');
    expectNoApplications(databasePath);
  });
});

it('伪造他人订单与不存在订单显示相同原因，自己的订单可继续', async () => {
  await withApp(async (app) => {
    const { cookie, order } = await claim(app);
    const other = await claim(app);
    const start = await returnAction(app, cookie, { type: 'return_start' });
    const { interactionId } = start.json<{ interactionId: string }>();
    const selected = (orderId: string) => returnAction(app, cookie, { type: 'return_order', orderId, interactionId });
    const otherOrder = await selected(other.order.orderId);
    const missingOrder = await selected('SC-000000000000');
    expect(otherOrder.json()).toEqual(missingOrder.json());
    expect(otherOrder.json()).toMatchObject({ outcome: 'ineligible', reason: 'order_unavailable' });
    expect(otherOrder.body).not.toContain(other.order.orderId);
    expect(otherOrder.body).not.toContain(order.orderId);
    expect((await selected(order.orderId)).json()).toMatchObject({ outcome: 'step', step: 'reason' });
  });
});

it('质量问题只提供人工选项，切换到无理由后申报缺损会拒绝摘要', async () => {
  await withApp(async (app, databasePath) => {
    const { cookie, order } = await claim(app);
    const interactionId = await chooseReason(app, cookie, order.orderId);
    const quality = await returnAction(app, cookie, { type: 'return_reason', value: 'quality', interactionId });
    expect(quality.json()).toMatchObject({
      status: 'return_flow',
outcome: 'manual',
message: expect.stringContaining('转人工'),
      sources: [{ id: 'faq-return-shipping' }]
    });
    expect(quality.json()).not.toHaveProperty('confirmationId');

    // 若选择质量问题自动建立了工单，此次动作会被人工接待暂停。
    const declaration = await returnAction(app, cookie, { type: 'return_reason', value: 'no_reason', interactionId });
    const unavailable = await returnAction(app, cookie, {
      type: 'return_declaration',
value: 'incomplete',
      interactionId: declaration.json<{ interactionId: string }>().interactionId
    });
    expect(unavailable.json()).toMatchObject({
      status: 'return_flow',
outcome: 'ineligible',
reason: 'condition_not_met',
      sources: [{ id: 'faq-return-condition' }]
    });
    expectNoApplications(databasePath);
  });
});

it('办理插问不推进，刷新后恢复原步骤并拒绝旧按钮，取消不创建申请', async () => {
  await withApp(async (app, databasePath) => {
    const { cookie, order } = await claim(app);
    const oldInteractionId = await declareGoods(app, cookie, order.orderId);
    const policy = await ask(app, cookie, '退货期限是多久？');
    expect(policy.json()).toMatchObject({ status: 'answered', source: { id: 'faq-return-window' } });
    const freeText = await ask(app, cookie, '应该差不多齐全吧');
    expect(freeText.json()).toMatchObject({
      outcome: 'step',
step: 'declaration',
interactionId: oldInteractionId,
      message: expect.stringContaining('选项')
    });

    const resumed = await returnAction(app, cookie, { type: 'return_resume' });
    const { interactionId } = resumed.json<{ interactionId: string }>();
    expect(resumed.json()).toMatchObject({ outcome: 'step', step: 'declaration', orderId: order.orderId });
    expect(interactionId).not.toBe(oldInteractionId);
    const stale = await returnAction(app, cookie, {
      type: 'return_declaration', value: 'complete', interactionId: oldInteractionId
    });
    expect(stale.json()).toMatchObject({ outcome: 'step', step: 'declaration', interactionId });

    const valid = await returnAction(app, cookie, { type: 'return_declaration', value: 'complete', interactionId });
    expect(valid.json()).toMatchObject({ outcome: 'summary' });
    expectNoApplications(databasePath);
    const cancelled = await returnAction(app, cookie, {
      type: 'return_cancel', interactionId: valid.json<{ interactionId: string }>().interactionId
    });
    expect(cancelled.json()).toMatchObject({ outcome: 'cancelled' });
    expect((await returnAction(app, cookie, { type: 'return_resume' })).json()).toMatchObject({ outcome: 'notice' });
    expectNoApplications(databasePath);
  });
});

it('明确的自由文本由模型分流，近邻政策问句继续带出处回答', async () => {
  const classifyPayload = vi.fn((input: { question: string; flowState: string }) =>
    (input.question === '帮我申请退货' ? 'return_request' : 'policy'));
  const handoffClassifier = createHandoffClassifier({
    apiKey: 'sk-server-test',
    fetchImpl: async (_url, request) => {
      const payload = JSON.parse(String(request?.body)) as { messages: Array<{ role: string; content: string }> };
      const intent = classifyPayload(JSON.parse(payload.messages.find((message) => message.role === 'user')!.content));
      return Response.json({ choices: [{ message: { content: JSON.stringify({ intent }) } }] });
    }
  });
  await withApp(async (app) => {
    const { cookie } = await claim(app);
    const result = await ask(app, cookie, '帮我申请退货');
    expect(result.json()).toMatchObject({ status: 'return_flow', outcome: 'step', step: 'order' });
    expect(classifyPayload).toHaveBeenCalledWith(expect.objectContaining({ question: '帮我申请退货', flowState: 'none' }));
    const policy = await ask(app, cookie, '我先不退，退货的期限是多久？');
    expect(classifyPayload).toHaveBeenCalledWith(expect.objectContaining({ flowState: 'return_request' }));
    expect(policy.json()).toMatchObject({ status: 'answered', source: { id: 'faq-return-window' } });
    expect((await returnAction(app, cookie, { type: 'return_resume' })).json()).toMatchObject({ step: 'order' });
  }, {
    config: { chatMode: 'deepseek', deepseekApiKey: 'sk-server-test' },
    handoffClassifier,
    generate: {
      generate: async () => ({
        status: 'answered',
faqId: 'faq-return-window',
answer: '签收后 7 天内可申请无理由退货。',
        evidenceQuote: '顾客自签收商品之日起 7 天内（含第 7 天）可提交无理由退货申请'
      })
    }
  });
});

it('摘要到期后恢复申报并重新出摘要，旧交互标识无法取消新摘要', async () => {
  let now = NOW;
  await withApp(async (app, databasePath) => {
    const { cookie, order } = await claim(app);
    const interactionId = await declareGoods(app, cookie, order.orderId);
    const declare = (id: string) => returnAction(app, cookie, {
      type: 'return_declaration', value: 'complete', interactionId: id
    });
    const original = (await declare(interactionId)).json<{ interactionId: string; confirmationId: string; expiresAt: number }>();
    expect(original.expiresAt).toBe(NOW + 10 * 60 * 1000);
    now = original.expiresAt;

    const resumed = await returnAction(app, cookie, { type: 'return_resume' });
    expect(resumed.json()).toMatchObject({ outcome: 'step', step: 'declaration', message: expect.stringContaining('失效') });
    const refreshed = await declare(resumed.json<{ interactionId: string }>().interactionId);
    expect(refreshed.json()).toMatchObject({ outcome: 'summary' });
    const newConfirmation = refreshed.json<{ confirmationId: string }>().confirmationId;
    expect(newConfirmation).not.toBe(original.confirmationId);
    const stale = await returnAction(app, cookie, { type: 'return_cancel', interactionId: original.interactionId });
    expect(stale.json()).toMatchObject({ outcome: 'summary', confirmationId: newConfirmation });
    expectNoApplications(databasePath);
  }, { now: () => now });
});

it('意图分类期间发起的换货会阻止迟到的退货分流覆盖当前流程', async () => {
  const enteringClassifier = gate();
  const releaseClassifier = gate();
  await withApp(async (app) => {
    const { cookie } = await claim(app);
    const delayedReturn = ask(app, cookie, '帮我申请退货');
    try {
      await enteringClassifier.wait;
      expect((await ask(app, cookie, '我要换货')).json()).toMatchObject({ status: 'exchange_flow', outcome: 'step' });
    } finally {
      releaseClassifier.open();
    }
    expect((await delayedReturn).json()).toMatchObject({
      status: 'return_flow', outcome: 'notice', message: expect.stringContaining('正在办理换货')
    });
    await ask(app, cookie, '取消换货');
    expect((await returnAction(app, cookie, { type: 'return_resume' })).json()).toMatchObject({ outcome: 'notice' });
  }, {
    config: { chatMode: 'deepseek', deepseekApiKey: 'sk-server-test' },
    handoffClassifier: { classify: async () => {
      enteringClassifier.open();
      await releaseClassifier.wait;
      return 'return_request';
    } }
  });
});

it.each([
  { start: '我要换货', cancel: '取消换货', status: 'exchange_flow' },
  { start: '我要改地址', cancel: '取消改地址', status: 'address_flow' }
])('办理互斥保留 $status，取消退货后可继续原有业务', async ({ start, cancel, status }) => {
  await withApp(async (app) => {
    const { cookie } = await claim(app);
    expect((await ask(app, cookie, start)).json()).toMatchObject({ status, outcome: 'step' });
    expect((await returnAction(app, cookie, { type: 'return_start' })).json()).toMatchObject({
      status: 'return_flow', outcome: 'notice'
    });
    expect((await ask(app, cookie, cancel)).json()).toMatchObject({ status, outcome: 'cancelled' });
    const returned = await returnAction(app, cookie, { type: 'return_start' });
    const { interactionId } = returned.json<{ interactionId: string }>();
    expect((await ask(app, cookie, start)).json()).toMatchObject({
      status: 'return_flow', outcome: 'notice', message: expect.stringContaining('正在办理退货')
    });
    await returnAction(app, cookie, { type: 'return_cancel', interactionId });
    expect((await ask(app, cookie, start)).json()).toMatchObject({ status, outcome: 'step' });
  });
});
