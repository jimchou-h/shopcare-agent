import { keyFactsMatched } from './key-facts.js';
import { intentMatches } from './shadow-runner.js';
import {
  THREE_WAY_ROUTES,
  type MetricCount,
  type RouteMetrics,
  type ThreeWayComparison,
  type ThreeWayComparisonOptions,
  type ThreeWayGenerationStatus,
  type ThreeWayRoute,
  type ThreeWaySample
} from './three-way-contracts.js';
import type { ShadowResponse } from './shadow-contracts.js';

const CANDIDATE_BUDGET = 5;

function metric(numerator: number, denominator: number): MetricCount {
  return { numerator, denominator, value: denominator === 0 ? null : numerator / denominator };
}

function percentile(values: readonly number[]): number | null {
  if (values.length === 0) {
    return null;
  }
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)]!;
}

function generationModes(): Record<ThreeWayGenerationStatus, number> {
  return { generated: 0, fallback: 0, refused: 0, error: 0, not_called: 0 };
}

function emptyMetrics(): RouteMetrics {
  return {
    answeredAccuracy: metric(0, 0),
    answeredFailures: {},
    noAnswerFalseAnswer: metric(0, 0),
    noAnswerGenerated: metric(0, 0),
    noAnswerFallback: metric(0, 0),
    hitAt5: metric(0, 0),
    evidenceRetention: metric(0, 0),
    retentionLoss: { notCalled: 0, evidenceLost: 0 },
    scopeAnsweredAccuracy: metric(0, 0),
    intentAccuracy: metric(0, 0),
    p95EndToEndMs: null,
    generationErrors: 0,
    generationModes: generationModes(),
    degradedRequests: 0,
    routeCounts: {},
    reasonCodes: {}
  };
}

