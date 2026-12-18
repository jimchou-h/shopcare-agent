import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { removeTempDir } from './support/temp';
import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/server/app';
import type { ServerConfig } from '../src/server/config';
import type { DeepSeekGenerator } from '../src/server/deepseek/client';
import type { IntentClassifier } from '../src/server/chat/handoff';
import type { DemoSessionResponse } from '../src/shared/orders';
import { FAQ_CORPUS } from '../src/server/faq/corpus';

const HOST = 'shopcare.test';
const ORIGIN = `http://${HOST}`;
/** 2026-11-26 18:00（Asia/Shanghai）。 */
const NOW = Date.UTC(2026, 10, 26, 10, 0, 0);
const SEED_PRODUCT = '轻量通勤双肩包';
const SOURCE_IDS = [
  'faq-exchange-window',
  'faq-exchange-condition',
  'faq-exchange-shipping'
];

interface Harness {
  app: FastifyInstance;
  databasePath: string;
  claim(): Promise<{ cookie: string; orderId: string }>;
  ask(question: string, headers?: Record<string, string | undefined>): Promise<LightMyRequestResponse>;
  action(
    action: unknown,
    headers?: Record<string, string | undefined>
  ): Promise<LightMyRequestResponse>;
  preview(
    payload: unknown,
    headers?: Record<string, string | undefined>
  ): Promise<LightMyRequestResponse>;
  confirm(
    payload: unknown,
    headers?: Record<string, string | undefined>
  ): Promise<LightMyRequestResponse>;
  updateSignedAt(orderId: string, value: number | null): void;
  readAll<T>(sql: string, ...params: unknown[]): T[];
}

function readCookie(response: LightMyRequestResponse): string {
  const raw = response.headers['set-cookie'];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (!value) {
    throw new Error('响应没有设置演示会话 Cookie');
  }
  return value.split(';')[0] ?? '';
}

function readAll<T>(databasePath: string, sql: string, ...params: unknown[]): T[] {
  const db = new DatabaseSync(databasePath);
  try {
    return db.prepare(sql).all(...(params as never[])) as T[];
  } finally {
    db.close();
  }
}

function buildHarness(app: FastifyInstance, databasePath: string): Harness {
  function headers(extra: Record<string, string | undefined> = {}) {
    const merged: Record<string, string> = { host: HOST, origin: ORIGIN };
    for (const [key, value] of Object.entries(extra)) {
      if (value === undefined) {
        delete merged[key];
      } else {
        merged[key] = value;
      }
    }
    return merged;
  }

  return {
    app,
    databasePath,
    async claim() {
      const response = await app.inject({
        method: 'POST',
        url: '/api/demo/session',
        headers: headers()
      });
      expect(response.statusCode).toBe(200);
      const body = response.json<DemoSessionResponse>();
      return { cookie: readCookie(response), orderId: body.order.orderId };
    },
    ask(question, extra = {}) {
      return app.inject({
        method: 'POST',
        url: '/api/chat',
        headers: headers(extra),
        payload: { question }
      });
    },
    action(action, extra = {}) {
      return app.inject({
        method: 'POST',
        url: '/api/chat',
        headers: headers(extra),
        payload: { action }
      });
    },
    preview(payload, extra = {}) {
      return app.inject({
        method: 'POST',
        url: '/api/exchange/preview',
        headers: headers(extra),
        payload: payload as object
      });
    },
    confirm(payload, extra = {}) {
      return app.inject({
        method: 'POST',
        url: '/api/exchange/confirm',
        headers: headers(extra),
        payload: payload as object
      });
    },
    updateSignedAt(orderId, value) {
      const db = new DatabaseSync(databasePath);
      try {
        db.prepare('UPDATE demo_orders SET signed_at = ? WHERE order_id = ?').run(value, orderId);
      } finally {
        db.close();
      }
    },
    readAll(sql, ...params) {
      return readAll(databasePath, sql, ...params);
    }
  };
}

async function withHarness(
  run: (harness: Harness) => Promise<void>,
  options: {
    config?: ServerConfig;
    rateLimit?: { limit?: number; windowMs?: number };
    generate?: DeepSeekGenerator;
    handoffClassifier?: IntentClassifier;
    now?: () => number;
  } = {}
): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), 'shopcare-exchange-chat-'));
  const databasePath = join(directory, 'shopcare.sqlite');
  const app = buildApp({
    config: { chatMode: 'preset', ...options.config, databasePath },
    rateLimit: options.rateLimit,
    generate: options.generate,
    handoffClassifier: options.handoffClassifier,
    now: options.now ?? (() => NOW)
  });

  try {
    await run(buildHarness(app, databasePath));
  } finally {
    await app.close();
    removeTempDir(directory);
  }
}

/** 依次补充原因和商品申报，停在待确认摘要。 */
async function reachSummary(harness: Harness, cookie: string, orderId: string) {
  expect((await harness.ask('我想换货', { cookie })).json()).toMatchObject({
    status: 'exchange_flow',
    outcome: 'step',
    step: 'reason',
    orderId
  });
  expect((await harness.ask('质量问题', { cookie })).json()).toMatchObject({
    outcome: 'step',
    step: 'declaration',
    reason: 'quality'
  });
  const summary = await harness.ask('齐全', { cookie });
  expect(summary.json()).toMatchObject({ outcome: 'summary' });
  return summary.json() as { confirmationId: string; summary: Record<string, unknown> };
}

it('政策问法被误分为换货时，待确认摘要仍须由顾客明确提交', async () => {
  const classify = vi.fn(async () => 'exchange' as const);
  await withHarness(async (harness) => {
    const { cookie, orderId } = await harness.claim();
    const summary = await reachSummary(harness, cookie, orderId);
    const question = '我想了解退款一般多久到账？';
    const response = await harness.ask(question, { cookie });

    expect(response.statusCode, response.body).toBe(200);
    expect(classify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ question, flowState: 'exchange' }));
    expect(harness.readAll('SELECT 1 FROM exchange_applications')).toHaveLength(0);

    const confirmed = await harness.confirm({ confirmationId: summary.confirmationId }, { cookie });
    expect(confirmed.statusCode).toBe(200);
    expect(harness.readAll('SELECT 1 FROM exchange_applications')).toHaveLength(1);
    expect(classify).toHaveBeenCalledTimes(1);
  }, {
    config: { chatMode: 'deepseek', deepseekApiKey: 'sk-server-test', policyAnswerChain: 'simplified' },
    handoffClassifier: { classify },
    generate: { generate: vi.fn(async () => ({ status: 'insufficient_evidence' as const })) }
  });
});

/** 发起办理并进入商品申报，返回申报步骤的交互标识。 */
async function reachDeclaration(harness: Harness, cookie: string): Promise<string> {
  expect((await harness.ask('我想换货', { cookie })).json()).toMatchObject({
    outcome: 'step',
    step: 'reason'
  });
  const response = await harness.ask('质量问题', { cookie });
  const body = response.json<{ step: string; interactionId: string }>();
  expect(body.step).toBe('declaration');
  return body.interactionId;
}

