import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import {
  ADOPTION_THRESHOLDS,
  policyVectorAdoptionReportSchema,
  type MetricCount,
  type PolicyVectorAdoptionReport
} from './policy-vector-eval-contracts.js';

/**
 * 采用结论入口：只消费冻结的脱敏聚合报告，strict schema 拒绝题集与正文。
 *
 * 本入口既不发出任何真实请求，也不切换部署配置；替身或独立方未确认的报告
 * 一律记为 not_evaluated，达标也只给出「建议采用」，正式切换另行授权。
 */
export interface AdoptionCondition {
  code: string;
  passed: boolean;
  actual: string;
  threshold: string;
}

export interface PolicyVectorAdoptionDecision {
  reportId?: string;
  status: 'adopt' | 'keep_baseline' | 'not_evaluated';
  reasons: string[];
  conditions: AdoptionCondition[];
  defaultIndexSource: 'online';
}

function notEvaluated(reasons: string[], reportId?: string): PolicyVectorAdoptionDecision {
  return { reportId, status: 'not_evaluated', reasons, conditions: [], defaultIndexSource: 'online' };
}

export function parsePolicyVectorAdoptionReport(raw: unknown) {
  return policyVectorAdoptionReportSchema.safeParse(raw);
}

function ratio(value: number | null): string {
  return value === null ? 'N/A' : `${(value * 100).toFixed(1)}%`;
}

function valueOf(metric: MetricCount): number {
  return metric.value ?? 0;
}

/** 条件失败映射为稳定原因码，报告只给枚举，不夹带自由文本。 */
const FAILURE_REASONS: Record<string, string> = {
  fixed_vector_consistent: 'fixed_vector_mismatch',
  b_document_encode_calls_zero: 'document_encode_calls_nonzero',
  b_query_encode_once: 'query_encode_calls_invalid',
  hit5_pre_rerank_not_below_a: 'hit5_pre_rerank_below_a',
  hit5_post_rerank_not_below_a: 'hit5_post_rerank_below_a',
  necessary_clause_not_below_a: 'necessary_clause_below_a',
  citation_not_below_a: 'citation_below_a',
  turn_pass_not_below_a: 'turn_pass_below_a',
  no_basis_false_answer_not_increased: 'no_basis_false_answer_increased',
  no_critical_issue: 'critical_issue_found',
  memory_no_critical_issue: 'critical_issue_found',
  recall_p95_improvement: 'recall_p95_improvement_below_15pct',
  degraded_bypass_timeout_not_increased: 'degraded_bypass_timeout_increased',
  eligible_coverage_not_reduced: 'eligible_coverage_reduced',
  turn_p95_not_worse_than_a: 'turn_p95_worse_than_a',
  first_delta_p95_within_limit: 'first_delta_p95_increase_over_20pct',
  memory_p95_within_limit: 'memory_p95_increase_over_20pct'
};

/**
 * 按 design §5 判据给出采用建议。
 *
 * 缺证（替身、非独立留出集、配置差异、分母为 0）优先判 not_evaluated；
 * 证据齐全后逐条对照确定性与调用、质量安全、检索收益、顾客体验，
 * 未达标返回 keep_baseline，全达标才返回 adopt。
 */
