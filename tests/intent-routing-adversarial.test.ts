import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/server/app';
import type { ServerConfig } from '../src/server/config';
import {
  classifyHandoffByRule,
  hasExplicitStart,
  needsIntentClassification
} from '../src/server/chat/handoff';
import { createHandoffClassifier } from '../src/server/chat/handoff-classifier';
import {
  createRecordingTracer,
  type SupportTracer,
  type TraceRecord
} from '../src/server/tracing';
import type { DeepSeekGenerator } from '../src/server/deepseek/client';
import { FAQ_CORPUS } from '../src/server/faq/corpus';
import type { IntentClassifier, IntentName } from '../src/server/chat/handoff';
import { removeTempDir } from './support/temp';

const HOST = 'shopcare.test';
const ORIGIN = `http://${HOST}`;
const exchangeWindow = FAQ_CORPUS.find((entry) => entry.id === 'faq-exchange-window')!;

function ask(app: ReturnType<typeof buildApp>, question: string, cookie?: string, action?: unknown) {
  return app.inject({
    method: 'POST',
    url: '/api/chat',
    headers: { host: HOST, origin: ORIGIN, ...(cookie ? { cookie } : {}) },
    payload: action ? { question, action } : { question }
  });
}

async function withApp(
  options: {
    config?: Record<string, unknown>;
    classifier?: IntentClassifier;
    generate?: DeepSeekGenerator;
    tracer?: SupportTracer;
  },
  run: (app: ReturnType<typeof buildApp>) => Promise<void>
) {
  const directory = mkdtempSync(join(tmpdir(), 'shopcare-intent-adv-'));
  const appConfig: ServerConfig = {
    chatMode: 'deepseek',
    deepseekApiKey: 'sk-test',
    retrievalStrategy: 'rule',
    policyAnswerChain: 'simplified',
    databasePath: join(directory, 'shopcare.sqlite'),
    ...options.config
  };
  const app = buildApp({
    config: appConfig,
    ...(options.classifier ? { handoffClassifier: options.classifier } : {}),
    ...(options.generate ? { generate: options.generate } : {}),
    ...(options.tracer ? { tracer: options.tracer } : {})
  });
  try {
    await run(app);
  } finally {
    await app.close();
    removeTempDir(directory);
  }
}

async function claim(app: ReturnType<typeof buildApp>): Promise<string> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/demo/session',
    headers: { host: HOST, origin: ORIGIN }
  });
  const raw = response.headers['set-cookie'];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return (value ?? '').split(';')[0] ?? '';
}

function classifierReturning(intent: IntentName): IntentClassifier {
  return { classify: vi.fn(async () => intent) };
}

describe('意图路由规则边界（对抗性回归）', () => {
  it.each([
    { question: '我要人工', rule: 'clear_yes' },
    { question: '找人工客服', rule: 'clear_yes' },
    { question: '不是转人工', rule: 'needs_classification' },
    { question: '我不是要转人工，我是问政策', rule: 'needs_classification' },
    { question: '不用麻烦转人工，直接回答我', rule: 'needs_classification' },
    { question: '用不着转人工', rule: 'needs_classification' },
    { question: '人工客服说退货期限是7天，对吗？', rule: 'needs_classification' },
    { question: '我想转人工，不过不用转人工了', rule: 'needs_classification' }
  ])('人工分句判定「$question」', ({ question, rule }) => {
    expect(classifyHandoffByRule(question)).toBe(rule);
  });

  it.each([
    {
      question: '不用转人工，我要改地址',
      flow: 'address' as const,
      classify: true
    },
    { question: '不换货了，我要改地址', flow: 'address' as const, classify: true },
    // 换货快路径只收整句审核指令；带切换前缀的说法交给模型确认一次。
    { question: '不改地址了，我要换货', flow: 'exchange' as const, classify: true }
  ])('带前缀的明确切换「$question」按分句识别', ({ question, flow, classify }) => {
    expect(hasExplicitStart(question, flow)).toBe(true);
    expect(needsIntentClassification(question)).toBe(classify);
  });

  it('多诉求且主诉不明时仍交给一次分类', () => {
    expect(needsIntentClassification('地址填错了怎么办，退货政策是什么？')).toBe(true);
  });
});