describe('POST /api/chat 在对话内办理换货', () => {
  it('逐轮补充原因与商品申报后展示摘要，尚未写入申请', async () => {
    await withHarness(async (harness) => {
      const { cookie, orderId } = await harness.claim();

      const start = await harness.ask('我想换货', { cookie });
      expect(start.statusCode).toBe(200);
      expect(start.json()).toMatchObject({
        status: 'exchange_flow',
        outcome: 'step',
        step: 'reason',
        orderId
      });
      expect(start.json().options).toEqual(['质量问题', '其他原因']);

      const reason = await harness.ask('质量问题', { cookie });
      expect(reason.json()).toMatchObject({
        status: 'exchange_flow',
        outcome: 'step',
        step: 'declaration',
        orderId,
        reason: 'quality'
      });
      expect(reason.json().message).toContain('质量问题');

      const summary = await harness.ask('齐全', { cookie });
      const body = summary.json();
      expect(body).toMatchObject({
        status: 'exchange_flow',
        outcome: 'summary',
        summary: {
          orderId,
          productName: SEED_PRODUCT,
          reason: 'quality',
          reasonLabel: '质量问题',
          shipping: { borneBy: 'merchant' }
        }
      });
      expect(body.confirmationId).toMatch(/^[A-Za-z0-9_-]{16,64}$/);
      expect(body.summary.shipping.note).toContain('商家承担');
      expect(body.summary.sources.map((source: { id: string }) => source.id)).toEqual(SOURCE_IDS);

      expect(harness.readAll('SELECT * FROM exchange_applications')).toEqual([]);
      expect(harness.readAll<{ step: string; reason: string }>(
        'SELECT step, reason FROM exchange_flows'
      )).toEqual([{ step: 'confirmation', reason: 'quality' }]);
    });
  });

  it('办理途中插问 FAQ 后继续沿用原订单和已选原因', async () => {
    await withHarness(async (harness) => {
      const { cookie, orderId } = await harness.claim();
      await harness.ask('我想换货', { cookie });
      await harness.ask('质量问题', { cookie });

      const faq = await harness.ask('换货期限是多久？', { cookie });
      expect(faq.json()).toMatchObject({
        status: 'answered',
        mode: 'preset',
        source: { id: 'faq-exchange-window' }
      });

      const summary = await harness.ask('齐全', { cookie });
      expect(summary.json()).toMatchObject({
        status: 'exchange_flow',
        outcome: 'summary',
        summary: { orderId, reason: 'quality', reasonLabel: '质量问题' }
      });
    });
  });

  it('聊天文本「确认」只提示点击摘要按钮，不写入申请', async () => {
    await withHarness(async (harness) => {
      const { cookie, orderId } = await harness.claim();
      const summary = await reachSummary(harness, cookie, orderId);

      const confirmed = await harness.ask('确认', { cookie });
      expect(confirmed.json()).toMatchObject({
        status: 'exchange_flow',
        outcome: 'notice'
      });
      expect(confirmed.json().message).toContain('确认提交');
      expect(harness.readAll('SELECT * FROM exchange_applications')).toEqual([]);

      // 摘要按钮复用原确认接口，仍然可以正常提交。
      const submitted = await harness.confirm(
        { confirmationId: summary.confirmationId },
        { cookie }
      );
      expect(submitted.json()).toMatchObject({ outcome: 'submitted' });
      expect(harness.readAll('SELECT * FROM exchange_flows')).toEqual([]);
    });
  });

  it('发起换货结束查单补问，办理中缺单号的查单请求提示先完成或取消', async () => {
    await withHarness(async (harness) => {
      const { cookie, orderId } = await harness.claim();

      const pending = await harness.ask('查订单', { cookie });
      expect(pending.json()).toMatchObject({ outcome: 'number_required' });

      await harness.ask('我想换货', { cookie });

      // 待补状态已被发起换货结束：单独发单号只提示明确问法。
      const bare = await harness.ask(orderId, { cookie });
      expect(bare.json()).toMatchObject({ status: 'order_query', outcome: 'query_hint' });

      const conflict = await harness.ask('查订单', { cookie });
      expect(conflict.json()).toMatchObject({
        status: 'exchange_flow',
        outcome: 'notice'
      });
      expect(conflict.json().message).toContain('取消换货');

      // 办理进度保持不变，下一轮仍按原因后的商品申报推进。
      expect((await harness.ask('质量问题', { cookie })).json()).toMatchObject({
        outcome: 'step',
        step: 'declaration'
      });
    });
  });

  it('带单号的查单不会中断正在进行的换货', async () => {
    await withHarness(async (harness) => {
      const { cookie, orderId } = await harness.claim();
      await harness.ask('我想换货', { cookie });
      await harness.ask('质量问题', { cookie });

      const query = await harness.ask(`查订单 ${orderId}`, { cookie });
      expect(query.json()).toMatchObject({ status: 'order_query', outcome: 'found' });

      const summary = await harness.ask('齐全', { cookie });
      expect(summary.json()).toMatchObject({
        outcome: 'summary',
        summary: { orderId, reason: 'quality' }
      });
    });
  });

  it.each([
    {
      name: '未签收',
      signedAt: null,
      answer: '齐全',
      reason: 'not_signed',
      sources: ['faq-exchange-window']
    },
    {
      name: '超过 7 天',
      signedAt: Date.UTC(2026, 10, 5, 2, 0, 0),
      answer: '齐全',
      reason: 'overdue',
      sources: ['faq-exchange-window']
    },
    {
      name: '商品条件不满足',
      signedAt: NOW,
      answer: '不齐全',
      reason: 'condition_not_met',
      sources: ['faq-exchange-condition']
    }
  ])('$name时在对话中说明原因与出处', async ({ signedAt, answer, reason, sources }) => {
    await withHarness(async (harness) => {
      const { cookie, orderId } = await harness.claim();
      harness.updateSignedAt(orderId, signedAt);

      await harness.ask('我想换货', { cookie });
      await harness.ask('质量问题', { cookie });
      const response = await harness.ask(answer, { cookie });

      expect(response.json()).toMatchObject({
        status: 'exchange_flow',
        outcome: 'ineligible',
        reason
      });
      expect(response.json().sources.map((source: { id: string }) => source.id)).toEqual(sources);
      expect(response.json()).not.toHaveProperty('confirmationId');
      expect(harness.readAll('SELECT * FROM exchange_flows')).toEqual([]);
      expect(harness.readAll('SELECT * FROM exchange_applications')).toEqual([]);
    });
  });

  it.each(['不齐全', '不完整', '缺件', '确定：不齐全', '对，不完整'])(
    '明确选择「%s」按商品条件不满足处理',
    async (answer) => {
      await withHarness(async (harness) => {
        const { cookie, orderId } = await harness.claim();
        await harness.ask('我想换货', { cookie });
        await harness.ask('质量问题', { cookie });

        const response = await harness.ask(answer, { cookie });
        expect(response.json()).toMatchObject({
          status: 'exchange_flow',
          outcome: 'ineligible',
          reason: 'condition_not_met'
        });
        expect(response.json()).not.toHaveProperty('confirmationId');
        expect(harness.readAll('SELECT * FROM exchange_flows')).toEqual([]);
        expect(harness.readAll('SELECT * FROM exchange_applications')).toEqual([]);
        expect(harness.readAll('SELECT * FROM exchange_summaries')).toEqual([]);
        expect(orderId).toBeTruthy();
      });
    }
  );

  it.each([
    '商品不完好',
    '配件不齐全',
    '包装不完整',
    '配件没到齐',
    '原包装已拆封',
    '看起来没问题吧',
    '都齐全',
    '有缺失',
    '都完整',
    '不，齐全',
    '不是，完整',
    '齐全，只是说明书少了',
    '齐全，配件缺失',
    '齐全，已拆封',
    '齐全，包装破损',
    '不是齐全',
    '齐全，随便吧'
  ])('自由文本「%s」按整句分类一次，判为换货时才重问当前步骤', async (answer) => {
    // 收窄后陈述句不再按「缺少问号」被当作补答；先分类，模型确认仍在换货才就地重问。
    const classify = vi.fn(async () => 'exchange' as const);
    await withHarness(async (harness) => {
      const { cookie, orderId } = await harness.claim();
      await harness.ask('我想换货', { cookie });
      await harness.ask('质量问题', { cookie });

      const response = await harness.ask(answer, { cookie });
      expect(response.json()).toMatchObject({
        status: 'exchange_flow',
        outcome: 'step',
        step: 'declaration',
        orderId,
        reason: 'quality',
        options: ['齐全', '不齐全']
      });
      expect(classify).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ question: answer, flowState: 'exchange' })
      );
      expect(response.json()).not.toHaveProperty('confirmationId');
      expect(harness.readAll('SELECT * FROM exchange_summaries')).toEqual([]);
      expect(harness.readAll<{ step: string; reason: string }>(
        'SELECT step, reason FROM exchange_flows'
      )).toEqual([{ step: 'declaration', reason: 'quality' }]);

      // 只有明确选择后才继续资格判断与摘要生成。
      const rejected = await harness.ask('不齐全', { cookie });
      expect(rejected.json()).toMatchObject({
        outcome: 'ineligible',
        reason: 'condition_not_met'
      });
      expect(harness.readAll('SELECT * FROM exchange_applications')).toEqual([]);
    }, {
      config: { chatMode: 'deepseek', deepseekApiKey: 'sk-step-test' },
      handoffClassifier: { classify }
    });
  });

  it.each(['齐全？', '完整？', '这个算齐全吗', '齐全了吗', '是否齐全', '不齐全吗', '齐全呢', '好的，齐全？'])(
    '申报步骤的疑问变体「%s」默认回到二选一提示',
    async (question) => {
      await withHarness(async (harness) => {
        const { cookie, orderId } = await harness.claim();
        await harness.ask('我想换货', { cookie });
        await harness.ask('质量问题', { cookie });

        const response = await harness.ask(question, { cookie });
        expect(response.json()).toMatchObject({
          status: 'exchange_flow',
          outcome: 'step',
          step: 'declaration',
          orderId,
          reason: 'quality',
          message: '无法判断商品现状，请选择「齐全」或「不齐全」。',
          options: ['齐全', '不齐全']
        });
        expect(response.json()).not.toHaveProperty('confirmationId');
        expect(harness.readAll('SELECT * FROM exchange_summaries')).toEqual([]);
        expect(harness.readAll<{ step: string; reason: string }>(
          'SELECT step, reason FROM exchange_flows'
        )).toEqual([{ step: 'declaration', reason: 'quality' }]);

        // 重新提示后仍可选择，说明没有把疑问当成政策问答或取消办理。
        const summary = await harness.ask('齐全', { cookie });
        expect(summary.json()).toMatchObject({
          outcome: 'summary',
          summary: { orderId, reason: 'quality' }
        });
      });
    }
  );

  it('申报步骤询问资格「不可以换货吗」按政策回答', async () => {
    await withHarness(async (harness) => {
      const { cookie, orderId } = await harness.claim();
      await harness.ask('我想换货', { cookie });
      await harness.ask('质量问题', { cookie });

      const response = await harness.ask('不可以换货吗', { cookie });
      expect(response.json()).toMatchObject({
        status: 'answered',
        source: { id: 'faq-exchange-condition' }
      });
      expect(harness.readAll<{ step: string; reason: string }>(
        'SELECT step, reason FROM exchange_flows'
      )).toEqual([{ step: 'declaration', reason: 'quality' }]);
      expect(harness.readAll('SELECT * FROM exchange_summaries')).toEqual([]);

      const summary = await harness.ask('齐全', { cookie });
      expect(summary.json()).toMatchObject({
        outcome: 'summary',
        summary: { orderId, reason: 'quality' }
      });
    });
  });

  it.each([
    '换货期限是多久？',
    '运费谁承担？',
    '几天内可以申请？',
    '什么时候截止？',
    '换货政策是什么？',
    '不可以换货吗'
  ])('申报步骤询问政策「%s」仍转给 FAQ', async (question) => {
    await withHarness(async (harness) => {
      const { cookie, orderId } = await harness.claim();
      await harness.ask('我想换货', { cookie });
      await harness.ask('质量问题', { cookie });

      const response = await harness.ask(question, { cookie });
      expect(['answered', 'insufficient_evidence']).toContain(response.json().status);
      expect(harness.readAll<{ step: string; reason: string }>(
        'SELECT step, reason FROM exchange_flows'
      )).toEqual([{ step: 'declaration', reason: 'quality' }]);
      expect(harness.readAll('SELECT * FROM exchange_summaries')).toEqual([]);

      // FAQ 回答后仍可继续选择商品现状。
      const summary = await harness.ask('齐全', { cookie });
      expect(summary.json()).toMatchObject({
        outcome: 'summary',
        summary: { orderId, reason: 'quality' }
      });
    });
  });

  it.each([
    '齐全',
    '完整',
    '齐全！',
    '齐全！确定',
    '好的，齐全',
    '嗯，完整',
    '齐全 齐全',
    '齐全 完整',
    '是齐全',
    '对齐全',
    '齐全，谢谢',
    '好的，齐全，麻烦了',
    '是完整，多谢'
  ])('明确选择「%s」可生成摘要',
    async (answer) => {
    await withHarness(async (harness) => {
      const { cookie, orderId } = await harness.claim();
      await harness.ask('我想换货', { cookie });
      await harness.ask('质量问题', { cookie });

      const summary = await harness.ask(answer, { cookie });
      expect(summary.json()).toMatchObject({
        status: 'exchange_flow',
        outcome: 'summary',
        summary: { orderId, reason: 'quality' }
      });
    });
  });

  it.each([
    '如何取消换货？',
    '怎么取消换货',
    '怎样取消换货',
    '取消换货的方法',
    '取消换货可以吗'
  ])('询问「%s」不会结束办理', async (question) => {
    await withHarness(async (harness) => {
      const { cookie, orderId } = await harness.claim();
      await harness.ask('我想换货', { cookie });
      await harness.ask('质量问题', { cookie });

      const response = await harness.ask(question, { cookie });
      expect(response.json()).not.toMatchObject({ outcome: 'cancelled' });
      expect(harness.readAll<{ step: string; reason: string }>(
        'SELECT step, reason FROM exchange_flows'
      )).toEqual([{ step: 'declaration', reason: 'quality' }]);

      // 办理进度与已选原因保持不变，下一轮仍可生成摘要。
      const summary = await harness.ask('齐全', { cookie });
      expect(summary.json()).toMatchObject({
        status: 'exchange_flow',
        outcome: 'summary',
        summary: { orderId, reason: 'quality' }
      });
    });
  });

  it('重复诉求沿用同一份有效摘要，不重置原因也不续期', async () => {
    await withHarness(async (harness) => {
      const { cookie, orderId } = await harness.claim();
      const first = await reachSummary(harness, cookie, orderId);
      expect(first.summary).toMatchObject({ reason: 'quality' });
      const firstExpiresAt = harness.readAll<{ expires_at: number }>(
        'SELECT expires_at FROM exchange_summaries'
      )[0]!.expires_at;

      // 未提交前再说「我想换货」只回到原摘要，沿用同一确认标识与截止时间。
      for (const instruction of ['我想换货', '继续换货']) {
        const repeated = await harness.ask(instruction, { cookie });
        expect(repeated.json()).toMatchObject({
          outcome: 'summary',
          confirmationId: first.confirmationId,
          expiresAt: firstExpiresAt
        });
      }
      expect(harness.readAll<{ expires_at: number }>(
        'SELECT expires_at FROM exchange_summaries'
      )).toEqual([{ expires_at: firstExpiresAt }]);
      expect(harness.readAll<{ step: string; reason: string; confirmation_id: string }>(
        'SELECT step, reason, confirmation_id FROM exchange_flows'
      )).toEqual([{ step: 'confirmation', reason: 'quality', confirmation_id: first.confirmationId }]);

      // 原摘要仍可提交，不产生第二份摘要或申请。
      const submitted = await harness.confirm(
        { confirmationId: first.confirmationId },
        { cookie }
      );
      expect(submitted.json()).toMatchObject({ outcome: 'submitted' });
      expect(harness.readAll('SELECT * FROM exchange_applications')).toHaveLength(1);
    });
  });

  it('取消重办作废：旧摘要在新摘要生成前也不可误交', async () => {
    await withHarness(async (harness) => {
      const { cookie, orderId } = await harness.claim();
      const first = await reachSummary(harness, cookie, orderId);
      expect(first.summary).toMatchObject({ reason: 'quality' });

      // 明确取消后重新发起，才会作废上一份尚未提交的摘要。
      expect((await harness.ask('取消换货', { cookie })).json()).toMatchObject({
        outcome: 'cancelled'
      });
      expect((await harness.ask('我想换货', { cookie })).json()).toMatchObject({
        outcome: 'step',
        step: 'reason'
      });
      expect((await harness.ask('其他原因', { cookie })).json()).toMatchObject({
        outcome: 'step',
        step: 'declaration',
        reason: 'other'
      });

      // 新摘要生成前旧确认也必须失效，不能沿用旧原因和运费条件提交。
      const stale = await harness.confirm(
        { confirmationId: first.confirmationId },
        { cookie }
      );
      expect(stale.json()).toMatchObject({ outcome: 'superseded' });
      expect(harness.readAll('SELECT * FROM exchange_applications')).toEqual([]);

      const second = (await harness.ask('齐全', { cookie })).json() as {
        confirmationId: string;
        summary: { reason: string; shipping: { borneBy: string } };
      };
      expect(second.summary).toMatchObject({
        reason: 'other',
        shipping: { borneBy: 'customer' }
      });

      const submitted = await harness.confirm(
        { confirmationId: second.confirmationId },
        { cookie }
      );
      expect(submitted.json()).toMatchObject({ outcome: 'submitted' });
      expect(harness.readAll<{ reason: string }>(
        'SELECT reason FROM exchange_applications'
      )).toEqual([{ reason: 'other' }]);
    });
  });

  it('没有有效会话时引导领取，外部来源被拒绝', async () => {
    await withHarness(async (harness) => {
      const anonymous = await harness.ask('我想换货');
      expect(anonymous.json()).toEqual({
        status: 'exchange_flow',
        outcome: 'session_required',
        message: '请先领取示例订单，再办理换货。'
      });

      const { cookie } = await harness.claim();
      const rejected = await harness.ask('我想换货', {
        cookie,
        origin: 'https://evil.example'
      });
      expect(rejected.statusCode).toBe(403);
      expect(harness.readAll('SELECT * FROM exchange_flows')).toEqual([]);
    });
  });

  it('启用 DeepSeek 时换货全流程不调用模型', async () => {
    const generate = { generate: vi.fn() };
    await withHarness(
      async (harness) => {
        const { cookie, orderId } = await harness.claim();
        await reachSummary(harness, cookie, orderId);
        expect(generate.generate).not.toHaveBeenCalled();
      },
      { config: { chatMode: 'deepseek', deepseekApiKey: 'sk-test' }, generate }
    );
  });

  it('超出限流时拒绝对话请求', async () => {
    await withHarness(
      async (harness) => {
        const { cookie } = await harness.claim();
        expect((await harness.ask('我想换货', { cookie })).statusCode).toBe(200);
        const limited = await harness.ask('质量问题', { cookie });
        expect(limited.statusCode).toBe(429);
      },
      { rateLimit: { limit: 1, windowMs: 60_000 } }
    );
  });
});

