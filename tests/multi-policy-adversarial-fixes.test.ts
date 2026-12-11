import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/server/app';
import type { IntentClassifier } from '../src/server/chat/handoff';
import type {
  DeepSeekGeneration,
  DeepSeekGenerator,
  MultiGeneration
} from '../src/server/deepseek/client';

const QUESTION = '退货验收无误后，多久发起退款？退款发起后多久到账？';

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
  intent?: 'policy' | 'handoff' | 'exchange';
  items?: MultiGeneration['items'];
  question?: string;
  single?: DeepSeekGeneration;
}) {
  const classify = vi.fn(async () => options.intent ?? {
    intent: 'policy' as const,
    policyPlan: { kind: 'multiple', items: ['退货验收无误后，多久发起退款？', '退款发起后多久到账？'] }
  });
  const classifier: IntentClassifier = { classify };
  const generate: DeepSeekGenerator = {
    generate: vi.fn(async () => options.single ?? { status: 'insufficient_evidence' as const }),
    generateMulti: vi.fn(async () => ({ items: options.items ?? [answered('q1'), answered('q2')] }))
  };
  const app = buildApp({
    config: {
      chatMode: 'deepseek',
      deepseekApiKey: 'sk-server-test',
      policyAnswerChain: 'simplified',
      retrievalStrategy: 'rrf-rerank'
    },
    policyPlanReplay: { enabled: true },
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
  it('模型判转人工时走既有 handoff，不被合法计划劫持', async () => {
    const { body } = await ask({
      intent: 'handoff',
      question: '退货条件是什么？帮我转人工'
    });
    expect(body).toMatchObject({ status: 'handoff' });
  });

  it('句中带「申请换货」不再被规则拦截，模型判政策就按单问作答', async () => {
    const question = '请问申请换货的期限是多久？';
    const { body, generate } = await ask({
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
      intent: 'exchange',
      question: '退款多久到账？我要换货'
    });
    expect(body).toMatchObject({ status: 'exchange_flow' });
    expect(generate.generateMulti).not.toHaveBeenCalled();
  });

  it('重复 ID 保留第一条通过核验的结果，另一子项不受影响', async () => {
    const { body } = await ask({
      items: [answered('q1'), answered('q1'), answered('q2')]
    });
    if (body.status !== 'multi_policy') {
      throw new Error('期望多诉求响应');
    }
    expect(body.items.map((item: { status: string }) => item.status)).toEqual(['answered', 'answered']);
  });

  it('生成正文与单问一样经过出站脱敏', async () => {
    const { body } = await ask({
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
    const { body, classify } = await ask({
      intent: 'handoff',
      question: '帮我申请换货，帮我转人工'
    });
    expect(body).toMatchObject({ status: 'handoff' });
    expect(classify).toHaveBeenCalledTimes(1);
  });

  it.each([
    '我的订单昨天签收了，退款要多久？',
    '如果商品已经验收，退款多久发起？',
    '原路退款和余额退款哪个更快？'
  ])('单问保留整句进入 C：%s', async (question) => {
    const { body, generate } = await ask({ question });
    expect(body).not.toHaveProperty('items');
    expect(generate.generateMulti).not.toHaveBeenCalled();
    expect(generate.generate).toHaveBeenCalledTimes(1);
    expect(vi.mocked(generate.generate).mock.calls[0]![0].question).toBe(question);
  });
});
