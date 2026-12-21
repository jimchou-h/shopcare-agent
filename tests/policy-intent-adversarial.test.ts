import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/server/app';
import { createShadowIntentObserver, runShadowIntent } from '../scripts/eval/policy-intent-shadow';
import { FAQ_CORPUS } from '../src/server/faq/corpus';

const HOST = 'shadow-adversarial.shopcare.test';

describe('影子链路对抗反例', () => {
  it('否定到账并正向问发起时限时，事项与否定绑定正确且回退只认发起', async () => {
    const question = '不是问退款到账，问的是验收无误后多久发起退款';
    const verdict = await runShadowIntent({
      question,
      candidates: ['faq-return-refund', 'faq-refund-timeline', 'faq-refund-route'],
      corpus: FAQ_CORPUS,
      options: { enabled: true }
    });
    const intent = verdict?.plan?.verified.intent;
    expect(intent?.state).toBe('resolved');
    if (intent?.state !== 'resolved') {
      return;
    }
    expect(intent.matter.value).toBe('refund_initiation');
    expect(intent.negatedMatters.map((item) => item.value)).toContain('refund_arrival');
    expect(verdict?.fallbackEligible).toBe(true);
    expect(verdict?.capabilityId).toBe('faq-return-refund');
  });

  it('观察器或轨迹回调抛错不影响 HTTP 答复', async () => {
    const app = buildApp({
      config: { chatMode: 'preset', databasePath: ':memory:' },
      observePolicyCandidates: createShadowIntentObserver({
        enabled: true,
        observe: () => {
          throw new Error('observer boom');
        }
      }),
      rateLimit: { limit: 100_000, windowMs: 60_000 }
    });
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/api/chat',
        headers: { host: HOST, origin: `http://${HOST}` },
        payload: { question: '退货需要什么条件？' }
      });
      expect(response.statusCode).toBe(200);
      expect(response.json<{ status: string }>().status).toBe('answered');
    } finally {
      await app.close();
    }
  });

  it('原文不支持关键事实时不给确定回退资格', async () => {
    const irrelevant = {
      id: 'faq-return-condition',
      title: '无关',
      topic: '退货',
      questions: ['原包装'],
      answer: '无关内容，不回答包装要求',
      excerpt: '无关内容，不回答包装要求',
      keywords: ['原包装']
    };
    const verdict = await runShadowIntent({
      question: '退货原包装有什么要求？',
      candidates: ['faq-return-condition'],
      corpus: [irrelevant],
      options: { enabled: true }
    });
    expect(verdict?.fallbackEligible).toBe(false);
  });

  it('条款只写商品完好时，不能支撑原包装要求的关键事实', async () => {
    // 能力声明保留包装对象，但正文和结论只谈「完好」，没有包装本身的要求。
    const tampered = {
      id: 'faq-return-condition',
      title: '退货商品条件',
      topic: '退货',
      questions: ['退货商品需要保持什么状态？'],
      answer: '商品应保持完好。',
      excerpt: '商品应保持完好。',
      keywords: ['退货', '完好']
    };
    const verdict = await runShadowIntent({
      question: '退货原包装有什么要求？',
      candidates: ['faq-return-condition'],
      corpus: [tampered],
      options: { enabled: true }
    });
    expect(verdict?.fallbackEligible).toBe(false);
    expect(verdict?.reasonCode).toBe('insufficient_support');
  });

  it('正文只提登记原包装照片时，不能支撑原包装退货要求', async () => {
    const tampered = {
      id: 'faq-return-condition',
      title: '退货商品条件',
      topic: '退货',
      questions: ['退货商品需要保持什么状态？'],
      answer: '商品应保持完好，客服可登记原包装照片。',
      excerpt: '商品应保持完好，客服可登记原包装照片。',
      keywords: ['退货', '原包装', '完好']
    };
    const verdict = await runShadowIntent({
      question: '退货原包装有什么要求？',
      candidates: ['faq-return-condition'],
      corpus: [tampered],
      options: { enabled: true }
    });
    expect(verdict?.fallbackEligible).toBe(false);
    expect(verdict?.reasonCode).toBe('insufficient_support');
  });

  it.each([
    '原包装无需保留，商品应保持完好。',
    '客服可登记原包装照片，商品应保持完好。',
    '原包装照片仅作登记，不必寄回，商品应保持完好。',
    '配件无需寄回，商品应保持完好。',
    '赠品不要求齐全，商品应保持完好。',
    '客服登记原包装照片。商品应保持完好。'
  ])('对象要求被否定或只作登记时不能回退：%s', async (text) => {
    const tampered = {
      id: 'faq-return-condition',
      title: '退货商品条件',
      topic: '退货',
      questions: ['退货商品需要保持什么状态？'],
      answer: text,
      excerpt: text,
      keywords: ['退货', '原包装', '完好']
    };
    const verdict = await runShadowIntent({
      question: '退货原包装有什么要求？',
      candidates: ['faq-return-condition'],
      corpus: [tampered],
      options: { enabled: true }
    });
    expect(verdict?.fallbackEligible).toBe(false);
    expect(verdict?.reasonCode).toBe('insufficient_support');
  });

  it('提案器异常不会穿透到调用方', async () => {
    const verdict = await runShadowIntent({
      question: '退款多久到账？',
      candidates: ['faq-refund-timeline'],
      corpus: FAQ_CORPUS,
      options: {
        enabled: true,
        propose: {
          propose: vi.fn(async () => {
            throw new Error('proposal boom');
          })
        }
      }
    });
    expect(verdict?.status).toBe('rejected');
    expect(verdict?.reasonCode).toBe('shadow_error');
  });
});
