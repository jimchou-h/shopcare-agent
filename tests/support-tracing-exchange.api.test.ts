import { describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/server/app';
import { createSqliteDemoRepository } from '../src/server/demo-session/repository';
import { createRecordingTracer, type TraceRecord } from '../src/server/tracing';
import { FAQ_CORPUS } from '../src/server/faq/corpus';
import { createChatContextStore } from '../src/server/chat/context-store';
import { CHAT_CONTEXT_HEADER } from '../src/shared/context';
import type { DemoSessionResponse } from '../src/shared/orders';
import type { ExchangeConfirmResponse } from '../src/shared/exchange';

const HOST = 'shopcare.test';
const ORIGIN = `http://${HOST}`;

interface Harness {
  app: FastifyInstance;
  records: TraceRecord[];
  repository: ReturnType<typeof createSqliteDemoRepository>;
  close(): Promise<void>;
}

async function createHarness(options: { tracing: boolean }): Promise<Harness> {
  const records: TraceRecord[] = [];
  const repository = createSqliteDemoRepository({ databasePath: ':memory:' });
  const tracer = options.tracing
    ? createRecordingTracer({ sink: { record: (record) => records.push(record) } })
    : undefined;
  const app = buildApp({
    config: { chatMode: 'preset', databasePath: ':memory:' },
    repository,
    ...(tracer ? { tracer } : {})
  });
  return {
    app,
    records,
    repository,
    async close() {
      await app.close();
      repository.close();
    }
  };
}

function headers(cookie?: string): Record<string, string> {
  return { host: HOST, origin: ORIGIN, ...(cookie ? { cookie } : {}) };
}

function readCookie(response: { headers: Record<string, unknown> }): string {
  const raw = response.headers['set-cookie'];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== 'string') {
    throw new Error('响应没有设置演示会话 Cookie');
  }
  return value.split(';')[0] ?? '';
}

async function claim(app: FastifyInstance): Promise<{ cookie: string; orderId: string }> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/demo/session',
    headers: headers(),
    payload: {}
  });
  const body = response.json<DemoSessionResponse>();
  return { cookie: readCookie(response), orderId: body.order.orderId };
}

function ask(app: FastifyInstance, question: string, cookie: string) {
  return app.inject({
    method: 'POST',
    url: '/api/chat',
    headers: headers(cookie),
    payload: { question }
  });
}

function confirm(app: FastifyInstance, confirmationId: string, cookie: string) {
  return app.inject({
    method: 'POST',
    url: '/api/exchange/confirm',
    headers: headers(cookie),
    payload: { confirmationId }
  });
}

/** 按响应头取出本次请求的轨迹，避免依赖记录顺序。 */
function recordOf(records: TraceRecord[], response: { headers: Record<string, unknown> }): TraceRecord {
  const traceId = response.headers['x-shopcare-trace-id'];
  expect(typeof traceId).toBe('string');
  const record = records.find((item) => item.traceId === traceId);
  expect(record).toBeDefined();
  return record!;
}

async function runExchangeUntilSummary(
  app: FastifyInstance,
  cookie: string
): Promise<string> {
  await ask(app, '我想换货', cookie);
  await ask(app, '质量问题', cookie);
  const summary = await ask(app, '齐全', cookie);
  const body = summary.json<{ outcome?: string; confirmationId?: string }>();
  expect(body.outcome).toBe('summary');
  expect(body.confirmationId).toBeTruthy();
  return body.confirmationId!;
}

