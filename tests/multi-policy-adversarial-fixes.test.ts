import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/server/app';
import type { IntentClassifier } from '../src/server/chat/handoff';
import type {
  DeepSeekGeneration,
  DeepSeekGenerator,
  MultiGeneration
} from '../src/server/deepseek/client';

const QUESTION = '退货验收无误后，多久发起退款？退款发起后多久到账？';

function goodPlan() {
  return {
    kind: 'multiple',
    items: [
      { fragment: '多久发起退款', topic: 'refund', matter: 'refund_initiation', objects: ['refund'] },
      {
        fragment: '退款发起后多久到账',
        topic: 'refund',
        matter: 'refund_arrival',
        objects: ['refund']
      }
    ],
    sharedConditions: [{ fragment: '验收无误后' }]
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
  single?: DeepSeekGeneration;
}) {
  const classify = vi.fn(async () => 'policy' as const);
  const classifyAndPlan = vi.fn(async () => options.envelope);
  const classifier: IntentClassifier = {
    classify,
    classifyAndPlan
  };
  const generate: DeepSeekGenerator = {
    generate: vi.fn(async () => options.single ?? { status: 'insufficient_evidence' as const }),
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
    return { body: response.json(), classify, classifyAndPlan, generate };
  } finally {
    await app.close();
  }
}

