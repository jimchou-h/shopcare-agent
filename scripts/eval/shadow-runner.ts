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
  actual: ReadonlyArray<{ key: string; value: string }>,
  expected: ReadonlyArray<{ key: string; value: string }>
): boolean {
  const key = (item: { key: string; value: string }) => `${item.key}:${item.value}`;
  const left = actual.map(key).sort();
  const right = expected.map(key).sort();
  return left.length === right.length && left.every((item, index) => item === right[index]);
}

export function intentMatches(intent: QuestionIntent | undefined, expected: ShadowIntentAnnotation): boolean {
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

function answeredFalsely(response: import('./shadow-contracts.js').ShadowResponse): boolean {
  return response.status === 'answered';
}

function inModelBudget(ids: readonly string[] | undefined): string[] {
  return (ids ?? []).slice(0, CANDIDATE_BUDGET);
}

/**
 * 证据保留率只看实际入模名单：重排名单里有正确条款不算数。
 * 分母取关闭影子时确实把正确条款送入模型的题。
 */
function evidenceRetention(
  sample: ShadowSample,
  baseline: ShadowAnswer,
  shadow: ShadowAnswer
): boolean | undefined {
  const expected = sample.expectation.evidenceIds;
  if (expected.length === 0) {
    return undefined;
  }
  // 分母按设计取重排预算内已有正确条款的题；分子才看影子侧实际入模名单。
  const reranked = inModelBudget(baseline.observation.candidates);
  if (!expected.some((id) => reranked.includes(id))) {
    return undefined;
  }
  const shadowInput = inModelBudget(shadow.shadowModelInputCandidateIds);
  return expected.some((id) => shadowInput.includes(id));
}

/** 影子误答按影子侧实际答复的 mode 归因，不用回退资格或原因码反推。 */
function shadowFalseAnswer(sample: ShadowSample, shadow: ShadowAnswer): 'generated' | 'fallback' | null {
  if (sample.expectation.response !== 'insufficient_evidence' || !shadow.shadowResponse) {
    return null;
  }
  const response = shadow.shadowResponse;
  if (!answeredFalsely(response)) {
    return null;
  }
  return 'mode' in response && response.mode === 'fallback' ? 'fallback' : 'generated';
}

/** 有答案题的判分：状态、引用和关键事实缺一不可；错误响应单列原因。 */
function judgeAnswered(
  sample: ShadowSample,
  response: import('./shadow-contracts.js').ShadowResponse
): string | null {
  if (response.status === 'error') {
    return 'generation_error';
  }
  if (response.status !== 'answered') {
    return 'wrong_status';
  }
  if (!sample.expectation.evidenceIds.includes(response.source.id)) {
    return 'wrong_citation';
  }
  if (!keyFactsMatched(sample.expectation.keyFacts, response.answer)) {
    return 'key_fact_missing';
  }
  return null;
}

export async function runShadowComparison(
  options: ShadowComparisonOptions
): Promise<ShadowComparison> {
  const samples = options.dataset.samples.filter(
    (sample) => options.subset === undefined || options.subset === 'all' || sample.subset === options.subset
  );
  if (samples.length === 0) {
    throw new Error('影子评测没有可执行样本，不能给出通过结论。');
  }
  const baselineLatencies: number[] = [];
  const withShadowLatencies: number[] = [];
  const shadowInternalLatencies: number[] = [];
  const shadowGenerationLatencies: number[] = [];
  const reasonCodes: Record<string, number> = {};

  let intentNumerator = 0;
  let intentDenominator = 0;
  let retentionNumerator = 0;
  let retentionDenominator = 0;
  let retentionNotGenerated = 0;
  let retentionEvidenceLost = 0;
  let baselineFalseNumerator = 0;
  let shadowGeneratedNumerator = 0;
  let shadowFallbackNumerator = 0;
  let noAnswerDenominator = 0;
  let answeredDenominator = 0;
  let answeredBaselinePassed = 0;
  let answeredShadowPassed = 0;
  const shadowAnswerFailures: Record<string, number> = {};
  let baselineGenerationErrors = 0;
  let shadowGenerationErrors = 0;

  for (const sample of samples) {
    const baseline = await options.answer(sample, 'baseline');
    const shadow = await options.answer(sample, 'shadow');
    // 超时/上游异常无论出现在有答案题还是无答案题，都计入可统计失败数。
    if (baseline.response.status === 'error') {
      baselineGenerationErrors += 1;
    }
    const shadowResponse = shadow.shadowResponse ?? shadow.response;
    if (shadowResponse.status === 'error') {
      shadowGenerationErrors += 1;
    }
    baselineLatencies.push(baseline.latencyMs);
    withShadowLatencies.push(shadow.latencyMs);
    if (shadow.shadow?.durationMs !== undefined) {
      shadowInternalLatencies.push(shadow.shadow.durationMs);
    }
    if (shadow.shadowGenerationMs !== undefined) {
      shadowGenerationLatencies.push(shadow.shadowGenerationMs);
    }
    if (shadow.shadow?.reasonCode) {
      const code = shadow.shadow.reasonCode;
      reasonCodes[code] = (reasonCodes[code] ?? 0) + 1;
    }

    if (sample.intent) {
      intentDenominator += 1;
      if (intentMatches(shadow.shadow?.plan?.verified.intent, sample.intent)) {
        intentNumerator += 1;
      }
    }

    const retained = evidenceRetention(sample, baseline, shadow);
    if (retained !== undefined) {
      retentionDenominator += 1;
      if (retained) {
        retentionNumerator += 1;
      } else if ((shadow.shadowModelInputCandidateIds ?? []).length === 0) {
        retentionNotGenerated += 1;
      } else {
        retentionEvidenceLost += 1;
      }
    }

    if (sample.expectation.response === 'insufficient_evidence') {
      noAnswerDenominator += 1;
      if (answeredFalsely(baseline.response)) {
        baselineFalseNumerator += 1;
      }
      const shadowFalse = shadowFalseAnswer(sample, shadow);
      if (shadowFalse === 'generated') {
        shadowGeneratedNumerator += 1;
      }
      if (shadowFalse === 'fallback') {
        shadowFallbackNumerator += 1;
      }
    } else {
      answeredDenominator += 1;
      const baselineReason = judgeAnswered(sample, baseline.response);
      if (baselineReason === null) {
        answeredBaselinePassed += 1;
      }
      const shadowReason = judgeAnswered(sample, shadowResponse);
      if (shadowReason === null) {
        answeredShadowPassed += 1;
      } else {
        shadowAnswerFailures[shadowReason] = (shadowAnswerFailures[shadowReason] ?? 0) + 1;
      }
    }
  }

  const budgetMs = options.budgetMs ?? 200;
  const baselineP95 = percentile(baselineLatencies);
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
      executed: samples.length,
      warmupRequests: options.warmupRequests ?? 0
    },
    metrics: {
      intentAccuracy: metric(intentNumerator, intentDenominator),
      evidenceRetention: metric(retentionNumerator, retentionDenominator),
      answeredAccuracy: {
        baseline: metric(answeredBaselinePassed, answeredDenominator),
        shadow: metric(answeredShadowPassed, answeredDenominator),
        shadowFailures: shadowAnswerFailures
      },
      generationErrors: {
        baseline: baselineGenerationErrors,
        shadow: shadowGenerationErrors
      },
      noAnswerFalseAnswer: {
        baseline: metric(baselineFalseNumerator, noAnswerDenominator),
        shadow: metric(shadowGeneratedNumerator + shadowFallbackNumerator, noAnswerDenominator),
        shadowGenerated: metric(shadowGeneratedNumerator, noAnswerDenominator),
        shadowFallback: metric(shadowFallbackNumerator, noAnswerDenominator)
      },
      retentionLoss: {
        notGenerated: retentionNotGenerated,
        evidenceLost: retentionEvidenceLost
      },
      p95: {
        plannedCallMs: baselineP95,
        withShadowMs: percentile(withShadowLatencies),
        shadowInternalMs: percentile(shadowInternalLatencies),
        shadowGenerationMs: percentile(shadowGenerationLatencies)
      }
    },
    reasonCodes,
    decision: baselineP95 !== null && baselineP95 > budgetMs ? 'over_budget' : 'within_budget',
    defaultStrategy: 'rule'
  };
}

