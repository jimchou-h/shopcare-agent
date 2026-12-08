import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MULTI_DATASET,
  formatMultiReport,
  itemPassed,
  readMultiDataset,
  runMultiEvaluation
} from '../scripts/eval/multi-policy.js';

describe('双诉求复评脚本', () => {
  it('按冻结分母逐项统计并核对调用次数与时延', async () => {
    const dataset = readMultiDataset(DEFAULT_MULTI_DATASET);
    const report = await runMultiEvaluation(dataset);

    expect(report.cases).toBe(4);
    expect(report.metrics.roundPassRate).toMatchObject({ numerator: 3, denominator: 4 });
    expect(report.metrics.itemCitationAccuracy).toMatchObject({ numerator: 6, denominator: 6 });
    expect(report.metrics.noAnswerFalseAnswerRate).toMatchObject({ numerator: 1, denominator: 2 });
    expect(report.metrics.evidenceRetention.denominator).toBeGreaterThan(0);
    expect(report.calls).toEqual({
      multiPlanCalls: 4,
      multiGenerationCalls: 4,
      singlePlanCalls: 0,
      singleClassifyCalls: 8,
      singleGenerationCalls: 8
    });
    // 一次共享生成：生成调用数不能随子项数翻倍。
    expect(report.calls.multiGenerationCalls).toBe(report.calls.multiPlanCalls);
    expect(report.latencyMs.multiEndToEndP95).toBeGreaterThan(0);
    expect(report.latencyMs.singleEndToEndP95).toBeGreaterThan(0);
  });

  it('独立留出集可单独聚合，且报告不携带问句或正文', async () => {
    const dataset = readMultiDataset(DEFAULT_MULTI_DATASET);
    const report = await runMultiEvaluation(dataset, { subset: 'holdout' });
    expect(report.subset).toBe('holdout');
    expect(report.cases).toBe(1);
    const serialized = JSON.stringify(report);
    for (const testCase of dataset.cases) {
      expect(serialized).not.toContain(testCase.question);
      for (const item of testCase.items) {
        if (item.answer) {
          expect(serialized).not.toContain(item.answer);
        }
      }
    }
    expect(formatMultiReport(report)).toContain('整轮通过率');
  });

  it('没有适用分母时写 N/A 而不是伪造通过', async () => {
    const dataset = readMultiDataset(DEFAULT_MULTI_DATASET);
    const noAnswerCase = structuredClone(dataset.cases[2]!);
    noAnswerCase.id = 'multi-only-no-answer';
    noAnswerCase.items = [
      { ...noAnswerCase.items[0]!, expectation: 'no_answer', evidenceIds: [], keyFacts: [] },
      { ...noAnswerCase.items[1]!, expectation: 'no_answer', evidenceIds: [], keyFacts: [] }
    ];
    const report = await runMultiEvaluation(
      { ...dataset, cases: [noAnswerCase] },
      { subset: 'all' }
    );
    expect(report.metrics.itemCitationAccuracy.value).toBe('N/A');
    expect(report.metrics.evidenceRetention.value).toBe('N/A');
    expect(report.releaseDecision).toBe('hold');
  });

  it('无答案项只有明确说明证据不足才算通过，缺项与可重试失败都记失败', () => {
    const dataset = readMultiDataset(DEFAULT_MULTI_DATASET);
    const item = structuredClone(dataset.cases[2]!.items[1]!);
    expect(item.expectation).toBe('no_answer');
    expect(itemPassed(item, undefined)).toBe(false);
    expect(
      itemPassed(item, {
        id: 'q2',
        label: '退款',
        status: 'unavailable',
        reason: 'retrieval_timeout',
        message: '查询政策依据超时，请重试。'
      })
    ).toBe(false);
    expect(
      itemPassed(item, {
        id: 'q2',
        label: '退款',
        status: 'insufficient_evidence',
        reason: 'missing_context',
        message: '现有政策依据不足以回答这个问题，请补充具体条件。'
      })
    ).toBe(true);
  });

  it('拆分被拒、两个子项都缺项时，整轮不记通过', async () => {
    const dataset = readMultiDataset(DEFAULT_MULTI_DATASET);
    const rejected = structuredClone(dataset.cases[0]!);
    rejected.id = 'multi-split-rejected';
    rejected.question = '无需验收，多久发起退款？退款发起后多久到账？';
    rejected.sharedConditions = [];
    rejected.items = [
      {
        ...rejected.items[0]!,
        // 让模型给出的第一段原文不在原问里，计划必须整轮拒绝。
        questionQuote: '原句里没有的片段',
        from: 5,
        backgroundQuotes: [],
        expectation: 'no_answer',
        evidenceIds: [],
        keyFacts: []
      },
      {
        ...rejected.items[1]!,
        from: 12,
        backgroundQuotes: [],
        expectation: 'no_answer',
        evidenceIds: [],
        keyFacts: []
      }
    ];
    rejected.baselineQuestions = ['多久发起退款？', '退款发起后多久到账？'];

    const report = await runMultiEvaluation({ ...dataset, cases: [rejected] }, { subset: 'all' });
    const round = report.rounds[0]!;
    expect(round.items.map((item) => item.actualStatus)).toEqual(['missing', 'missing']);
    expect(round.items.some((item) => item.passed)).toBe(false);
    expect(round.passed).toBe(false);
    expect(report.metrics.roundPassRate).toMatchObject({ numerator: 0, denominator: 1 });
    expect(report.releaseDecision).toBe('hold');
  });
});