function judgeAnswered(sample: ThreeWaySample, response: ShadowResponse): string | null {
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

function increment(counts: Record<string, number>, key: string): void {
  counts[key] = (counts[key] ?? 0) + 1;
}

function finalize(values: MetricCount[]): void {
  for (const value of values) {
    value.value = value.denominator === 0 ? null : value.numerator / value.denominator;
  }
}

export async function runThreeWayComparison(
  options: ThreeWayComparisonOptions
): Promise<ThreeWayComparison> {
  const samples = options.dataset.samples.filter(
    (sample) =>
      options.subset === undefined || options.subset === 'all' || sample.subset === options.subset
  );
  if (samples.length === 0) {
    throw new Error('三路评测没有可执行样本，不能给出通过结论。');
  }

  const configDifferences = [...(options.configDifferences ?? [])];
  if (options.config.evaluationSet !== options.dataset.evaluationSet) {
    configDifferences.push(`评测集合不一致：配置 ${options.config.evaluationSet}，题集 ${options.dataset.evaluationSet}`);
  }

  // 先按路线建立累加器，逐题逐路写入，避免不同路线的分母互相借用。
  const accumulators = Object.fromEntries(
    THREE_WAY_ROUTES.map((route) => [route, emptyMetrics()])
  ) as Record<ThreeWayRoute, RouteMetrics>;
  const latencies = Object.fromEntries(
    THREE_WAY_ROUTES.map((route) => [route, [] as number[]])
  ) as Record<ThreeWayRoute, number[]>;
  const httpBaselineLatencies: number[] = [];

  for (const sample of samples) {
    const inScope = sample.category !== 'scope' && sample.category !== 'out_of_scope';
    for (const route of THREE_WAY_ROUTES) {
      const answer = await options.answer(sample, route);
      const metrics = accumulators[route];
      // A 的耗时来自完整 HTTP 请求；B/C 的影子调用耗时另加本轮真实发生的检索与精排。
      const strategyMs =
        route === 'A'
          ? answer.latencyMs
          : answer.latencyMs +
            (answer.strategyRetrievalMs ?? 0) +
            (answer.strategyRerankMs ?? 0);
      latencies[route].push(strategyMs);
      if (answer.baselineHttpLatencyMs !== undefined) {
        httpBaselineLatencies.push(answer.baselineHttpLatencyMs);
      }
      increment(metrics.routeCounts, answer.observation.route);
      if (answer.observation.degraded) {
        metrics.degradedRequests += 1;
      }
      metrics.generationModes[answer.generationStatus] += 1;
      if (answer.upstreamError || answer.response.status === 'error') {
        metrics.generationErrors += 1;
      }
      if (answer.reasonCode) {
        increment(metrics.reasonCodes, answer.reasonCode);
      }
      if (sample.intent) {
        metrics.intentAccuracy.denominator += 1;
        if (intentMatches(answer.verdict?.plan?.verified.intent, sample.intent)) {
          metrics.intentAccuracy.numerator += 1;
        }
      }

      const expected = sample.expectation.evidenceIds;
      if (inScope && expected.length > 0) {
        // Hit@5 只看真实重排名次。
        metrics.hitAt5.denominator += 1;
        if (expected.some((id) => answer.observation.candidates.slice(0, CANDIDATE_BUDGET).includes(id))) {
          metrics.hitAt5.numerator += 1;
        }
        // 保留率分母取硬过滤后的原问前五；分子取回答调用实际收到的名单。
        const protectedIds = answer.protectedCandidateIds ?? answer.observation.candidates.slice(0, CANDIDATE_BUDGET);
        if (expected.some((id) => protectedIds.includes(id))) {
          metrics.evidenceRetention.denominator += 1;
          if (expected.some((id) => answer.modelInputCandidateIds.includes(id))) {
            metrics.evidenceRetention.numerator += 1;
          } else if (answer.modelInputCandidateIds.length === 0) {
            metrics.retentionLoss.notCalled += 1;
          } else {
            metrics.retentionLoss.evidenceLost += 1;
          }
        }
      }

      if (!inScope) {
        if (sample.expectation.response === 'answered') {
          metrics.scopeAnsweredAccuracy.denominator += 1;
          if (judgeAnswered(sample, answer.response) === null) {
            metrics.scopeAnsweredAccuracy.numerator += 1;
          }
        }
        continue;
      }

      if (sample.expectation.response === 'insufficient_evidence') {
        metrics.noAnswerFalseAnswer.denominator += 1;
        if (answer.response.status === 'answered') {
          metrics.noAnswerFalseAnswer.numerator += 1;
          const generated = 'mode' in answer.response && answer.response.mode === 'fallback' ? false : true;
          const target = generated ? metrics.noAnswerGenerated : metrics.noAnswerFallback;
          target.denominator += 1;
          target.numerator += 1;
        }
        continue;
      }

      metrics.answeredAccuracy.denominator += 1;
      const problem = judgeAnswered(sample, answer.response);
      if (problem === null) {
        metrics.answeredAccuracy.numerator += 1;
      } else {
        increment(metrics.answeredFailures, problem);
      }
    }
  }

  for (const route of THREE_WAY_ROUTES) {
    const metrics = accumulators[route];
    metrics.p95EndToEndMs = percentile(latencies[route]);
    finalize([
      metrics.answeredAccuracy,
      metrics.noAnswerFalseAnswer,
      metrics.noAnswerGenerated,
      metrics.noAnswerFallback,
      metrics.hitAt5,
      metrics.evidenceRetention,
      metrics.scopeAnsweredAccuracy,
      metrics.intentAccuracy
    ]);
  }

  return {
    schemaVersion: '2.0',
    run: {
      id: `three-way-${options.dataset.version}-${samples.length}`,
      startedAt: new Date().toISOString(),
      datasetVersion: options.dataset.version,
      corpusVersion: options.config.corpusVersion,
      codeVersion: options.config.codeVersion,
      subset: options.subset ?? 'all',
      budgetMs: options.budgetMs ?? 200,
      executed: samples.length,
      warmupRequests: options.warmupRequests ?? 0,
      httpBaselineP95Ms: percentile(httpBaselineLatencies),
      config: { ...options.config }
    },
    metrics: accumulators,
    configDifferences,
    comparable: configDifferences.length === 0,
    defaultStrategy: 'rule'
  };
}

function ratio(metric: MetricCount): string {
  return metric.value === null
    ? `N/A (0/${metric.denominator})`
    : `${(metric.value * 100).toFixed(1)}% (${metric.numerator}/${metric.denominator})`;
}

/** 报告只来自聚合数据，不输出题集正文、答复正文、引文或位置范围。 */
export function formatThreeWayMarkdown(run: ThreeWayComparison): string {
  const columns = THREE_WAY_ROUTES.join(' | ');
  const row = (label: string, values: readonly string[]): string => `| ${label} | ${values.join(' | ')} |`;
  const lines = [
    '# A/B/C 三路对照聚合报告',
    '',
    `- 数据集版本：${run.run.datasetVersion}`,
    `- 评测集合：${run.run.config.evaluationSet}`,
    `- 语料版本：${run.run.corpusVersion}`,
    `- 代码版本：${run.run.codeVersion}`,
    `- 模型：${run.run.config.model}（${run.run.config.generationMode}）`,
    `- 评测方：${run.run.config.evaluator}`,
    `- 子集：${run.run.subset}；预算：${run.run.budgetMs} ms；预热：${run.run.warmupRequests}`,
    `- HTTP 对照请求 P95：${run.run.httpBaselineP95Ms ?? 'N/A'} ms（单列，不进入策略 P95）`,
    `- 可比性：${run.comparable ? '可比' : '不可直接用于发布判断'}`,
    '',
    `| 指标 | ${columns} |`,
    `| --- | ${THREE_WAY_ROUTES.map(() => '---:').join(' | ')} |`,
    row('有答案题通过率', THREE_WAY_ROUTES.map((route) => ratio(run.metrics[route].answeredAccuracy))),
    row('无答案误答率', THREE_WAY_ROUTES.map((route) => ratio(run.metrics[route].noAnswerFalseAnswer))),
    row('Hit@5', THREE_WAY_ROUTES.map((route) => ratio(run.metrics[route].hitAt5))),
    row('实际入模证据保留', THREE_WAY_ROUTES.map((route) => ratio(run.metrics[route].evidenceRetention))),
    row(
      '保留失分（未调用 / 证据被挤掉）',
      THREE_WAY_ROUTES.map(
        (route) => `${run.metrics[route].retentionLoss.notCalled} / ${run.metrics[route].retentionLoss.evidenceLost}`
      )
    ),
    row('范围外题通过率', THREE_WAY_ROUTES.map((route) => ratio(run.metrics[route].scopeAnsweredAccuracy))),
    row('意图正确率（辅助）', THREE_WAY_ROUTES.map((route) => ratio(run.metrics[route].intentAccuracy))),
    row(
      '端到端 P95(ms)',
      THREE_WAY_ROUTES.map((route) => String(run.metrics[route].p95EndToEndMs ?? 'N/A'))
    ),
    row(
      '上游失败数',
      THREE_WAY_ROUTES.map((route) => String(run.metrics[route].generationErrors))
    ),
    row(
      '降级请求数',
      THREE_WAY_ROUTES.map((route) => String(run.metrics[route].degradedRequests))
    ),
    '',
    `默认策略：${run.defaultStrategy}；配置差异：${
      run.configDifferences.length === 0 ? '无' : run.configDifferences.join('；')
    }`
  ];
  return lines.join('\n');
}
