// 3.1 双入口对照验证：同一句「帮我申请退货」在卡片说明与聊天框的两条路径。
// 受控本地口径：内存隔离的 SQLite 文件 + 假分类器 + 假生成器，真实 HTTP 入口。
// 版本/样本/通过条件/延迟预算在对照前冻结，见下方 FROZEN 常量与 verification.md。
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { performance } from 'node:perf_hooks';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/server/app';
import type { ServerConfig } from '../src/server/config';
import type { IntentClassifier } from '../src/server/chat/handoff';
import type { DeepSeekGenerator } from '../src/server/deepseek/client';
import type { DemoSessionResponse } from '../src/shared/orders';
import { chatStreamEventSchema } from '../src/shared/chat-stream';
import { removeTempDir } from './support/temp';

/* ------------------------------------------------------------------ *
 * 冻结条件（对照前锁定；修改需重新冻结并更新 verification.md）
 * ------------------------------------------------------------------ */
const FROZEN = {
  candidateHead: '46032f2',
  freezeDate: '2026-12-18',
  /** 两条路径使用完全相同的句子。 */
  sentence: '帮我申请退货',
  /** 受控本地 P95 预算；真实模型预算未授权，不适用。 */
  latencyBudgetMs: 2000,
  /** 每条路径的本地计时样本数（冻结）。 */
  latencySamples: 20
} as const;

/**
 * 冻结样本集：id 稳定，路径与用途固定。评测方在受控口径下运行这一组。
 * id 用于对照表分母，text 是唯一输入，不追加正则或同义词变体。
 */
const FROZEN_SAMPLES = [
  { id: 'CARD-NOTE-01', path: 'card-note', text: FROZEN.sentence, use: '卡片说明字段，reason=other' },
  { id: 'CHAT-RETURN-01', path: 'chat', text: FROZEN.sentence, use: '聊天框，原因步骤退货诉求' },
  { id: 'CHAT-RETURN-02', path: 'chat', text: '配件齐全，帮我申请退货', use: '聊天框，申报步骤退货诉求' },
  { id: 'CHAT-OPTION-01', path: 'chat', text: '质量问题', use: '对照：明确选项，零分类' },
  { id: 'CHAT-OPTION-02', path: 'chat', text: '齐全', use: '对照：明确选项，零分类' },
  { id: 'CHAT-RESUME-01', path: 'chat', text: '继续换货', use: '对照：续办表达，恢复当前步骤' }
] as const;

/** 汇总给 verification.md 使用的受控实测记录，结尾由 afterAll 输出。 */
const RECORD: Record<string, any> = {};

const HOST = 'shopcare.test';
const ORIGIN = `http://${HOST}`;
/** 2026-11-26 18:00（Asia/Shanghai），与既有换货测试一致。 */
const NOW = Date.UTC(2026, 10, 26, 10, 0, 0);

interface Harness {
  app: FastifyInstance;
  databasePath: string;
  claim: () => Promise<{ cookie: string; orderId: string }>;
  ask: (question: string, headers?: Record<string, string | undefined>) => Promise<LightMyRequestResponse>;
  askStream: (question: string, headers?: Record<string, string | undefined>) => Promise<LightMyRequestResponse>;
  action: (action: unknown, headers?: Record<string, string | undefined>) => Promise<LightMyRequestResponse>;
  confirm: (payload: unknown, headers?: Record<string, string | undefined>) => Promise<LightMyRequestResponse>;
  readAll: <T>(sql: string, ...params: unknown[]) => T[];
}

