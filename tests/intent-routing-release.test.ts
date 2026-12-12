import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/server/app';
import { loadDeploymentConfig } from '../src/server/config';
import type { DeepSeekGenerator } from '../src/server/deepseek/client';
import {
  classifyHandoffByRule,
  classifyIntentByRule,
  hasSelectedAddressInstruction,
  isAuditedExchangeInstruction,
  type IntentClassifier,
  type IntentName
} from '../src/server/chat/handoff';
import {
  createRecordingTracer,
  type SupportTracer,
  type TraceRecord
} from '../src/server/tracing';
import { FAQ_CORPUS } from '../src/server/faq/corpus';
import { isExplicitOrderRequest } from '../src/server/orders/query';
import { removeTempDir } from './support/temp';

const HOST = 'shopcare.test';
const ORIGIN = `http://${HOST}`;
const returnWindow = FAQ_CORPUS.find((entry) => entry.id === 'faq-return-window')!;
const validGeneration: DeepSeekGenerationLike = {
  status: 'answered',
  faqId: returnWindow.id,
  evidenceQuote: returnWindow.excerpt,
  answer: returnWindow.answer
};

type DeepSeekGenerationLike = {
  status: 'answered';
  faqId: string;
  evidenceQuote: string;
  answer: string;
};

interface Harness {
  app: FastifyInstance;
  ask(question: string, cookie?: string): Promise<Record<string, unknown>>;
  askSse(question: string, cookie?: string): Promise<Array<Record<string, unknown>>>;
  claim(): Promise<{ cookie: string; orderId: string }>;
}

function classifierReturning(result: IntentName | Error): IntentClassifier {
  return {
    classify: vi.fn(async () => {
      if (result instanceof Error) {
        throw result;
      }
      return result;
    })
  };
}

function generatorReturning(): DeepSeekGenerator {
  return {
    generate: vi.fn(async ({ candidates }) => ({
      status: 'answered' as const,
      faqId: candidates[0]?.faqId ?? returnWindow.id,
      evidenceQuote: candidates[0]?.excerpt ?? returnWindow.excerpt,
      answer: candidates[0]?.answer ?? returnWindow.answer
    }))
  };
}

function makeHarness(options: {
  config?: Record<string, unknown>;
  classifier?: IntentClassifier;
  generate?: DeepSeekGenerator;
  tracer?: SupportTracer;
}): Harness {
  const directory = mkdtempSync(join(tmpdir(), 'shopcare-release-route-'));
  const baseHeaders = { host: HOST, origin: ORIGIN };
  const app = buildApp({
    config: {
      chatMode: 'deepseek',
      deepseekApiKey: 'sk-test',
      retrievalStrategy: 'rule',
      policyAnswerChain: 'simplified',
      databasePath: join(directory, 'shopcare.sqlite'),
      ...options.config
    } as never,
    ...(options.classifier ? { handoffClassifier: options.classifier } : {}),
    ...(options.generate ? { generate: options.generate } : {}),
    ...(options.tracer ? { tracer: options.tracer } : {})
  });
  return {
    app,
    async ask(question, cookie) {
      const response = await app.inject({
        method: 'POST',
        url: '/api/chat',
        headers: { ...baseHeaders, ...(cookie ? { cookie } : {}) },
        payload: { question }
      });
      return response.json<Record<string, unknown>>();
    },
    async askSse(question, cookie) {
      const response = await app.inject({
        method: 'POST',
        url: '/api/chat/stream',
        headers: {
          ...baseHeaders,
          accept: 'text/event-stream',
          ...(cookie ? { cookie } : {})
        },
        payload: { question }
      });
      return response.body
        .split('\n\n')
        .map((block) =>
          block
            .split('\n')
            .filter((line) => line.startsWith('data:'))
            .map((line) => line.slice(5).trimStart())
            .join('\n')
            .trim()
        )
        .filter(Boolean)
        .map((data) => JSON.parse(data) as Record<string, unknown>);
    },
    async claim() {
      const response = await app.inject({
        method: 'POST',
        url: '/api/demo/session',
        headers: baseHeaders
      });
      const raw = response.headers['set-cookie'];
      const value = Array.isArray(raw) ? raw[0] : raw;
      return {
        cookie: (value ?? '').split(';')[0] ?? '',
        orderId: response.json<{ order: { orderId: string } }>().order.orderId
      };
    }
  };
}

