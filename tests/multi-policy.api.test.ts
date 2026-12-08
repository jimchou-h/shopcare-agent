import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/server/app';
import type {
  DeepSeekGenerator,
  EvidenceCandidate,
  MultiGeneration
} from '../src/server/deepseek/client';
import type { IntentClassifier } from '../src/server/chat/handoff';
import { createRecordingTracer, type TraceRecord } from '../src/server/tracing';
import type { ChatResponse } from '../src/shared/chat';

const config = {
  chatMode: 'deepseek' as const,
  deepseekApiKey: 'sk-server-test',
  policyAnswerChain: 'simplified' as const,
  retrievalStrategy: 'rrf-rerank' as const,
  multiPolicy: { enabled: true }
};

const QUESTION = '退货验收无误后，多久发起退款？退款发起后多久到账？';

function span(quote: string, from = 0) {
  const start = QUESTION.indexOf(quote, from);
  if (start < 0) {
    throw new Error(`测试问句缺少片段：${quote}`);
  }
  return { start, end: start + quote.length, quote };
}

function grounded<T>(value: T, quote: string, from = 0) {
  return { value, source: span(quote, from) };
}

function itemIntent(
  quote: string,
  matter: string,
  matterQuote: string,
  topicQuote: string,
  from = 0
) {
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

function twoItemPlan() {
  return {
    kind: 'multiple',
    items: [
      {
        id: 'q1',
        verified: {
          basis: 'rule_verified',
          intent: itemIntent('多久发起退款', 'refund_initiation', '发起退款', '退款')
        }
      },
      {
        id: 'q2',
        verified: {
          basis: 'rule_verified',
          intent: itemIntent('退款发起后多久到账', 'refund_arrival', '到账', '退款', 15)
        }
      }
    ],
    sharedConditions: [grounded({ key: 'inspection', value: 'passed' }, '验收无误后')]
  };
}

function classifierReturning(
  intent: string,
  plan: unknown
): IntentClassifier & { classifyAndPlan: ReturnType<typeof vi.fn> } {
  return {
    classify: vi.fn(async () => intent as 'policy'),
    classifyAndPlan: vi.fn(async () => ({ intent, policyPlan: plan }))
  };
}

function generatorReturning(items: MultiGeneration['items']): DeepSeekGenerator {
  return {
    generate: vi.fn(async () => ({
      status: 'answered' as const,
      faqId: 'faq-return-refund',
      evidenceQuote: '验收无误后 3 个工作日内发起退款',
      answer: '商家签收并验收无误后 3 个工作日内发起退款。'
    })),
    generateMulti: vi.fn(async (_input: unknown): Promise<MultiGeneration> => ({ items }))
  };
}

function answeredItems(): MultiGeneration['items'] {
  return [
    {
      id: 'q1',
      status: 'answered',
      faqId: 'faq-return-refund',
      evidenceQuote: '验收无误后 3 个工作日内发起退款',
      answer: '商家签收并验收无误后 3 个工作日内发起退款。'
    },
    {
      id: 'q2',
      status: 'answered',
      faqId: 'faq-refund-timeline',
      evidenceQuote: '原支付渠道通常在 1–7 个工作日内退回',
      answer: '退款发起后，原支付渠道通常在 1–7 个工作日内退回。'
    }
  ];
}

async function ask(options: {
  plan: unknown;
  items?: MultiGeneration['items'];
  intent?: string;
  negotiation?: number | null;
  enabled?: boolean;
  records?: TraceRecord[];
}) {
  const records = options.records;
  const tracer = records
    ? createRecordingTracer({ sink: { record: (record) => records.push(record) } })
    : undefined;
  const app = buildApp({
    config: {
      ...config,
      ...(options.enabled === false ? { multiPolicy: { enabled: false } } : {})
    },
    handoffClassifier: classifierReturning(options.intent ?? 'policy', options.plan),
    generate: generatorReturning(options.items ?? answeredItems()),
    ...(tracer ? { tracer } : {}),
    rateLimit: { limit: 100_000, windowMs: 60_000 }
  });
  try {
    const response = await app.inject({
      method: 'POST',
      url: '/api/chat',
      headers: { host: 'eval.shopcare.test', origin: 'http://eval.shopcare.test' },
      payload: {
        question: QUESTION,
        ...(options.negotiation === null || options.negotiation === undefined
          ? {}
          : { policyResponseVersion: options.negotiation })
      }
    });
    return { statusCode: response.statusCode, body: response.json() as ChatResponse, app };
  } finally {
    await app.close();
  }
}

describe('POST /api/chat 双诉求政策问答（#57）', () => {
  it('协商 v2 后按原顺序返回两项带出处的答复，分类与拆分共用一次调用', async () => {
    const { statusCode, body } = await ask({ plan: twoItemPlan(), negotiation: 2 });

    expect(statusCode).toBe(200);
    expect(body).toMatchObject({
      status: 'multi_policy',
      schemaVersion: 2,
      items: [
        { id: 'q1', status: 'answered', source: { id: 'faq-return-refund' } },
        { id: 'q2', status: 'answered', source: { id: 'faq-refund-timeline' } }
      ]
    });
  });

  it('共享条件随两项检索，标签只来自已核验的原文', async () => {
    const generate = generatorReturning(answeredItems());
    const app = buildApp({
      config,
      handoffClassifier: classifierReturning('policy', twoItemPlan()),
      generate
    });
    try {
      await app.inject({
        method: 'POST',
        url: '/api/chat',
        headers: { host: 'eval.shopcare.test', origin: 'http://eval.shopcare.test' },
        payload: { question: QUESTION, policyResponseVersion: 2 }
      });
      const calls = vi.mocked(generate.generateMulti!).mock.calls;
      expect(calls).toHaveLength(1);
      const items = calls[0]![0].items;
      expect(items.map((item) => item.id)).toEqual(['q1', 'q2']);
      expect(items[0]!.question).toContain('验收无误');
      expect(items[1]!.question).toContain('验收无误');
    } finally {
      await app.close();
    }
  });

  it('计划判定为单诉求时沿用既有单问响应', async () => {
    const singleQuestion = '退货验收无误后多久发起退款？';
    const spanOfSingle = (quote: string) => {
      const start = singleQuestion.indexOf(quote);
      return { start, end: start + quote.length, quote };
    };
    const plan = {
      kind: 'single',
      items: [
        {
          id: 'q1',
          verified: {
            basis: 'rule_verified',
            intent: {
              question: { start: 0, end: singleQuestion.length, quote: singleQuestion },
              conditions: [],
              background: [],
              negatedMatters: [],
              state: 'resolved',
              topic: { value: 'refund', source: spanOfSingle('退款') },
              matter: { value: 'refund_initiation', source: spanOfSingle('发起退款') },
              objects: [{ value: 'refund', source: spanOfSingle('退款') }]
            }
          }
        }
      ]
    };
    const generate = generatorReturning(answeredItems());
    const app = buildApp({
      config,
      handoffClassifier: classifierReturning('policy', plan),
      generate
    });
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/api/chat',
        headers: { host: 'eval.shopcare.test', origin: 'http://eval.shopcare.test' },
        payload: { question: singleQuestion, policyResponseVersion: 2 }
      });
      expect(response.json()).toMatchObject({ status: 'answered' });
      expect(response.json()).not.toHaveProperty('items');
      expect(vi.mocked(generate.generateMulti!)).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('超过两项时请顾客分开说明且不调用生成', async () => {
    const { body, statusCode } = await ask({
      plan: { kind: 'too_many', reason: 'too_many_items' },
      negotiation: 2
    });
    expect(statusCode).toBe(200);
    expect(body).toMatchObject({ status: 'insufficient_evidence' });
    expect((body as { message?: string }).message ?? '').toContain('分开');
  });

  it('原文范围无法可靠校验时回退澄清并记录稳定原因', async () => {
    const records: TraceRecord[] = [];
    const invalid = twoItemPlan();
    invalid.items[1]!.verified.intent.question = span('多久发起退款');
    const { body } = await ask({ plan: invalid, negotiation: 2, records });
    expect(body).toMatchObject({ status: 'insufficient_evidence' });
    expect(
      records.some((record) =>
        record.spans.some(
          (item) => item.name === 'chat.policy_plan' && item.attributes.planReason === 'invalid_plan'
        )
      )
    ).toBe(true);
  });

  it('未协商 v2 或服务端关闭时沿用既有响应与单意图分类', async () => {
    const noNegotiation = await ask({ plan: twoItemPlan(), negotiation: null });
    expect(noNegotiation.body).not.toHaveProperty('items');
    const disabled = await ask({ plan: twoItemPlan(), negotiation: 2, enabled: false });
    expect(disabled.body).not.toHaveProperty('items');
  });
});
