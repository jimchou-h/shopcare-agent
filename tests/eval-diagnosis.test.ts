import { describe, expect, it } from 'vitest';
import { diagnosePolicyOutcome } from '../scripts/eval/diagnosis';
import { runStrategyEvaluation, type EvalQuestion } from '../scripts/eval/strategy-runner';
import type { ChatResponse } from '../src/shared/chat';

const answered = (id: string): ChatResponse => ({
  status: 'answered',
  answer: '自签收起 7 天内可申请换货。',
  source: { id, title: id, excerpt: '原文', version: 'v1' },
  mode: 'preset'
});
const clarified: ChatResponse = { status: 'insufficient_evidence', message: '请补充信息' };

describe('政策问答的阶段失败归因', () => {
  it('按最早可验证偏差区分召回、排序、证据拒绝与最终引用或事实失败', () => {
    const base = {
      expectAnswered: true,
      expectedIds: ['faq-exchange-window'],
      keyFacts: [],
      status: 'insufficient_evidence',
      keyFactsMatched: true
    };
    expect(
      diagnosePolicyOutcome({ ...base, candidates: ['faq-return-window'] }).failureCategory
    ).toBe('recall_miss');
    expect(
      diagnosePolicyOutcome({
        ...base,
        candidates: ['a', 'b', 'c', 'd', 'e', 'faq-exchange-window']
      }).failureCategory
    ).toBe('ranking_miss');
    expect(
      diagnosePolicyOutcome({
        ...base,
        candidates: ['faq-exchange-window'],
        evidenceReason: 'ambiguous_request'
      })
    ).toMatchObject({ failureCategory: 'evidence_rejected', reason: 'ambiguous_request' });
    expect(
      diagnosePolicyOutcome({
        ...base,
        status: 'answered',
        evidenceId: 'faq-return-window',
        candidates: ['faq-exchange-window']
      }).failureCategory
    ).toBe('final_citation');
    expect(
      diagnosePolicyOutcome({
        ...base,
        status: 'answered',
        evidenceId: 'faq-exchange-window',
        keyFactsMatched: false,
        candidates: ['faq-exchange-window']
      }).failureCategory
    ).toBe('final_fact');
  });

  it('回答正确时不归因，无答案误答归入最终失败', () => {
    const passed = diagnosePolicyOutcome({
      expectAnswered: true,
      expectedIds: ['faq-exchange-window'],
      keyFacts: [],
      status: 'answered',
      evidenceId: 'faq-exchange-window',
      keyFactsMatched: true,
      candidates: ['faq-exchange-window']
    });
    expect(passed.failureCategory).toBeNull();
    // 观测器缺失也不能把回答正确的题倒推成召回失败。
    expect(
      diagnosePolicyOutcome({
        expectAnswered: true,
        expectedIds: ['faq-exchange-window'],
        keyFacts: [],
        status: 'answered',
        evidenceId: 'faq-exchange-window',
        keyFactsMatched: true,
        candidates: []
      }).failureCategory
    ).toBeNull();
    expect(
      diagnosePolicyOutcome({
        expectAnswered: false,
        expectedIds: [],
        keyFacts: [],
        status: 'answered',
        evidenceId: 'faq-exchange-window',
        keyFactsMatched: true,
        candidates: []
      }).failureCategory
    ).toBe('answer_unexpected');
  });
});

describe('策略对照的阶段归因', () => {
  const questions: EvalQuestion[] = [
    {
      sampleId: 'p1',
      category: 'synonym',
      question: '换货期限是多久？',
      expectAnswered: true,
      evidenceIds: ['faq-exchange-window'],
      keyFacts: []
    },
    {
      sampleId: 'p2',
      category: 'gap',
      question: '会员积分怎么算？',
      expectAnswered: false,
      evidenceIds: [],
      keyFacts: []
    }
  ];

  it('同一回答模式下按有答案题分母报告正确率与失败阶段', async () => {
    const report = await runStrategyEvaluation(questions, {
      strategies: ['rule', 'bm25'],
      answer: async (question, strategy) => ({
        response: question.expectAnswered ? clarified : answered('faq-exchange-window'),
        observation: {
          requested: strategy,
          route: strategy,
          degraded: false,
          candidates: question.expectAnswered ? ['faq-exchange-window'] : [],
          retrievalMs: 0
        },
        latencyMs: 1
      })
    });
    for (const strategy of ['rule', 'bm25']) {
      const phase = report.summary[strategy]!.endToend;
      expect(phase.answeredAccuracy).toEqual({ numerator: 0, denominator: 1 });
      expect(phase.failureStages.evidence).toEqual({ numerator: 1, denominator: 1 });
    }
    expect(report.samples[0]!.outcomes.rule!.failureStage).toBe('evidence');
  });
});