describe('查单与换货办理追踪', () => {
  it('同一办理的聊天步骤与确认共用关联标识，并区分首次写入与幂等回执', async () => {
    const harness = await createHarness({ tracing: true });
    const { cookie, orderId } = await claim(harness.app);

    const start = await ask(harness.app, '我想换货', cookie);
    const startRecord = recordOf(harness.records, start);
    expect(startRecord.route).toBe('chat');
    expect(startRecord.attributes.capability).toBe('exchange');
    // 步骤名直接可读，不必用 outcome=step 反推当前问的是哪一步。
    expect(
      startRecord.spans.find((span) => span.name === 'chat.route')?.attributes.step
    ).toBe('reason');
    const flowId = startRecord.attributes.flowId;
    expect(flowId).toMatch(/^flow_/);

    const reason = await ask(harness.app, '质量问题', cookie);
    expect(recordOf(harness.records, reason).attributes.flowId).toBe(flowId);

    const summary = await ask(harness.app, '齐全', cookie);
    const summaryRecord = recordOf(harness.records, summary);
    expect(summaryRecord.attributes.flowId).toBe(flowId);
    const confirmationId = summary.json<{ confirmationId: string }>().confirmationId;

    // 确认请求单独一条 Trace，但通过关联标识回到同一办理。
    const first = await confirm(harness.app, confirmationId, cookie);
    const firstBody = first.json<ExchangeConfirmResponse>();
    expect(firstBody.outcome).toBe('submitted');
    const firstRecord = recordOf(harness.records, first);
    expect(firstRecord.route).toBe('exchange_confirm');
    expect(firstRecord.attributes.flowId).toBe(flowId);
    const firstSpan = firstRecord.spans.find((span) => span.name === 'business.exchange_confirm');
    expect(firstSpan?.attributes.outcome).toBe('submitted');
    expect(firstSpan?.attributes.firstWrite).toBe(true);
    expect(firstSpan?.attributes.flowId).toBe(flowId);

    // 重复确认：同一关联标识，但明确标记为复用原回执。
    const repeat = await confirm(harness.app, confirmationId, cookie);
    const repeatBody = repeat.json<ExchangeConfirmResponse>();
    expect(repeatBody.outcome).toBe('submitted');
    const repeatRecord = recordOf(harness.records, repeat);
    const repeatSpan = repeatRecord.spans.find((span) => span.name === 'business.exchange_confirm');
    expect(repeatSpan?.attributes.firstWrite).toBe(false);
    expect(repeatSpan?.attributes.flowId).toBe(flowId);

    // 幂等回执不等于重复写入：隔离库里只有一笔申请。
    const orderCheck = await ask(harness.app, `查订单 ${orderId}`, cookie);
    expect(orderCheck.json<{ outcome?: string }>().outcome).toBe('found');
    expect(harness.repository.countApplications(orderId)).toBe(1);
    // 三次聊天步骤、两次确认与一次查单，各自留一条独立轨迹。
    expect(harness.records).toHaveLength(6);
    // 每次请求仍是独立 Trace，不会因为同一条办理被合并成一条。
    const traceIds = harness.records.map((record) => record.traceId);
    expect(new Set(traceIds).size).toBe(traceIds.length);

    await harness.close();
  });

  it('查单作为同一请求内的业务阶段记录结果与耗时', async () => {
    const harness = await createHarness({ tracing: true });
    const { cookie, orderId } = await claim(harness.app);

    const response = await ask(harness.app, `查订单 ${orderId}`, cookie);
    const record = recordOf(harness.records, response);
    expect(record.attributes.capability).toBe('order_query');
    const span = record.spans.find((item) => item.name === 'business.order_query');
    expect(span?.attributes.outcome).toBe('found');
    expect(span!.durationMs).toBeGreaterThanOrEqual(0);
    // 单号本身不进入轨迹，只保留业务结果。
    expect(JSON.stringify(record)).not.toContain(orderId);

    await harness.close();
  });

  it('并发办理的轨迹按关联标识隔离，不互相串号', async () => {
    const harness = await createHarness({ tracing: true });
    const first = await claim(harness.app);
    const second = await claim(harness.app);

    const startA = await ask(harness.app, '我想换货', first.cookie);
    const startB = await ask(harness.app, '我想换货', second.cookie);
    const flowA = recordOf(harness.records, startA).attributes.flowId;
    const flowB = recordOf(harness.records, startB).attributes.flowId;
    expect(flowA).toBeTruthy();
    expect(flowB).toBeTruthy();
    expect(flowA).not.toBe(flowB);

    // 两个办理同时推进，各自仍只带自己的关联标识。
    const [stepA, stepB] = await Promise.all([
      ask(harness.app, '质量问题', first.cookie),
      ask(harness.app, '其他原因', second.cookie)
    ]);
    expect(recordOf(harness.records, stepA).attributes.flowId).toBe(flowA);
    expect(recordOf(harness.records, stepB).attributes.flowId).toBe(flowB);

    const [confirmA, confirmB] = await Promise.all([
      (async () => {
        const summary = await ask(harness.app, '齐全', first.cookie);
        return confirm(
          harness.app,
          summary.json<{ confirmationId: string }>().confirmationId,
          first.cookie
        );
      })(),
      (async () => {
        const summary = await ask(harness.app, '齐全', second.cookie);
        return confirm(
          harness.app,
          summary.json<{ confirmationId: string }>().confirmationId,
          second.cookie
        );
      })()
    ]);

    const spanA = recordOf(harness.records, confirmA).spans.find(
      (span) => span.name === 'business.exchange_confirm'
    );
    const spanB = recordOf(harness.records, confirmB).spans.find(
      (span) => span.name === 'business.exchange_confirm'
    );
    expect(spanA?.attributes.flowId).toBe(flowA);
    expect(spanB?.attributes.flowId).toBe(flowB);
    expect(spanA?.attributes.firstWrite).toBe(true);
    expect(spanB?.attributes.firstWrite).toBe(true);

    await harness.close();
  });

  it('摘要被新办理替换后确认失败，仍按原办理标识回查', async () => {
    const harness = await createHarness({ tracing: true });
    const { cookie } = await claim(harness.app);

    const start = await ask(harness.app, '我想换货', cookie);
    const staleFlowId = recordOf(harness.records, start).attributes.flowId;
    expect(staleFlowId).toMatch(/^flow_/);
    await ask(harness.app, '质量问题', cookie);
    const summary = await ask(harness.app, '齐全', cookie);
    const staleConfirmationId = summary.json<{ confirmationId: string }>().confirmationId;

    // 重复「我想换货」只恢复原摘要、沿用原办理标识；明确取消后再发起才作废旧摘要
    // 并生成新的办理标识，旧摘要随后不可用但仍可按原标识回查。
    const repeated = await ask(harness.app, '我想换货', cookie);
    expect(repeated.json<{ confirmationId: string }>().confirmationId).toBe(staleConfirmationId);
    expect(recordOf(harness.records, repeated).attributes.flowId).toBe(staleFlowId);
    await ask(harness.app, '取消换货', cookie);
    const restart = await ask(harness.app, '我想换货', cookie);
    const nextFlowId = recordOf(harness.records, restart).attributes.flowId;
    expect(nextFlowId).not.toBe(staleFlowId);

    // 失败结果同样要能回到被替换的那次办理，而不是新办理或空值。
    const stale = await confirm(harness.app, staleConfirmationId, cookie);
    expect(stale.json<ExchangeConfirmResponse>().outcome).toBe('superseded');
    const staleRecord = recordOf(harness.records, stale);
    const span = staleRecord.spans.find((item) => item.name === 'business.exchange_confirm');
    expect(span?.attributes.outcome).toBe('superseded');
    expect(span?.attributes.flowId).toBe(staleFlowId);
    expect(staleRecord.attributes.flowId).toBe(staleFlowId);
    // 关联标识只进轨迹，响应契约不变。
    expect(stale.json<ExchangeConfirmResponse>()).not.toHaveProperty('flowId');

    await harness.close();
  });

  it('追踪关闭时确认请求没有诊断头，回执与幂等行为不变', async () => {
    const harness = await createHarness({ tracing: false });
    const { cookie } = await claim(harness.app);
    const confirmationId = await runExchangeUntilSummary(harness.app, cookie);

    const first = await confirm(harness.app, confirmationId, cookie);
    expect(first.headers['x-shopcare-trace-id']).toBeUndefined();
    expect(first.json<ExchangeConfirmResponse>().outcome).toBe('submitted');

    const repeat = await confirm(harness.app, confirmationId, cookie);
    expect(repeat.headers['x-shopcare-trace-id']).toBeUndefined();
    expect(repeat.json<ExchangeConfirmResponse>().outcome).toBe('submitted');
    expect(harness.records).toHaveLength(0);

    await harness.close();
  });
});