async function withHarness<T>(
  options: Parameters<typeof makeHarness>[0],
  run: (harness: Harness) => Promise<T>
): Promise<T> {
  const harness = makeHarness(options);
  try {
    return await run(harness);
  } finally {
    await harness.app.close();
  }
}

function finalResponse(events: Array<Record<string, unknown>>): Record<string, unknown> {
  const final = events.find((event) => event.type === 'final');
  return (final?.response as Record<string, unknown> | undefined) ?? {};
}

function span(records: TraceRecord[], name: string) {
  return records
    .map((record) => record.spans.find((item) => item.name === name))
    .find((item) => item !== undefined);
}

function modelStages(events: Array<Record<string, unknown>>): number {
  return events.filter(
    (event) =>
      event.type === 'stage' &&
      event.stage === 'chat.intent_route' &&
      (event.attributes as { reason?: string } | undefined)?.reason === 'intent_model'
  ).length;
}

describe('1.5 规则边界：只有整句审核短指令零分类', () => {
  it.each([
    { question: '帮我转人工', rule: 'clear_yes' },
    { question: '转人工', rule: 'clear_yes' },
    { question: '转人工？', rule: 'needs_classification' },
    { question: '不用转人工', rule: 'needs_classification' },
    { question: '先换货，办完再转人工', rule: 'needs_classification' },
    { question: '换货期限是多久？帮我转人工', rule: 'needs_classification' }
  ])('人工快路径判定「$question」', ({ question, rule }) => {
    expect(classifyHandoffByRule(question)).toBe(rule);
  });

  it.each([
    '我要换货',
    '我想换货',
    '申请换货',
    '办理换货',
    '开始换货',
    '帮我申请换货',
    '请帮我申请换货！'
  ])('整句审核指令「$question」零分类启动换货', (question) => {
    expect(isAuditedExchangeInstruction(question)).toBe(true);
    expect(classifyIntentByRule(question)).toMatchObject({
      outcome: 'matched',
      intent: 'business',
      flow: 'exchange'
    });
  });

  it.each([
    '换货',
    '换货申请',
    '帮我换货',
    '帮我申请换货？',
    '先换货，办完再转人工',
    '先帮我换货，地址晚点改'
  ])('非审核换货说法「$question」不能零分类', (question) => {
    expect(isAuditedExchangeInstruction(question)).toBe(false);
    expect(classifyIntentByRule(question).outcome).toBe('undetermined');
  });

  it.each([
    { question: '我要改收货地址', selected: true },
    { question: '换地址', selected: true },
    { question: '请帮我换地址！', selected: true },
    { question: '帮我换地址，还是帮我转人工？', selected: false },
    { question: '不用转人工，我要改地址', selected: false }
  ])('改地址整句判定「$question」', ({ question, selected }) => {
    expect(hasSelectedAddressInstruction(question)).toBe(selected);
  });

  it('冻结直答问法只在开关启用时零分类', () => {
    expect(
      classifyIntentByRule('退货期限是多久？', { directAnswerEnabled: true })
    ).toMatchObject({ outcome: 'matched', intent: 'policy', reason: 'direct_rule' });
    expect(classifyIntentByRule('退货期限是多久？')).toMatchObject({
      outcome: 'undetermined',
      fallbackIntent: 'policy'
    });
  });
});