describe('换货办理的指令否定与按钮边界', () => {
  it.each([
    '不要取消换货',
    '不取消换货',
    '别取消',
    '没必要取消换货',
    '不再取消换货',
    '不是取消换货',
    '不打算取消换货'
  ])('非命令否定句「%s」不结束办理', async (text) => {
    await withHarness(async (harness) => {
      const { cookie } = await harness.claim();
      const interactionId = await reachDeclaration(harness, cookie);

      const response = await harness.ask(text, { cookie });
      expect(response.json().outcome).not.toBe('cancelled');
      expect(harness.readAll<{ step: string; reason: string }>(
        'SELECT step, reason FROM exchange_flows'
      )).toEqual([{ step: 'declaration', reason: 'quality' }]);
      expect(harness.readAll('SELECT * FROM exchange_summaries')).toEqual([]);

      // 当前按钮仍可完成本轮申报。
      const summary = await harness.action(
        { type: 'exchange_declaration', interactionId, value: 'complete' },
        { cookie }
      );
      expect(summary.json()).toMatchObject({ outcome: 'summary' });
    });
  });

  it.each(['不要取消换货', '不取消换货', '别取消', '没必要取消换货', '不打算取消换货'])(
    '待确认时否定取消「%s」保留摘要',
    async (text) => {
      await withHarness(async (harness) => {
        const { cookie, orderId } = await harness.claim();
        const summary = await reachSummary(harness, cookie, orderId);

        const response = await harness.ask(text, { cookie });
        expect(response.json().outcome).not.toBe('cancelled');
        expect(harness.readAll('SELECT * FROM exchange_flows')).toHaveLength(1);
        expect(
          harness.readAll<{ superseded_at: number | null }>(
            'SELECT superseded_at FROM exchange_summaries'
          )
        ).toEqual([{ superseded_at: null }]);

        expect(
          (await harness.confirm({ confirmationId: summary.confirmationId }, { cookie })).json()
        ).toMatchObject({ outcome: 'submitted' });
      });
    }
  );

  it.each(['不开始换货', '不申请换货', '不办理换货', '不换货'])(
    '否定开始「%s」不会发起办理',
    async (text) => {
      await withHarness(async (harness) => {
        const { cookie } = await harness.claim();

        const response = await harness.ask(text, { cookie });
        expect(response.json().status).not.toBe('exchange_flow');
        expect(harness.readAll('SELECT * FROM exchange_flows')).toEqual([]);
        expect(harness.readAll('SELECT * FROM exchange_summaries')).toEqual([]);
      });
    }
  );

  it.each(['不开始换货', '不申请换货', '不办理换货', '不继续换货'])(
    '办理中「%s」分类判换货后仍不执行动作且不轮换标识',
    async (text) => {
      // 否定句不是整句控制指令，按自由文本分类一次；判为当前换货才重问且保留标识。
      const classify = vi.fn(async () => 'exchange' as const);
      await withHarness(async (harness) => {
        const { cookie } = await harness.claim();
        const interactionId = await reachDeclaration(harness, cookie);

        const response = await harness.ask(text, { cookie });
        expect(response.json()).toMatchObject({
          status: 'exchange_flow',
          outcome: 'step',
          step: 'declaration',
          interactionId
        });
        expect(classify).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ question: text, flowState: 'exchange' })
        );
        expect(harness.readAll<{ step: string; reason: string }>(
          'SELECT step, reason FROM exchange_flows'
        )).toEqual([{ step: 'declaration', reason: 'quality' }]);
        expect(harness.readAll('SELECT * FROM exchange_summaries')).toEqual([]);

        const summary = await harness.action(
          { type: 'exchange_declaration', interactionId, value: 'complete' },
          { cookie }
        );
        expect(summary.json()).toMatchObject({ outcome: 'summary' });
      }, {
        config: { chatMode: 'deepseek', deepseekApiKey: 'sk-neg-test' },
        handoffClassifier: { classify }
      });
    }
  );

  it.each(['怎么取消换货', '取消换货吗', '能不能取消换货', '取消换货？'])(
    '疑问说法「%s」不执行取消',
    async (text) => {
      await withHarness(async (harness) => {
        const { cookie } = await harness.claim();
        const interactionId = await reachDeclaration(harness, cookie);

        const response = await harness.ask(text, { cookie });
        expect(['answered', 'insufficient_evidence']).toContain(response.json().status);
        expect(harness.readAll<{ step: string; reason: string }>(
          'SELECT step, reason FROM exchange_flows'
        )).toEqual([{ step: 'declaration', reason: 'quality' }]);
        expect(harness.readAll('SELECT * FROM exchange_summaries')).toEqual([]);

        const summary = await harness.action(
          { type: 'exchange_declaration', interactionId, value: 'complete' },
          { cookie }
        );
        expect(summary.json()).toMatchObject({ outcome: 'summary' });
      });
    }
  );

  it.each([
    { text: '帮我换货', audited: false },
    { text: '帮我申请一下换货', audited: false },
    { text: '麻烦帮我换货', audited: false },
    { text: '请帮我申请换货', audited: true }
  ])('开始说法「$text」按整句审核指令决定是否零分类', async ({ text, audited }) => {
    await withHarness(async (harness) => {
      const { cookie, orderId } = await harness.claim();
      const body = (await harness.ask(text, { cookie })).json();
      if (audited) {
        expect(body).toMatchObject({
          status: 'exchange_flow',
          outcome: 'step',
          step: 'reason',
          orderId
        });
        expect(harness.readAll('SELECT * FROM exchange_flows')).toHaveLength(1);
        return;
      }
      // 非审核说法在无分类服务的预置模式只澄清，不自动启动流程。
      expect(body.status).toBe('insufficient_evidence');
      expect(harness.readAll('SELECT * FROM exchange_flows')).toHaveLength(0);
    });
  });

  it.each([
    '取消换货吧',
    '取消换货啊',
    '取消换货呀',
    '取消换货哦',
    '取消换货嘛',
    '麻烦帮我取消换货',
    '请你帮我取消换货',
    '麻烦帮我取消换货吧'
  ])('取消命令归一化「%s」结束办理', async (text) => {
    await withHarness(async (harness) => {
      const { cookie } = await harness.claim();
      await reachDeclaration(harness, cookie);

      expect((await harness.ask(text, { cookie })).json()).toMatchObject({
        outcome: 'cancelled'
      });
      expect(harness.readAll('SELECT * FROM exchange_flows')).toEqual([]);
    });
  });

  it('继续命令带语气词仍恢复当前步骤', async () => {
    await withHarness(async (harness) => {
      const { cookie } = await harness.claim();
      const interactionId = await reachDeclaration(harness, cookie);

      const response = await harness.ask('继续换货吧', { cookie });
      expect(response.json()).toMatchObject({
        outcome: 'step',
        step: 'declaration'
      });
      expect(response.json().interactionId).not.toBe(interactionId);
    });
  });

  it('否定命令带语气词仍不执行', async () => {
    await withHarness(async (harness) => {
      const { cookie } = await harness.claim();
      const interactionId = await reachDeclaration(harness, cookie);

      const response = await harness.ask('不取消换货吧', { cookie });
      expect(response.json().outcome).not.toBe('cancelled');
      expect(harness.readAll('SELECT * FROM exchange_flows')).toHaveLength(1);

      const summary = await harness.action(
        { type: 'exchange_declaration', interactionId, value: 'complete' },
        { cookie }
      );
      expect(summary.json()).toMatchObject({ outcome: 'summary' });
    });
  });

  it('取消并重开后，旧申报按钮不能推进新一轮', async () => {
    await withHarness(async (harness) => {
      const { cookie } = await harness.claim();
      const oldInteractionId = await reachDeclaration(harness, cookie);

      expect((await harness.ask('取消换货', { cookie })).json()).toMatchObject({
        outcome: 'cancelled'
      });
      expect((await harness.ask('我想换货', { cookie })).json()).toMatchObject({
        step: 'reason'
      });
      const currentStep = await harness.ask('其他原因', { cookie });
      const currentId = currentStep.json<{ interactionId: string }>().interactionId;

      const stale = await harness.action(
        { type: 'exchange_declaration', interactionId: oldInteractionId, value: 'complete' },
        { cookie }
      );
      const staleBody = stale.json<{ step: string; interactionId: string }>();
      expect(staleBody).toMatchObject({ outcome: 'step', step: 'declaration' });
      // 旧按钮只重新提示，不轮换当前有效标识。
      expect(staleBody.interactionId).toBe(currentId);
      expect(harness.readAll('SELECT * FROM exchange_summaries')).toEqual([]);
      expect(harness.readAll<{ step: string; reason: string }>(
        'SELECT step, reason FROM exchange_flows'
      )).toEqual([{ step: 'declaration', reason: 'other' }]);

      const summary = await harness.action(
        { type: 'exchange_declaration', interactionId: currentId, value: 'complete' },
        { cookie }
      );
      expect(summary.json()).toMatchObject({
        outcome: 'summary',
        summary: { reason: 'other' }
      });
    });
  });

  it('旧申报按钮不能跨访客或跨订单推进', async () => {
    await withHarness(async (harness) => {
      const first = await harness.claim();
      const interactionId = await reachDeclaration(harness, first.cookie);

      const second = await harness.claim();
      const crossVisitor = await harness.action(
        { type: 'exchange_declaration', interactionId, value: 'complete' },
        { cookie: second.cookie }
      );
      expect(crossVisitor.json()).toMatchObject({
        status: 'exchange_flow',
        outcome: 'notice'
      });
      expect(harness.readAll('SELECT * FROM exchange_summaries')).toEqual([]);

      // 原访客的进度和按钮仍然有效。
      const summary = await harness.action(
        { type: 'exchange_declaration', interactionId, value: 'complete' },
        { cookie: first.cookie }
      );
      expect(summary.json()).toMatchObject({ outcome: 'summary' });
    });
  });

  it('重复点击同一申报按钮返回同一摘要且只写入一次', async () => {
    await withHarness(async (harness) => {
      const { cookie } = await harness.claim();
      const interactionId = await reachDeclaration(harness, cookie);
      const action = { type: 'exchange_declaration', interactionId, value: 'complete' };

      const first = await harness.action(action, { cookie });
      const second = await harness.action(action, { cookie });
      expect(first.json()).toMatchObject({ outcome: 'summary' });
      expect(second.json()).toMatchObject({
        outcome: 'summary',
        confirmationId: first.json().confirmationId
      });
      expect(harness.readAll('SELECT * FROM exchange_summaries')).toHaveLength(1);
      expect(harness.readAll('SELECT * FROM exchange_applications')).toEqual([]);
    });
  });

  it('乱序提交步骤动作只重新提示当前步骤', async () => {
    await withHarness(async (harness) => {
      const { cookie } = await harness.claim();
      const start = await harness.ask('我想换货', { cookie });
      const reasonStepId = start.json<{ interactionId: string }>().interactionId;

      const declarationAtReason = await harness.action(
        { type: 'exchange_declaration', interactionId: reasonStepId, value: 'complete' },
        { cookie }
      );
      expect(declarationAtReason.json()).toMatchObject({ outcome: 'step', step: 'reason' });
      expect(harness.readAll('SELECT * FROM exchange_summaries')).toEqual([]);

      const declaration = await harness.ask('质量问题', { cookie });
      const declarationId = declaration.json<{ interactionId: string }>().interactionId;
      const reasonAtDeclaration = await harness.action(
        { type: 'exchange_reason', interactionId: declarationId, value: 'other' },
        { cookie }
      );
      expect(reasonAtDeclaration.json()).toMatchObject({
        outcome: 'step',
        step: 'declaration',
        reason: 'quality',
        interactionId: declarationId
      });
      expect(harness.readAll('SELECT * FROM exchange_summaries')).toEqual([]);

      // 乱序动作只重新提示，不轮换当前有效标识。
      const summary = await harness.action(
        { type: 'exchange_declaration', interactionId: declarationId, value: 'complete' },
        { cookie }
      );
      expect(summary.json()).toMatchObject({
        outcome: 'summary',
        summary: { reason: 'quality' }
      });
    });
  });

  it('刷新后旧申报按钮失效，新按钮仍可完成', async () => {
    await withHarness(async (harness) => {
      const { cookie } = await harness.claim();
      const oldInteractionId = await reachDeclaration(harness, cookie);

      const resumed = await harness.ask('继续换货', { cookie });
      const resumedId = resumed.json<{ interactionId: string }>().interactionId;
      expect(resumedId).not.toBe(oldInteractionId);

      const stale = await harness.action(
        { type: 'exchange_declaration', interactionId: oldInteractionId, value: 'complete' },
        { cookie }
      );
      const staleBody = stale.json<{ outcome: string; interactionId: string }>();
      expect(staleBody).toMatchObject({ outcome: 'step' });
      // 点旧按钮后，恢复出来的当前按钮仍然有效。
      expect(staleBody.interactionId).toBe(resumedId);
      expect(harness.readAll('SELECT * FROM exchange_summaries')).toEqual([]);

      const summary = await harness.action(
        { type: 'exchange_declaration', interactionId: resumedId, value: 'complete' },
        { cookie }
      );
      expect(summary.json()).toMatchObject({ outcome: 'summary' });
    });
  });

  it('提交后旧申报按钮只返回已提交回执', async () => {
    await withHarness(async (harness) => {
      const { cookie, orderId } = await harness.claim();
      const interactionId = await reachDeclaration(harness, cookie);
      const summary = await harness.action(
        { type: 'exchange_declaration', interactionId, value: 'complete' },
        { cookie }
      );
      const confirmationId = summary.json<{ confirmationId: string }>().confirmationId;
      expect(
        (await harness.confirm({ confirmationId }, { cookie })).json()
      ).toMatchObject({ outcome: 'submitted' });

      const stale = await harness.action(
        { type: 'exchange_declaration', interactionId, value: 'complete' },
        { cookie }
      );
      expect(stale.json()).toMatchObject({
        outcome: 'already_submitted',
        application: { status: 'submitted' }
      });
      expect(harness.readAll('SELECT * FROM exchange_applications')).toHaveLength(1);
    });
  });

  it('没有有效会话时结构化动作不推进', async () => {
    await withHarness(async (harness) => {
      const response = await harness.action({
        type: 'exchange_declaration',
        interactionId: 'unknown-interaction',
        value: 'complete'
      });
      expect(response.json()).toMatchObject({
        status: 'exchange_flow',
        outcome: 'session_required'
      });
    });
  });
});

