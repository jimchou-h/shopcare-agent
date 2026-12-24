import type { PromptfooSuite } from './manifest.js';
import type { SuiteCoverage } from './report-core.js';
import type { PromptfooReport } from './intent-report.js';
import type { PolicyPromptfooReport } from './policy-report.js';
import type { SecurityPromptfooReport } from './security-report.js';
import type { ConversationPromptfooReport } from './conversation-report.js';
import type { MultiPolicyPromptfooReport } from './multi-policy-report.js';
import type { TasksPromptfooReport } from './tasks-report.js';

export type AnyPromptfooReport =
  | PromptfooReport
  | PolicyPromptfooReport
  | SecurityPromptfooReport
  | ConversationPromptfooReport
  | MultiPolicyPromptfooReport
  | TasksPromptfooReport;

export interface CombinedPromptfooReport {
  suite: 'all';
  mode: 'fixture' | 'real';
  reports: AnyPromptfooReport[];
}

/**
 * 11.3 落盘投影：原生 `promptfoo-results.json` 是唯一逐题明细，
 * `report.json` 只保留冻结分母下的分组、指标与运行引用，不再重复保存逐题数据。
 * 内存 report 仍含完整 results，供门禁与指标派生使用，两者不共用落盘结构。
 */
export type ReportProjection = Omit<AnyPromptfooReport, 'results'> & {
  resultRef: string;
  resultCount: number;
};

export function projectReportForDisk(report: AnyPromptfooReport): ReportProjection {
  const { results, ...projection } = report;
  return { ...projection, resultRef: 'promptfoo-results.json', resultCount: results.length };
}

/** 汇总只描述运行引用与各套件摘要，不内嵌重复的完整逐题报告。 */
export interface SummaryProjection {
  suite: 'all';
  mode: 'fixture' | 'real';
  runId: string;
  coverage?: Omit<SuiteCoverage, 'groups'>;
  reports: Array<{
    suite: PromptfooSuite;
    path: string;
    resultRef: string;
    identity: AnyPromptfooReport['identity'];
    summary: AnyPromptfooReport['summary'];
    outcome: AnyPromptfooReport['outcome'];
    coverage?: SuiteCoverage;
    groups?: PolicyPromptfooReport['groups'] | TasksPromptfooReport['groups'];
  }>;
}

export function projectSummaryForDisk(
  combined: CombinedPromptfooReport,
  runId: string
): SummaryProjection {
  const coverage = combined.reports.flatMap((report) => (report.coverage ? [report.coverage] : []));
  const totalCoverage = coverage.reduce((total, suite) => ({
    planned: total.planned + suite.planned,
    executed: total.executed + suite.executed,
    notExecuted: total.notExecuted + suite.notExecuted,
    required: total.required + suite.required,
    diagnosis: total.diagnosis + suite.diagnosis
  }), { planned: 0, executed: 0, notExecuted: 0, required: 0, diagnosis: 0 });
  return {
    suite: 'all',
    mode: combined.mode,
    runId,
    ...(coverage.length === combined.reports.length ? { coverage: totalCoverage } : {}),
    reports: combined.reports.map((report) => ({
      suite: report.suite,
      path: `${report.suite}/report.json`,
      resultRef: 'promptfoo-results.json',
      identity: report.identity,
      summary: report.summary,
      outcome: report.outcome,
      ...(report.coverage ? { coverage: report.coverage } : {}),
      ...('groups' in report ? { groups: report.groups } : {})
    }))
  };
}
