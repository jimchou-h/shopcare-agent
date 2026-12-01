import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { EvalRun, Metric, ModeSummary } from './contracts.js';

export interface ReportPaths {
  json: string;
  markdown: string;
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
    '| 模式 | 样本数 | 正确率 | Hit@1 | 无答案误答率 | 换货多轮通过率 | 改地址多轮通过率 | 护栏误拦率 | 护栏漏拦率 | 脱敏通过率 | P95(ms) |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |'
  ];

  for (const mode of run.run.modes) {
    const summary = run.summary[mode];
    if (summary) {
      lines.push(summaryRow(mode, summary));
    }
  }

  lines.push('', '## 失败样本', '');
  const failures = run.results.filter((result) => !result.passed);
  if (failures.length === 0) {
    lines.push('本次运行没有失败样本。');
  } else {
    lines.push('| 模式 | 样本 ID | 类别 | 期望 | 实际 | 失败类别 |');
    lines.push('| --- | --- | --- | --- | --- | --- |');
    for (const result of failures) {
      const cells = [
        result.mode,
        result.sampleId,
        result.category,
        result.expected.response,
        result.actual.status,
        result.failureCategory ?? 'unknown'
      ];
      lines.push(`| ${cells.join(' | ')} |`);
    }
  }

  lines.push('', '逐题明细见同目录 `results.json`。', '');
  return lines.join('\n');
}

export function writeReports(run: EvalRun, outputDir: string): ReportPaths {
  mkdirSync(outputDir, { recursive: true });
  const json = join(outputDir, 'results.json');
  const markdown = join(outputDir, 'summary.md');
  writeFileSync(json, `${JSON.stringify(run, null, 2)}\n`, 'utf8');
  writeFileSync(markdown, formatMarkdown(run), 'utf8');
  return { json, markdown };
}
