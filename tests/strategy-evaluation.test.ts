import { describe, expect, it } from 'vitest';
import type { ChatResponse } from '../src/shared/chat';
import type { RetrievalObservation } from '../src/server/chat/retrieval-route';
import { runStrategyEvaluation, type EvalQuestion } from '../scripts/eval/strategy-runner';

const questions: EvalQuestion[] = [
  {
    sampleId: 'p1',
    category: 'synonym',
    question: '换货期限是多久？',
    expectAnswered: true,
    evidenceIds: ['faq-exchange-window'], keyFacts: []
  },
  {
    sampleId: 'p2',
    category: 'ambiguous',
    question: '换货期限和退货期限分别是多久？',
    expectAnswered: false,
    evidenceIds: [], keyFacts: []
  },
  {
    sampleId: 'p3',
    category: 'gap',
    question: '会员积分兑换规则',
    expectAnswered: false,
    evidenceIds: [], keyFacts: []
  }
];

const answered = (id: string): ChatResponse => ({
  status: 'answered',
  answer: '政策结论',
  source: { id, title: id, excerpt: '原文', version: 'v1' },
  mode: 'preset'
});
const clarified: ChatResponse = {
  status: 'insufficient_evidence',
  message: '请补充信息'
};

describe('实际问答链路的策略对照评测', () => {
  it('五策略含 rrf-rerank，逐题记录实际路线与端到端判定', async () => {
    const strategies = ['rule', 'bm25', 'vector', 'rrf', 'rrf-rerank'] as const;
    const observation: RetrievalObservation = {
      requested: 'rrf-rerank',
      route: 'rrf-rerank',
      degraded: false, retrievalMs: 0, candidates: ['faq-exchange-window']
    };
    const report = await runStrategyEvaluation(questions, {
      strategies: [...strategies],
      answer: async (question, strategy) => ({
        response: question.expectAnswered ? answered('faq-exchange-window') : clarified,
        observation: { ...observation, requested: strategy as never },
        latencyMs: 3
      })
    });

    expect(report.strategies).toEqual([...strategies]);
    expect(report.samples).toHaveLength(questions.length);
    for (const sample of report.samples) {
      for (const strategy of strategies) {
        const outcome = sample.outcomes[strategy]!;
        expect(outcome.route).toBeTruthy();
        expect(typeof outcome.passed).toBe('boolean');
        expect(outcome.executed).toBe(true);
      }
    }
    expect(report.summary['rrf-rerank']!.endToend.responseAccuracy.denominator).toBe(3);
    expect(report.summary['rrf-rerank']!.endToend.latency.p95Ms).toBeGreaterThanOrEqual(0);
  });

  it('RRF 无向量降级为 BM25 单路时，标记降级并不计入完整双路汇总', async () => {
    const strategies = ['bm25', 'rrf'] as const;
    const report = await runStrategyEvaluation(questions, {
      strategies: [...strategies],
      answer: async (question, strategy) => ({
        response: question.expectAnswered ? answered('faq-exchange-window') : clarified,
        observation:
          strategy === 'rrf'
            ? { requested: 'rrf', route: 'rrf-fallback-bm25', degraded: true, reason: '向量适配器未配置', retrievalMs: 0, candidates: [] }
            : { requested: 'bm25', route: 'bm25', degraded: false, retrievalMs: 0, candidates: [] },
        latencyMs: 3
      })
    });

    const rrf = report.summary.rrf!;
    // 降级题只计入 degraded 汇总，完整双路 executed 为 0、指标为 N/A。
    expect(rrf.degraded.executed).toBe(3);
    expect(rrf.full.executed).toBe(0);
    expect(rrf.full.hitAt1.denominator).toBe(0);
    for (const sample of report.samples) {
      expect(sample.outcomes.rrf!.degraded).toBe(true);
      expect(sample.outcomes.rrf!.route).toBe('rrf-fallback-bm25');
    }
  });

  it('不可执行的策略逐题标记未执行，不计作成功', async () => {
    const report = await runStrategyEvaluation(questions, {
      strategies: ['rule', 'vector'],
      unavailable: { vector: '向量适配器未配置' },
      answer: async (question) => ({
        response: question.expectAnswered ? answered('faq-exchange-window') : clarified,
        observation: { requested: 'rule', route: 'rule', degraded: false, retrievalMs: 0, candidates: [] },
        latencyMs: 1
      })
    });
    expect(report.degraded.vector).toBe('向量适配器未配置');
    for (const sample of report.samples) {
      expect(sample.outcomes.vector!.executed).toBe(false);
    }
    expect(report.summary.vector!.endToend.executed).toBe(0);
    expect(report.summary.vector!.endToend.responseAccuracy.denominator).toBe(0);
  });

  it('无答案误答只统计期望澄清却给出答复的题', async () => {
    const report = await runStrategyEvaluation(questions, {
      strategies: ['rule'],
      answer: async (question) => ({
        // p1 期望回答但给澄清；p2/p3 期望澄清却误答。
        response: question.sampleId === 'p1' ? clarified : answered('faq-address-after'),
        observation: { requested: 'rule', route: 'rule', degraded: false, retrievalMs: 0, candidates: [] },
        latencyMs: 1
      })
    });
    const summary = report.summary.rule!;
    expect(summary.endToend.noAnswerFalseAnswer).toEqual({ numerator: 2, denominator: 2 });
    expect(summary.endToend.responseAccuracy.numerator).toBe(0);
  });
});
