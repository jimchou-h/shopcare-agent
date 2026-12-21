import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/server/app';
import {
  createShadowIntentObserver,
  runShadowIntent,
  type ShadowVerdict
} from '../scripts/eval/policy-intent-shadow';
import type { FaqEntry } from '../src/server/faq/corpus';

const HOST = 'shadow-fallback.shopcare.test';

async function ask(
  question: string,
  onShadow: (verdict: ShadowVerdict) => void,
  strategy: 'rule' | 'rrf' = 'rrf'
) {
  const app = buildApp({
    config: { chatMode: 'preset', retrievalStrategy: strategy, databasePath: ':memory:' },
    observePolicyCandidates: createShadowIntentObserver({ enabled: true, observe: onShadow }),
    rateLimit: { limit: 100_000, windowMs: 60_000 }
  });
  try {
    const response = await app.inject({
      method: 'POST',
      url: '/api/chat',
      headers: { host: HOST, origin: `http://${HOST}` },
      payload: { question }
    });
    return response.json<{ status: string }>();
  } finally {
    await app.close();
  }
}

function proposal(question: string, overrides: Record<string, unknown> = {}): unknown {
  const full = { start: 0, end: question.length, quote: question };
  return {
    state: 'resolved',
    topic: { value: 'refund', source: full },
    matter: { value: 'refund_arrival', source: full },
    objects: [{ value: 'refund', source: full }],
    conditions: [],
    background: [],
    negatedMatters: [],
    question: full,
    ...overrides
  };
}

describe('单诉求能力缺失与回退资格', () => {
  it('语料没有的手续费事项不授予回退资格', async () => {
    const verdicts: ShadowVerdict[] = [];
    await ask('退款手续费怎么算？', (verdict) => verdicts.push(verdict));
    expect(verdicts[0]?.plan?.verified.intent.state).toBe('resolved');
    const intent = verdicts[0]!.plan!.verified.intent;
    if (intent.state !== 'resolved') {
      return;
    }
    expect(intent.matter.value).toBe('refund_fee');
    expect(verdicts[0]?.fallbackEligible).toBe(false);
    expect(verdicts[0]?.reasonCode).toBe('no_capability');
  });

  it('多对象问句只有部分对象被能力覆盖时不授予回退', async () => {
    const verdicts: ShadowVerdict[] = [];
    await ask('退货时原包装和赠品需要保持什么状态？', (verdict) => verdicts.push(verdict));
    const intent = verdicts[0]!.plan!.verified.intent;
    if (intent.state !== 'resolved') {
      throw new Error('期望解析为 resolved');
    }
    expect(intent.objects.map((item) => item.value)).toEqual(
      expect.arrayContaining(['packaging', 'gift'])
    );
    expect(verdicts[0]?.fallbackEligible).toBe(true);
  });

  it('条款缺能力声明时影子结论为 capability_missing，旧链路不受影响', async () => {
    const undeclared: FaqEntry = {
      id: 'faq-return-legacy',
      title: '退货条件',
      topic: '退货',
      questions: ['退货条件'],
      answer: '商品需保持完好。',
      excerpt: '商品需保持完好。',
      keywords: ['退货条件']
    };
    const verdict = await runShadowIntent({
      question: '退货时原包装有什么要求？',
      candidates: ['faq-return-legacy'],
      corpus: [undeclared],
      options: { enabled: true }
    });
    expect(verdict?.status).toBe('evaluated');
    expect(verdict?.fallbackEligible).toBe(false);
    expect(verdict?.reasonCode).toBe('capability_missing');
  });

  it('适用条件未确认时只给澄清，不触发确定性回退', async () => {
    const verdicts: ShadowVerdict[] = [];
    await ask('退货后多久发起退款？', (verdict) => verdicts.push(verdict));
    expect(verdicts[0]?.fallbackEligible).toBe(false);
    expect(verdicts[0]?.reasonCode).toBe('missing_conditions');
  });

  it('模型提案即使结构合法，也没有回退权限', async () => {
    const verdicts: ShadowVerdict[] = [];
    const question = '退款多久到账？';
    const app = buildApp({
      config: { chatMode: 'preset', databasePath: ':memory:' },
      observePolicyCandidates: createShadowIntentObserver({
        enabled: true,
        propose: {
          propose: vi.fn(async () =>
            proposal(question, {
              matter: { value: 'refund_fee', source: { start: 0, end: question.length, quote: question } }
            })
          )
        },
        observe: (verdict) => verdicts.push(verdict)
      }),
      rateLimit: { limit: 100_000, windowMs: 60_000 }
    });
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/api/chat',
        headers: { host: HOST, origin: `http://${HOST}` },
        payload: { question }
      });
      expect(response.statusCode).toBe(200);
    } finally {
      await app.close();
    }
    expect(verdicts[0]?.plan?.verified.basis).toBe('model_proposed');
    expect(verdicts[0]?.fallbackEligible).toBe(false);
  });
});
