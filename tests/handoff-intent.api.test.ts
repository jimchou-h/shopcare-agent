import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/server/app';
import type { DeepSeekGeneration, DeepSeekGenerator } from '../src/server/deepseek/client';
import { FAQ_CORPUS } from '../src/server/faq/corpus';
import {
  HANDOFF_MESSAGE,
  type HandoffClassification,
  type HandoffClassifier
} from '../src/server/chat/handoff';
import { createHandoffClassifier } from '../src/server/chat/handoff-classifier';
import { removeTempDir } from './support/temp';
import type { DemoSessionResponse } from '../src/shared/orders';

const HOST = 'shopcare.test';
const ORIGIN = `http://${HOST}`;
const returnWindow = FAQ_CORPUS.find((entry) => entry.id === 'faq-return-window')!;

const validGeneration: DeepSeekGeneration = {
  status: 'answered',
  faqId: returnWindow.id,
  evidenceQuote: returnWindow.excerpt,
  answer: returnWindow.answer
};

interface Harness {
  app: FastifyInstance;
  ask(question: string, extra?: Record<string, string>): Promise<Response>;
  askSse(
    question: string,
    headers?: Record<string, string>
  ): Promise<
    Array<{
      type?: string;
      stage?: string;
      attributes?: { decision?: string };
      response?: { status?: string };
    }>
  >;
  claim(): Promise<{ cookie: string; orderId: string }>;
}

function makeHarness(options: {
  config: Record<string, unknown>;
  classifier?: HandoffClassifier;
  generate?: DeepSeekGenerator;
}): Harness {
  const directory = mkdtempSync(join(tmpdir(), 'shopcare-handoff-'));
  const databasePath = join(directory, 'shopcare.sqlite');
  const headers = (extra: Record<string, string> = {}) => ({
    host: HOST,
    origin: ORIGIN,
    ...extra
  });
  const app = buildApp({
    config: {
      retrievalStrategy: 'rule',
      policyAnswerChain: 'simplified',
      databasePath,
      ...options.config
    } as never,
    ...(options.classifier ? { handoffClassifier: options.classifier } : {}),
    ...(options.generate ? { generate: options.generate } : {})
  });
  return {
    app,
    async ask(question, extra = {}) {
      return app.inject({
        method: 'POST',
        url: '/api/chat',
        headers: headers(extra),
        payload: { question }
      }) as unknown as Promise<Response>;
    },
    async askSse(question, extra = {}) {
      const response = await app.inject({
        method: 'POST',
        url: '/api/chat/stream',
        headers: headers({ ...extra, accept: 'text/event-stream' }),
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
        headers: headers()
      });
      const raw = response.headers['set-cookie'];
      const rawCookie = Array.isArray(raw) ? raw[0] : raw;
      const cookie = (rawCookie ?? '').split(';')[0] ?? '';
      const body = response.json<DemoSessionResponse>();
      return { cookie, orderId: body.order.orderId };
    }
  };
}

function classifierReturning(result: HandoffClassification | Error): HandoffClassifier {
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
    generate: vi.fn(async () => validGeneration)
  };
}