describe('1.5 HTTP 与 SSE 复验', () => {
  it.each(['http', 'sse'] as const)(
    '整句审核指令在 %s 零分类进入对应分支',
    async (transport) => {
      const classifier = classifierReturning('clarify');
      await withHarness({ classifier }, async (harness) => {
        for (const [question, status] of [
          ['帮我转人工', 'handoff'],
          ['请帮我申请换货！', 'exchange_flow'],
          ['我要改收货地址', 'address_flow']
        ] as const) {
          const cookie = await harness.claim();
          const body =
            transport === 'http'
              ? await harness.ask(question, cookie.cookie)
              : finalResponse(await harness.askSse(question, cookie.cookie));
          expect(body.status).toBe(status);
        }
        expect(classifier.classify).not.toHaveBeenCalled();
      });
    }
  );

  it.each(['http', 'sse'] as const)(
    '复合句中模型确认转人工后在 %s 优先转人工',
    async (transport) => {
      const classifier = classifierReturning('exchange');
      await withHarness({ classifier }, async (harness) => {
        const cookie = await harness.claim();
        await harness.ask('帮我申请换货', cookie.cookie);
        await harness.ask('质量问题', cookie.cookie);
        vi.mocked(classifier.classify).mockResolvedValue('handoff');
        for (const question of [
          '帮我申请换货，帮我转人工',
          '换货期限是多久？帮我转人工'
        ]) {
          const body =
            transport === 'http'
              ? await harness.ask(question, cookie.cookie)
              : finalResponse(await harness.askSse(question, cookie.cookie));
          expect(body.status).toBe('handoff');
          const ticket = body.ticket as { ticketId: string };
          const paused = transport === 'http'
            ? await harness.ask('齐全', cookie.cookie)
            : finalResponse(await harness.askSse('齐全', cookie.cookie));
          expect(paused).toMatchObject({ status: 'handoff', ticket: { ticketId: ticket.ticketId } });
          const withdrawal = await harness.app.inject({ method: 'POST', url: `/api/handoff/${ticket.ticketId}/actions`, headers: { host: HOST, origin: ORIGIN, cookie: cookie.cookie }, payload: { action: 'withdraw' } });
          expect(withdrawal.statusCode).toBe(200);
        }
        // 两条复合句各分类一次；办理中的步骤补答由原流程接住，不再调用分类。
        expect(classifier.classify).toHaveBeenCalledTimes(2);
        vi.mocked(classifier.classify).mockResolvedValue('exchange');
        expect(await harness.ask('齐全', cookie.cookie)).toMatchObject({
          status: 'exchange_flow',
          outcome: 'summary'
        });
      });
    }
  );

  it.each(['http', 'sse'] as const)(
    '时序与多主诉在 %s 按模型结论处理，只分类一次',
    async (transport) => {
      await withHarness({ classifier: classifierReturning('exchange') }, async (harness) => {
        const cookie = await harness.claim();
        const sequential =
          transport === 'http'
            ? await harness.ask('先帮我换货，办完再转人工', cookie.cookie)
            : finalResponse(await harness.askSse('先帮我换货，办完再转人工', cookie.cookie));
        expect(sequential).toMatchObject({ status: 'exchange_flow', step: 'reason' });
      });
      await withHarness({ classifier: classifierReturning('clarify') }, async (harness) => {
        const cookie = await harness.claim();
        for (const question of [
          '帮我申请换货，帮我换地址',
          '帮我换地址，还是帮我转人工？'
        ]) {
          const body =
            transport === 'http'
              ? await harness.ask(question, cookie.cookie)
              : finalResponse(await harness.askSse(question, cookie.cookie));
          expect(body.status).toBe('insufficient_evidence');
        }
      });
    }
  );

  it.each(['http', 'sse'] as const)(
    '疑问与否定句在 %s 按模型结论处理，只分类一次',
    async (transport) => {
      const classifier = classifierReturning('policy');
      await withHarness({ classifier, generate: generatorReturning() }, async (harness) => {
        const cookie = await harness.claim();
        for (const question of ['帮我申请换货？', '先换货需要什么条件？']) {
          const body =
            transport === 'http'
              ? await harness.ask(question, cookie.cookie)
              : finalResponse(await harness.askSse(question, cookie.cookie));
          expect(body.status).not.toBe('exchange_flow');
        }
        expect(classifier.classify).toHaveBeenCalledTimes(2);
      });
      const addressClassifier = classifierReturning('address');
      await withHarness({ classifier: addressClassifier }, async (harness) => {
        const cookie = await harness.claim();
        const body =
          transport === 'http'
            ? await harness.ask('不用转人工，我要改地址', cookie.cookie)
            : finalResponse(await harness.askSse('不用转人工，我要改地址', cookie.cookie));
        expect(body).toMatchObject({ status: 'address_flow', step: 'address' });
        expect(addressClassifier.classify).toHaveBeenCalledTimes(1);
      });
    }
  );

  it('SSE 复合句的模型阶段只出现一次', async () => {
    const events = await withHarness(
      { classifier: classifierReturning('handoff') },
      (harness) => harness.askSse('换货期限是多久？帮我转人工')
    );
    expect(modelStages(events)).toBe(1);
    expect(finalResponse(events).status).toBe('handoff');
  });

  it('分类服务失败时提示重试，不臆造业务结论', async () => {
    await withHarness(
      { classifier: classifierReturning(new Error('upstream down')) },
      async (harness) => {
        const body = await harness.ask('衣服尺码买小了，能帮我处理一下吗？');
        expect(body.status).toBe('upstream_error');
        expect(String(body.message)).toContain('稍后重试');
      }
    );
  });

  it('Trace 按实际决策记录来源', async () => {
    const records: TraceRecord[] = [];
    const tracer = createRecordingTracer({ sink: { record: (record) => records.push(record) } });
    const classifier = classifierReturning('exchange');
    await withHarness({ classifier, tracer }, async (harness) => {
      await harness.ask('我要换货');
      await harness.ask('先帮我换货，办完再转人工');
    });
    expect(records[0]!.attributes.routeSource).toBe('rule');
    expect(records[1]!.attributes.routeSource).toBe('model');
    expect(span(records, 'chat.intent_route')?.attributes).toMatchObject({
      intent: 'exchange',
      routeSource: 'model',
      reason: 'intent_model'
    });
  });

  it('本地预置模式无分类器时政策问法仍可回答，复合办理句只澄清', async () => {
    await withHarness(
      { config: { chatMode: 'preset' }, generate: generatorReturning() },
      async (harness) => {
        expect((await harness.ask('换货期限是多久？')).status).toBe('answered');
        expect((await harness.ask('不用转人工，我要改地址')).status).toBe(
          'insufficient_evidence'
        );
      }
    );
  });

  it.each(['http', 'sse'] as const)(
    '否定查单并列转人工在 %s 只分类一次并优先转人工',
    async (transport) => {
      const classifier = classifierReturning('handoff');
      expect(isExplicitOrderRequest('不用查订单，帮我转人工')).toBe(false);
      expect(classifyIntentByRule('不用查订单，帮我转人工').outcome).toBe('undetermined');
      await withHarness({ classifier }, async (harness) => {
        const question = '不用查订单，帮我转人工';
        const body =
          transport === 'http'
            ? await harness.ask(question)
            : finalResponse(await harness.askSse(question));
        expect(body.status).toBe('handoff');
        expect(classifier.classify).toHaveBeenCalledTimes(1);
      });
    }
  );

  it.each(['http', 'sse'] as const)(
    '办理中含步骤词的政策插问在 %s 只分类一次并保留进度',
    async (transport) => {
      const classifier = classifierReturning('policy');
      await withHarness({ classifier, generate: generatorReturning() }, async (harness) => {
        const { cookie } = await harness.claim();
        await harness.ask('我要换货', cookie);
        await harness.ask('质量问题', cookie);
        const question = '质量问题可以换货吗？';
        const body =
          transport === 'http'
            ? await harness.ask(question, cookie)
            : finalResponse(await harness.askSse(question, cookie));
        expect(body.status).toBe('answered');
        expect(classifier.classify).toHaveBeenCalledTimes(1);
        expect(await harness.ask('齐全', cookie)).toMatchObject({
          status: 'exchange_flow',
          outcome: 'summary'
        });
      });
    }
  );

  it.each(['http', 'sse'] as const)(
    '查单加改地址的复合句在 %s 只分类一次，不抢查单快路径',
    async (transport) => {
      const classifier = classifierReturning('address');
      await withHarness({ classifier }, async (harness) => {
        await harness.claim();
        const question = '查订单，帮我换地址';
        expect(isExplicitOrderRequest(question)).toBe(false);
        const body =
          transport === 'http'
            ? await harness.ask(question)
            : finalResponse(await harness.askSse(question));
        expect(body.status).toBe('address_flow');
        expect(classifier.classify).toHaveBeenCalledTimes(1);
      });
    }
  );

  it('明确查单与步骤选项仍走零分类快路径', async () => {
    const classifier = classifierReturning('policy');
    await withHarness({ classifier, generate: generatorReturning() }, async (harness) => {
      const { cookie, orderId } = await harness.claim();
      expect(isExplicitOrderRequest('查订单')).toBe(true);
      expect(isExplicitOrderRequest(`查订单 ${orderId}`)).toBe(true);
      expect((await harness.ask('查订单', cookie)).status).toBe('order_query');
      expect((await harness.ask(`查订单 ${orderId}`, cookie)).status).toBe('order_query');
      await harness.ask('我要换货', cookie);
      expect((await harness.ask('齐全？', cookie)).status).toBe('exchange_flow');
      expect(classifier.classify).not.toHaveBeenCalled();
    });
  });
});
it.each([
  { label: '缺省开启', env: {}, classificationCalls: 0, generationCalls: 2 },
  { label: 'Compose 传入空值', env: { POLICY_PRECLASSIFICATION_ENABLED: '' }, classificationCalls: 0, generationCalls: 2 },
  { label: '显式关闭', env: { POLICY_PRECLASSIFICATION_ENABLED: 'false' }, classificationCalls: 2, generationCalls: 0 }
])('审核单问在 HTTP 和 SSE 共用无缓存部署分流：$label', async ({ env, classificationCalls, generationCalls }) => {
  const classifier = classifierReturning('handoff');
  const generate = generatorReturning();
  const expected = classificationCalls === 0
    ? { status: 'answered', source: { id: returnWindow.id } }
    : { status: 'handoff' };
  await withHarness({
    config: { ...loadDeploymentConfig({ DEEPSEEK_API_KEY: 'sk-test', RETRIEVAL_STRATEGY: 'rule', ...env }) },
    classifier, generate
  }, async ({ ask, askSse }) => {
    expect(await ask('退货期限是多久？')).toMatchObject(expected);
    expect(finalResponse(await askSse('退货期限是多久？'))).toMatchObject(expected);
    expect(classifier.classify).toHaveBeenCalledTimes(classificationCalls);
    expect(generate.generate).toHaveBeenCalledTimes(generationCalls);
  });
});

