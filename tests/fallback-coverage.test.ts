import { describe, expect, it, vi } from 'vitest';
import { runShadowSideAnswer } from '../scripts/eval/shadow';
import { answerChatQuestion } from '../src/server/policy/answer-question';
import { buildApp } from '../src/server/app';
import { DeepSeekError } from '../src/server/deepseek/client';
import { FAQ_CORPUS, type FaqEntry } from '../src/server/faq/corpus';
import { createShadowIntentObserver, runShadowIntent } from '../scripts/eval/policy-intent-shadow';

const HOST = 'fallback.shopcare.test';
const QUESTION = '退货时原包装和赠品需要保持什么状态？';

function corpusWith(answer: string, excerpt: string): readonly FaqEntry[] {
  return FAQ_CORPUS.map((entry) =>
    entry.id === 'faq-return-condition' ? { ...entry, answer, excerpt } : entry
  );
}

function refusingGenerator() {
  return {
    generate: vi.fn(async (): Promise<{ status: 'insufficient_evidence' }> => ({
      status: 'insufficient_evidence'
    }))
  };
}

describe('#43 完整回退文案', () => {
  it.each([
    '纸盒有条压痕，退货审核用什么量化标准判断影不影响二次销售？',
    '寄回的赠品没有防伪贴，退货审核规定可以补什么东西替代贴纸？'
  ])('政策缺少细节时，HTTP 与简化影子都返回说明（%s）', async (question) => {
    const generate = {
      generate: vi.fn(async () => ({
        status: 'insufficient_evidence' as const,
        reason: 'policy_detail_not_specified' as const
      }))
    };
    const expected = {
      status: 'insufficient_evidence',
      message: '当前可查到的政策没有说明你问的这个细节。'
    };
    const app = buildApp({
      config: {
        chatMode: 'deepseek',
        retrievalStrategy: 'bm25',
        policyAnswerChain: 'candidate',
        databasePath: ':memory:'
      },
      generate
    });
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/api/chat',
        headers: { host: HOST, origin: `http://${HOST}` },
        payload: { question }
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual(expected);

      const candidates = ['faq-return-condition'];
      const verdict = await runShadowIntent({
        question,
        candidates,
        corpus: FAQ_CORPUS,
        options: { enabled: true, profile: 'simplified' }
      });
      expect(verdict?.fallbackEligible).toBe(true);
      const shadow = await runShadowSideAnswer({
        question,
        verdict,
        profile: 'simplified',
        protectedCandidateIds: candidates,
        baselineResponse: { status: 'insufficient_evidence', message: '证据不足。' },
        generate
      });
      expect(shadow.response).toEqual(expected);
      expect(generate.generate).toHaveBeenCalledTimes(2);
    } finally {
      await app.close();
    }
  });

  it('结论漏掉所问对象时，用覆盖全部对象的已核验原文摘录作答', async () => {
    const generate = refusingGenerator();
    const answer = await answerChatQuestion(QUESTION, {
      mode: 'deepseek',
      strategy: 'rule',
      answerChain: 'candidate',
      corpus: corpusWith(
        '商品应保持完好，配件齐全。',
        '退货商品需保持完好，配件、赠品及原包装齐全。'
      ),
      generate,
      observePolicyCandidates: createShadowIntentObserver({ enabled: true, profile: 'simplified' })
    });

    expect(generate.generate).toHaveBeenCalledTimes(1);
    expect(answer).toMatchObject({
      status: 'answered',
      mode: 'fallback',
      source: { id: 'faq-return-condition' }
    });
    if (answer.status === 'answered') {
      expect(answer.answer).toContain('原包装');
      expect(answer.answer).toContain('赠品');
    }
  });

  it('已核验原文也缺对象时保持证据不足，不臆造政策', async () => {
    const answer = await answerChatQuestion(QUESTION, {
      mode: 'deepseek',
      strategy: 'rule',
      answerChain: 'candidate',
      corpus: corpusWith(
        '商品应保持完好，配件齐全。',
        '退货商品需保持完好，原包装齐全。'
      ),
      generate: refusingGenerator(),
      observePolicyCandidates: createShadowIntentObserver({ enabled: true, profile: 'simplified' })
    });

    expect(answer.status).toBe('insufficient_evidence');
  });

  it('上游超时成功回退时，HTTP 仍拿到完整文案且轨迹保留上游故障', async () => {
    const spans: Array<{ name: string; attributes: Record<string, unknown> }> = [];
    const app = buildApp({
      config: {
        chatMode: 'deepseek',
        retrievalStrategy: 'rule',
        policyAnswerChain: 'candidate',
        databasePath: ':memory:'
      },
      generate: {
        generate: async () => {
          throw new DeepSeekError('timeout');
        }
      },
      observePolicyCandidates: createShadowIntentObserver({ enabled: true, profile: 'simplified' }),
      tracer: {
        mode: 'local',
        start: () => ({
          enabled: true,
          traceId: 'fallback-trace',
          setAttribute: () => undefined,
          addSpan: (name: string, attributes: Record<string, unknown>) => {
            spans.push({ name, attributes });
          },
          startSpan: () => undefined,
          end: () => undefined
        }),
        shutdown: async () => undefined
      },
      rateLimit: { limit: 100_000, windowMs: 60_000 }
    });
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/api/chat',
        headers: { host: HOST, origin: `http://${HOST}` },
        payload: { question: QUESTION }
      });
      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body).toMatchObject({ status: 'answered', mode: 'fallback' });
      expect(body.status === 'answered' && body.answer).toContain('原包装');
      expect(body.status === 'answered' && body.answer).toContain('赠品');
      expect(spans).toContainEqual(
        expect.objectContaining({
          name: 'generation.answer',
          attributes: expect.objectContaining({ status: 'error', reason: 'timeout' })
        })
      );
    } finally {
      await app.close();
    }
  });
});
