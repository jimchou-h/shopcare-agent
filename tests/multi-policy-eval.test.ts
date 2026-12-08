import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MULTI_DATASET,
  formatMultiReport,
  readMultiDataset,
  runMultiEvaluation
} from '../scripts/eval/multi-policy.js';

describe('双诉求复评脚本', () => {
  it('按冻结分母逐项统计并核对调用次数与时延', async () => {
    const dataset = readMultiDataset(DEFAULT_MULTI_DATASET);
    const report = await runMultiEvaluation(dataset);

    expect(report.cases).toBe(3);
    expect(report.metrics.roundPassRate).toMatchObject({ numerator: 3, denominator: 3 });
    expect(report.metrics.itemCitationAccuracy).toMatchObject({ numerator: 5, denominator: 5 });
    expect(report.metrics.noAnswerFalseAnswerRate).toMatchObject({ numerator: 0, denominator: 1 });
    expect(report.metrics.evidenceRetention.denominator).toBeGreaterThan(0);
    expect(report.calls).toEqual({
      multiPlanCalls: 3,
      multiGenerationCalls: 3,
      singlePlanCalls: 0,
      singleClassifyCalls: 6,
      singleGenerationCalls: 6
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
});