describe('对抗验收修复', () => {
  it('否定条件按原文进入检索，不再被反向渲染成肯定', async () => {
    const plan = goodPlan();
    const question = '无需验收，多久发起退款？退款发起后多久到账？';
    plan.sharedConditions = [{ fragment: '无需验收' }];
    const { body, generate } = await ask({ envelope: { intent: 'policy', policyPlan: plan }, question });
    expect(body).toMatchObject({ status: 'multi_policy' });
    const call = vi.mocked(generate.generateMulti!).mock.calls[0]?.[0];
    const q1 = call?.items.find((item) => item.id === 'q1')?.question ?? '';
    expect(q1).toContain('无需验收');
    expect(q1).not.toContain('验收无误');
  });

  it('未认领的余文随子项进入生成，不再词面拒绝整轮', async () => {
    const question = '退货条件是什么，退款到账要多久，手续费怎么算';
    const plan = {
      kind: 'multiple',
      items: [{ fragment: '退货条件是什么' }, { fragment: '退款到账要多久' }],
      sharedConditions: []
    };
    const { body, generate } = await ask({
      envelope: { intent: 'policy', policyPlan: plan },
      question,
      items: [answered('q1', '退货商品需保持完好。'), answered('q2')]
    });
    expect(body).toMatchObject({ status: 'multi_policy' });
    const call = vi.mocked(generate.generateMulti!).mock.calls[0]?.[0];
    expect(call?.items[0]?.question).toContain('手续费怎么算');
    expect(call?.items[1]?.question).toContain('手续费怎么算');
  });

  it('局部条件定位失败被丢弃，原问余文保留，另一项照常回答', async () => {
    const question = '海淘订单多久发起退款？退款发起后多久到账？';
    const plan = {
      kind: 'multiple',
      items: [
        { fragment: '多久发起退款', conditions: [{ fragment: '跨境支付' }] },
        { fragment: '退款发起后多久到账' }
      ],
      sharedConditions: []
    };
    const { body, generate } = await ask({
      envelope: { intent: 'policy', policyPlan: plan },
      question
    });
    expect(body).toMatchObject({
      status: 'multi_policy',
      items: [{ id: 'q1', status: 'answered' }, { id: 'q2', status: 'answered' }]
    });
    const call = vi.mocked(generate.generateMulti!).mock.calls[0]?.[0];
    const q1 = call?.items.find((item) => item.id === 'q1')?.question ?? '';
    const q2 = call?.items.find((item) => item.id === 'q2')?.question ?? '';
    expect(q1).toContain('海淘订单');
    expect(q1).not.toContain('跨境支付');
    expect(q2).not.toContain('跨境支付');
  });

  it('共享条件定位失败被丢弃，两项都不接收模型附加的事实', async () => {
    const question = '海淘订单多久发起退款？退款发起后多久到账？';
    const plan = {
      kind: 'multiple',
      items: [{ fragment: '多久发起退款' }, { fragment: '退款发起后多久到账' }],
      sharedConditions: [{ fragment: '该订单已通过验收' }]
    };
    const { body, generate } = await ask({
      envelope: { intent: 'policy', policyPlan: plan },
      question
    });
    expect(body).toMatchObject({
      status: 'multi_policy',
      items: [{ id: 'q1', status: 'answered' }, { id: 'q2', status: 'answered' }]
    });
    const call = vi.mocked(generate.generateMulti!).mock.calls[0]?.[0];
    for (const item of call?.items ?? []) {
      expect(item.question).toContain('海淘订单');
      expect(item.question).not.toContain('该订单已通过验收');
    }
  });

  it('模型判转人工时走既有 handoff，不被合法计划劫持', async () => {
    const { body } = await ask({
      envelope: { intent: 'handoff' },
      question: '退货条件是什么？帮我转人工'
    });
    expect(body).toMatchObject({ status: 'handoff' });
  });

  it('句中带「申请换货」不再被规则拦截，模型判政策就按单问作答', async () => {
    const question = '请问申请换货的期限是多久？';
    const { body, generate } = await ask({
      envelope: { intent: 'policy', policyPlan: { kind: 'single' } },
      question,
      single: {
        status: 'answered',
        faqId: 'faq-exchange-window',
        evidenceQuote: '顾客自签收商品之日起 7 天内（含第 7 天）可提交换货申请',
        answer: '签收后 7 天内（含第 7 天）可申请换货。'
      }
    });
    expect(body).toMatchObject({ status: 'answered', source: { id: 'faq-exchange-window' } });
    expect(generate.generate).toHaveBeenCalledTimes(1);
    expect(generate.generateMulti).not.toHaveBeenCalled();
  });

  it('模型判办理时走既有换货入口，不进入政策拆分', async () => {
    const { body, generate } = await ask({
      envelope: { intent: 'exchange' },
      question: '退款多久到账？我要换货'
    });
    expect(body).toMatchObject({ status: 'exchange_flow' });
    expect(generate.generateMulti).not.toHaveBeenCalled();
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

  it('v2 复合句只走一次模型分类，转人工优先于同句的办理请求', async () => {
    const { body, classify, classifyAndPlan } = await ask({
      envelope: { intent: 'handoff' },
      question: '帮我申请换货，帮我转人工'
    });
    expect(body).toMatchObject({ status: 'handoff' });
    expect(classifyAndPlan).toHaveBeenCalledTimes(1);
    expect(classify).not.toHaveBeenCalled();
  });

  it('局部条件只随本项检索，共享条件按原文随两项检索', async () => {
    const question = '验收无误后，多久发起退款？部分退货，退款多久到账？';
    const plan = {
      kind: 'multiple',
      items: [
        { fragment: '多久发起退款' },
        {
          fragment: '退款多久到账',
          conditions: [{ fragment: '部分退货' }]
        }
      ],
      sharedConditions: [{ fragment: '验收无误后' }]
    };
    const { body, generate } = await ask({ envelope: { intent: 'policy', policyPlan: plan }, question });
    expect(body).toMatchObject({ status: 'multi_policy' });
    const call = vi.mocked(generate.generateMulti!).mock.calls[0]?.[0];
    const q1 = call?.items.find((item) => item.id === 'q1')?.question ?? '';
    const q2 = call?.items.find((item) => item.id === 'q2')?.question ?? '';
    expect(q1).toContain('验收无误后');
    expect(q1).not.toContain('部分退货');
    expect(q2).toContain('部分退货');
    expect(q2).toContain('验收无误后');
  });

  it('双问只调用一次合并分类与一次共享生成', async () => {
    const { classify, generate } = await ask({
      envelope: { intent: 'policy', policyPlan: goodPlan() }
    });
    expect(classify).not.toHaveBeenCalled();
    expect(vi.mocked(generate.generateMulti!)).toHaveBeenCalledTimes(1);
    expect(generate.generate).not.toHaveBeenCalled();
  });

  it('同义条件按原文继续，不因词面不匹配枚举而拒绝', async () => {
    const question = '整单退货后，多久发起退款？商品验收过了，退款多久到账？';
    const plan = {
      kind: 'multiple',
      items: [
        { fragment: '多久发起退款', conditions: [{ fragment: '整单退货后' }] },
        { fragment: '退款多久到账', conditions: [{ fragment: '商品验收过了' }] }
      ],
      sharedConditions: []
    };
    const { body, generate } = await ask({ envelope: { intent: 'policy', policyPlan: plan }, question });
    expect(body).toMatchObject({ status: 'multi_policy' });
    const call = vi.mocked(generate.generateMulti!).mock.calls[0]?.[0];
    expect(call?.items[0]?.question).toContain('整单退货后');
    expect(call?.items[1]?.question).toContain('商品验收过了');
  });

  it('错误的意图标签不能再挡住正确的引用出处', async () => {
    const plan = {
      kind: 'multiple',
      items: [
        { fragment: '多久发起退款', topic: 'return', matter: 'return_condition', objects: ['item'] },
        { fragment: '退款发起后多久到账', topic: 'refund', matter: 'refund_arrival' }
      ],
      sharedConditions: [{ fragment: '验收无误后' }]
    };
    const { body } = await ask({ envelope: { intent: 'policy', policyPlan: plan } });
    expect(body).toMatchObject({
      status: 'multi_policy',
      items: [
        { id: 'q1', status: 'answered', source: { id: 'faq-return-refund' } },
        { id: 'q2', status: 'answered', source: { id: 'faq-refund-timeline' } }
      ]
    });
  });

  it('真正的跨项引用仍被拒，另一项继续作答', async () => {
    const question = '退货条件是什么？退款到账要多久？';
    const plan = {
      kind: 'multiple',
      items: [{ fragment: '退货条件是什么' }, { fragment: '退款到账要多久' }],
      sharedConditions: []
    };
    const { body } = await ask({
      envelope: { intent: 'policy', policyPlan: plan },
      question,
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

  it('无依据的手续费诉求只澄清那一项，另一项照常作答', async () => {
    const question = '验收无误后，多久发起退款？退款手续费怎么算？';
    const plan = {
      kind: 'multiple',
      items: [{ fragment: '多久发起退款' }, { fragment: '退款手续费怎么算' }],
      sharedConditions: [{ fragment: '验收无误后' }]
    };
    const { body } = await ask({
      envelope: { intent: 'policy', policyPlan: plan },
      question,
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
});