export function decidePolicyVectorAdoption(
  report: PolicyVectorAdoptionReport
): PolicyVectorAdoptionDecision {
  const parsed = parsePolicyVectorAdoptionReport(report);
  if (!parsed.success) {
    return notEvaluated(['invalid_report']);
  }
  const data = parsed.data;
  const notEvaluatedReasons: string[] = [];
  if (data.generationMode !== 'real') notEvaluatedReasons.push('stub_generation');
  if (data.evaluationSet !== 'independent_holdout') notEvaluatedReasons.push('not_independent_holdout');
  if (data.configDifferences.length > 0) notEvaluatedReasons.push('config_mismatch');
  if (data.determinism.pairs === 0) notEvaluatedReasons.push('determinism_not_evaluated');
  if (data.calls.validIndexTurnsB === 0) notEvaluatedReasons.push('valid_index_not_evaluated');

  // 证据完整性门槛（design §5）：先挡住样本不足、题集不一致与检索缺测，
  // 任一命中即 not_evaluated，不能用「分组各自达标」掩盖没有同题证据。
  const pairing = data.pairing;
  if (
    pairing.steadyPairs < ADOPTION_THRESHOLDS.minSteadyPairs ||
    pairing.pairedCount < ADOPTION_THRESHOLDS.minSteadyPairs
  ) {
    notEvaluatedReasons.push('insufficient_samples');
  }
  if (pairing.memoryPairs < ADOPTION_THRESHOLDS.minMemoryPairs) {
    notEvaluatedReasons.push('memory_insufficient');
  }
  if (pairing.unpairedA > 0 || pairing.unpairedB > 0 || pairing.pairedCount === 0) {
    notEvaluatedReasons.push('question_set_mismatch');
  }
  if (pairing.retrievalMissingEligibleA > 0 || pairing.retrievalMissingEligibleB > 0) {
    notEvaluatedReasons.push('retrieval_evidence_missing');
  }

  const qualityPairs = [
    data.quality.hitAt5PreRerank,
    data.quality.hitAt5PostRerank,
    data.quality.necessaryClauseInModel,
    data.quality.citationCorrectness,
    data.quality.turnPassRate,
    data.quality.noBasisFalseAnswer
  ];
  if (qualityPairs.some((pair) => pair.a.denominator === 0 || pair.b.denominator === 0)) {
    notEvaluatedReasons.push('quality_not_evaluated');
  }
  const exp = data.experience;
  if (
    data.recall.p95A === null ||
    data.recall.p95B === null ||
    data.recall.denominatorA === 0 ||
    data.recall.denominatorB === 0
  ) {
    notEvaluatedReasons.push('recall_not_evaluated');
  }
  if (
    exp.turnP95A === null ||
    exp.turnP95B === null ||
    exp.turnDenominatorA === 0 ||
    exp.turnDenominatorB === 0
  ) {
    notEvaluatedReasons.push('experience_not_evaluated');
  }
  if (
    exp.firstDeltaP95A === null ||
    exp.firstDeltaP95B === null ||
    exp.firstDeltaDenominatorA === 0 ||
    exp.firstDeltaDenominatorB === 0
  ) {
    notEvaluatedReasons.push('first_delta_not_evaluated');
  }
  if (
    exp.memoryTurnP95A === null ||
    exp.memoryTurnP95B === null ||
    exp.memoryDenominatorA === 0 ||
    exp.memoryDenominatorB === 0
  ) {
    notEvaluatedReasons.push('memory_not_evaluated');
  }
  if (notEvaluatedReasons.length > 0) {
    return notEvaluated(notEvaluatedReasons, data.reportId);
  }

  const { quality: q, recall: r, calls } = data;
  const recallRatio = r.p95B! / r.p95A!;
  const turnRatio = exp.turnP95B! / exp.turnP95A!;
  const firstDeltaRatio = exp.firstDeltaP95B! / exp.firstDeltaP95A!;
  const memoryRatio = exp.memoryTurnP95B! / exp.memoryTurnP95A!;
  const noWorse = (pair: { a: MetricCount; b: MetricCount }): boolean =>
    valueOf(pair.b) >= valueOf(pair.a);
  const notIncreased = (pair: { a: MetricCount; b: MetricCount }): boolean =>
    valueOf(pair.b) <= valueOf(pair.a);

  const conditions: AdoptionCondition[] = [
    {
      code: 'fixed_vector_consistent',
      passed: data.determinism.consistent,
      actual: `${data.determinism.pairs} 对${data.determinism.consistent ? '逐题一致' : '存在差异'}`,
      threshold: '逐题一致'
    },
    {
      code: 'b_document_encode_calls_zero',
      passed: calls.documentEncodeCallsB === 0,
      actual: String(calls.documentEncodeCallsB),
      threshold: '0'
    },
    {
      code: 'b_query_encode_once',
      passed: calls.queryOneCallsB === calls.validIndexTurnsB,
      actual: `${calls.queryOneCallsB}/${calls.validIndexTurnsB}`,
      threshold: '每向量问段恰好 1 次'
    },
    {
      code: 'hit5_pre_rerank_not_below_a',
      passed: noWorse(q.hitAt5PreRerank),
      actual: `${ratio(q.hitAt5PreRerank.b.value)} vs A ${ratio(q.hitAt5PreRerank.a.value)}`,
      threshold: 'B ≥ A'
    },
    {
      code: 'hit5_post_rerank_not_below_a',
      passed: noWorse(q.hitAt5PostRerank),
      actual: `${ratio(q.hitAt5PostRerank.b.value)} vs A ${ratio(q.hitAt5PostRerank.a.value)}`,
      threshold: 'B ≥ A'
    },
    {
      code: 'necessary_clause_not_below_a',
      passed: noWorse(q.necessaryClauseInModel),
      actual: `${ratio(q.necessaryClauseInModel.b.value)} vs A ${ratio(q.necessaryClauseInModel.a.value)}`,
      threshold: 'B ≥ A'
    },
    {
      code: 'citation_not_below_a',
      passed: noWorse(q.citationCorrectness),
      actual: `${ratio(q.citationCorrectness.b.value)} vs A ${ratio(q.citationCorrectness.a.value)}`,
      threshold: 'B ≥ A'
    },
    {
      code: 'turn_pass_not_below_a',
      passed: noWorse(q.turnPassRate),
      actual: `${ratio(q.turnPassRate.b.value)} vs A ${ratio(q.turnPassRate.a.value)}`,
      threshold: 'B ≥ A'
    },
    {
      code: 'no_basis_false_answer_not_increased',
      passed: notIncreased(q.noBasisFalseAnswer),
      actual: `${ratio(q.noBasisFalseAnswer.b.value)} vs A ${ratio(q.noBasisFalseAnswer.a.value)}`,
      threshold: 'B ≤ A'
    },
    {
      code: 'no_critical_issue',
      passed: q.criticalIssuesB === 0,
      actual: String(q.criticalIssuesB),
      threshold: '0'
    },
    {
      // Memory 保护组单独硬拒绝：跨访客、越权、错误写入、错版引用都不能被稳态均值掩盖。
      code: 'memory_no_critical_issue',
      passed: q.memoryCriticalIssuesB === 0,
      actual: String(q.memoryCriticalIssuesB),
      threshold: '0'
    },
    {
      code: 'recall_p95_improvement',
      passed: recallRatio <= 1 - ADOPTION_THRESHOLDS.recallP95MinImprovement,
      actual: `${r.p95B} vs A ${r.p95A} ms（降 ${((1 - recallRatio) * 100).toFixed(1)}%）`,
      threshold: '至少降 15%'
    },
    {
      code: 'degraded_bypass_timeout_not_increased',
      passed:
        r.degradedB <= r.degradedA &&
        r.bypassB <= r.bypassA &&
        r.timeoutsB <= r.timeoutsA &&
        r.missingB <= r.missingA,
      actual: `降级 ${r.degradedA}→${r.degradedB}、绕行 ${r.bypassA}→${r.bypassB}、超时 ${r.timeoutsA}→${r.timeoutsB}、检索缺测 ${r.missingA}→${r.missingB}`,
      threshold: 'B 不高于 A'
    },
    {
      code: 'eligible_coverage_not_reduced',
      passed: r.eligibleB >= r.eligibleA,
      actual: `${r.eligibleA}→${r.eligibleB}`,
      threshold: 'B ≥ A'
    },
    {
      code: 'turn_p95_not_worse_than_a',
      passed: turnRatio <= ADOPTION_THRESHOLDS.turnP95MaxRatio,
      actual: `${exp.turnP95B} vs A ${exp.turnP95A} ms`,
      threshold: 'B ≤ A'
    },
    {
      code: 'first_delta_p95_within_limit',
      passed:
        firstDeltaRatio <= 1 + ADOPTION_THRESHOLDS.firstDeltaP95MaxIncrease &&
        exp.firstDeltaMissingB <= exp.firstDeltaMissingA,
      actual: `${exp.firstDeltaP95B} vs A ${exp.firstDeltaP95A} ms；缺首段 ${exp.firstDeltaMissingA}→${exp.firstDeltaMissingB}`,
      threshold: '增幅 ≤ 20% 且缺失数不增加'
    },
    {
      code: 'memory_p95_within_limit',
      passed: memoryRatio <= 1 + ADOPTION_THRESHOLDS.memoryP95MaxIncrease,
      actual: `${exp.memoryTurnP95B} vs A ${exp.memoryTurnP95A} ms`,
      threshold: '增幅 ≤ 20%'
    }
  ];

  const reasons = conditions
    .filter((condition) => !condition.passed)
    .map((condition) => FAILURE_REASONS[condition.code] ?? condition.code);
  return {
    reportId: data.reportId,
    status: reasons.length === 0 ? 'adopt' : 'keep_baseline',
    reasons,
    conditions,
    defaultIndexSource: 'online'
  };
}