function formatRatio(count: MetricCount): string {
  if (count.value === null) {
    return `N/A (0/${count.denominator})`;
  }
  return `${(count.value * 100).toFixed(1)}% (${count.numerator}/${count.denominator})`;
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
    `- 实际执行请求：${run.run.executed}（关闭影子 ${run.run.executed}，开启影子 ${run.run.executed}）`,
    `- 预热请求：每条链路 ${run.run.warmupRequests}（不计入 P95）`,
    '',
    '| 指标 | 结果 |',
    '| --- | ---: |',
    `| 意图正确率 | ${formatRatio(run.metrics.intentAccuracy)} |`,
    `| 证据保留率（实际入模） | ${formatRatio(run.metrics.evidenceRetention)} |`,
    `| 保留失分：影子未生成 / 证据被挤掉 | ${run.metrics.retentionLoss.notGenerated} / ${run.metrics.retentionLoss.evidenceLost} |`,
    `| 有答案题最终答复通过率（现有链路） | ${formatRatio(run.metrics.answeredAccuracy.baseline)} |`,
    `| 有答案题最终答复通过率（影子侧） | ${formatRatio(run.metrics.answeredAccuracy.shadow)} |`,
    `| 影子答复失分原因 | ${Object.entries(run.metrics.answeredAccuracy.shadowFailures).map(([code, count]) => `${code}=${count}`).join(', ') || '无'} |`,
    `| 生成超时/失败数（现有 / 影子） | ${run.metrics.generationErrors.baseline} / ${run.metrics.generationErrors.shadow} |`,
    `| 无答案误答率（现有链路实测） | ${formatRatio(run.metrics.noAnswerFalseAnswer.baseline)} |`,
    `| 无答案误答率（影子侧实测） | ${formatRatio(run.metrics.noAnswerFalseAnswer.shadow)} |`,
    `| 其中：生成 / 回退 | ${formatRatio(run.metrics.noAnswerFalseAnswer.shadowGenerated)} / ${formatRatio(run.metrics.noAnswerFalseAnswer.shadowFallback)} |`,
    `| 关闭影子请求 P95(ms) | ${run.metrics.p95.plannedCallMs ?? 'N/A'} |`,
    `| 开启影子请求 P95(ms) | ${run.metrics.p95.withShadowMs ?? 'N/A'} |`,
    `| 影子判断自身 P95(ms) | ${run.metrics.p95.shadowInternalMs ?? 'N/A'} |`,
    `| 影子侧生成校验 P95(ms) | ${run.metrics.p95.shadowGenerationMs ?? 'N/A'} |`,
    '',
    `决策：${run.decision}（预算按关闭影子的请求 P95 判定）；默认策略：${run.defaultStrategy}。开启影子的耗时只作新增开销诊断，不重复计入总量。`,
    '',
    `原因码：${
      Object.keys(run.reasonCodes).length === 0
        ? '无'
        : Object.entries(run.reasonCodes)
            .map(([code, count]) => `${code}=${count}`)
            .join(', ')}`
  ];
  return lines.join('\n');
}
