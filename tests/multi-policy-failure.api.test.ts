import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/server/app';
import type { IntentClassifier } from '../src/server/chat/handoff';
import type {
  DeepSeekGenerator,
  MultiGeneration,
  MultiGenerationItem
} from '../src/server/deepseek/client';
import type { RerankClient } from '../src/server/faq/hybrid';
import type { ChatResponse } from '../src/shared/chat';
import { chatStreamEventSchema, type ChatStreamEvent } from '../src/shared/chat-stream';

const QUESTION = '退货验收无误后，多久发起退款？退款发起后多久到账？';

function span(quote: string, from = 0) {
  const start = QUESTION.indexOf(quote, from);
  return { start, end: start + quote.length, quote };
}
function grounded<T>(value: T, quote: string, from = 0) {
  return { value, source: span(quote, from) };
}
function intent(quote: string, matter: string, matterQuote: string, topicQuote: string, from = 0) {
  return {
    question: span(quote, from),
    conditions: [],
    background: [span('退货')],
    negatedMatters: [],
    state: 'resolved',
    topic: grounded('refund', topicQuote, from),
    matter: grounded(matter, matterQuote, from),
    objects: [grounded('refund', topicQuote, from)]
  };
}
function plan() {
  return {
    kind: 'multiple',
    items: [
      { id: 'q1', verified: { basis: 'rule_verified', intent: intent('多久发起退款', 'refund_initiation', '发起退款', '退款') } },
      { id: 'q2', verified: { basis: 'rule_verified', intent: intent('退款发起后多久到账', 'refund_arrival', '到账', '退款', 15) } }
    ],
    sharedConditions: [grounded({ key: 'inspection', value: 'passed' }, '验收无误后')]
  };
}

function classifier(): IntentClassifier {
  return {
    classify: vi.fn(async () => 'policy' as const),
    classifyAndPlan: vi.fn(async () => ({ intent: 'policy', policyPlan: plan() }))
  };
}

function generator(items: MultiGeneration['items'] | Error): DeepSeekGenerator {
  return {
    generate: vi.fn(async () => ({ status: 'insufficient_evidence' as const })),
    generateMulti: vi.fn(async () => {
      if (items instanceof Error) {
        throw items;
      }
      return { items };
    })
  };
}

function answered(id: 'q1' | 'q2'): MultiGenerationItem {
  return id === 'q1'
    ? {
        id,
        status: 'answered',
        faqId: 'faq-return-refund',
        evidenceQuote: '验收无误后 3 个工作日内发起退款',
        answer: '商家签收并验收无误后 3 个工作日内发起退款。'
      }
    : {
        id,
        status: 'answered',
        faqId: 'faq-refund-timeline',
        evidenceQuote: '原支付渠道通常在 1–7 个工作日内退回',
        answer: '退款发起后，原支付渠道通常在 1–7 个工作日内退回。'
      };
}

async function ask(options: {
  items: MultiGeneration['items'] | Error;
  rerankClient?: RerankClient;
  question?: string;
  timeoutMs?: number;
}) {
  const app = buildApp({
    config: {
      chatMode: 'deepseek',
      deepseekApiKey: 'sk-server-test',
      policyAnswerChain: 'simplified',
      retrievalStrategy: 'rrf-rerank',
      rerankEnabled: Boolean(options.rerankClient),
      multiPolicy: {
        enabled: true,
        ...(options.timeoutMs ? { retrievalTimeoutMs: options.timeoutMs } : {})
      }
    },
    handoffClassifier: classifier(),
    generate: generator(options.items),
    ...(options.rerankClient ? { rerankClient: options.rerankClient } : {}),
    rateLimit: { limit: 100_000, windowMs: 60_000 }
  });
  try {
    const response = await app.inject({
      method: 'POST',
      url: '/api/chat',
      headers: { host: 'eval.shopcare.test', origin: 'http://eval.shopcare.test' },
      payload: { question: options.question ?? QUESTION, policyResponseVersion: 2 }
    });
    return response.json() as ChatResponse;
  } finally {
    await app.close();
  }
}

