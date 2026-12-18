import { INTENT_LABELS, type IntentLabel } from './contracts.js';

/**
 * 7.1：指标从同次原生结果派生，不重新判题。
 * success 直接取 Promptfoo 原生断言结果；实际输出仅在合法标签内参与混淆矩阵，
 * ERROR:* 等失败输出只记错误、不伪装成某个合法类。
 */
export interface ClassificationOutcome {
  expected: IntentLabel;
  actual: string;
  success: boolean;
}

export interface ConfusionCell {
  expected: IntentLabel;
  predicted: IntentLabel;
  count: number;
}

export interface AccuracyMetric {
  numerator: number;
  denominator: number;
  /** 10.4：分母为 0 时记 N/A（null），不编造 0 或 100%。 */
  value: number | null;
}

export interface MacroF1Metric {
  value: number | null;
  classesWithSamples: IntentLabel[];
  missingClasses: IntentLabel[];
  perClass: Record<string, number>;
}

export interface IntentMetrics {
  accuracy: AccuracyMetric;
  macroF1: MacroF1Metric;
  confusion: ConfusionCell[];
}

/** 合法九类等权：每类按 TP/FP/FN 算 F1，未出现的类不计均值但单列缺失。 */
export function intentClassificationMetrics(outcomes: readonly ClassificationOutcome[]): IntentMetrics {
  const successCount = outcomes.filter((item) => item.success).length;
  const accuracy: AccuracyMetric = {
    numerator: successCount,
    denominator: outcomes.length,
    value: outcomes.length === 0 ? null : successCount / outcomes.length
  };

  const validLabels = new Set<string>(INTENT_LABELS);
  const tp = new Map<IntentLabel, number>();
  const fp = new Map<IntentLabel, number>();
  const fn = new Map<IntentLabel, number>();
  const cells = new Map<string, ConfusionCell>();

  for (const label of INTENT_LABELS) {
    tp.set(label, 0);
    fp.set(label, 0);
    fn.set(label, 0);
  }

  for (const item of outcomes) {
    // 成功只表示 equals 通过，即实际标签等于期望；此时才累计 TP。
    if (item.success) {
      tp.set(item.expected, (tp.get(item.expected) ?? 0) + 1);
      const key = `${item.expected}>${item.expected}`;
      const cell = cells.get(key) ?? { expected: item.expected, predicted: item.expected, count: 0 };
      cell.count += 1;
      cells.set(key, cell);
      continue;
    }
    // 未调用、超时、非法标签等失败：真实类 FN；非法输出不进混淆矩阵。
    fn.set(item.expected, (fn.get(item.expected) ?? 0) + 1);
    if (validLabels.has(item.actual)) {
      const predicted = item.actual as IntentLabel;
      fp.set(predicted, (fp.get(predicted) ?? 0) + 1);
      const key = `${item.expected}>${predicted}`;
      const cell = cells.get(key) ?? { expected: item.expected, predicted, count: 0 };
      cell.count += 1;
      cells.set(key, cell);
    }
  }

  const perClass: Record<string, number> = {};
  const classesWithSamples: IntentLabel[] = [];
  const missingClasses: IntentLabel[] = [];
  let sum = 0;
  for (const label of INTENT_LABELS) {
    const t = tp.get(label) ?? 0;
    const f = fp.get(label) ?? 0;
    const n = fn.get(label) ?? 0;
    if (t + f + n === 0) {
      missingClasses.push(label);
      continue;
    }
    classesWithSamples.push(label);
    const value = (2 * t) / (2 * t + f + n);
    perClass[label] = value;
    sum += value;
  }

  return {
    accuracy,
    macroF1: {
      // 10.4：只有零个或一个类别有样本时不足以代表九类宏平均，记 N/A；
      // 否则缺 8 类却被算成 1.0 会掩盖分母不足。
      value: classesWithSamples.length < 2 ? null : sum / classesWithSamples.length,
      classesWithSamples,
      missingClasses,
      perClass
    },
    confusion: [...cells.values()].sort((a, b) =>
      a.expected.localeCompare(b.expected) || a.predicted.localeCompare(b.predicted)
    )
  };
}
