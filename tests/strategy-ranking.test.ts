import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/server/app';
import { runStrategyEvaluation, type EvalQuestion } from '../scripts/eval/strategy-runner';
import type { ChatResponse } from '../src/shared/chat';
import type { RetrievalObservation } from '../src/server/chat/retrieval-route';

const questions: EvalQuestion[] = [
  {
    sampleId: 'rank-1',
    category: 'ranking',
    question: '换货期限',
    expectAnswered: true,
    evidenceIds: ['faq-exchange-window'],
    keyFacts: []
  }
];

function observation(candidates: string[]): RetrievalObservation {
  return { requested: 'bm25', route: 'bm25', degraded: false, retrievalMs: 0, candidates };
}

describe('按真实候选排名计分的策略评测', () => {
  it('正确条款排第 5 时 Hit@5 命中但 MRR@5 记 1/5，排第 1 记 1', async () => {
    const answered: ChatResponse = {
      status: 'answered',
      answer: '政策结论',
      source: { id: 'faq-exchange-window', title: 't', excerpt: 'e', version: 'v1' },
      mode: 'preset'
    };
    const at5 = await runStrategyEvaluation(questions, {
      strategies: ['bm25'],
      answer: async () => ({
        response: answered,
        observation: observation([
          'faq-a',
          'faq-b',
          'faq-c',
          'faq-d',
          'faq-exchange-window'
        ]),
        latencyMs: 1
      })
    });
    expect(at5.summary.bm25!.endToend.hitAt5).toEqual({ numerator: 1, denominator: 1 });
    expect(at5.summary.bm25!.endToend.mrrAt5.numerator).toBeCloseTo(0.2);
    expect(at5.summary.bm25!.endToend.hitAt1).toEqual({ numerator: 0, denominator: 1 });

    const at1 = await runStrategyEvaluation(questions, {
      strategies: ['bm25'],
      answer: async () => ({
        response: answered,
        observation: observation(['faq-exchange-window', 'faq-a']),
        latencyMs: 1
      })
    });
    expect(at1.summary.bm25!.endToend.mrrAt5.numerator).toBe(1);
  });

  it('候选在 5 名之外不计 Hit@5 与 MRR@5', async () => {
    const report = await runStrategyEvaluation(questions, {
      strategies: ['bm25'],
      answer: async () => ({
        response: {
          status: 'answered',
          answer: '政策结论',
          source: { id: 'faq-exchange-window', title: 't', excerpt: 'e', version: 'v1' },
          mode: 'preset'
        },
        observation: observation(['a', 'b', 'c', 'd', 'e', 'faq-exchange-window']),
        latencyMs: 1
      })
    });
    expect(report.summary.bm25!.endToend.hitAt5.numerator).toBe(0);
    expect(report.summary.bm25!.endToend.mrrAt5.numerator).toBe(0);
  });

  it('端到端正确率核对关键事实，缺事实不算通过', async () => {
    const withFacts: EvalQuestion[] = [{ ...questions[0]!, keyFacts: ['7 天内'] }];
    const report = await runStrategyEvaluation(withFacts, {
      strategies: ['bm25'],
      answer: async () => ({
        response: {
          status: 'answered',
          answer: '请咨询客服',
          source: { id: 'faq-exchange-window', title: 't', excerpt: 'e', version: 'v1' },
          mode: 'preset'
        },
        observation: observation(['faq-exchange-window']),
        latencyMs: 1
      })
    });
    expect(report.summary.bm25!.endToend.responseAccuracy.numerator).toBe(0);
  });
});

describe('BM25 无依据题误答回归', () => {
  for (const question of ['你们支持分期付款吗？', '会员积分怎么算？']) {
    it(`BM25 对「${question}」澄清，不引用无关政策`, async () => {
      const app = buildApp({
        config: { chatMode: 'preset', retrievalStrategy: 'bm25', databasePath: ':memory:' }
      });
      const response = await app.inject({
        method: 'POST',
        url: '/api/chat',
        payload: { question }
      });
      expect(response.statusCode).toBe(200);
      const body = response.json<ChatResponse>();
      expect(body.status).toBe('insufficient_evidence');
      expect(body).not.toHaveProperty('source');
      await app.close();
    });
  }

  it('降级到 BM25 的 RRF 路线同样对无依据题澄清', async () => {
    const app = buildApp({
      config: { chatMode: 'preset', retrievalStrategy: 'rrf', databasePath: ':memory:' }
    });
    const response = await app.inject({
      method: 'POST',
      url: '/api/chat',
      payload: { question: '你们支持分期付款吗？' }
    });
    const body = response.json<ChatResponse>();
    expect(body.status).toBe('insufficient_evidence');
    expect(body).not.toHaveProperty('source');
    await app.close();
  });
});
