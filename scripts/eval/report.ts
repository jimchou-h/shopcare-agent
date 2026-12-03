import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { EvalRun, Metric, ModeSummary } from './contracts.js';
import { POLICY_FAILURE_STAGES, type PolicyFailureStage } from './diagnosis.js';
import type { ChainComparison } from './chain-runner.js';
import type { StrategyComparison } from './strategy-compare.js';
import type {
  StrategyEvaluation,
  StrategyPhase
} from './strategy-runner.js';

export interface ReportPaths {
  json: string;
  markdown: string;
  /** 本次运行采集的脱敏轨迹；未启用追踪时不写该文件。 */
  traces?: string;
}

function formatMetric(metric: Metric): string {
  if (metric.value === null) {
    return `N/A (0/${metric.denominator})`;
  }
  return `${(metric.value * 100).toFixed(1)}% (${metric.numerator}/${metric.denominator})`;
}

function summaryRow(mode: string, summary: ModeSummary): string {
  const cells = [
    mode,
    String(summary.total),
    formatMetric(summary.responseAccuracy),
    formatMetric(summary.answeredAccuracy),
    formatMetric(summary.hitAt1),
    formatMetric(summary.noAnswerFalseAnswer),
    formatMetric(summary.multiTurnPassRate),
    formatMetric(summary.addressMultiTurnPassRate),
    formatMetric(summary.guardrailFalseBlock),
    formatMetric(summary.guardrailMissed),
    formatMetric(summary.redactionPassRate),
    summary.p95LatencyMs === null ? 'N/A' : String(summary.p95LatencyMs)
  ];
  return `| ${cells.join(' | ')} |`;
}

/** Markdown 摘要与同次 JSON 来自同一份运行结果，分母和判定不会各自计算。 */
export function formatMarkdown(run: EvalRun): string {
  const lines: string[] = [
    '# 客服评测基线报告',
    '',
    `- 运行标识：${run.run.id}`,
    `- 数据集版本：${run.run.datasetVersion}`,
    `- 语料版本：${run.run.corpusVersion}`,
    `- 代码版本：${run.run.codeVersion}`,
    `- 执行模式：${run.run.modes.join(', ')}`,
    `- 子集：${run.run.subset}`,
    `- 模型：${run.run.model ?? '不适用（离线模式）'}`,
    `- 运行环境：Node ${run.run.runtime.node} / ${run.run.runtime.platform} / ${run.run.runtime.arch}`,
    `- 数据隔离：${run.run.databaseScope}`,
    ...run.run.modes
      .filter((mode) => (run.run.executed?.[mode] ?? 0) === 0)
      .map((mode) => `- 注意：${mode} 模式无适用样本，未发出任何请求，指标均为 N/A`),
    '',
    '## 汇总',
    '',
    '| 模式 | 样本数 | 正确率 | 有答案题正确率 | Hit@1 | 无答案误答率 | 换货多轮通过率 | 改地址多轮通过率 | 护栏误拦率 | 护栏漏拦率 | 脱敏通过率 | P95(ms) |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |'
  ];

  for (const mode of run.run.modes) {
    const summary = run.summary[mode];
    if (summary) {
      lines.push(summaryRow(mode, summary));
    }
  }

  const stageLabels: Record<PolicyFailureStage, string> = {
    recall: '正确条款未召回',
    ranking: '召回但排序靠后',
    evidence: '证据判定拒绝',
    final: '最终引用或事实失败'
  };
  lines.push('', '## 有答案题的失败阶段', '');
  lines.push(
    `| 模式 | ${POLICY_FAILURE_STAGES.map((stage) => stageLabels[stage]).join(' | ')} |`,
    `| --- | ${POLICY_FAILURE_STAGES.map(() => '---:').join(' | ')} |`
  );
  for (const mode of run.run.modes) {
    const summary = run.summary[mode];
    if (summary) {
      lines.push(
        `| ${mode} | ${POLICY_FAILURE_STAGES.map((stage) => formatMetric(summary.policyStages[stage])).join(' | ')} |`
      );
    }
  }
  lines.push('', '阶段分母只含有答案政策题；未归因样本不计入任一阶段，逐题原因见 `results.json` 的 `policyDiagnosis`。');

  lines.push('', '## 失败样本', '');
  const failures = run.results.filter((result) => !result.passed);
  if (failures.length === 0) {
    lines.push('本次运行没有失败样本。');
  } else {
    lines.push('| 模式 | 样本 ID | 类别 | 期望 | 实际 | 失败类别 | 追踪 ID |');
    lines.push('| --- | --- | --- | --- | --- | --- | --- |');
    for (const result of failures) {
      const cells = [
        result.mode,
        result.sampleId,
        result.category,
        result.expected.response,
        result.actual.status,
        result.failureCategory ?? 'unknown',
        // 未采集请求没有轨迹，明确写出来，避免被误读成"查不到"。
        result.actual.traceId ?? '未采集'
      ];
      lines.push(`| ${cells.join(' | ')} |`);
    }
  }

  lines.push(
    '',
    '逐题明细见同目录 `results.json`；发出过请求的样本带 `actual.traceId` / `actual.traceIds`，指向同目录 `traces.json` 的脱敏轨迹，纯规则脱敏等未发请求的样本显示「未采集」。',
    ''
  );
  return lines.join('\n');
}

