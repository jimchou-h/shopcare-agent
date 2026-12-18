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

/**
 * 合法九类等权。真实类别只看冻结期望标签是否出现（TP+FN>0），仅出现在预测里的
 * 类只贡献 FP，不能补齐标注。九类标注齐全才输出完整 Macro F1，缺任一类记 N/A；
 * 标注齐全但某类没有正确预测时该类 F1 为 0，仍参与九类等权。
 */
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
    // 10.4：真实类别只看该标签是否作为冻结期望出现（TP+FN>0），
    // 仅作为预测出现的 FP 不算有标注，不能补齐九类分母。
    if (t + n === 0) {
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
      // 九类标注齐全才输出完整等权值；缺任一类为零分母/不可比，记 N/A。
      value: missingClasses.length > 0 || classesWithSamples.length !== INTENT_LABELS.length
        ? null
        : sum / classesWithSamples.length,
      classesWithSamples,
      missingClasses,
      perClass
    },
    confusion: [...cells.values()].sort((a, b) =>
      a.expected.localeCompare(b.expected) || a.predicted.localeCompare(b.predicted)
    )
  };
}
