import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/server/app';
import type { DeepSeekGeneration, DeepSeekGenerator } from '../src/server/deepseek/client';
import { FAQ_CORPUS } from '../src/server/faq/corpus';
import type { IntentClassifier, IntentName } from '../src/server/chat/handoff';
import {
  createRecordingTracer,
  type SupportTracer,
  type TraceRecord
} from '../src/server/tracing';
import { removeTempDir } from './support/temp';
import type { DemoSessionResponse } from '../src/shared/orders';

const HOST = 'shopcare.test';
const ORIGIN = `http://${HOST}`;
const FULL_ADDRESS = '张三,13812345678,上海市浦东新区,世纪大道100号';
const returnWindow = FAQ_CORPUS.find((entry) => entry.id === 'faq-return-window')!;
const validGeneration: DeepSeekGeneration = {
  status: 'answered',
  faqId: returnWindow.id,
  evidenceQuote: returnWindow.excerpt,
  answer: returnWindow.answer
};

interface Harness {
  app: FastifyInstance;
  ask(question: string, cookie?: string): Promise<Record<string, unknown>>;
  askSse(question: string, cookie?: string): Promise<Array<Record<string, unknown>>>;
  claim(): Promise<{ cookie: string; orderId: string }>;
}

function makeHarness(options: {
  config?: Record<string, unknown>;
  classifier?: IntentClassifier;
  generate?: DeepSeekGenerator;
  tracer?: SupportTracer;
}): Harness {
  const directory = mkdtempSync(join(tmpdir(), 'shopcare-intent-'));
  const databasePath = join(directory, 'shopcare.sqlite');
  const baseHeaders = { host: HOST, origin: ORIGIN };
  const app = buildApp({
    config: {
      chatMode: 'deepseek',
      deepseekApiKey: 'sk-test',
      retrievalStrategy: 'rule',
      policyAnswerChain: 'simplified',
      databasePath,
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
        .map((data) => JSON.parse(data));
    },
    async claim() {
      const response = await app.inject({
        method: 'POST',
        url: '/api/demo/session',
        headers: baseHeaders
      });
      const raw = response.headers['set-cookie'];
      const rawCookie = Array.isArray(raw) ? raw[0] : raw;
      return {
        cookie: (rawCookie ?? '').split(';')[0] ?? '',
        orderId: response.json<DemoSessionResponse>().order.orderId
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
    generate: vi.fn(async ({ candidates }) => {
      const first = candidates[0];
      return {
        status: 'answered' as const,
        faqId: first?.faqId ?? returnWindow.id,
        evidenceQuote: first?.excerpt ?? returnWindow.excerpt,
        answer: first?.excerpt ?? returnWindow.answer
      };
    })
  };
}

function recording() {
  const records: TraceRecord[] = [];
  return { records, tracer: createRecordingTracer({ sink: { record: (r) => records.push(r) } }) };
}

function span(records: TraceRecord[], name: string) {
  return records
    .map((record) => record.spans.find((item) => item.name === name))
    .find((item) => item !== undefined);
}

describe('统一单轮意图路由', () => {
  it.each([
    { question: '帮我申请换货', status: 'exchange_flow', step: 'reason' },
    { question: '我要改收货地址', status: 'address_flow', step: 'address' },
    { question: '帮我转人工', status: 'handoff', step: undefined }
  ])('明确请求「$question」零分类进入对应分支', async ({ question, status, step }) => {
    const classifier = classifierReturning('clarify');
    await withHarness(
      {
        classifier,
        generate: generatorReturning()
      },
      async (harness) => {
        const { cookie } = await harness.claim();
        const body = await harness.ask(question, cookie);
        expect(body.status).toBe(status);
        if (step) {
          expect(body.outcome).toBe('step');
          expect(body.step).toBe(step);
        }
        expect(classifier.classify).not.toHaveBeenCalled();
      }
    );
  });

  it('政策问句交由一次分类后进入问答', async () => {
    const classifier = classifierReturning('policy');
    await withHarness(
      { classifier, generate: generatorReturning() },
      async (harness) => {
        const { cookie } = await harness.claim();
        const body = await harness.ask('换货期限是多久？', cookie);
        expect(body.status).toBe('answered');
        expect(classifier.classify).toHaveBeenCalledTimes(1);
      }
    );
  });

  it('歧义请求只分类一次并进入改地址流程', async () => {
    const classifier = classifierReturning('address');
    const generate = generatorReturning();
    await withHarness({ classifier, generate }, async (harness) => {
      const { cookie } = await harness.claim();
      const body = await harness.ask('地址填错了，怎么办？', cookie);
      expect(body).toMatchObject({ status: 'address_flow', outcome: 'step', step: 'address' });
      expect(classifier.classify).toHaveBeenCalledTimes(1);
      expect(classifier.classify).toHaveBeenCalledWith({
        question: '地址填错了，怎么办？',
        flowState: 'none',
        hasSession: true
      });
      expect(generate.generate).not.toHaveBeenCalled();
    });
  });

  it('分类进入政策时 Trace 分别记录路由与生成', async () => {
    const { records, tracer } = recording();
    const generate = generatorReturning();
    await withHarness(
      { classifier: classifierReturning('policy'), generate, tracer },
      async (harness) => {
        // 分类选中政策但这句没有政策候选，先给证据不足；再用明确问句验证生成调用。
        const body = await harness.ask('地址填错了，怎么办？');
        expect(body.status).toBe('insufficient_evidence');
        await harness.ask('换货期限是多久？');
        const route = span(records, 'chat.intent_route');
        // 分类请求没有政策候选；生成调用发生在随后那轮明确问句里。
        const generation = records[1]!.spans.find((item) => item.name === 'generation.answer');
        expect(route?.attributes).toMatchObject({
          decision: 'policy',
          intent: 'policy',
          routeSource: 'model',
          reason: 'intent_model'
        });
        expect(generation?.attributes).toMatchObject({ mode: 'generated' });
        expect(route?.durationMs).toBeLessThan(generation!.durationMs + 1);
        expect(generation?.attributes.modelInputCandidateIds).toBeDefined();
      }
    );
  });

  it('分类不确定时只澄清', async () => {
    await withHarness(
      { classifier: classifierReturning('clarify'), generate: generatorReturning() },
      async (harness) => {
        const body = await harness.ask('地址填错了，怎么办？');
        expect(body.status).toBe('insufficient_evidence');
        expect(String(body.message)).toContain('请问你希望办理什么');
      }
    );
  });

  it('分类服务失败时提示重试', async () => {
    await withHarness(
      {
        classifier: classifierReturning(new Error('upstream down')),
        generate: generatorReturning()
      },
      async (harness) => {
        const body = await harness.ask('地址填错了，怎么办？');
        expect(body).toMatchObject({
          status: 'upstream_error',
          message: expect.stringContaining('请稍后重试')
        });
      }
    );
  });

  it('无 Key 部署收到规则无法分流的请求时只澄清', async () => {
    const generate = generatorReturning();
    await withHarness(
      { config: { chatMode: 'preset' }, generate },
      async (harness) => {
        const body = await harness.ask('我想处理一下');
        expect(body.status).toBe('insufficient_evidence');
        expect(String(body.message)).toContain('请问你希望办理什么');
        expect(generate.generate).not.toHaveBeenCalled();
      }
    );
  });

  it('换货办理中插问政策分类一次，且保留当前步骤', async () => {
    const classifier = classifierReturning('policy');
    await withHarness({ classifier, generate: generatorReturning() }, async (harness) => {
      const { cookie } = await harness.claim();
      expect(await harness.ask('我想换货', cookie)).toMatchObject({ step: 'reason' });
      expect(await harness.ask('换货期限是多久？', cookie)).toMatchObject({
        status: 'answered'
      });
      expect(classifier.classify).toHaveBeenCalledTimes(1);
      expect(await harness.ask('质量问题', cookie)).toMatchObject({
        step: 'declaration',
        reason: 'quality'
      });
    });
  });

  it('换货办理中切换改地址沿用互斥，原进度不丢', async () => {
    const classifier = classifierReturning('address');
    await withHarness({ classifier, generate: generatorReturning() }, async (harness) => {
      const { cookie } = await harness.claim();
      await harness.ask('我想换货', cookie);
      const conflict = await harness.ask('我要改收货地址', cookie);
      expect(conflict).toMatchObject({
        status: 'exchange_flow',
        outcome: 'notice',
        message: expect.stringContaining('正在办理换货')
      });
      expect(classifier.classify).not.toHaveBeenCalled();
      expect(await harness.ask('质量问题', cookie)).toMatchObject({
        step: 'declaration',
        reason: 'quality'
      });
    });
  });

  it('改地址办理中明确转人工不消费地址，恢复后仍到摘要', async () => {
    const classifier = classifierReturning('policy');
    await withHarness({ classifier, generate: generatorReturning() }, async (harness) => {
      const { cookie } = await harness.claim();
      expect(await harness.ask('我要改收货地址', cookie)).toMatchObject({
        status: 'address_flow',
        step: 'address'
      });
      const handoff = await harness.ask('我要转人工', cookie);
      expect(handoff).toMatchObject({ status: 'handoff', outcome: 'ticket' });
      const ticket = handoff.ticket as { ticketId: string };
      expect(await harness.ask(FULL_ADDRESS, cookie)).toMatchObject({ status: 'handoff', ticket: { ticketId: ticket.ticketId } });
      expect(classifier.classify).not.toHaveBeenCalled();
      const withdrawal = await harness.app.inject({ method: 'POST', url: `/api/handoff/${ticket.ticketId}/actions`, headers: { host: HOST, origin: ORIGIN, cookie }, payload: { action: 'withdraw' } });
      expect(withdrawal.statusCode).toBe(200);
      expect(await harness.ask(FULL_ADDRESS, cookie)).toMatchObject({
        status: 'address_flow',
        outcome: 'summary'
      });
    });
  });

  it('SSE 下歧义分流同样只分类一次并推送意图阶段', async () => {
    const classifier = classifierReturning('address');
    await withHarness({ classifier, generate: generatorReturning() }, async (harness) => {
      const { cookie } = await harness.claim();
      const events = await harness.askSse('地址填错了，怎么办？', cookie);
      const final = events.find((event) => event.type === 'final');
      expect(final?.response).toMatchObject({ status: 'address_flow', step: 'address' });
      expect(
        events.some(
          (event) =>
            event.type === 'stage' &&
            event.stage === 'chat.intent_route' &&
            (event.attributes as { intent?: string })?.intent === 'address'
        )
      ).toBe(true);
      expect(classifier.classify).toHaveBeenCalledTimes(1);
    });
  });
});
