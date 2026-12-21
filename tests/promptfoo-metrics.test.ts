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

  it('Macro F1 按冻结期望标签计真实类，缺四类为 N/A，手算各类 F1 仍可核对', () => {
    const metrics = intentClassificationMetrics(outcomes);
    // 真实类（TP+FN>0）：policy/exchange/return_request/handoff/clarify；其余四类无标注。
    expect(metrics.macroF1.classesWithSamples.sort()).toEqual([
      'clarify', 'exchange', 'handoff', 'policy', 'return_request'
    ]);
    expect(metrics.macroF1.missingClasses.sort()).toEqual([
      'address', 'order_query', 'product_policy_qa', 'product_qa'
    ]);
    // policy/exchange/clarify 各 2/3，handoff/return_request 为 0；缺类时完整值为 N/A。
    expect(metrics.macroF1.perClass.policy).toBeCloseTo(2 / 3);
    expect(metrics.macroF1.perClass.handoff).toBe(0);
    expect(metrics.macroF1.value).toBeNull();
  });

  it('九类齐全才给出完整值；某类全错时该类 0 仍参与九类等权', () => {
    const allNine = [
      'policy', 'exchange', 'return_request', 'address', 'order_query',
      'handoff', 'product_qa', 'product_policy_qa', 'clarify'
    ] as const;
    const full = allNine.map((label) => ({ expected: label, actual: label, success: true }));
    expect(intentClassificationMetrics(full).macroF1.value).toBeCloseTo(1);
    expect(intentClassificationMetrics(full).macroF1.missingClasses).toEqual([]);
    // 把 handoff 那题改成失败（期望 handoff、预测 clarify）：handoff F1=0，
    // clarify 因错误预测得一个 FP，F1=2/3，其余 7 类为 1，九类等权 = (7+2/3)/9。
    const withOneWrong = full.map((item) =>
      (item.expected === 'handoff' ? { ...item, actual: 'clarify' as const, success: false } : item));
    const m = intentClassificationMetrics(withOneWrong);
    expect(m.macroF1.missingClasses).toEqual([]);
    expect(m.macroF1.perClass.handoff).toBe(0);
    expect(m.macroF1.perClass.clarify).toBeCloseTo(2 / 3);
    expect(m.macroF1.value).toBeCloseTo((7 + 2 / 3) / 9);
  });

  it('仅作为预测出现的类别不补齐真实标注', () => {
    // 只有 policy 有标注；exchange 只作为错误预测出现，不能算作有标注类。
    const m = intentClassificationMetrics([
      { expected: 'policy', actual: 'exchange', success: false }
    ]);
    expect(m.macroF1.classesWithSamples).toEqual(['policy']);
    expect(m.macroF1.missingClasses).toContain('exchange');
    expect(m.confusion.some((cell) => cell.expected === 'policy' && cell.predicted === 'exchange')).toBe(true);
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