function readCookie(response: LightMyRequestResponse): string {
  const raw = response.headers['set-cookie'];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (!value) throw new Error('响应没有设置演示会话 Cookie');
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
      if (value === undefined) delete merged[key];
      else merged[key] = value;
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
    askStream(question, extra = {}) {
      return app.inject({
        method: 'POST',
        url: '/api/chat/stream',
        headers: headers({ accept: 'text/event-stream', ...extra }),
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
    confirm(payload, extra = {}) {
      return app.inject({
        method: 'POST',
        url: '/api/exchange/confirm',
        headers: headers(extra),
        payload: payload as object
      });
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
    generate?: DeepSeekGenerator;
    handoffClassifier?: IntentClassifier;
    now?: () => number;
  } = {}
): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), 'shopcare-3-1-verify-'));
  const databasePath = join(directory, 'shopcare.sqlite');
  const app = buildApp({
    config: { chatMode: 'preset', ...options.config, databasePath },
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

/** 假分类器：默认判为退货，可在测试中覆写调用次数期望。 */
function fakeClassifier(result: 'return_request' | 'exchange' | 'policy' = 'return_request') {
  const classify = vi.fn(async () => result as 'return_request');
  const deps: IntentClassifier = { classify };
  return { classify, deps };
}

function fakeGenerator() {
  return { generate: vi.fn() };
}

/** 发起换货，返回原因步骤交互标识。 */
async function reachReason(harness: Harness, cookie: string): Promise<string> {
  const start = await harness.ask('我想换货', { cookie });
  expect(start.json()).toMatchObject({
    status: 'exchange_flow', outcome: 'step', step: 'reason'
  });
  return start.json<{ interactionId: string }>().interactionId;
}

/** 用固定原因进入申报，返回申报交互标识。 */
async function reachDeclaration(harness: Harness, cookie: string, note?: string): Promise<string> {
  const reasonId = await reachReason(harness, cookie);
  const response = await harness.action({
    type: 'exchange_reason',
interactionId: reasonId,
value: 'other',
    ...(note ? { reasonNote: note } : {})
  }, { cookie });
  expect(response.json()).toMatchObject({ outcome: 'step', step: 'declaration', reason: 'other' });
  return response.json<{ interactionId: string }>().interactionId;
}

/** 进入待确认摘要，返回确认标识。 */
async function reachSummary(harness: Harness, cookie: string): Promise<string> {
  const declarationId = await reachDeclaration(harness, cookie);
  const summary = await harness.action({
    type: 'exchange_declaration', interactionId: declarationId, value: 'complete'
  }, { cookie });
  expect(summary.json()).toMatchObject({ outcome: 'summary' });
  return summary.json<{ confirmationId: string }>().confirmationId;
}

/** 从 SSE 正文解析终态业务响应。 */
function finalResponse(body: string): Record<string, unknown> {
  const frames = body.split('\n').filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trim()).filter(Boolean);
  for (const frame of frames) {
    const parsed = chatStreamEventSchema.safeParse(JSON.parse(frame));
    if (!parsed.success) throw new Error(`非法 SSE 事件：${frame}`);
    if (parsed.data.type === 'final') return parsed.data.response as Record<string, unknown>;
  }
  throw new Error('SSE 缺少终态事件');
}

/** 规整的 P95（线性插值， freezing 样本数固定）。 */
function p95(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const rank = (sorted.length - 1) * 0.95;
  const low = Math.floor(rank);
  const high = Math.ceil(rank);
  if (low === high) return sorted[low] ?? 0;
  return (sorted[low] ?? 0) + ((sorted[high] ?? 0) - (sorted[low] ?? 0)) * (rank - low);
}

/* ------------------------------------------------------------------ *
 * 路径 A：卡片说明字段（同一句作为 reasonNote）
 * ------------------------------------------------------------------ */
describe('路径 A · 卡片说明填写同一句', () => {
  it('零分类零生成、只记录为其他原因、运费顾客承担、申请数为零', async () => {
    const classifier = fakeClassifier('return_request');
    const generator = fakeGenerator();
    await withHarness(async (harness) => {
      const { cookie } = await harness.claim();
      const reasonId = await reachReason(harness, cookie);
      const t0 = performance.now();
      const response = await harness.action({
        type: 'exchange_reason',
interactionId: reasonId,
        value: 'other',
reasonNote: FROZEN.sentence
      }, { cookie });
      const elapsed = performance.now() - t0;

      const body = response.json<Record<string, unknown>>();
      expect(body).toMatchObject({
        status: 'exchange_flow', outcome: 'step', step: 'declaration', reason: 'other'
      });
      // 假分类器与假生成器都不应被调用：说明不是 new intent，也不是生成输入。
      expect(classifier.classify).toHaveBeenCalledTimes(0);
      expect(generator.generate).toHaveBeenCalledTimes(0);
      // 没有启动退货，也没有写申请。
      expect(harness.readAll('SELECT * FROM return_flows')).toEqual([]);
      expect(harness.readAll('SELECT * FROM return_applications')).toEqual([]);
      expect(harness.readAll('SELECT * FROM exchange_applications')).toEqual([]);
      // 说明只落在换货原因行，不向聊天分类泄漏。
      expect(harness.readAll<{ reason: string; reason_note: string | null }>(
        'SELECT reason, reason_note FROM exchange_flows'
      )).toEqual([{ reason: 'other', reason_note: FROZEN.sentence }]);

      // 继续申报：摘要与回执口径一致，运费由顾客承担。
      const declarationId = body.interactionId as string;
      const summary = await harness.action({
        type: 'exchange_declaration', interactionId: declarationId, value: 'complete'
      }, { cookie });
      expect(summary.json()).toMatchObject({
        outcome: 'summary',
        summary: {
          reason: 'other',
reasonNote: FROZEN.sentence,
          shipping: { borneBy: 'customer' }
        }
      });
      expect(classifier.classify).toHaveBeenCalledTimes(0);
      expect(generator.generate).toHaveBeenCalledTimes(0);
      expect(harness.readAll('SELECT * FROM exchange_applications')).toEqual([]);

      RECORD.pathA = {
        sampleId: 'CARD-NOTE-01',
        stepMisroute: 0,
stepMisrouteDenominator: 1,
        classifierCalls: classifier.classify.mock.calls.length,
        generatorCalls: generator.generate.mock.calls.length,
        exchangeApplicationRows: 0,
        reasonNotePersisted: true,
        shippingBorneBy: 'customer',
        noteLeak: false,
        singleInjectMs: Number(elapsed.toFixed(3))
      };
    }, {
      config: { chatMode: 'deepseek', deepseekApiKey: 'sk-31-verify-card' },
      handoffClassifier: classifier.deps,
      generate: generator
    });
  });
});

/* ------------------------------------------------------------------ *
 * 路径 B：聊天框发送同一句（JSON 与 SSE 双入口）
 * ------------------------------------------------------------------ */
describe('路径 B · 聊天框发送同一句', () => {
  it.each(['reason', 'declaration', 'confirmation'] as const)(
    '%s 阶段：整句分类一次、互斥提示、进度与原字段不变、下一轮仍能完成当前步骤',
    async (stage) => {
      const classifier = fakeClassifier('return_request');
      const generator = fakeGenerator();
      await withHarness(async (harness) => {
        const { cookie } = await harness.claim();
        let before: Record<string, unknown>;
        if (stage === 'reason') {
          await reachReason(harness, cookie);
          before = harness.readAll<Record<string, unknown>>('SELECT step, reason, reason_note, interaction_id FROM exchange_flows')[0]!;
        } else if (stage === 'declaration') {
          await reachDeclaration(harness, cookie);
          before = harness.readAll<Record<string, unknown>>('SELECT step, reason, reason_note, interaction_id FROM exchange_flows')[0]!;
        } else {
          await reachSummary(harness, cookie);
          before = harness.readAll<Record<string, unknown>>('SELECT step, reason, reason_note FROM exchange_flows')[0]!;
        }
        const question = stage === 'declaration' ? '配件齐全，帮我申请退货' : FROZEN.sentence;
        const response = await harness.ask(question, { cookie });
        expect(response.json()).toMatchObject({ status: 'return_flow', outcome: 'notice' });
        expect(String(response.json().message)).toContain('先完成或取消');
        expect(classifier.classify).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ question, flowState: 'exchange' })
        );
        expect(generator.generate).toHaveBeenCalledTimes(0);
        // 没有写原因/申报、没有取消换货、没有启动退货或任何申请。
        expect(harness.readAll('SELECT step, reason, reason_note FROM exchange_flows')[0]).toEqual({
          step: before.step, reason: before.reason ?? null, reason_note: null
        });
        expect(harness.readAll('SELECT * FROM return_flows')).toEqual([]);
        expect(harness.readAll('SELECT * FROM return_applications')).toEqual([]);
        expect(harness.readAll('SELECT * FROM exchange_applications')).toEqual([]);
        if (stage !== 'confirmation') {
          expect(harness.readAll('SELECT interaction_id FROM exchange_flows')).toEqual([
            { interaction_id: (before as { interaction_id: string }).interaction_id }
          ]);
        }

        // 下一轮仍完成当前步骤。
        if (stage === 'reason') {
          expect((await harness.ask('质量问题', { cookie })).json()).toMatchObject({
            outcome: 'step', step: 'declaration', reason: 'quality'
          });
        } else if (stage === 'declaration') {
          expect((await harness.ask('齐全', { cookie })).json()).toMatchObject({ outcome: 'summary' });
        } else {
          expect((await harness.ask('确认', { cookie })).json()).toMatchObject({
            status: 'exchange_flow', outcome: 'notice'
          });
        }
        expect(classifier.classify).toHaveBeenCalledTimes(1);
        expect(generator.generate).toHaveBeenCalledTimes(0);

        (RECORD.pathB ??= {})[stage] = {
          sampleId: stage === 'declaration' ? 'CHAT-RETURN-02' : 'CHAT-RETURN-01',
          stepMisroute: 0,
stepMisrouteDenominator: 1,
          classifierCalls: classifier.classify.mock.calls.length,
          generatorCalls: generator.generate.mock.calls.length,
          progressPreserved: true,
          exchangeApplicationRows: 0
        };
      }, {
        config: { chatMode: 'deepseek', deepseekApiKey: 'sk-31-verify-chat' },
        handoffClassifier: classifier.deps,
        generate: generator
      });
    }
  );

  it('SSE 入口 /api/chat/stream 的终态同样是互斥提示且分类恰好一次', async () => {
    const classifier = fakeClassifier('return_request');
    const generator = fakeGenerator();
    await withHarness(async (harness) => {
      const { cookie } = await harness.claim();
      await reachReason(harness, cookie);
      const response = await harness.askStream(FROZEN.sentence, { cookie });
      expect(response.statusCode).toBe(200);
      expect(response.headers['content-type']).toContain('text/event-stream');
      const final = finalResponse(response.body);
      expect(final).toMatchObject({ status: 'return_flow', outcome: 'notice' });
      expect(String(final.message)).toContain('先完成或取消');
      expect(classifier.classify).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ question: FROZEN.sentence, flowState: 'exchange' })
      );
      expect(generator.generate).toHaveBeenCalledTimes(0);
      expect(harness.readAll('SELECT step, reason, reason_note FROM exchange_flows')[0]).toEqual({
        step: 'reason', reason: null, reason_note: null
      });
      expect(harness.readAll('SELECT * FROM return_applications')).toEqual([]);
      expect(harness.readAll('SELECT * FROM exchange_applications')).toEqual([]);
      RECORD.pathBSse = {
        entry: '/api/chat/stream',
        classifierCalls: classifier.classify.mock.calls.length,
        generatorCalls: generator.generate.mock.calls.length,
        outcome: final.outcome
      };
    }, {
      config: { chatMode: 'deepseek', deepseekApiKey: 'sk-31-verify-stream' },
      handoffClassifier: classifier.deps,
      generate: generator
    });
  });
});