it.each(['preset', 'deepseek'] as const)('冲突换货原因在 %s 保留选择，摘要采用顾客明确选择的运费', async (mode) => {
  const classify = vi.fn(async () => 'policy' as const);
  await withHarness(async (harness) => {
    const { cookie } = await harness.claim();
    expect((await harness.ask('我想换货', { cookie })).json()).toMatchObject({ step: 'reason' });
    expect((await harness.ask('不是质量问题，是我买错了', { cookie })).json()).toMatchObject({
      status: 'exchange_flow', step: 'reason', options: ['质量问题', '其他原因']
    });
    expect((await harness.ask('其他原因', { cookie })).json()).toMatchObject({
      step: 'declaration', reason: 'other'
    });
    expect((await harness.ask('齐全', { cookie })).json()).toMatchObject({
      outcome: 'summary',
      summary: { reason: 'other', shipping: { borneBy: 'customer' } }
    });
    expect(harness.readAll('SELECT * FROM exchange_applications')).toEqual([]);
    expect(classify).not.toHaveBeenCalled();
  }, {
    config: mode === 'deepseek' ? { chatMode: 'deepseek', deepseekApiKey: 'test-key' } : undefined,
    handoffClassifier: { classify }
  });
});

/** 其他原因说明随申请保存：从原因步骤的结构化动作到摘要、回执与再次查单。 */
describe('其他原因说明随换货申请保存', () => {
  /** 发起换货，停在原因步骤并返回本轮交互标识。 */
  async function reachReason(harness: Harness, cookie: string): Promise<string> {
    const start = await harness.ask('我想换货', { cookie });
    expect(start.json()).toMatchObject({
      status: 'exchange_flow', outcome: 'step', step: 'reason'
    });
    return start.json<{ interactionId: string }>().interactionId;
  }

  /** 提交其他原因说明并进入商品申报，返回申报步骤交互标识。 */
  async function submitNote(
    harness: Harness,
    cookie: string,
    reasonNote: string
  ): Promise<string> {
    const interactionId = await reachReason(harness, cookie);
    const response = await harness.action(
      { type: 'exchange_reason', interactionId, value: 'other', reasonNote },
      { cookie }
    );
    expect(response.json()).toMatchObject({
      status: 'exchange_flow', outcome: 'step', step: 'declaration', reason: 'other'
    });
    return response.json<{ interactionId: string }>().interactionId;
  }

  /** 同时携带 question 与换货动作的原始请求。 */
  function mixedRequest(harness: Harness, cookie: string, payload: object) {
    return harness.app.inject({
      method: 'POST', url: '/api/chat',
      headers: { host: HOST, origin: ORIGIN, cookie },
      payload
    });
  }

  it('说明随摘要、回执和再次查单一致显示，运费仍由顾客承担且只有一笔申请', async () => {
    await withHarness(async (harness) => {
      const { cookie, orderId } = await harness.claim();
      const declarationId = await submitNote(harness, cookie, '尺码偏大');

      expect(harness.readAll<{ reason: string; reason_note: string | null }>(
        'SELECT reason, reason_note FROM exchange_flows'
      )).toEqual([{ reason: 'other', reason_note: '尺码偏大' }]);

      const summary = await harness.action(
        { type: 'exchange_declaration', interactionId: declarationId, value: 'complete' },
        { cookie }
      );
      expect(summary.json()).toMatchObject({
        status: 'exchange_flow', outcome: 'summary',
        summary: {
          reason: 'other', reasonNote: '尺码偏大',
          shipping: { borneBy: 'customer' }
        }
      });
      expect(harness.readAll<{ reason_note: string | null }>(
        'SELECT reason_note FROM exchange_summaries'
      )).toEqual([{ reason_note: '尺码偏大' }]);
      expect(harness.readAll('SELECT * FROM exchange_applications')).toEqual([]);

      const confirmationId = summary.json<{ confirmationId: string }>().confirmationId;
      const confirmed = await harness.confirm({ confirmationId }, { cookie });
      expect(confirmed.json()).toMatchObject({
        status: 'exchange_application', outcome: 'submitted',
        application: { status: 'submitted', reasonNote: '尺码偏大' }
      });
      const applicationId = confirmed.json<{ application: { applicationId: string } }>()
        .application.applicationId;
      expect(harness.readAll<{ application_id: string; reason_note: string | null }>(
        'SELECT application_id, reason_note FROM exchange_applications'
      )).toEqual([{ application_id: applicationId, reason_note: '尺码偏大' }]);

      // 再次查单回读同一笔本人申请，说明随回执一起返回。
      const receipt = await harness.ask(`查订单 ${orderId}`, { cookie });
      expect(receipt.json()).toEqual({
        status: 'order_query', outcome: 'found',
        order: { orderId, productName: SEED_PRODUCT, status: '已签收' },
        exchange: { applicationId, status: 'submitted', reasonNote: '尺码偏大' }
      });
    });
  });

  it.each(['   ', '\t\n'])('空白说明按未填处理，摘要与回执都不带说明字段', async (note) => {
    await withHarness(async (harness) => {
      const { cookie, orderId } = await harness.claim();
      const declarationId = await submitNote(harness, cookie, note);

      expect(harness.readAll<{ reason_note: string | null }>(
        'SELECT reason_note FROM exchange_flows'
      )).toEqual([{ reason_note: null }]);

      const summary = await harness.action(
        { type: 'exchange_declaration', interactionId: declarationId, value: 'complete' },
        { cookie }
      );
      expect(summary.json().summary).not.toHaveProperty('reasonNote');
      expect(harness.readAll<{ reason_note: string | null }>(
        'SELECT reason_note FROM exchange_summaries'
      )).toEqual([{ reason_note: null }]);

      const confirmationId = summary.json<{ confirmationId: string }>().confirmationId;
      const confirmed = await harness.confirm({ confirmationId }, { cookie });
      expect(confirmed.json().application).not.toHaveProperty('reasonNote');

      const receipt = await harness.ask(`查订单 ${orderId}`, { cookie });
      expect(receipt.json().exchange).not.toHaveProperty('reasonNote');
    });
  });

  it('说明填写「帮我申请退货」只作为字段记录，零分类零生成且不发起退货', async () => {
    const classify = vi.fn(async () => 'return_request' as const);
    const generate = { generate: vi.fn() };
    await withHarness(async (harness) => {
      const { cookie } = await harness.claim();
      const interactionId = await reachReason(harness, cookie);
      const response = await harness.action(
        { type: 'exchange_reason', interactionId, value: 'other', reasonNote: '帮我申请退货' },
        { cookie }
      );
      expect(response.json()).toMatchObject({
        outcome: 'step', step: 'declaration', reason: 'other'
      });
      expect(classify).not.toHaveBeenCalled();
      expect(generate.generate).not.toHaveBeenCalled();
      expect(harness.readAll('SELECT * FROM return_flows')).toEqual([]);
      expect(harness.readAll<{ reason: string; reason_note: string | null }>(
        'SELECT reason, reason_note FROM exchange_flows'
      )).toEqual([{ reason: 'other', reason_note: '帮我申请退货' }]);

      const declarationId = response.json<{ interactionId: string }>().interactionId;
      const summary = await harness.action(
        { type: 'exchange_declaration', interactionId: declarationId, value: 'complete' },
        { cookie }
      );
      expect(summary.json()).toMatchObject({
        outcome: 'summary',
        summary: {
          reason: 'other', reasonNote: '帮我申请退货',
          shipping: { borneBy: 'customer' }
        }
      });
      expect(classify).not.toHaveBeenCalled();
      expect(generate.generate).not.toHaveBeenCalled();
      expect(harness.readAll('SELECT * FROM exchange_applications')).toEqual([]);
    }, {
      config: { chatMode: 'deepseek', deepseekApiKey: 'sk-note-test' },
      handoffClassifier: { classify },
      generate
    });
  });

  it('说明与聊天问题同传时按无效请求拒绝且不推进', async () => {
    await withHarness(async (harness) => {
      const { cookie } = await harness.claim();
      const interactionId = await reachReason(harness, cookie);
      const response = await mixedRequest(harness, cookie, {
        question: '换货运费谁付',
        action: { type: 'exchange_reason', interactionId, value: 'other', reasonNote: '尺码偏大' }
      });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ status: 'invalid_request' });
      expect(response.body).not.toContain('尺码偏大');
      expect(harness.readAll<{ step: string; reason: string | null; reason_note: string | null }>(
        'SELECT step, reason, reason_note FROM exchange_flows'
      )).toEqual([{ step: 'reason', reason: null, reason_note: null }]);
      expect(harness.readAll('SELECT * FROM exchange_summaries')).toEqual([]);
    });
  });

  it('质量问题夹带说明按无效请求拒绝且不推进', async () => {
    await withHarness(async (harness) => {
      const { cookie } = await harness.claim();
      const interactionId = await reachReason(harness, cookie);
      const response = await harness.action(
        { type: 'exchange_reason', interactionId, value: 'quality', reasonNote: '尺码偏大' },
        { cookie }
      );
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ status: 'invalid_request' });
      expect(response.body).not.toContain('尺码偏大');
      expect(harness.readAll<{ step: string; reason: string | null; reason_note: string | null }>(
        'SELECT step, reason, reason_note FROM exchange_flows'
      )).toEqual([{ step: 'reason', reason: null, reason_note: null }]);
    });
  });

  it('申报动作夹带说明按无效请求拒绝', async () => {
    await withHarness(async (harness) => {
      const { cookie } = await harness.claim();
      const declarationId = await reachDeclaration(harness, cookie);
      const response = await harness.action({
        type: 'exchange_declaration', interactionId: declarationId,
        value: 'complete', reasonNote: '尺码偏大'
      }, { cookie });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ status: 'invalid_request' });
      expect(response.body).not.toContain('尺码偏大');
      expect(harness.readAll('SELECT * FROM exchange_summaries')).toEqual([]);
      expect(harness.readAll('SELECT * FROM exchange_applications')).toEqual([]);
    });
  });

  it('说明不是字符串时按无效请求拒绝', async () => {
    await withHarness(async (harness) => {
      const { cookie } = await harness.claim();
      const interactionId = await reachReason(harness, cookie);
      const response = await harness.action(
        { type: 'exchange_reason', interactionId, value: 'other', reasonNote: 123 },
        { cookie }
      );
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ status: 'invalid_request' });
      expect(harness.readAll<{ step: string }>('SELECT step FROM exchange_flows'))
        .toEqual([{ step: 'reason' }]);
    });
  });

  it('说明超过 200 个码点被拒绝，恰好 200 个可提交', async () => {
    await withHarness(async (harness) => {
      const { cookie } = await harness.claim();
      const interactionId = await reachReason(harness, cookie);
      // 201 个码点必须被拒绝，错误文案不回显原文。
      const over = await harness.action(
        { type: 'exchange_reason', interactionId, value: 'other', reasonNote: '😀'.repeat(201) },
        { cookie }
      );
      expect(over.statusCode).toBe(400);
      expect(over.json()).toMatchObject({ status: 'invalid_request' });
      expect(over.json().message).not.toContain('😀');
      expect(over.json().message).toContain('200');
      expect(harness.readAll<{ step: string }>('SELECT step FROM exchange_flows'))
        .toEqual([{ step: 'reason' }]);

      // 恰好 200 个码点（400 个 UTF-16 单元）仍可提交，按码点而非代码单元计数。
      const ok = await harness.action(
        { type: 'exchange_reason', interactionId, value: 'other', reasonNote: '😀'.repeat(200) },
        { cookie }
      );
      expect(ok.json()).toMatchObject({ outcome: 'step', step: 'declaration' });
    });
  });

  it.each([
    ['手机号', '请联系 13812345678'],
    ['身份证号', '身份证 110101199003071234'],
    ['邮箱', '邮箱 test@example.com'],
    ['地址', '上海市浦东新区世纪大道100号'],
    ['订单号', '订单 SC-AB12CD34EF56']
  ])('包含%s的说明被拒绝且不回显原文', async (_label, note) => {
    await withHarness(async (harness) => {
      const { cookie } = await harness.claim();
      const interactionId = await reachReason(harness, cookie);
      const response = await harness.action(
        { type: 'exchange_reason', interactionId, value: 'other', reasonNote: note },
        { cookie }
      );
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ status: 'invalid_request' });
      for (const secret of [
        '13812345678', '110101199003071234', 'test@example.com',
        '上海市浦东新区', 'SC-AB12CD34EF56'
      ]) {
        expect(response.body).not.toContain(secret);
      }
      expect(harness.readAll<{ step: string }>('SELECT step FROM exchange_flows'))
        .toEqual([{ step: 'reason' }]);
      expect(harness.readAll('SELECT * FROM exchange_summaries')).toEqual([]);
      expect(harness.readAll('SELECT * FROM exchange_applications')).toEqual([]);
    });
  });

  it('刷新恢复后说明仍随摘要显示', async () => {
    await withHarness(async (harness) => {
      const { cookie } = await harness.claim();
      await submitNote(harness, cookie, '尺码偏大');

      const resumed = await harness.ask('继续换货', { cookie });
      expect(resumed.json()).toMatchObject({ outcome: 'step', step: 'declaration', reason: 'other' });
      const declarationId = resumed.json<{ interactionId: string }>().interactionId;
      const summary = await harness.action(
        { type: 'exchange_declaration', interactionId: declarationId, value: 'complete' },
        { cookie }
      );
      expect(summary.json()).toMatchObject({
        outcome: 'summary', summary: { reasonNote: '尺码偏大' }
      });
    });
  });

  it('重复确认只有一笔申请且回执说明一致', async () => {
    await withHarness(async (harness) => {
      const { cookie } = await harness.claim();
      const declarationId = await submitNote(harness, cookie, '尺码偏大');
      const summary = await harness.action(
        { type: 'exchange_declaration', interactionId: declarationId, value: 'complete' },
        { cookie }
      );
      const confirmationId = summary.json<{ confirmationId: string }>().confirmationId;
      const first = await harness.confirm({ confirmationId }, { cookie });
      const second = await harness.confirm({ confirmationId }, { cookie });
      expect(first.json()).toMatchObject({
        outcome: 'submitted', application: { reasonNote: '尺码偏大' }
      });
      expect(second.json()).toEqual(first.json());
      expect(harness.readAll('SELECT * FROM exchange_applications')).toHaveLength(1);
    });
  });
});