function json(response: Response) {
  return (response as unknown as { json(): Record<string, unknown> }).json();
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

describe('转人工意图收紧', () => {
  it('明确肯定请求直接路由，否定范围外的诉求不触发分类', async () => {
    const classifier = classifierReturning('handoff');
    await withHarness(
      {
        config: { chatMode: 'deepseek', deepseekApiKey: 'sk-test' },
        classifier,
        generate: generatorReturning()
      },
      async (harness) => {
        const body = json(await harness.ask('帮我转人工'));
        expect(body.status).toBe('handoff');
        expect(body.message).toContain('无法为你转接');
        expect(classifier.classify).not.toHaveBeenCalled();

        // 带分隔标点的复合句走一次分类，模型确认当前诉求后仍优先转人工。
        const scoped = json(await harness.ask('我不是问政策，我要转人工'));
        expect(scoped.status).toBe('handoff');
        expect(classifier.classify).toHaveBeenCalledTimes(1);
      }
    );
  });

  it('明确请求在 SSE 下也直接给出终态与识别阶段', async () => {
    await withHarness(
      {
        config: { chatMode: 'deepseek', deepseekApiKey: 'sk-test' },
        classifier: classifierReturning('continue_route'),
        generate: generatorReturning()
      },
      async (harness) => {
        const events = await harness.askSse('帮我转人工');
        const final = events.find((event) => event.type === 'final');
        expect(final?.response?.status).toBe('handoff');
        expect(
          events.some(
            (event) =>
              event.type === 'stage' &&
              event.stage === 'chat.intent_route' &&
              event.attributes?.decision === 'handoff'
          )
        ).toBe(true);
      }
    );
  });

  it('「不用转人工」交给模型消歧，继续路由时正常回答政策', async () => {
    const classifier = classifierReturning('continue_route');
    const generate = generatorReturning();
    await withHarness(
      {
        config: { chatMode: 'deepseek', deepseekApiKey: 'sk-test' },
        classifier,
        generate
      },
      async (harness) => {
        const body = json(await harness.ask('不用转人工，我想问退货期限？'));
        expect(body).toMatchObject({ status: 'answered', source: { id: returnWindow.id } });
        expect(classifier.classify).toHaveBeenCalledWith({
          question: '不用转人工，我想问退货期限？',
          flowState: 'none',
          hasSession: false
        });
        expect(generate.generate).toHaveBeenCalledTimes(1);
      }
    );
  });

  it('转述与分类不明时只询问当前诉求，不给人工提示也不给政策结论', async () => {
    await withHarness(
      {
        config: { chatMode: 'deepseek', deepseekApiKey: 'sk-test' },
        classifier: classifierReturning('clarify'),
        generate: generatorReturning()
      },
      async (harness) => {
        const body = json(await harness.ask('人工客服之前说过退货期限'));
        expect(body.status).toBe('insufficient_evidence');
        expect(body.message).toContain('请问你希望办理什么');
        expect(body.message).not.toContain(returnWindow.answer);
      }
    );
  });

  it('分类服务失败时只提示重试，不臆造业务结论', async () => {
    await withHarness(
      {
        config: { chatMode: 'deepseek', deepseekApiKey: 'sk-test' },
        classifier: classifierReturning(new Error('upstream down')),
        generate: generatorReturning()
      },
      async (harness) => {
        const body = json(await harness.ask('人工客服之前说过退货期限'));
        expect(body).toMatchObject({
          status: 'upstream_error',
          message: expect.stringContaining('请稍后重试')
        });
      }
    );
  });

  it('模型判定为转人工时也返回无法转接，不进入政策检索', async () => {
    await withHarness(
      {
        config: { chatMode: 'deepseek', deepseekApiKey: 'sk-test' },
        classifier: classifierReturning('handoff'),
        generate: generatorReturning()
      },
      async (harness) => {
        const body = json(await harness.ask('不用转人工，我现在确实想找人工客服'));
        expect(body).toMatchObject({ status: 'handoff', message: HANDOFF_MESSAGE });
      }
    );
  });

  it('无 Key 预置模式下含糊的人工表达只澄清，不发起模型', async () => {
    const generate = generatorReturning();
    await withHarness({ config: { chatMode: 'preset' }, generate }, async (harness) => {
      const body = json(await harness.ask('不用转人工，退货期限呢？'));
      expect(body.status).toBe('insufficient_evidence');
      expect(body.message).toContain('请问你希望办理什么');
      expect(generate.generate).not.toHaveBeenCalled();
    });
  });

  it('分类器只把脱敏后的问句发给模型', async () => {
    const bodies: string[] = [];
    const classifier = createHandoffClassifier({
      apiKey: 'sk-test',
      fetchImpl: (async (_url: unknown, init: { body?: unknown }) => {
        bodies.push(String(init?.body ?? ''));
        return new Response(
          JSON.stringify({ choices: [{ message: { content: '{"decision":"clarify"}' } }] }),
          { status: 200 }
        );
      }) as typeof fetch
    });
    const decision = await classifier.classify('不用转人工，请联系 13800138000');
    expect(decision).toBe('clarify');
    expect(bodies[0]).toContain('不用转人工');
    expect(bodies[0]).not.toContain('13800138000');
  });

  it('办理中明确转人工优先处理，原办理进度保留', async () => {
    const classifier = classifierReturning('handoff');
    await withHarness(
      {
        config: { chatMode: 'deepseek', deepseekApiKey: 'sk-test' },
        classifier,
        generate: generatorReturning()
      },
      async (harness) => {
        const { cookie } = await harness.claim();
        expect(json(await harness.ask('我想换货', { cookie }))).toMatchObject({
          status: 'exchange_flow',
          outcome: 'step',
          step: 'reason'
        });
        const handoff = json(await harness.ask('是质量问题，但我想先转人工', { cookie }));
        expect(handoff.status).toBe('handoff');

        // 进度仍在原因步骤：下一轮正常补原因就进入申报，不会被人工请求消费。
        expect(json(await harness.ask('质量问题', { cookie }))).toMatchObject({
          status: 'exchange_flow',
          outcome: 'step',
          step: 'declaration',
          reason: 'quality'
        });
      }
    );
  });
});