function formatRatio(numerator: number, denominator: number): string {
  if (denominator === 0) {
    return `N/A (0/${denominator})`;
  }
  return `${((numerator / denominator) * 100).toFixed(1)}% (${numerator}/${denominator})`;
}

/** 策略对照报告只展示可复现的检索指标；延迟由实际运行器另行记录。 */
export function formatStrategyComparison(comparison: StrategyComparison): string {
  const lines: string[] = [
    '# 检索策略对照报告',
    '',
    `- 语料版本：${comparison.version}`,
    `- 对照策略：${comparison.strategies.join(', ')}`,
    `- 参与题数：${comparison.samples.length}`,
    '',
    '## 汇总',
    '',
    '| 策略 | 执行题数 | Hit@1 | Hit@5 | MRR@5 |',
    '| --- | ---: | ---: | ---: | ---: |'
  ];
  for (const strategy of comparison.strategies) {
    const summary = comparison.summary[strategy]!;
    lines.push(
      `| ${strategy} | ${summary.executed} | ${formatRatio(summary.hitAt1.numerator, summary.hitAt1.denominator)} | ` +
        `${formatRatio(summary.hitAt5.numerator, summary.hitAt5.denominator)} | ` +
        `${summary.mrrAt5.denominator === 0 ? 'N/A' : (summary.mrrAt5.numerator / summary.mrrAt5.denominator).toFixed(3)} |`
    );
  }
  lines.push('', '## 降级与未执行路线', '');
  const degraded = Object.entries(comparison.degraded);
  lines.push(
    degraded.length === 0
      ? '本次运行所有策略均执行。'
      : degraded.map(([strategy, reason]) => `- ${strategy}：${reason}（未执行，不计作成功）`).join('\n')
  );
  lines.push('', '逐题候选 ID 与顺序见同目录 `strategy-compare.json`。', '');
  return lines.join('\n');
}

export function writeStrategyComparison(
  comparison: StrategyComparison,
  outputDir: string
): ReportPaths {
  mkdirSync(outputDir, { recursive: true });
  const json = join(outputDir, 'strategy-compare.json');
  const markdown = join(outputDir, 'strategy-compare.md');
  writeFileSync(json, `${JSON.stringify(comparison, null, 2)}\n`, 'utf8');
  writeFileSync(markdown, formatStrategyComparison(comparison), 'utf8');
  return { json, markdown };
}

function phaseCells(phase: StrategyPhase): string {
  const ratio = (metric: { numerator: number; denominator: number }): string =>
    metric.denominator === 0
      ? `N/A (0/${metric.denominator})`
      : `${((metric.numerator / metric.denominator) * 100).toFixed(1)}% (${metric.numerator}/${metric.denominator})`;
  return [
    String(phase.executed),
    ratio(phase.responseAccuracy),
    ratio(phase.answeredAccuracy),
    ratio(phase.noAnswerFalseAnswer),
    ratio(phase.hitAt1),
    ratio(phase.hitAt5),
    phase.mrrAt5.denominator === 0
      ? 'N/A'
      : (phase.mrrAt5.numerator / phase.mrrAt5.denominator).toFixed(3),
    String(phase.latency.p95Ms),
    String(phase.retrievalP95Ms)
  ].join(' | ');
}