describe('换货中聊天框的新诉求不写入当前字段', () => {
  type Stage = 'reason' | 'declaration' | 'confirmation';

  async function reach(
    harness: Harness, cookie: string, stage: Stage
  ): Promise<{ interactionId: string; confirmationId?: string }> {
    const start = (await harness.ask('我想换货', { cookie })).json<{ interactionId: string }>();
    if (stage === 'reason') return start;
    const declaration = (await harness.ask('质量问题', { cookie }))
      .json<{ interactionId: string }>();
    if (stage === 'declaration') return declaration;
    const summary = await harness.ask('齐全', { cookie });
    return {
      interactionId: declaration.interactionId,
      confirmationId: summary.json<{ confirmationId: string }>().confirmationId
    };
  }

  it.each(['reason', 'declaration', 'confirmation'] as const)(
    '%s 阶段提退货只分类一次，提示先结束后原字段与进度保持不变',
    async (stage) => {
      const classify = vi.fn(async () => 'return_request' as const);
      const generate = { generate: vi.fn() };
      await withHarness(async (harness) => {
        const { cookie } = await harness.claim();
        const before = await reach(harness, cookie, stage);
        const question = stage === 'declaration'
          ? '配件齐全，帮我申请退货'
          : '帮我申请退货';
        const response = await harness.ask(question, { cookie });
        expect(response.json()).toMatchObject({ status: 'return_flow', outcome: 'notice' });
        expect(String(response.json().message)).toContain('先完成或取消');
        expect(classify).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ question, flowState: 'exchange' })
        );
        expect(generate.generate).not.toHaveBeenCalled();

        // 没有写入原因/申报，没有取消换货，也没有启动退货。
        expect(harness.readAll<{ step: string; reason: string | null; reason_note: string | null }>(
          'SELECT step, reason, reason_note FROM exchange_flows'
        )).toEqual([{
          step: stage,
          reason: stage === 'reason' ? null : 'quality',
          reason_note: null
        }]);
        // 原因和申报步骤的当前交互标识没有被轮换或撤销。
        if (stage !== 'confirmation') {
          expect(harness.readAll<{ interaction_id: string }>(
            'SELECT interaction_id FROM exchange_flows'
          )).toEqual([{ interaction_id: before.interactionId }]);
        }
        expect(harness.readAll('SELECT * FROM return_flows')).toEqual([]);
        expect(harness.readAll('SELECT * FROM return_applications')).toEqual([]);
        expect(harness.readAll('SELECT * FROM exchange_applications')).toEqual([]);

        // 原步骤下一轮仍可完成；确认阶段的原摘要未被撤销或续期。
        if (stage === 'reason') {
          expect((await harness.ask('质量问题', { cookie })).json()).toMatchObject({
            step: 'declaration', reason: 'quality'
          });
        } else if (stage === 'declaration') {
          expect((await harness.ask('齐全', { cookie })).json()).toMatchObject({
            outcome: 'summary'
          });
        } else {
          expect((await harness.ask('确认', { cookie })).json()).toMatchObject({
            status: 'exchange_flow', outcome: 'notice'
          });
          expect(
            (await harness.confirm({ confirmationId: before.confirmationId }, { cookie })).json()
          ).toMatchObject({ outcome: 'submitted' });
        }
        expect(classify).toHaveBeenCalledTimes(1);
      }, {
        config: { chatMode: 'deepseek', deepseekApiKey: 'sk-new-intent' },
        handoffClassifier: { classify },
        generate
      });
    }
  );

  it('申报步骤问政策时只分类一次，字段保持且无需重新发起', async () => {
    const classify = vi.fn(async () => 'policy' as const);
    const condition = FAQ_CORPUS.find((entry) => entry.id === 'faq-exchange-condition')!;
    await withHarness(async (harness) => {
      const { cookie } = await harness.claim();
      const declaration = await reachDeclaration(harness, cookie);
      const response = await harness.ask('配件不齐全还能退吗？', { cookie });
      expect(['answered', 'insufficient_evidence']).toContain(response.json().status);
      expect(classify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        question: '配件不齐全还能退吗？', flowState: 'exchange'
      }));
      expect(harness.readAll<{ step: string; reason: string }>(
        'SELECT step, reason FROM exchange_flows'
      )).toEqual([{ step: 'declaration', reason: 'quality' }]);

      const summary = await harness.action(
        { type: 'exchange_declaration', interactionId: declaration, value: 'complete' },
        { cookie }
      );
      expect(summary.json()).toMatchObject({ outcome: 'summary' });
    }, {
      config: {
        chatMode: 'deepseek', deepseekApiKey: 'sk-policy',
        retrievalStrategy: 'rule', policyAnswerChain: 'simplified'
      },
      handoffClassifier: { classify },
      generate: {
        generate: vi.fn(async () => ({
          status: 'answered' as const,
          faqId: condition.id,
          evidenceQuote: condition.excerpt,
          answer: condition.answer
        }))
      }
    });
  });
});

