import type {
  MetricCount,
  ShadowAnswer,
  ShadowComparison,
  ShadowComparisonOptions,
  ShadowIntentAnnotation,
  ShadowSample
} from './shadow-contracts.js';
import { keyFactsMatched } from './key-facts.js';
import type { QuestionIntent } from '../../src/server/policy-intent/types.js';

const CANDIDATE_BUDGET = 5;

function metric(numerator: number, denominator: number): MetricCount {
  return {
    numerator,
    denominator,
    value: denominator === 0 ? null : numerator / denominator
  };
}

function percentile(values: readonly number[]): number | null {
  if (values.length === 0) {
    return null;
  }
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)]!;
}

function sameConditionSet(
  actual: readonly { key: string; value: string }[],
  expected: readonly { key: string; value: string }[]
): boolean {
  const key = (item: { key: string; value: string }) => `${item.key}:${item.value}`;
  const left = actual.map(key).sort();
  const right = expected.map(key).sort();
  return left.length === right.length && left.every((item, index) => item === right[index]);
}

function intentMatches(intent: QuestionIntent | undefined, expected: ShadowIntentAnnotation): boolean {
  if (!intent || intent.state !== 'resolved') {
    return false;
  }
  return (
    intent.topic.value === expected.topic &&
    intent.matter.value === expected.matter &&
    sameConditionSet(
      intent.objects.map((object) => ({ key: object.value, value: object.value })),
      expected.objects.map((object) => ({ key: object, value: object }))
    ) &&
    sameConditionSet(
      intent.conditions.map((condition) => ({
        key: condition.value.key,
        value: condition.value.value
      })),
      expected.conditions.map((condition) => ({ key: condition.key, value: condition.value }))
    ) &&
    sameConditionSet(
      intent.negatedMatters.map((matter) => ({ key: matter.value, value: matter.value })),
      expected.negatedMatters.map((matter) => ({ key: matter, value: matter }))
    )
  );
}

function correctEvidenceInBudget(sample: ShadowSample, answer: ShadowAnswer): boolean {
  if (sample.expectation.evidenceIds.length === 0) {
    return false;
  }
  const budget = answer.observation.candidates.slice(0, CANDIDATE_BUDGET);
  return sample.expectation.evidenceIds.some((id) => budget.includes(id));
}

function answeredFalsely(response: import('./shadow-contracts.js').ShadowResponse): boolean {
  return response.status === 'answered';
}

/** 影子侧的误答按「计划生成的答案」与「确定性回退」分列归因。 */
function shadowFalseAnswer(sample: ShadowSample, answer: ShadowAnswer): 'generated' | 'fallback' | null {
  if (!answer.shadow || sample.expectation.response !== 'insufficient_evidence') {
    return null;
  }
  if (answer.shadow.fallbackEligible) {
    return 'fallback';
  }
  // 影子已经判定该问句没有可回答事项时，现有链路的误答不能算到影子头上。
  if (answer.shadow.reasonCode) {
    return null;
  }
  if (answeredFalsely(answer.response)) {
    return 'mode' in answer.response && answer.response.mode === 'fallback'
      ? 'fallback'
      : 'generated';
  }
  return null;
}

