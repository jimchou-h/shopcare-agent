import { describe, expect, it } from 'vitest';
import {
  intentClassificationMetrics,
  type ClassificationOutcome
} from '../scripts/eval/promptfoo/metrics';
import { readIntentDataset } from '../scripts/eval/promptfoo/dataset';
import { readIntentFixtures } from '../scripts/eval/promptfoo/intent-fixtures';
import { buildIntentTestSuite } from '../scripts/eval/promptfoo/intent-suite';

/**
 * 7.1：Accuracy 与九类 Macro F1 只从同次原生结果计算。
 * 失败与执行错误都按该真实类 FN；缺类标注时完整九类值为 N/A。
 */
describe('7.1 原生结果派生分类指标', () => {
  const outcomes: ClassificationOutcome[] = [
    { expected: 'policy', actual: 'policy', success: true },
    { expected: 'policy', actual: 'exchange', success: false },
    { expected: 'exchange', actual: 'exchange', success: true },
    { expected: 'return_request', actual: 'ERROR:not_called', success: false },
    { expected: 'handoff', actual: 'clarify', success: false },
    { expected: 'clarify', actual: 'clarify', success: true }
  ];

  it('Accuracy 用全部预定题作分母，失败与执行错误都计入', () => {
    const metrics = intentClassificationMetrics(outcomes);
    expect(metrics.accuracy.denominator).toBe(6);
    expect(metrics.accuracy.numerator).toBe(3);
    expect(metrics.accuracy.value).toBeCloseTo(0.5);
  });

  it('Macro F1 只按未缺标注的类等权平均，手算单类 F1', () => {
    const metrics = intentClassificationMetrics(outcomes);
    // policy: TP1 FP0 FN1 → F1 = 2/(2+0+1) = 0.6667
    // exchange: TP1 FP1 FN0 → F1 = 2/(2+1+0) = 0.6667
    // clarify: TP1 FP1 FN0 → F1 = 0.6667
    // handoff: TP0 FP0 FN1 → F1 = 0
    // return_request: TP0 FP0 FN1 → F1 = 0
    // 其余四类无标注 → 不计入均值，且返回缺类清单
    expect(metrics.macroF1.classesWithSamples.sort()).toEqual([
      'clarify', 'exchange', 'handoff', 'policy', 'return_request'
    ]);
    expect(metrics.macroF1.value).toBeCloseTo((2 / 3 + 2 / 3 + 0 + 0 + 2 / 3) / 5);
    expect(metrics.macroF1.missingClasses.sort()).toEqual([
      'address', 'order_query', 'product_policy_qa', 'product_qa'
    ]);
  });

  it('九类齐全才给出完整九类值，缺任一类为 N/A', () => {
    const allNine = [
      'policy', 'exchange', 'return_request', 'address', 'order_query',
      'handoff', 'product_qa', 'product_policy_qa', 'clarify'
    ] as const;
    const full = allNine.map((label) => ({ expected: label, actual: label, success: true }));
    expect(intentClassificationMetrics(full).macroF1.value).toBeCloseTo(1);
    expect(intentClassificationMetrics(full).macroF1.missingClasses).toEqual([]);
  });

  it('非法输出不按合法标签计分，不能掩盖未调用', () => {
    const metrics = intentClassificationMetrics([
      { expected: 'policy', actual: 'ERROR:not_called', success: false }
    ]);
    expect(metrics.accuracy.numerator).toBe(0);
    expect(metrics.confusion.some((cell) => String(cell.predicted) === 'ERROR:not_called')).toBe(false);
    // 单类样本不足以代表九类宏平均，记 N/A 而不是 0。
    expect(metrics.macroF1.value).toBeNull();
  });

  it('10.4 分母为 0 或类别不足时记 N/A，不编造数值', () => {
    const empty = intentClassificationMetrics([]);
    expect(empty.accuracy.value).toBeNull();
    expect(empty.macroF1.value).toBeNull();
    const oneClass = intentClassificationMetrics([{ expected: 'policy', actual: 'policy', success: true }]);
    expect(oneClass.macroF1.value).toBeNull();
    expect(oneClass.macroF1.classesWithSamples).toEqual(['policy']);
    expect(oneClass.macroF1.missingClasses).toHaveLength(8);
  });
});

describe('7.1 原生 equals 断言接入', () => {
  it('意图套件用内建 equals 与 metadata，不再注入项目 javascript 判分', async () => {
    const dataset = await readIntentDataset();
    const fixtures = await readIntentFixtures();
    const { testSuite } = buildIntentTestSuite(dataset, fixtures);
    const tests = testSuite.tests as Array<Record<string, unknown>> | undefined;
    expect(tests).toHaveLength(15);
    for (const test of tests ?? []) {
      const assertions = (test as { assert?: Array<{ type?: string; value?: unknown }> }).assert ?? [];
      expect(assertions.map((item) => item.type)).toContain('equals');
      expect(assertions.some((item) => item.type === 'javascript')).toBe(false);
      expect((test as { metadata?: { sampleId?: string } }).metadata?.sampleId).toMatch(/^intent-/);
    }
  });
});