describe('意图路由反例回归', () => {
  it('含否定的办理句在无分类器时只澄清，不擅自启动地址流程', async () => {
    const classifier = classifierReturning('clarify');
    await withApp(
      { config: { chatMode: 'preset' }, classifier },
      async (app) => {
        const cookie = await claim(app);
        const body = (await ask(app, '不用转人工，我要改地址', cookie)).json();
        expect(body.status).toBe('insufficient_evidence');
        expect(classifier.classify).not.toHaveBeenCalled();
      }
    );
  });

  it('带单号的政策或人工请求分类一次，分类失败时保留查单补问', async () => {
    const classify = vi.fn()
      .mockResolvedValueOnce('policy')
      .mockResolvedValueOnce('handoff')
      .mockRejectedValueOnce(new Error('classifier timeout'));
    const generate: DeepSeekGenerator = {
      generate: vi.fn(async () => ({
        status: 'answered' as const,
        faqId: exchangeWindow.id,
        evidenceQuote: exchangeWindow.excerpt,
        answer: exchangeWindow.answer
      }))
    };
    await withApp({ classifier: { classify }, generate }, async (app) => {
      const cookie = await claim(app);
      const orderId = 'SC-AB12CD34EF56';
      expect((await ask(app, '查订单', cookie)).json()).toMatchObject({ outcome: 'number_required' });
      expect((await ask(app, `订单 ${orderId}，你们换货期限是多久？`, cookie)).json()).toMatchObject({
        status: 'answered', source: { id: exchangeWindow.id }
      });
      const handoff = (await ask(app, `订单 ${orderId}，我要人工客服`, cookie)).json();
      expect(handoff).toMatchObject({ status: 'handoff', outcome: 'ticket' });
      expect((await ask(app, `订单 ${orderId}，我想看看包裹到哪里了？`, cookie)).json()).toMatchObject({ status: 'handoff', ticket: { ticketId: handoff.ticket.ticketId } });
      expect(classify).toHaveBeenCalledTimes(2);
      const withdrawal = await app.inject({ method: 'POST', url: `/api/handoff/${handoff.ticket.ticketId}/actions`, headers: { host: HOST, origin: ORIGIN, cookie }, payload: { action: 'withdraw' } });
      expect(withdrawal.statusCode).toBe(200);
      expect((await ask(app, `订单 ${orderId}，我想看看包裹到哪里了？`, cookie)).json()).toMatchObject({
        status: 'upstream_error'
      });
      expect((await ask(app, orderId, cookie)).json()).toMatchObject({ outcome: 'not_found' });
      expect(classify).toHaveBeenCalledTimes(3);
      expect(classify.mock.calls.every(([input]) =>
        input.question.includes('[订单号]') && !input.question.includes(orderId))).toBe(true);
      expect(generate.generate).toHaveBeenCalledTimes(1);
    });
  });

  it('复合查单句无单号时不走快路径，交给模型按整轮判断一次', async () => {
    const classifier = classifierReturning('address');
    await withApp({ classifier }, async (app) => {
      const cookie = await claim(app);
      const body = (await ask(app, '地址填错了，帮我查订单', cookie)).json();
      expect(body.status).toBe('address_flow');
      expect(classifier.classify).toHaveBeenCalledTimes(1);
    });
  });

  it('分类判 exchange 到当前办理流程时不重启、进度保留', async () => {
    const classifier = classifierReturning('exchange');
    await withApp({ classifier }, async (app) => {
      const cookie = await claim(app);
      expect((await ask(app, '我想换货', cookie)).json()).toMatchObject({ step: 'reason' });
      expect((await ask(app, '质量问题', cookie)).json()).toMatchObject({ step: 'declaration' });
      const interleaved = (await ask(app, '换货那步我填错了，怎么办？', cookie)).json();
      expect(interleaved.status).toBe('exchange_flow');
      expect((await ask(app, '齐全', cookie)).json()).toMatchObject({ outcome: 'summary' });
      expect(classifier.classify).toHaveBeenCalledTimes(1);
    });
  });

  it('分类判 policy 时办理流程让路，后续仍从原步骤继续', async () => {
    const classifier = classifierReturning('policy');
    await withApp(
      {
        classifier,
        generate: {
          generate: vi.fn(async () => ({
            status: 'answered' as const,
            faqId: exchangeWindow.id,
            evidenceQuote: exchangeWindow.excerpt,
            answer: exchangeWindow.answer
          }))
        }
      },
      async (app) => {
        const cookie = await claim(app);
        await ask(app, '我想换货', cookie);
        await ask(app, '质量问题', cookie);
        const policy = (await ask(app, '地址填错了，怎么办？', cookie)).json();
        // 这句没有政策候选，但必须已让路给政策分支，而不是被办理流程吞掉。
        expect(policy.status).toBe('insufficient_evidence');
        expect((await ask(app, '齐全', cookie)).json()).toMatchObject({ outcome: 'summary' });
      }
    );
  });

  it('结构化按钮动作与 question 同发时按两个入口混传拒绝', async () => {
    // 规格「换货动作与聊天消息按各自入口分流」：表单动作与聊天问题不得同传。
    // 卡片内容因此不会被当成聊天语义，聊天问题也不会越过表单推进办理。
    const classifier = classifierReturning('clarify');
    await withApp({ classifier }, async (app) => {
      const cookie = await claim(app);
      const start = (await ask(app, '我想换货', cookie)).json<{ interactionId: string }>();
      const response = await ask(app, '我要转人工', cookie, {
        type: 'exchange_reason',
        interactionId: start.interactionId,
        value: 'quality'
      });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ status: 'invalid_request' });
      expect(classifier.classify).not.toHaveBeenCalled();
      // 混传不改变办理进度：下一步仍能凭有效标识用纯动作推进。
      const next = (await app.inject({
        method: 'POST',
        url: '/api/chat',
        headers: { host: HOST, origin: ORIGIN, cookie },
        payload: { action: {
          type: 'exchange_reason',
          interactionId: start.interactionId,
          value: 'quality'
        } }
      })).json();
      expect(next).toMatchObject({ status: 'exchange_flow', step: 'declaration' });
    });
  });

  it('分类器入模前遮盖省略式门牌地址', async () => {
    const bodies: string[] = [];
    const classifier = createHandoffClassifier({
      apiKey: 'sk-test',
      fetchImpl: (async (_url: unknown, init: { body?: unknown }) => {
        bodies.push(String(init?.body ?? ''));
        return new Response(
          JSON.stringify({ choices: [{ message: { content: '{"intent":"clarify"}' } }] }),
          { status: 200 }
        );
      }) as typeof fetch
    });
    expect(await classifier.classify('朝阳区建国路88号填错了，怎么办？')).toBe('clarify');
    expect(bodies[0]).not.toContain('建国路88号');
  });

  it('「人工客服几点上班？」只走一次分类，不走人工快路径', async () => {
    const classifier = classifierReturning('policy');
    await withApp({ classifier }, async (app) => {
      const body = (await ask(app, '人工客服几点上班？')).json();
      expect(body.status).not.toBe('handoff');
      expect(classifier.classify).toHaveBeenCalledTimes(1);
    });
  });

  it('「我该申请换货还是转人工？」只走一次分类', async () => {
    const classifier = classifierReturning('handoff');
    await withApp({ classifier }, async (app) => {
      const body = (await ask(app, '我该申请换货还是转人工？')).json();
      expect(body.status).toBe('handoff');
      expect(classifier.classify).toHaveBeenCalledTimes(1);
    });
  });

  it('两项办理请求时先问主诉，不自动启动换货', async () => {
    const classifier = classifierReturning('clarify');
    await withApp({ classifier }, async (app) => {
      const cookie = await claim(app);
      const body = (await ask(app, '帮我申请换货，我要改收货地址', cookie)).json<{
        status: string;
        message?: string;
      }>();
      expect(body.status).toBe('insufficient_evidence');
      expect(body.message).toContain('你想先办哪一项');
      expect((await ask(app, '质量问题', cookie)).json().status).not.toBe('exchange_flow');
      // 澄清句与后续自由文本各分类一次，均未启动新流程。
      expect(classifier.classify).toHaveBeenCalledTimes(2);
    });
  });

  it('没命中业务关键词的纠错问句也进入一次分类', async () => {
    const classifier = classifierReturning('address');
    await withApp({ classifier }, async (app) => {
      const cookie = await claim(app);
      const body = (await ask(app, '我把门牌号写错了，还能改吗？', cookie)).json();
      expect(body).toMatchObject({ status: 'address_flow', step: 'address' });
      expect(classifier.classify).toHaveBeenCalledTimes(1);
    });
  });

  it('分类服务失败时提示重试而不是澄清', async () => {
    const classifier: IntentClassifier = {
      classify: vi.fn(async () => {
        throw new Error('timeout');
      })
    };
    await withApp({ classifier }, async (app) => {
      const body = (await ask(app, '我把门牌号写错了，还能改吗？')).json<{
        status: string;
        message?: string;
      }>();
      expect(body.status).toBe('upstream_error');
      expect(body.message).toContain('请稍后重试');
    });
  });

  it('明确办理的 routeSource 记为 rule，模型分流才记 model', async () => {
    const records: TraceRecord[] = [];
    const tracer = createRecordingTracer({ sink: { record: (r) => records.push(r) } });
    await withApp({ tracer, classifier: classifierReturning('address') }, async (app) => {
      const cookie = await claim(app);
      await ask(app, '我要改收货地址', cookie);
      const explicit = records.at(-1)?.spans.find((item) => item.name === 'chat.route');
      expect(explicit?.attributes).toMatchObject({
        capability: 'address',
        routeSource: 'rule'
      });

      records.length = 0;
      await ask(app, '我把门牌号写错了，还能改吗？', cookie);
      const classified = records.at(-1)?.spans.find((item) => item.name === 'chat.route');
      expect(classified?.attributes).toMatchObject({
        capability: 'address',
        routeSource: 'model'
      });
    });
  });
});