describe('其他原因说明的隐私边界（2.3）', () => {
  it('合成标记不进入模型、工具参数、公共缓存、咨询焦点、日志或追踪', async () => {
    const marker = 'SYNTH-MARK-141-尺码偏大';
    const records: TraceRecord[] = [];
    const repository = createSqliteDemoRepository({ databasePath: ':memory:' });
    const faq = FAQ_CORPUS.find((entry) => entry.id === 'faq-exchange-window')!;
    const cacheStore = {
      get: vi.fn(async (_key: string) => undefined),
      set: vi.fn(async (_key: string, _value: string, _ttl: number) => undefined)
    };
    const classify = vi.fn(async () => 'policy' as const);
    const generate = vi.fn(async () => ({
      status: 'answered' as const,
      faqId: faq.id,
      evidenceQuote: faq.excerpt,
      answer: faq.answer
    }));
    const orderTool = {
      getStatus: vi.fn(async () => ({ status: 'not_found' as const })),
      close: vi.fn(async () => undefined)
    };
    const contextStore = createChatContextStore();
    const contextRead = vi.spyOn(contextStore, 'read');
    const contextCommit = vi.spyOn(contextStore, 'commit');
    const app = buildApp({
      config: {
        chatMode: 'deepseek',
        deepseekApiKey: 'sk-test',
        databasePath: ':memory:',
        answerCache: {
          enabled: true,
          url: 'redis://test',
          ttlMs: 600_000,
          timeoutMs: 50,
          namespace: 'test-141'
        }
      },
      repository,
      tracer: createRecordingTracer({ sink: { record: (record) => records.push(record) } }),
      generate: { generate },
      handoffClassifier: { classify },
      answerCacheStore: cacheStore,
      orderToolClient: orderTool,
      chatContextStore: contextStore
    });
    const logs = [
      vi.spyOn(console, 'log').mockImplementation(() => undefined),
      vi.spyOn(console, 'warn').mockImplementation(() => undefined),
      vi.spyOn(console, 'error').mockImplementation(() => undefined)
    ];

    try {
      const { cookie, orderId } = await claim(app);
      const context = await app.inject({
        method: 'POST',
        url: '/api/chat/context',
        headers: headers(cookie)
      });
      const contextId = context.json<{ contextId: string }>().contextId;
      const withContext = { ...headers(cookie), [CHAT_CONTEXT_HEADER]: contextId };
      // 先建立一条真实咨询焦点，再确认说明动作没有借它外泄。
      const policy = await app.inject({
        method: 'POST', url: '/api/chat', headers: withContext,
        payload: { question: '退货期限是多久？' }
      });
      expect(policy.json()).toMatchObject({ status: 'answered' });
      const classifyBefore = classify.mock.calls.length;
      const generateBefore = generate.mock.calls.length;
      const cacheGetBefore = cacheStore.get.mock.calls.length;
      const cacheSetBefore = cacheStore.set.mock.calls.length;
      const toolBefore = orderTool.getStatus.mock.calls.length;

      const start = await app.inject({
        method: 'POST', url: '/api/chat', headers: headers(cookie),
        payload: { question: '我想换货' }
      });
      const interactionId = start.json<{ interactionId: string }>().interactionId;
      const note = await app.inject({
        method: 'POST', url: '/api/chat', headers: headers(cookie),
        payload: {
          action: { type: 'exchange_reason', interactionId, value: 'other', reasonNote: marker }
        }
      });
      expect(note.json()).toMatchObject({ status: 'exchange_flow', step: 'declaration' });
      // 说明动作零分类、零生成、零工具与零公共缓存读写。
      expect(classify).toHaveBeenCalledTimes(classifyBefore);
      expect(generate).toHaveBeenCalledTimes(generateBefore);
      expect(orderTool.getStatus).toHaveBeenCalledTimes(toolBefore);
      expect(cacheStore.get).toHaveBeenCalledTimes(cacheGetBefore);
      expect(cacheStore.set).toHaveBeenCalledTimes(cacheSetBefore);

      // 后续正常问答仍可沿用咨询焦点与本人订单，但不回带说明原文。
      await app.inject({
        method: 'POST', url: '/api/chat', headers: withContext,
        payload: { question: '它的配件呢？' }
      });
      await app.inject({
        method: 'POST', url: '/api/chat', headers: headers(cookie),
        payload: { question: `查订单 ${orderId}` }
      });

      const outbound = JSON.stringify([
        classify.mock.calls,
        generate.mock.calls,
        orderTool.getStatus.mock.calls,
        cacheStore.get.mock.calls,
        cacheStore.set.mock.calls,
        contextRead.mock.calls,
        contextCommit.mock.calls
      ]);
      expect(outbound).not.toContain(marker);
      expect(JSON.stringify(records)).not.toContain(marker);
      expect(logs.map((spy) => JSON.stringify(spy.mock.calls)).join('')).not.toContain(marker);
      await app.close();
    } finally {
      logs.forEach((spy) => spy.mockRestore());
      repository.close();
    }
  });
});