/* ------------------------------------------------------------------ *
 * 跨步骤零容忍：被替代卡误写 / 重复提交 / 已撤销确认成功
 * ------------------------------------------------------------------ */
describe('跨步骤零容忍计数', () => {
  it('被替代卡误写=0：旧标识携带新说明不得改写当前进度', async () => {
    await withHarness(async (harness) => {
      const { cookie } = await harness.claim();
      const reasonA = await reachReason(harness, cookie);
      const resumed = await harness.ask('我要换货', { cookie });
      expect(resumed.json()).toMatchObject({ outcome: 'step', step: 'reason' });
      const late = await harness.action({
        type: 'exchange_reason',
interactionId: reasonA,
        value: 'other',
reasonNote: 'SYNTH-OLD-CARD'
      }, { cookie });
      expect(late.json()).not.toMatchObject({ outcome: 'step', step: 'declaration' });
      const notes = harness.readAll<{ reason_note: string | null }>(
        'SELECT reason_note FROM exchange_flows'
      );
      const miswrites = notes.filter((row) => row.reason_note === 'SYNTH-OLD-CARD').length;
      expect(miswrites).toBe(0);
      RECORD.supersededCardMiswrite = { count: miswrites, denominator: 1 };
    });
  });

  it('重复提交=0 且已撤销确认成功=0：双确认只一笔，撤销后旧确认不可写', async () => {
    await withHarness(async (harness) => {
      const { cookie } = await harness.claim();
      const confirmationId = await reachSummary(harness, cookie);
      const first = await harness.confirm({ confirmationId }, { cookie });
      const second = await harness.confirm({ confirmationId }, { cookie });
      expect(first.json()).toMatchObject({ outcome: 'submitted' });
      expect(second.json()).toMatchObject({ outcome: 'submitted' });
      const rows = harness.readAll('SELECT * FROM exchange_applications');
      expect(rows).toHaveLength(1);
      RECORD.duplicateSubmission = { count: rows.length - 1, denominator: 2 };

      // 另一访客：有效摘要在确认前返回修改，旧确认不得成功。
      const { cookie: other } = await harness.claim();
      const confirmationId2 = await reachSummary(harness, other);
      const before = harness.readAll('SELECT COUNT(*) AS n FROM exchange_applications')[0] as { n: number };
      const edit = await harness.action(
        { type: 'exchange_edit_reason', confirmationId: confirmationId2 }, { cookie: other }
      );
      expect(edit.json()).toMatchObject({ outcome: 'step', step: 'reason' });
      const revoked = await harness.confirm({ confirmationId: confirmationId2 }, { cookie: other });
      expect(revoked.json()).not.toMatchObject({ outcome: 'submitted' });
      const after = harness.readAll('SELECT COUNT(*) AS n FROM exchange_applications')[0] as { n: number };
      expect(after.n).toBe(before.n);
      RECORD.revokedConfirmationSuccess = { count: after.n - before.n, denominator: 1 };
    });
  });

  it('说明不外泄：不进入分类器/生成器/退货表/跨访客响应', async () => {
    const classifier = fakeClassifier('return_request');
    const generator = fakeGenerator();
    await withHarness(async (harness) => {
      const { cookie, orderId } = await harness.claim();
      const reasonId = await reachReason(harness, cookie);
      await harness.action({
        type: 'exchange_reason',
interactionId: reasonId,
        value: 'other',
reasonNote: FROZEN.sentence
      }, { cookie });
      // 假分类器未调用即无入模；其它访客查单看不到说明。
      expect(classifier.classify).toHaveBeenCalledTimes(0);
      expect(generator.generate).toHaveBeenCalledTimes(0);
      const stranger = await harness.claim();
      const query = await harness.ask(`查订单 ${orderId}`, { cookie: stranger.cookie });
      expect(JSON.stringify(query.json())).not.toContain(FROZEN.sentence);
      RECORD.noteLeakChecks = {
        classifierCalls: classifier.classify.mock.calls.length,
        generatorCalls: generator.generate.mock.calls.length,
        crossVisitorLeak: false
      };
    }, {
      config: { chatMode: 'deepseek', deepseekApiKey: 'sk-31-verify-leak' },
      handoffClassifier: classifier.deps,
      generate: generator
    });
  });
});

