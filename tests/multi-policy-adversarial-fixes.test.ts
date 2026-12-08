import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/server/app';
import type { IntentClassifier } from '../src/server/chat/handoff';
import type { DeepSeekGenerator, MultiGeneration } from '../src/server/deepseek/client';

const QUESTION = '退货验收无误后，多久发起退款？退款发起后多久到账？';

function span(quote: string, from = 0) {
  const start = QUESTION.indexOf(quote, from);
  return { start, end: start + quote.length, quote };
}
function grounded<T>(value: T, quote: string, from = 0) {
  return { value, source: span(quote, from) };
}
function itemIntent(quote: string, matter: string, mq: string, tq: string, from = 0) {
  return {
    question: span(quote, from),
    conditions: [],
    background: [span('退货')],
    negatedMatters: [],
    state: 'resolved',
    topic: grounded('refund', tq, from),
    matter: grounded(matter, mq, from),
    objects: [grounded('refund', tq, from)]
  };
}
function goodPlan() {
  return {
    kind: 'multiple',
    items: [
      { id: 'q1', verified: { basis: 'rule_verified', intent: itemIntent('多久发起退款', 'refund_initiation', '发起退款', '退款') } },
      { id: 'q2', verified: { basis: 'rule_verified', intent: itemIntent('退款发起后多久到账', 'refund_arrival', '到账', '退款', 15) } }
    ],
    sharedConditions: [grounded({ key: 'inspection', value: 'passed' }, '验收无误后')]
  };
}
function answered(id: 'q1' | 'q2', answer?: string) {
  return id === 'q1'
    ? {
        id,
        status: 'answered' as const,
        faqId: 'faq-return-refund',
        evidenceQuote: '验收无误后 3 个工作日内发起退款',
        answer: answer ?? '商家签收并验收无误后 3 个工作日内发起退款。'
      }
    : {
        id,
        status: 'answered' as const,
        faqId: 'faq-refund-timeline',
        evidenceQuote: '原支付渠道通常在 1–7 个工作日内退回',
        answer: answer ?? '退款发起后，原支付渠道通常在 1–7 个工作日内退回。'
      };
}

async function ask(options: {
  envelope: unknown;
  items?: MultiGeneration['items'];
  question?: string;
}) {
  const classify = vi.fn(async () => 'policy' as const);
  const classifier: IntentClassifier = {
    classify,
    classifyAndPlan: vi.fn(async () => options.envelope)
  };
  const generate: DeepSeekGenerator = {
    generate: vi.fn(async () => ({ status: 'insufficient_evidence' as const })),
    generateMulti: vi.fn(async () => ({ items: options.items ?? [answered('q1'), answered('q2')] }))
  };
  const app = buildApp({
    config: {
      chatMode: 'deepseek',
      deepseekApiKey: 'sk-server-test',
      policyAnswerChain: 'simplified',
      retrievalStrategy: 'rrf-rerank',
      multiPolicy: { enabled: true }
    },
    handoffClassifier: classifier,
    generate
  });
  try {
    const response = await app.inject({
      method: 'POST',
      url: '/api/chat',
      headers: { host: 'eval.shopcare.test', origin: 'http://eval.shopcare.test' },
      payload: { question: options.question ?? QUESTION, policyResponseVersion: 2 }
    });
    return { body: response.json(), classify, generate };
  } finally {
    await app.close();
  }
}

describe('对抗验收修复', () => {
  it('把「无需验收」塞进 sharedConditions 会把否定反转，整轮拒绝', async () => {
    const plan = goodPlan();
    plan.sharedConditions = [{ value: { key: 'inspection', value: 'passed' }, source: span('无需验收') }];
    const { body } = await ask({ envelope: { intent: 'policy', policyPlan: plan } });
    expect(body).toMatchObject({ status: 'insufficient_evidence' });
  });

  it('第三个诉求藏进 background 会被拒绝，不静默丢弃', async () => {
    const question = '退货条件是什么，退款到账要多久，手续费怎么算';
    const plan = {
      kind: 'multiple',
      items: [
        {
          id: 'q1',
          verified: {
            basis: 'rule_verified',
            intent: {
              question: { start: 0, end: 7, quote: '退货条件是什么' },
              conditions: [],
              background: [{ start: 16, end: 22, quote: '手续费怎么算' }],
              negatedMatters: [],
              state: 'resolved',
              topic: { value: 'return', source: { start: 0, end: 2, quote: '退货' } },
              matter: { value: 'return_condition', source: { start: 2, end: 4, quote: '条件' } },
              objects: [{ value: 'item', source: { start: 0, end: 2, quote: '退货' } }]
            }
          }
        },
        {
          id: 'q2',
          verified: {
            basis: 'rule_verified',
            intent: {
              question: { start: 8, end: 15, quote: '退款到账要多久' },
              conditions: [],
              background: [],
              negatedMatters: [],
              state: 'resolved',
              topic: { value: 'refund', source: { start: 8, end: 10, quote: '退款' } },
              matter: { value: 'refund_arrival', source: { start: 10, end: 12, quote: '到账' } },
              objects: [{ value: 'refund', source: { start: 8, end: 10, quote: '退款' } }]
            }
          }
        }
      ],
      sharedConditions: []
    };
    const { body } = await ask({
      envelope: { intent: 'policy', policyPlan: plan },
      question
    });
    expect(body).toMatchObject({ status: 'insufficient_evidence' });
  });

  it('模型判转人工时走既有 handoff，不被合法计划劫持', async () => {
    const { body } = await ask({
      envelope: { intent: 'handoff' },
      question: '退货条件是什么？帮我转人工'
    });
    expect(body).toMatchObject({ status: 'handoff' });
  });

  it('问号分隔的办理指令不再进入政策拆分', async () => {
    const { body } = await ask({
      envelope: { intent: 'policy', policyPlan: goodPlan() },
      question: '退款多久到账？我要换货'
    });
    expect(body).toMatchObject({ status: 'insufficient_evidence' });
    expect((body as { message?: string }).message ?? '').toContain('分开');
  });

  it('重复 ID 保留第一条通过核验的结果，另一子项不受影响', async () => {
    const { body } = await ask({
      envelope: { intent: 'policy', policyPlan: goodPlan() },
      items: [answered('q1'), answered('q1'), answered('q2')]
    });
    if (body.status !== 'multi_policy') {
      throw new Error('期望多诉求响应');
    }
    expect(body.items.map((item: { status: string }) => item.status)).toEqual(['answered', 'answered']);
  });

  it('生成正文与单问一样经过出站脱敏', async () => {
    const { body } = await ask({
      envelope: { intent: 'policy', policyPlan: goodPlan() },
      items: [answered('q1', '请联系 13812345678 查询。'), answered('q2')]
    });
    if (body.status !== 'multi_policy') {
      throw new Error('期望多诉求响应');
    }
    expect(body.items[0]).toMatchObject({ status: 'answered' });
    if (body.items[0]?.status !== 'answered') {
      return;
    }
    expect(body.items[0].answer).not.toContain('13812345678');
    expect(body.items[0].answer).toContain('****');
  });

  it('双问只调用一次合并分类与一次共享生成', async () => {
    const { classify, generate } = await ask({
      envelope: { intent: 'policy', policyPlan: goodPlan() }
    });
    expect(classify).not.toHaveBeenCalled();
    expect(vi.mocked(generate.generateMulti!)).toHaveBeenCalledTimes(1);
    expect(generate.generate).not.toHaveBeenCalled();
  });
});