it.each([
  '退货期限是多久？顺便帮我转人工',
  '退货期限是多久？退款什么时候到账？',
  '退货期限是多久？我 12 月 1 日签收',
  '退货期限是多久？电话 13812345678',
  '签收后几天内可以申请退货？',
  '如果已经拆封，退货期限是多久？',
  '那退货期限是多久？'
])('审核问法的相邻话术仍分类一次：%s', async (question) => {
  const classifier = classifierReturning('policy');
  const generate = generatorReturning();
  await withHarness({
    config: { policyPreclassificationEnabled: true },
    classifier,
    generate
  }, async ({ ask }) => {
    await ask(question);
    expect(classifier.classify).toHaveBeenCalledTimes(1);
  });
});

it('同一句审核问法在待补单号或换货中仍分类，政策插问保留进度', async () => {
  const classifier = classifierReturning('policy');
  await withHarness({
    config: { policyPreclassificationEnabled: true },
    classifier,
    generate: generatorReturning()
  }, async ({ ask, claim }) => {
    const { cookie, orderId } = await claim();
    expect(await ask('查订单', cookie)).toMatchObject({ outcome: 'number_required' });
    expect(await ask('退货期限是多久？', cookie)).toMatchObject({ status: 'answered' });
    expect(await ask(orderId, cookie)).toMatchObject({ outcome: 'found' });
    expect(await ask('我要换货', cookie)).toMatchObject({ step: 'reason' });
    expect(await ask('退货期限是多久？', cookie)).toMatchObject({ status: 'answered' });
    expect(await ask('质量问题', cookie)).toMatchObject({ step: 'declaration' });
    expect(classifier.classify).toHaveBeenCalledTimes(2);
  });
});

it('口语查单在 HTTP 和 SSE 分类一次，补号轮调用原有查单入口', async () => {
  const classifier = classifierReturning('order_query');
  const generate = generatorReturning();
  await withHarness({ classifier, generate }, async ({ ask, askSse, claim }) => {
    expect(await ask('那件商品现在送到哪里了？')).toMatchObject({
      status: 'order_query', outcome: 'session_required'
    });
    const { cookie, orderId } = await claim();
    expect(finalResponse(await askSse('我那件商品到哪儿了？', cookie))).toMatchObject({
      status: 'order_query', outcome: 'number_required'
    });
    expect(await ask(orderId, cookie)).toMatchObject({
      status: 'order_query', outcome: 'found', order: { orderId }
    });
    expect(classifier.classify).toHaveBeenCalledTimes(2);
    expect(generate.generate).not.toHaveBeenCalled();
  });
});