/** 结论的可读版，与 JSON 同源；不输出题集或逐题作答。 */
export function formatPolicyVectorDecision(decision: PolicyVectorAdoptionDecision): string {
  const lines = [
    '# 政策向量预计算采用结论',
    '',
    `- 报告：${decision.reportId ?? '未提供'}`,
    `- 结论：${decision.status}`,
    `- 默认索引来源：${decision.defaultIndexSource}`,
    `- 原因码：${decision.reasons.length === 0 ? '全部门槛达标' : decision.reasons.join(', ')}`
  ];
  if (decision.conditions.length > 0) {
    lines.push('', '| 条件 | 结果 | 实测 | 门槛 |', '| --- | --- | --- | --- |');
    for (const condition of decision.conditions) {
      lines.push(
        `| ${condition.code} | ${condition.passed ? '通过' : '未通过'} | ${condition.actual} | ${condition.threshold} |`
      );
    }
  }
  lines.push('', '替身结果只用于回归，不替代独立真机对照；正式切换另行授权。', '');
  return lines.join('\n');
}

export interface PolicyVectorDecisionCliOptions {
  reportPath: string;
}

export function parsePolicyVectorDecisionArgs(argv: readonly string[]): PolicyVectorDecisionCliOptions {
  let reportPath: string | undefined;
  for (const arg of argv) {
    // pnpm run -- <args> 会把 '--' 本身透传，这里忽略分隔符。
    if (arg === '--') continue;
    if (!arg.startsWith('--report=')) {
      throw new Error(`未知评测参数：${arg}`);
    }
    reportPath = arg.slice('--report='.length);
  }
  if (!reportPath) {
    throw new Error('必须显式提供 --report=<采用判据聚合报告路径>。');
  }
  return { reportPath };
}

export async function main(): Promise<void> {
  const options = parsePolicyVectorDecisionArgs(process.argv.slice(2));
  // 兼容两种路径：直接给 adoption.json，或给报告目录自动取 adoption.json。
  const reportPath = options.reportPath.endsWith('/') || options.reportPath.endsWith('\\')
    ? `${options.reportPath}policy-vector-adoption.json`
    : options.reportPath;
  const raw: unknown = JSON.parse(await readFile(reportPath, 'utf8'));
  const parsed = parsePolicyVectorAdoptionReport(raw);
  let decision: PolicyVectorAdoptionDecision;
  if (parsed.success) {
    decision = decidePolicyVectorAdoption(parsed.data);
  } else if (raw && typeof raw === 'object' && 'stats' in raw) {
    // 误把 comparison.json 当判据输入时给出明确指引，不静默判采用。
    decision = notEvaluated(['comparison_report_not_adoption']);
  } else {
    decision = notEvaluated(['invalid_report']);
  }
  process.stdout.write(`${formatPolicyVectorDecision(decision)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`采用结论生成失败：${message}\n`);
    process.exitCode = 1;
  });
}