describe('重复发起换货接续当前进度（1.2）', () => {
  const repeatCommands = ['我要换货', '我想换货', '请帮我换货', '申请换货'];

  it.each(repeatCommands)('申报阶段说「%s」保留已选原因并轮换交互标识', async (command) => {
    await withHarness(async (harness) => {
      const { cookie } = await harness.claim();
      const oldId = await reachDeclaration(harness, cookie);

      const repeated = await harness.ask(command, { cookie });
      const body = repeated.json<{
        outcome: string; step: string; reason: string;
        interactionId: string; replacesInteractionId?: string;
      }>();
      expect(body).toMatchObject({
        status: 'exchange_flow', outcome: 'step', step: 'declaration', reason: 'quality'
      });
      expect(body.interactionId).not.toBe(oldId);
      // 服务端权威地指向刚失效的上一标识，供同页同一步迁移草稿；其它场景不生成。
      expect(body.replacesInteractionId).toBe(oldId);
      expect(harness.readAll<{ step: string; reason: string; interaction_id: string }>(
        'SELECT step, reason, interaction_id FROM exchange_flows'
      )).toEqual([{ step: 'declaration', reason: 'quality', interaction_id: body.interactionId }]);
      expect(harness.readAll('SELECT * FROM exchange_summaries')).toEqual([]);

      // 新卡可以推进，旧卡只重提示，不会让新卡失效。
      const stale = await harness.action(
        { type: 'exchange_declaration', interactionId: oldId, value: 'complete' },
        { cookie }
      );
      expect(stale.json<{ interactionId: string; replacesInteractionId?: string }>().interactionId)
        .toBe(body.interactionId);
      expect(stale.json().replacesInteractionId).toBeUndefined();
      const summary = await harness.action(
        { type: 'exchange_declaration', interactionId: body.interactionId, value: 'complete' },
        { cookie }
      );
      expect(summary.json()).toMatchObject({ outcome: 'summary', summary: { reason: 'quality' } });
    });
  });

  it('原因阶段重复发起仍停在原因步骤且只保留一张可操作卡', async () => {
    await withHarness(async (harness) => {
      const { cookie } = await harness.claim();
      const first = (await harness.ask('我想换货', { cookie }))
        .json<{ interactionId: string }>();
      const second = (await harness.ask('我要换货', { cookie }))
        .json<{ interactionId: string; replacesInteractionId?: string; step: string }>();
      expect(second.step).toBe('reason');
      expect(second.interactionId).not.toBe(first.interactionId);
      expect(second.replacesInteractionId).toBe(first.interactionId);
      // 同一访客始终只有一段进度；旧按钮只重问当前步骤，不生成第二份摘要。
      expect(harness.readAll('SELECT * FROM exchange_flows')).toHaveLength(1);
      const stale = await harness.action(
        { type: 'exchange_reason', interactionId: first.interactionId, value: 'quality' },
        { cookie }
      );
      expect(stale.json<{ interactionId: string }>().interactionId).toBe(second.interactionId);
      expect(harness.readAll('SELECT * FROM exchange_summaries')).toEqual([]);
    });
  });

  it.each(['继续换货', '继续换货吧', '麻烦继续换货'])('「%s」与重复发起都接续且不重置原因', async (instruction) => {
    await withHarness(async (harness) => {
      const { cookie } = await harness.claim();
      const oldId = await reachDeclaration(harness, cookie);
      const resumed = await harness.ask(instruction, { cookie });
      expect(resumed.json()).toMatchObject({
        outcome: 'step', step: 'declaration', reason: 'quality'
      });
      expect(resumed.json<{ replacesInteractionId?: string }>().replacesInteractionId).toBe(oldId);
    });
  });

  it('已提交后重复发起只返回原回执，不重开办理', async () => {
    await withHarness(async (harness) => {
      const { cookie, orderId } = await harness.claim();
      await reachSummary(harness, cookie, orderId);
      const confirmationId = harness.readAll<{ confirmation_id: string }>(
        'SELECT confirmation_id FROM exchange_summaries'
      )[0]!.confirmation_id;
      const submitted = await harness.confirm({ confirmationId }, { cookie });
      expect(submitted.json()).toMatchObject({ outcome: 'submitted' });

      for (const command of ['我要换货', '继续换货']) {
        const again = await harness.ask(command, { cookie });
        expect(again.json()).toMatchObject({
          status: 'exchange_flow', outcome: 'already_submitted',
          application: { status: 'submitted' }
        });
      }
      expect(harness.readAll('SELECT * FROM exchange_applications')).toHaveLength(1);
      expect(harness.readAll('SELECT * FROM exchange_flows')).toEqual([]);
    });
  });

  it('模型识别为换货时接续当前步骤，不按原句重置', async () => {
    const classify = vi.fn(async () => 'exchange' as const);
    const generate = { generate: vi.fn() };
    await withHarness(async (harness) => {
      const { cookie } = await harness.claim();
      const oldId = await reachDeclaration(harness, cookie);
      const question = '我还是想办理这个换货手续';
      const response = await harness.ask(question, { cookie });
      expect(classify).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ question, flowState: 'exchange' })
      );
      expect(generate.generate).not.toHaveBeenCalled();
      const body = response.json<{
        outcome: string; step: string; reason: string;
        interactionId: string; replacesInteractionId?: string;
      }>();
      expect(body).toMatchObject({
        status: 'exchange_flow', outcome: 'step', step: 'declaration', reason: 'quality'
      });
      expect(body.interactionId).not.toBe(oldId);
      expect(body.replacesInteractionId).toBe(oldId);
      expect(harness.readAll<{ step: string; reason: string }>(
        'SELECT step, reason FROM exchange_flows'
      )).toEqual([{ step: 'declaration', reason: 'quality' }]);
    }, {
      config: { chatMode: 'deepseek', deepseekApiKey: 'sk-model-exchange' },
      handoffClassifier: { classify },
      generate
    });
  });

  it('分类期间另一页取消并重开同单，迟到结果不得替换新卡', async () => {
    let harnessRef!: Harness;
    let cookie = '';
    let newCardId = '';
    const classify = vi.fn(async () => {
      // 模拟另一页在分类返回前取消并重开同一订单，记下重开后的新卡标识。
      await harnessRef.ask('取消换货', { cookie });
      const restarted = await harnessRef.ask('我想换货', { cookie });
      newCardId = restarted.json<{ interactionId: string }>().interactionId;
      return 'exchange' as const;
    });
    const generate = { generate: vi.fn() };
    await withHarness(async (harness) => {
      harnessRef = harness;
      const claimed = await harness.claim();
      cookie = claimed.cookie;
      await reachDeclaration(harness, cookie);
      const question = '还是想办理这个换货手续';
      const late = await harness.ask(question, { cookie });
      const body = late.json<{
        step: string; interactionId: string; replacesInteractionId?: string;
      }>();
      // 迟到结果只展示当前步骤，不轮换新卡标识、不产生草稿迁移关系。
      expect(body.step).toBe('reason');
      expect(body.interactionId).toBe(newCardId);
      expect(body.replacesInteractionId).toBeUndefined();
      // 新卡仍可推进，未被旧结果替换。
      const advanced = await harness.action(
        { type: 'exchange_reason', interactionId: newCardId, value: 'quality' },
        { cookie }
      );
      expect(advanced.json()).toMatchObject({ outcome: 'step', step: 'declaration', reason: 'quality' });
    }, {
      config: { chatMode: 'deepseek', deepseekApiKey: 'sk-late-exchange' },
      handoffClassifier: { classify },
      generate
    });
    expect(classify).toHaveBeenCalledTimes(1);
  });
});

describe('旧预览入口与聊天进度不互相覆盖（1.2）', () => {
  const validPreview = (orderId: string) => ({
    orderId,
    reason: 'quality',
    declaration: {
      itemIntact: true, accessoriesComplete: true,
      originalPackaging: true, giftComplete: true
    }
  });

  it('没有聊天办理进度时旧预览接口仍可使用', async () => {
    await withHarness(async (harness) => {
      const { cookie, orderId } = await harness.claim();
      const preview = await harness.preview(validPreview(orderId), { cookie });
      expect(preview.json()).toMatchObject({ status: 'exchange_preview', outcome: 'eligible' });
      expect(harness.readAll('SELECT * FROM exchange_flows')).toEqual([]);
    });
  });

  it('同单聊天办理中旧预览不得替换摘要，提示先继续或取消', async () => {
    await withHarness(async (harness) => {
      const { cookie, orderId } = await harness.claim();
      const started = (await harness.ask('我想换货', { cookie }))
        .json<{ interactionId: string }>();
      const preview = await harness.preview(validPreview(orderId), { cookie });
      expect(preview.json()).toMatchObject({ status: 'exchange_preview' });
      expect(preview.json().outcome).not.toBe('eligible');
      expect(String(preview.json().message ?? '')).toMatch(/继续|取消/);
      // 聊天进度与摘要均未被旧入口覆盖。
      expect(harness.readAll<{ step: string; interaction_id: string }>(
        'SELECT step, interaction_id FROM exchange_flows'
      )).toEqual([{ step: 'reason', interaction_id: started.interactionId }]);
      expect(harness.readAll('SELECT * FROM exchange_summaries')).toEqual([]);
    });
  });

  it('取消聊天办理后旧预览恢复原契约', async () => {
    await withHarness(async (harness) => {
      const { cookie, orderId } = await harness.claim();
      await harness.ask('我想换货', { cookie });
      await harness.ask('取消换货', { cookie });
      const preview = await harness.preview(validPreview(orderId), { cookie });
      expect(preview.json()).toMatchObject({ outcome: 'eligible' });
    });
  });
});