export async function runShadowComparison(
  options: ShadowComparisonOptions
): Promise<ShadowComparison> {
  const samples = options.dataset.samples.filter(
    (sample) => options.subset === undefined || options.subset === 'all' || sample.subset === options.subset
  );
  const plannedLatencies: number[] = [];
  const shadowLatencies: number[] = [];
  const totalLatencies: number[] = [];
  const reasonCodes: Record<string, number> = {};

  let intentNumerator = 0;
  let intentDenominator = 0;
  let retentionNumerator = 0;
  let retentionDenominator = 0;
  let baselineFalseNumerator = 0;
  let shadowGeneratedNumerator = 0;
  let shadowFallbackNumerator = 0;
  let noAnswerDenominator = 0;

  for (const sample of samples) {
    const answer = await options.answer(sample);
    plannedLatencies.push(answer.latencyMs);
    const shadowDuration = answer.shadow?.durationMs;
    if (shadowDuration !== undefined) {
      shadowLatencies.push(shadowDuration);
      totalLatencies.push(answer.latencyMs + shadowDuration);
    } else {
      totalLatencies.push(answer.latencyMs);
    }
    if (answer.shadow?.reasonCode) {
      const code = answer.shadow.reasonCode;
      reasonCodes[code] = (reasonCodes[code] ?? 0) + 1;
    }

    if (sample.intent) {
      intentDenominator += 1;
      if (intentMatches(answer.shadow?.plan?.verified.intent, sample.intent)) {
        intentNumerator += 1;
      }
    }

    if (correctEvidenceInBudget(sample, answer)) {
      retentionDenominator += 1;
      if (answer.shadow?.retainedCandidateIds.some((id) => sample.expectation.evidenceIds.includes(id))) {
        retentionNumerator += 1;
      }
    }

    if (sample.expectation.response === 'insufficient_evidence') {
      noAnswerDenominator += 1;
      if (answeredFalsely(answer.response)) {
        baselineFalseNumerator += 1;
      }
      const shadowFalse = shadowFalseAnswer(sample, answer);
      if (shadowFalse === 'generated') {
        shadowGeneratedNumerator += 1;
      }
      if (shadowFalse === 'fallback') {
        shadowFallbackNumerator += 1;
      }
    }
  }

  const budgetMs = options.budgetMs ?? 200;
  const p95 = percentile(plannedLatencies);
  return {
    schemaVersion: '1.0',
    run: {
      id: `shadow-${options.dataset.version}-${samples.length}`,
      startedAt: new Date().toISOString(),
      datasetVersion: options.dataset.version,
      corpusVersion: 'see-report-metadata',
      codeVersion: 'see-report-metadata',
      subset: options.subset ?? 'all',
      budgetMs,
      executed: samples.length
    },
    metrics: {
      intentAccuracy: metric(intentNumerator, intentDenominator),
      evidenceRetention: metric(retentionNumerator, retentionDenominator),
      noAnswerFalseAnswer: {
        baseline: metric(baselineFalseNumerator, noAnswerDenominator),
        shadow: metric(shadowGeneratedNumerator + shadowFallbackNumerator, noAnswerDenominator)
      },
      p95: {
        plannedCallMs: p95,
        shadowChainMs: percentile(shadowLatencies),
        shadowTotalMs: percentile(totalLatencies)
      }
    },
    reasonCodes,
    decision: p95 !== null && p95 > budgetMs ? 'over_budget' : 'within_budget',
    defaultStrategy: 'rule'
  };
}

function formatRatio(metric: MetricCount): string {
  if (metric.value === null) {
    return `N/A (0/${metric.denominator})`;
  }
  return `${(metric.value * 100).toFixed(1)}% (${metric.numerator}/${metric.denominator})`;
}

/** 摘要只来自聚合数据，不含逐题问句、回答正文或引文。 */
export function formatShadowMarkdown(run: ShadowComparison): string {
  const lines = [
    '# 单诉求影子对照聚合报告',
    '',
    `- 数据集版本：${run.run.datasetVersion}`,
    `- 语料版本：${run.run.corpusVersion}`,
    `- 代码版本：${run.run.codeVersion}`,
    `- 子集：${run.run.subset}`,
    `- 延迟预算：${run.run.budgetMs} ms`,
    `- 实际执行请求：${run.run.executed}`,
    '',
    '| 指标 | 结果 |',
    '| --- | ---: |',
    `| 意图正确率 | ${formatRatio(run.metrics.intentAccuracy)} |`,
    `| 证据保留率 | ${formatRatio(run.metrics.evidenceRetention)} |`,
    `| 无答案误答率（现有链路） | ${formatRatio(run.metrics.noAnswerFalseAnswer.baseline)} |`,
    `| 无答案误答率（影子判定，反事实） | ${formatRatio(run.metrics.noAnswerFalseAnswer.shadow)} |`,
    `| 计划调用 P95(ms) | ${run.metrics.p95.plannedCallMs ?? 'N/A'} |`,
    `| 影子链路 P95(ms) | ${run.metrics.p95.shadowChainMs ?? 'N/A'} |`,
    `| 计划+影子 P95(ms) | ${run.metrics.p95.shadowTotalMs ?? 'N/A'} |`,
    '',
    `决策：${run.decision}；默认策略：${run.defaultStrategy}。`,
    '',
    '原因码：' +
      (Object.keys(run.reasonCodes).length === 0
        ? '无'
        : Object.entries(run.reasonCodes)
            .map(([code, count]) => `${code}=${count}`)
            .join(', '))
  ];
  return lines.join('\n');
}