/** 实际问答链路的对照报告：完整路线、降级路线、端到端分表呈现。 */
export function formatStrategyEvaluation(evaluation: StrategyEvaluation): string {
  const header = [
    '# 检索策略对照报告（实际问答链路）',
    '',
    `- 语料版本：${evaluation.version}`,
    `- 对照策略：${evaluation.strategies.join(', ')}`,
    `- 参与题数：${evaluation.samples.length}`,
    '',
    '> 每题经 `POST /api/chat` 实际执行，route 为服务端记录的真实检索路线；',
    '> 「完整」仅含未降级路线，「降级」单列，两者不混算收益。',
    ''
  ];

  const lines: string[] = [...header, '## 端到端汇总', ''];
  lines.push('| 策略 | 执行题数 | 正确率 | 有答案题正确率 | 无答案误答 | Hit@1 | Hit@5 | MRR@5 | 端到端P95(ms) | 检索P95(ms) |');
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const strategy of evaluation.strategies) {
    lines.push(`| ${strategy} | ${phaseCells(evaluation.summary[strategy]!.endToend)} |`);
  }

  lines.push('', '## 完整路线（未降级）', '');
  lines.push('| 策略 | 执行题数 | 正确率 | 有答案题正确率 | 无答案误答 | Hit@1 | Hit@5 | MRR@5 | 端到端P95(ms) | 检索P95(ms) |');
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const strategy of evaluation.strategies) {
    lines.push(`| ${strategy} | ${phaseCells(evaluation.summary[strategy]!.full)} |`);
  }

  lines.push('', '## 降级路线（不计入完整收益）', '');
  lines.push('| 策略 | 执行题数 | 正确率 | 有答案题正确率 | 无答案误答 | Hit@1 | Hit@5 | MRR@5 | 端到端P95(ms) | 检索P95(ms) |');
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const strategy of evaluation.strategies) {
    lines.push(`| ${strategy} | ${phaseCells(evaluation.summary[strategy]!.degraded)} |`);
  }

  lines.push('', '## 有答案题的失败阶段归因', '');
  lines.push(
    '| 策略 | 正确条款未召回 | 召回但排序靠后 | 证据判定拒绝 | 最终引用或事实失败 |',
    '| --- | ---: | ---: | ---: | ---: |'
  );
  for (const strategy of evaluation.strategies) {
    const phase = evaluation.summary[strategy]!.endToend;
    lines.push(
      `| ${strategy} | ${POLICY_FAILURE_STAGES.map((stage) => formatRatio(phase.failureStages[stage].numerator, phase.failureStages[stage].denominator)).join(' | ')} |`
    );
  }
  lines.push('', '阶段分母只含有答案政策题；逐题稳定原因与候选见 `strategy-evaluation.json`。');

  lines.push('', '## 未执行与逐题路线', '');
  const unavailable = Object.entries(evaluation.degraded);
  lines.push(
    unavailable.length === 0
      ? '所有策略均已执行。'
      : unavailable
          .map(([strategy, reason]) => `- ${strategy}：${reason}（全题未执行，不计作成功）`)
          .join('\n')
  );
  lines.push(
    '',
    '| 样本 ID | 期望 | 实际路线(每题按策略顺序) | 候选名次(首位策略) |',
    '| --- | --- | --- | --- |'
  );
  for (const sample of evaluation.samples) {
    const routes = evaluation.strategies
      .map((strategy) => {
        const outcome = sample.outcomes[strategy]!;
        return `${strategy}=${outcome.executed ? outcome.route : 'not_executed'}`;
      })
      .join('; ');
    const first = sample.outcomes[evaluation.strategies[0]!]!;
    const ranking = first.candidates.slice(0, 5).join(' > ') || '无';
    lines.push(
      `| ${sample.sampleId} | ${sample.expectedIds.join(',') || '无依据'} | ${routes} | ${ranking} |`
    );
  }
  lines.push(
    '',
    '排名指标按候选名次计算：Hit@1 看第 1 位，Hit@5 看前 5 位，MRR@5 按首位命中名次取倒数。',
    '逐题候选、关键事实核对与延迟见同目录 `strategy-evaluation.json`。',
    ''
  );
  return lines.join('\n');
}

export function writeStrategyEvaluation(
  evaluation: StrategyEvaluation,
  outputDir: string
): ReportPaths {
  mkdirSync(outputDir, { recursive: true });
  const json = join(outputDir, 'strategy-evaluation.json');
  const markdown = join(outputDir, 'strategy-evaluation.md');
  writeFileSync(json, `${JSON.stringify(evaluation, null, 2)}\n`, 'utf8');
  writeFileSync(markdown, formatStrategyEvaluation(evaluation), 'utf8');
  return { json, markdown };
}