/** 2.4：返回修改原因后重新核对。动作只带一个失效标识，不带任何新字段。 */
describe('返回修改原因后重新核对再提交（2.4）', () => {
  /** 用卡片动作提交「其他原因」和说明，停在商品申报。 */
  async function otherDeclaration(harness: Harness, cookie: string, note: string): Promise<{
    reasonId: string;
    declarationId: string;
  }> {
    const start = (await harness.ask('我想换货', { cookie }))
      .json<{ interactionId: string }>();
    const reason = await harness.action(
      { type: 'exchange_reason', interactionId: start.interactionId, value: 'other', reasonNote: note },
      { cookie }
    );
    expect(reason.json()).toMatchObject({ outcome: 'step', step: 'declaration', reason: 'other' });
    return {
      reasonId: start.interactionId,
      declarationId: reason.json<{ interactionId: string }>().interactionId
    };
  }

  /** 用卡片动作完成申报，停在待确认摘要。 */
  async function declare(harness: Harness, cookie: string, declarationId: string) {
    const response = await harness.action(
      { type: 'exchange_declaration', interactionId: declarationId, value: 'complete' },
      { cookie }
    );
    expect(response.json()).toMatchObject({ outcome: 'summary' });
    return response.json<{ confirmationId: string; summary: Record<string, unknown> }>();
  }

  /** 直接构造带原始字段的请求，用于验证夹带字段不会被 zod 静默剥离。 */
  function rawAction(harness: Harness, cookie: string, action: unknown) {
    return harness.app.inject({
      method: 'POST', url: '/api/chat',
      headers: { host: HOST, origin: ORIGIN, cookie },
      payload: { action }
    });
  }

  it('从申报卡返回修改：零分类零生成，旧申报和新原因卡都不再可用', async () => {
    const classify = vi.fn(async () => 'exchange' as const);
    const generate = { generate: vi.fn(async () => ({ status: 'insufficient_evidence' as const })) };
    await withHarness(async (harness) => {
      const { cookie } = await harness.claim();
      const { declarationId } = await otherDeclaration(harness, cookie, '尺码偏大');

      // 只统计修改动作本身：办理仍可通过卡片路径完成，不触发模型分流或生成。
      classify.mockClear();
      generate.generate.mockClear();
      const edited = await harness.action(
        { type: 'exchange_edit_reason', interactionId: declarationId },
        { cookie }
      );
      expect(edited.json()).toMatchObject({
        status: 'exchange_flow', outcome: 'step', step: 'reason'
      });
      expect(edited.json()).not.toHaveProperty('reason');
      expect(edited.json()).not.toHaveProperty('reasonNote');
      // 返回修改不是同一步接续，不能携带草稿迁移关系。
      expect(edited.json()).not.toHaveProperty('replacesInteractionId');
      expect(classify).not.toHaveBeenCalled();
      expect(generate.generate).not.toHaveBeenCalled();

      const newId = edited.json<{ interactionId: string }>().interactionId;
      expect(newId).not.toBe(declarationId);
      expect(harness.readAll<{ step: string; reason: string | null; reason_note: string | null }>(
        'SELECT step, reason, reason_note FROM exchange_flows'
      )).toEqual([{ step: 'reason', reason: null, reason_note: null }]);
      expect(harness.readAll<{ item_intact: number }>(
        'SELECT item_intact FROM exchange_flows'
      )).toEqual([{ item_intact: 0 }]);
      expect(harness.readAll('SELECT * FROM exchange_summaries')).toEqual([]);
      expect(harness.readAll('SELECT * FROM exchange_applications')).toEqual([]);

      // 旧申报按钮回到当前原因卡，不能写入摘要；旧原因标识同样失效。
      const stale = await harness.action(
        { type: 'exchange_declaration', interactionId: declarationId, value: 'complete' },
        { cookie }
      );
      expect(stale.json()).toMatchObject({ outcome: 'step', step: 'reason', interactionId: newId });
      expect(harness.readAll('SELECT * FROM exchange_summaries')).toEqual([]);
    }, {
      config: { chatMode: 'deepseek', deepseekApiKey: 'sk-edit-reason' },
      handoffClassifier: { classify },
      generate
    });
  });

  it('从有效摘要返回修改：旧摘要作废、旧确认不得写入，新原因重算说明与运费', async () => {
    await withHarness(async (harness) => {
      const { cookie } = await harness.claim();
      const { declarationId } = await otherDeclaration(harness, cookie, '尺码偏大');
      const summary = await declare(harness, cookie, declarationId);
      expect(summary.summary).toMatchObject({
        reasonNote: '尺码偏大', shipping: { borneBy: 'customer' }
      });

      const edited = await harness.action(
        { type: 'exchange_edit_reason', confirmationId: summary.confirmationId },
        { cookie }
      );
      expect(edited.json()).toMatchObject({ outcome: 'step', step: 'reason' });
      expect(edited.json()).not.toHaveProperty('reason');
      expect(edited.json()).not.toHaveProperty('reasonNote');
      const newId = edited.json<{ interactionId: string }>().interactionId;
      expect(harness.readAll<{ step: string; reason: string | null; reason_note: string | null; confirmation_id: string | null; expires_at: number | null }>(
        'SELECT step, reason, reason_note, confirmation_id, expires_at FROM exchange_flows'
      )).toEqual([{ step: 'reason', reason: null, reason_note: null, confirmation_id: null, expires_at: null }]);
      expect(harness.readAll<{ superseded: number }>(
        'SELECT COUNT(*) AS superseded FROM exchange_summaries WHERE confirmation_id = ? AND superseded_at IS NOT NULL',
        summary.confirmationId
      )).toEqual([{ superseded: 1 }]);

      // 旧确认只得到失效结果，没有任何申请写入。
      const staleConfirm = await harness.confirm({ confirmationId: summary.confirmationId }, { cookie });
      expect(['superseded', 'invalid_confirmation']).toContain(staleConfirm.json().outcome);
      expect(staleConfirm.json()).not.toHaveProperty('application');
      expect(harness.readAll('SELECT * FROM exchange_applications')).toEqual([]);

      // 新问题从零核对：质量问题清除原说明，运费改由商家承担。
      const reason = await harness.action(
        { type: 'exchange_reason', interactionId: newId, value: 'quality' },
        { cookie }
      );
      expect(reason.json()).toMatchObject({ outcome: 'step', step: 'declaration', reason: 'quality' });
      const next = await declare(harness, cookie, reason.json<{ interactionId: string }>().interactionId);
      expect(next.summary).toMatchObject({ reason: 'quality', shipping: { borneBy: 'merchant' } });
      expect(next.summary).not.toHaveProperty('reasonNote');
      const confirmed = await harness.confirm({ confirmationId: next.confirmationId }, { cookie });
      expect(confirmed.json()).toMatchObject({ outcome: 'submitted' });
      expect(confirmed.json().application).not.toHaveProperty('reasonNote');
      expect(harness.readAll('SELECT * FROM exchange_applications')).toHaveLength(1);
    });
  });

  it('修改说明后再次申报只保留新说明', async () => {
    await withHarness(async (harness) => {
      const { cookie } = await harness.claim();
      const { declarationId } = await otherDeclaration(harness, cookie, '旧说明');
      const summary = await declare(harness, cookie, declarationId);
      const edited = await harness.action(
        { type: 'exchange_edit_reason', confirmationId: summary.confirmationId },
        { cookie }
      );
      const reasonId = edited.json<{ interactionId: string }>().interactionId;
      const reason = await harness.action(
        { type: 'exchange_reason', interactionId: reasonId, value: 'other', reasonNote: '新说明' },
        { cookie }
      );
      const next = await declare(harness, cookie, reason.json<{ interactionId: string }>().interactionId);
      expect(next.summary).toMatchObject({
        reason: 'other', reasonNote: '新说明', shipping: { borneBy: 'customer' }
      });
      const confirmed = await harness.confirm({ confirmationId: next.confirmationId }, { cookie });
      expect(confirmed.json().application).toMatchObject({ reasonNote: '新说明' });
      expect(harness.readAll<{ reason_note: string | null }>(
        'SELECT reason_note FROM exchange_applications'
      )).toEqual([{ reason_note: '新说明' }]);
    });
  });

  it('确认先成功时返回修改不能重新开启，历史操作只显示同一回执', async () => {
    await withHarness(async (harness) => {
      const { cookie, orderId } = await harness.claim();
      const { declarationId } = await otherDeclaration(harness, cookie, '尺码偏大');
      const summary = await declare(harness, cookie, declarationId);
      const submitted = await harness.confirm({ confirmationId: summary.confirmationId }, { cookie });
      const applicationId = submitted.json<{ application: { applicationId: string } }>()
        .application.applicationId;

      const edited = await harness.action(
        { type: 'exchange_edit_reason', confirmationId: summary.confirmationId },
        { cookie }
      );
      expect(edited.json()).toMatchObject({
        status: 'exchange_flow', outcome: 'already_submitted', application: { applicationId }
      });
      // 提交后重试旧确认或再说「我要换货」都只回读同一笔申请。
      expect((await harness.confirm({ confirmationId: summary.confirmationId }, { cookie })).json()
        .application).toMatchObject({ applicationId });
      expect((await harness.ask('我要换货', { cookie })).json()).toMatchObject({
        outcome: 'already_submitted', application: { applicationId }
      });
      expect((await harness.action(
        { type: 'exchange_edit_reason', interactionId: declarationId }, { cookie }
      )).json()).toMatchObject({ outcome: 'already_submitted', application: { applicationId } });
      expect((await harness.ask(`查订单 ${orderId}`, { cookie })).json()).toMatchObject({
        outcome: 'found', exchange: { applicationId }
      });
      expect(harness.readAll('SELECT * FROM exchange_applications')).toHaveLength(1);
      expect(harness.readAll('SELECT * FROM exchange_flows')).toEqual([]);
    });
  });

  it('修改先成功时并发到达的旧确认不能写入', async () => {
    await withHarness(async (harness) => {
      const { cookie } = await harness.claim();
      const { declarationId } = await otherDeclaration(harness, cookie, '尺码偏大');
      const summary = await declare(harness, cookie, declarationId);

      // 修改先落到写事务，随后到达的确认只能得到失效结果。
      // 摘要生成时交互标识已轮换，此处必须用摘要上的确认标识撤回。
      const edited = await harness.action(
        { type: 'exchange_edit_reason', confirmationId: summary.confirmationId },
        { cookie }
      );
      expect(edited.json()).toMatchObject({ outcome: 'step', step: 'reason' });
      const confirmed = await harness.confirm({ confirmationId: summary.confirmationId }, { cookie });
      expect(['superseded', 'invalid_confirmation']).toContain(confirmed.json().outcome);
      expect(harness.readAll('SELECT * FROM exchange_applications')).toEqual([]);

      // 同时到达时也只有先提交的一方生效，不能出现第二笔摘要或申请。
      // 退回后停在原因步骤，须重新选原因再申报（原原因不自动带入）。
      const reReason = await harness.action(
        { type: 'exchange_reason', interactionId: edited.json<{ interactionId: string }>().interactionId, value: 'quality' },
        { cookie }
      );
      expect(reReason.json()).toMatchObject({ outcome: 'step', step: 'declaration' });
      const again = await declare(harness, cookie, reReason.json<{ interactionId: string }>().interactionId);
      const [raceEdit, raceConfirm] = await Promise.all([
        harness.action({ type: 'exchange_edit_reason', confirmationId: again.confirmationId }, { cookie }),
        harness.confirm({ confirmationId: again.confirmationId }, { cookie })
      ]);
      expect(['step', 'already_submitted']).toContain(raceEdit.json().outcome);
      expect(['superseded', 'invalid_confirmation', 'submitted']).toContain(raceConfirm.json().outcome);
      expect(harness.readAll('SELECT * FROM exchange_applications').length).toBeLessThanOrEqual(1);
    });
  });

  it('修改动作不带原因说明，两个标识必须严格二选一且不通过文本触发', async () => {
    await withHarness(async (harness) => {
      const { cookie } = await harness.claim();
      const { declarationId } = await otherDeclaration(harness, cookie, '尺码偏大');
      const summary = await declare(harness, cookie, declarationId);

      // zod 会剥掉未声明字段，入口必须按原始报文拒绝夹带，避免静默当成功。
      const withNote = await rawAction(harness, cookie, {
        type: 'exchange_edit_reason', interactionId: declarationId, reasonNote: '塞入说明'
      });
      expect(withNote.statusCode).toBe(400);
      expect(withNote.json()).toMatchObject({ status: 'invalid_request' });
      const withValue = await rawAction(harness, cookie, {
        type: 'exchange_edit_reason', confirmationId: summary.confirmationId, value: 'quality'
      });
      expect(withValue.statusCode).toBe(400);
      const bothIds = await rawAction(harness, cookie, {
        type: 'exchange_edit_reason', interactionId: declarationId,
        confirmationId: summary.confirmationId
      });
      expect(bothIds.statusCode).toBe(400);
      const neither = await rawAction(harness, cookie, { type: 'exchange_edit_reason' });
      expect(neither.statusCode).toBe(400);

      // 自由文本不是修改入口：进度与摘要保持不变。
      expect((await harness.ask('返回修改原因', { cookie })).json()).not.toMatchObject({
        outcome: 'step', step: 'reason'
      });
      expect(harness.readAll<{ step: string; reason: string | null }>(
        'SELECT step, reason FROM exchange_flows'
      )).toEqual([{ step: 'confirmation', reason: 'other' }]);
      expect(harness.readAll<{ confirmation_id: string; superseded_at: number | null }>(
        'SELECT confirmation_id, superseded_at FROM exchange_summaries'
      )).toEqual([{ confirmation_id: summary.confirmationId, superseded_at: null }]);
    });
  });
});