describe('POST /api/chat 双诉求部分成功（#58）', () => {
  it('一项拒答时另一项保留带出处的答复', async () => {
    const body = await ask({
      items: [
        answered('q1'),
        { id: 'q2', status: 'insufficient_evidence', reason: 'policy_detail_not_specified' }
      ]
    });
    expect(body).toMatchObject({
      status: 'multi_policy',
      items: [
        { id: 'q1', status: 'answered', source: { id: 'faq-return-refund' } },
        { id: 'q2', status: 'insufficient_evidence', reason: 'missing_context' }
      ]
    });
  });

  it('跨项引用只否决对应子项，另一项仍保留', async () => {
    const body = await ask({
      items: [
        {
          id: 'q1',
          status: 'answered',
          faqId: 'faq-refund-timeline',
          evidenceQuote: '原支付渠道通常在 1–7 个工作日内退回',
          answer: '退款发起后，原支付渠道通常在 1–7 个工作日内退回。'
        },
        answered('q2')
      ]
    });
    expect(body).toMatchObject({
      status: 'multi_policy',
      items: [
        { id: 'q1', status: 'insufficient_evidence', reason: 'invalid_evidence' },
        { id: 'q2', status: 'answered', source: { id: 'faq-refund-timeline' } }
      ]
    });
  });

  it('重复子项 ID 只丢弃重复项，漏项才标记对应子项不可用', async () => {
    const body = await ask({ items: [answered('q1'), answered('q1')] });
    expect(body).toMatchObject({ status: 'multi_policy' });
    if (body.status !== 'multi_policy') {
      throw new Error('期望多诉求响应');
    }
    expect(body.items[0]!.status).toBe('answered');
    expect(body.items[1]).toMatchObject({ status: 'unavailable', reason: 'invalid_item' });
  });

  it('单项检索超时后另一项继续作答，超时项稳定可重试', async () => {
    const hanging: RerankClient = {
      model: 'hanging-test',
      rank: vi.fn(async (query: string) =>
        query.includes('到账') ? new Promise<never>(() => {}) : []
      )
    };
    const body = await ask({ items: [answered('q1'), answered('q2')], rerankClient: hanging, timeoutMs: 120 });
    if (body.status !== 'multi_policy') {
      throw new Error('期望多诉求响应');
    }
    expect(body.items[0]).toMatchObject({ status: 'answered', id: 'q1' });
    expect(body.items[1]).toMatchObject({ status: 'unavailable', id: 'q2', reason: 'retrieval_timeout' });
  });

  it('共享回答整体异常时为受影响子项给出可重试原因', async () => {
    const body = await ask({ items: new Error('upstream') });
    if (body.status !== 'multi_policy') {
      throw new Error('期望多诉求响应');
    }
    expect(body.items.map((item) => item.status)).toEqual(['unavailable', 'unavailable']);
    expect(body.items[0]).toMatchObject({ reason: 'generation_unavailable' });
  });

  it('政策问题夹带办理指令时引导分开说明，不进入政策拆分与写入', async () => {
    const body = await ask({ items: [answered('q1'), answered('q2')], question: '退款多久到账？我要换货' });
    expect(body).toMatchObject({ status: 'insufficient_evidence' });
    expect((body as { message?: string }).message ?? '').toContain('分开');
  });

  it('SSE 终态携带 multi_policy，阶段包含拆分与生成', async () => {
    const app = buildApp({
      config: {
        chatMode: 'deepseek',
        deepseekApiKey: 'sk-server-test',
        policyAnswerChain: 'simplified',
        retrievalStrategy: 'rrf-rerank',
        traceMode: 'local',
        multiPolicy: { enabled: true }
      },
      handoffClassifier: classifier(),
      generate: generator([answered('q1'), answered('q2')])
    });
    try {
      const address = await app.listen({ port: 0, host: '127.0.0.1' });
      const response = await fetch(`${address}/api/chat/stream`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'text/event-stream'
        },
        body: JSON.stringify({ question: QUESTION, policyResponseVersion: 2 })
      });
      const text = await response.text();
      const events = text
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => chatStreamEventSchema.safeParse(JSON.parse(line.slice(5).trim())))
        .map((parsed) => {
          if (!parsed.success) {
            throw new Error(`SSE 事件不符合契约：${JSON.stringify(parsed.error.issues)}`);
          }
          return parsed.data;
        }) as ChatStreamEvent[];
      expect(events.some((event) => event.type === 'stage' && event.stage === 'chat.policy_plan')).toBe(true);
      expect(events.some((event) => event.type === 'stage' && event.stage === 'generation.answer')).toBe(true);
      const finalEvent = events.at(-1);
      expect(finalEvent?.type).toBe('final');
      if (finalEvent?.type === 'final') {
        expect(finalEvent.response).toMatchObject({ status: 'multi_policy', schemaVersion: 2 });
      }
    } finally {
      await app.close();
    }
  });
});