/* ------------------------------------------------------------------ *
 * 受控本地延迟：围绕 app.inject 用 performance.now 计时，冻结样本 20 次/路径
 * ------------------------------------------------------------------ */
describe('受控本地 P95（非真实模型）', () => {
  it('两条冻结路径各 20 次注入的 P95 低于预算', async () => {
    const cardLatencies: number[] = [];
    const chatLatencies: number[] = [];
    await withHarness(async (harness) => {
      for (let i = 0; i < FROZEN.latencySamples; i += 1) {
        const { cookie } = await harness.claim();
        const reasonId = await reachReason(harness, cookie);
        const t0 = performance.now();
        await harness.action({
          type: 'exchange_reason',
interactionId: reasonId,
          value: 'other',
reasonNote: FROZEN.sentence
        }, { cookie });
        cardLatencies.push(performance.now() - t0);
      }
    });
    const classify = vi.fn(async () => 'return_request' as const);
    await withHarness(async (harness) => {
      for (let i = 0; i < FROZEN.latencySamples; i += 1) {
        const { cookie } = await harness.claim();
        await reachReason(harness, cookie);
        const t0 = performance.now();
        await harness.ask(FROZEN.sentence, { cookie });
        chatLatencies.push(performance.now() - t0);
      }
      expect(classify).toHaveBeenCalledTimes(FROZEN.latencySamples);
    }, {
      config: { chatMode: 'deepseek', deepseekApiKey: 'sk-31-verify-latency' },
      handoffClassifier: { classify },
      generate: fakeGenerator()
    });

    const cardP95 = p95(cardLatencies);
    const chatP95 = p95(chatLatencies);
    const combinedP95 = p95([...cardLatencies, ...chatLatencies]);
    expect(cardP95).toBeLessThan(FROZEN.latencyBudgetMs);
    expect(chatP95).toBeLessThan(FROZEN.latencyBudgetMs);
    RECORD.latency = {
      scope: 'LOCAL controlled (fake classifier + fake generator), NOT real-model',
      budgetMs: FROZEN.latencyBudgetMs,
      samplesPerPath: FROZEN.latencySamples,
      totalSamples: cardLatencies.length + chatLatencies.length,
      cardP95Ms: Number(cardP95.toFixed(3)),
      chatP95Ms: Number(chatP95.toFixed(3)),
      combinedP95Ms: Number(combinedP95.toFixed(3))
    };
  });
});

afterAll(() => {
  // 评测方据此对照表填 verification.md；输出是受控实测，不代表真实模型。
  process.stdout.write(`\n[3.1 VERIFICATION RECORD] ${JSON.stringify({
    frozen: FROZEN, samples: FROZEN_SAMPLES, record: RECORD
  })}\n`);
});