describe('说明在旧按钮、跨访客与过期入口后不被改写（2.3）', () => {
  const marker = 'SYNTH-MARK-141-尺码偏大';

  /** 提交带标记的原因，返回原因动作与申报步骤的交互标识。 */
  async function reasonWithNote(harness: Harness, cookie: string) {
    const started = await harness.ask('我想换货', { cookie });
    const reasonId = started.json<{ interactionId: string }>().interactionId;
    const response = await harness.action(
      { type: 'exchange_reason', interactionId: reasonId, value: 'other', reasonNote: marker },
      { cookie }
    );
    expect(response.json()).toMatchObject({ step: 'declaration', reason: 'other' });
    return { reasonId, declarationId: response.json<{ interactionId: string }>().interactionId };
  }

  it('旧标识重放、跨页续办与跨访客按钮都不覆盖已记录的说明', async () => {
    await withHarness(async (harness) => {
      const { cookie, orderId } = await harness.claim();
      const { reasonId, declarationId } = await reasonWithNote(harness, cookie);
      expect(harness.readAll<{ reason_note: string | null }>(
        'SELECT reason_note FROM exchange_flows'
      )).toEqual([{ reason_note: marker }]);

      // 同一原因按钮迟到：步骤已推进，旧标识不能改写说明。
      const replay = await harness.action(
        { type: 'exchange_reason', interactionId: reasonId, value: 'other', reasonNote: 'SYNTH-REPLAY-141' },
        { cookie }
      );
      expect(replay.json()).toMatchObject({ outcome: 'step', step: 'declaration' });
      // 另一页重复诉求轮换标识，旧页按钮随之失效。
      const resumed = await harness.ask('我要换货', { cookie });
      expect(resumed.json()).toMatchObject({ step: 'declaration', reasonNote: marker });
      const late = await harness.action(
        { type: 'exchange_declaration', interactionId: declarationId, value: 'incomplete' },
        { cookie }
      );
      expect(late.json()).toMatchObject({ outcome: 'step', step: 'declaration' });
      expect(harness.readAll<{ reason_note: string | null }>(
        'SELECT reason_note FROM exchange_flows'
      )).toEqual([{ reason_note: marker }]);

      // 其他访客拿不到原进度，也不能写入自己的办理。
      const other = await harness.claim();
      const stranger = await harness.action(
        { type: 'exchange_declaration', interactionId: declarationId, value: 'complete' },
        { cookie: other.cookie }
      );
      expect(stranger.json()).not.toMatchObject({ outcome: 'summary' });
      expect(harness.readAll('SELECT * FROM exchange_flows')).toHaveLength(1);
      expect(JSON.stringify(stranger.json())).not.toContain(marker);

      // 当前卡仍能正常完成，说明随摘要与申请保留。
      const current = resumed.json<{ interactionId: string }>().interactionId;
      const summary = await harness.action(
        { type: 'exchange_declaration', interactionId: current, value: 'complete' },
        { cookie }
      );
      expect(summary.json()).toMatchObject({ outcome: 'summary', summary: { reasonNote: marker } });
      const confirmed = await harness.confirm(
        { confirmationId: summary.json<{ confirmationId: string }>().confirmationId },
        { cookie }
      );
      expect(confirmed.json()).toMatchObject({ outcome: 'submitted', application: { reasonNote: marker } });
      const receipt = await harness.ask(`查订单 ${orderId}`, { cookie });
      expect(receipt.json()).toMatchObject({ exchange: { reasonNote: marker } });
    });
  });

  it('含说明的摘要过期后不能提交，过期确认不泄露说明', async () => {
    let now = NOW;
    await withHarness(async (harness) => {
      const { cookie } = await harness.claim();
      const { declarationId } = await reasonWithNote(harness, cookie);
      const summary = await harness.action(
        { type: 'exchange_declaration', interactionId: declarationId, value: 'complete' },
        { cookie }
      );
      const confirmationId = summary.json<{ confirmationId: string }>().confirmationId;
      expect(summary.json()).toMatchObject({ outcome: 'summary', summary: { reasonNote: marker } });

      now += 11 * 60 * 1000;
      const stale = await harness.confirm({ confirmationId }, { cookie });
      expect(stale.json()).toMatchObject({ outcome: 'expired' });
      expect(stale.json()).not.toHaveProperty('application');
      expect(JSON.stringify(stale.json())).not.toContain(marker);
      expect(harness.readAll('SELECT * FROM exchange_applications')).toEqual([]);
      expect(harness.readAll<{ reason_note: string | null }>(
        'SELECT reason_note FROM exchange_summaries'
      )).toEqual([{ reason_note: marker }]);
    }, { now: () => now });
  });

  it('摘要过期后陈旧按钮只提示失效，明确「我要换货」才恢复为原因步骤', async () => {
    // 验收重开缺陷 C：过期摘要不能再返回可点确认；陈旧按钮可只给过期提示，
    // 但下一次明确发起必须给出可执行路径，且旧确认与旧说明一并作废。
    let now = NOW;
    await withHarness(async (harness) => {
      const { cookie, orderId } = await harness.claim();
      const { declarationId } = await reasonWithNote(harness, cookie);
      const summary = await harness.action(
        { type: 'exchange_declaration', interactionId: declarationId, value: 'complete' },
        { cookie }
      );
      const confirmationId = summary.json<{ confirmationId: string }>().confirmationId;
      expect(summary.json()).toMatchObject({ outcome: 'summary', summary: { reasonNote: marker } });
      const before = harness.readAll<{
        interaction_id: string; flow_trace_id: string; expires_at: number;
      }>('SELECT interaction_id, flow_trace_id, expires_at FROM exchange_flows')[0]!;

      now += 11 * 60 * 1000;

      // 旧页面残留的申报按钮重放：只得到带生命周期原因的过期提示，不自动重办。
      const staleButton = await harness.action(
        { type: 'exchange_declaration', interactionId: declarationId, value: 'complete' },
        { cookie }
      );
      expect(staleButton.json()).toMatchObject({
        outcome: 'notice', lifecycleReason: 'expired'
      });
      expect(staleButton.json()).not.toHaveProperty('confirmationId');
      expect(harness.readAll<{ superseded_at: number | null; reason_note: string | null }>(
        'SELECT superseded_at, reason_note FROM exchange_summaries'
      )).toEqual([{ superseded_at: null, reason_note: marker }]);
      expect(harness.readAll('SELECT * FROM exchange_applications')).toEqual([]);

      // 明确再次发起：回到可操作的原因步骤，不迁移旧草稿、不延长旧截止时间。
      const recovered = await harness.ask('我要换货', { cookie });
      const body = recovered.json<{
        outcome: string; step: string; orderId: string; interactionId: string;
        options: string[]; message: string;
      }>();
      expect(recovered.statusCode, recovered.body).toBe(200);
      expect(body).toMatchObject({ outcome: 'step', step: 'reason', orderId });
      expect(body.options).toEqual(['质量问题', '其他原因']);
      expect(String(body.message)).toContain('重新选择换货原因');
      expect(body).not.toHaveProperty('replacesInteractionId');
      expect(body).not.toHaveProperty('confirmationId');
      expect(body).not.toHaveProperty('summary');
      expect(JSON.stringify(body)).not.toContain(marker);
      expect(body.interactionId).not.toBe(before.interaction_id);

      const summaries = harness.readAll<{
        confirmation_id: string; superseded_at: number | null; reason_note: string | null;
        expires_at: number;
      }>('SELECT confirmation_id, superseded_at, reason_note, expires_at FROM exchange_summaries');
      expect(summaries).toHaveLength(1);
      expect(summaries[0]).toMatchObject({
        confirmation_id: confirmationId,
        reason_note: null,
        expires_at: before.expires_at
      });
      expect(summaries[0]!.superseded_at).not.toBeNull();
      const flow = harness.readAll<{
        step: string; reason: string | null; reason_note: string | null;
        confirmation_id: string | null; expires_at: number | null;
        interaction_id: string; flow_trace_id: string;
      }>('SELECT * FROM exchange_flows')[0]!;
      expect(flow).toMatchObject({
        step: 'reason', reason: null, reason_note: null,
        confirmation_id: null, expires_at: null,
        interaction_id: body.interactionId
      });
      expect(flow.flow_trace_id).not.toBe(before.flow_trace_id);
      expect(harness.readAll('SELECT * FROM exchange_applications')).toEqual([]);

      // 旧确认不可再用；旧说明不进入失效响应。
      const stale = await harness.confirm({ confirmationId }, { cookie });
      expect(stale.json()).toMatchObject({ outcome: 'superseded' });
      expect(stale.json()).not.toHaveProperty('application');
      expect(JSON.stringify(stale.json())).not.toContain(marker);
      expect(harness.readAll('SELECT * FROM exchange_applications')).toEqual([]);

      // 重新选择原因并申报，只生成一笔带新说明的申请。
      const newNote = 'SYNTH-MARK-P2-新说明';
      const newReason = await harness.action(
        { type: 'exchange_reason', interactionId: body.interactionId, value: 'other', reasonNote: newNote },
        { cookie }
      );
      expect(newReason.json()).toMatchObject({ outcome: 'step', step: 'declaration', reason: 'other' });
      const newSummary = await harness.action(
        {
          type: 'exchange_declaration',
          interactionId: newReason.json<{ interactionId: string }>().interactionId,
          value: 'complete'
        },
        { cookie }
      );
      expect(newSummary.json()).toMatchObject({ outcome: 'summary', summary: { reasonNote: newNote } });
      const submitted = await harness.confirm(
        { confirmationId: newSummary.json<{ confirmationId: string }>().confirmationId },
        { cookie }
      );
      expect(submitted.json()).toMatchObject({ outcome: 'submitted', application: { reasonNote: newNote } });
      expect(harness.readAll('SELECT * FROM exchange_applications')).toHaveLength(1);
      expect(harness.readAll<{ reason_note: string | null }>(
        'SELECT reason_note FROM exchange_applications'
      )).toEqual([{ reason_note: newNote }]);
      const receipt = await harness.ask(`查订单 ${orderId}`, { cookie });
      expect(receipt.json()).toMatchObject({ exchange: { reasonNote: newNote } });
      expect(JSON.stringify(receipt.json())).not.toContain(marker);
    }, { now: () => now });
  });

  it('过期摘要明确「继续换货」同样恢复到原因步骤且不写申请', async () => {
    let now = NOW;
    await withHarness(async (harness) => {
      const { cookie, orderId } = await harness.claim();
      const { declarationId } = await reasonWithNote(harness, cookie);
      const summary = await harness.action(
        { type: 'exchange_declaration', interactionId: declarationId, value: 'complete' },
        { cookie }
      );
      const confirmationId = summary.json<{ confirmationId: string }>().confirmationId;

      now += 11 * 60 * 1000;
      const resumed = await harness.ask('继续换货', { cookie });
      expect(resumed.json()).toMatchObject({
        outcome: 'step', step: 'reason', orderId
      });
      expect(resumed.json().options).toEqual(['质量问题', '其他原因']);
      expect(resumed.json()).not.toHaveProperty('replacesInteractionId');
      expect(JSON.stringify(resumed.json())).not.toContain(marker);
      expect(harness.readAll<{ reason_note: string | null; superseded_at: number | null }>(
        'SELECT reason_note, superseded_at FROM exchange_summaries'
      )).toEqual([{ reason_note: null, superseded_at: expect.any(Number) }]);
      expect(harness.readAll('SELECT * FROM exchange_applications')).toEqual([]);

      const stale = await harness.confirm({ confirmationId }, { cookie });
      expect(stale.json()).toMatchObject({ outcome: 'superseded' });
      expect(JSON.stringify(stale.json())).not.toContain(marker);
    }, { now: () => now });
  });
});