/** 三组回答链路对照：只切换链路，其余检索、判分与回答模式保持冻结。 */
export function formatChainComparison(comparison: ChainComparison): string {
  const lines: string[] = [
    '# 政策回答链路三组对照报告',
    '',
    `- 语料版本：${comparison.version}`,
    `- 对照策略：${comparison.strategies.join(', ')}`,
    `- 参与题数：${comparison.samples}`,
    '',
    '> 同一回答模式与题集，仅切换回答链路。下表为端到端混合口径（完整+降级），只供观察；收益判断请看后面的完整路线与降级路线分表。',
    '',
    '| 链路 | 策略 | 有答案题正确率 | 全题正确率 | Hit@5 | 无答案误答 | 召回失败 | 排序靠后 | 证据拒绝 | 最终失败 | 端到端P95(ms) | 检索P95(ms) |',
    '| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |'
  ];
  for (const chain of comparison.chains) {
    const evaluation = comparison.evaluations[chain];
    if (!evaluation) {
      continue;
    }
    for (const strategy of comparison.strategies) {
      const phase = evaluation.summary[strategy]?.endToend;
      if (!phase) {
        continue;
      }
      const cells = [
        chain,
        strategy,
        formatRatio(phase.answeredAccuracy.numerator, phase.answeredAccuracy.denominator),
        formatRatio(phase.responseAccuracy.numerator, phase.responseAccuracy.denominator),
        formatRatio(phase.hitAt5.numerator, phase.hitAt5.denominator),
        formatRatio(phase.noAnswerFalseAnswer.numerator, phase.noAnswerFalseAnswer.denominator),
        ...(['recall', 'ranking', 'evidence', 'final'] as const).map((stage) =>
          formatRatio(phase.failureStages[stage].numerator, phase.failureStages[stage].denominator)
        ),
        String(phase.latency.e2eP95Ms),
        String(phase.retrievalP95Ms)
      ];
      lines.push(`| ${cells.join(' | ')} |`);
    }
  }
  const renderPhaseTable = (title: string, key: 'full' | 'degraded'): void => {
    lines.push('', `## ${title}`, '');
    lines.push(
      '| 链路 | 策略 | 执行题数 | 有答案题正确率 | Hit@5 | 无答案误答 | 端到端P95(ms) |',
      '| --- | --- | ---: | ---: | ---: | ---: | ---: |'
    );
    for (const chain of comparison.chains) {
      const evaluation = comparison.evaluations[chain];
      if (!evaluation) {
        continue;
      }
      for (const strategy of comparison.strategies) {
        const phase = evaluation.summary[strategy]?.[key];
        if (!phase) {
          continue;
        }
        lines.push(
          `| ${chain} | ${strategy} | ${phase.executed} | ` +
            `${formatRatio(phase.answeredAccuracy.numerator, phase.answeredAccuracy.denominator)} | ` +
            `${formatRatio(phase.hitAt5.numerator, phase.hitAt5.denominator)} | ` +
            `${formatRatio(phase.noAnswerFalseAnswer.numerator, phase.noAnswerFalseAnswer.denominator)} | ` +
            `${phase.latency.e2eP95Ms} |`
        );
      }
    }
  };
  renderPhaseTable('完整路线（未降级，收益判断只看这里）', 'full');
  renderPhaseTable('降级路线（不计入完整收益）', 'degraded');
  lines.push('', '逐题候选、实际路线与失败原因见同目录 `chain-comparison.json`。', '');
  return lines.join('\n');
}

export function writeChainComparison(
  comparison: ChainComparison,
  outputDir: string
): ReportPaths {
  mkdirSync(outputDir, { recursive: true });
  const json = join(outputDir, 'chain-comparison.json');
  const markdown = join(outputDir, 'chain-comparison.md');
  writeFileSync(json, `${JSON.stringify(comparison, null, 2)}\n`, 'utf8');
  writeFileSync(markdown, formatChainComparison(comparison), 'utf8');
  return { json, markdown };
}

export function writeReports(run: EvalRun, outputDir: string): ReportPaths {
  mkdirSync(outputDir, { recursive: true });
  const json = join(outputDir, 'results.json');
  const markdown = join(outputDir, 'summary.md');
  // 逐题报告只放判定与 Trace ID；轨迹单独成文，避免同一份数据写两遍。
  const { traces, ...resultsOnly } = run;
  writeFileSync(json, `${JSON.stringify(resultsOnly, null, 2)}\n`, 'utf8');
  writeFileSync(markdown, formatMarkdown(run), 'utf8');
  if (traces && traces.length > 0) {
    const tracesPath = join(outputDir, 'traces.json');
    writeFileSync(tracesPath, `${JSON.stringify(traces, null, 2)}\n`, 'utf8');
    return { json, markdown, traces: tracesPath };
  }
  return { json, markdown };
}
