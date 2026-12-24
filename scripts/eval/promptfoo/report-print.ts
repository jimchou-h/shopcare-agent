import type { AnyPromptfooReport } from './report-projection.js';
import { printIntentReport } from './intent-report.js';
import { printPolicyReport } from './policy-report.js';
import { printSecurityReport } from './security-report.js';
import { printConversationReport } from './conversation-report.js';
import { printMultiPolicyReport } from './multi-policy-report.js';
import { printTasksReport } from './tasks-report.js';

/** 各专项报告共用的终端投影入口：只分派到对应模块的展示函数，不重算指标。 */
export function printReport(
  report: AnyPromptfooReport,
  reportPath: string,
  callEntries: number
): void {
  switch (report.suite) {
    case 'intent':
      return printIntentReport(report, reportPath, callEntries);
    case 'policy':
      return printPolicyReport(report, reportPath, callEntries);
    case 'security':
      return printSecurityReport(report, reportPath, callEntries);
    case 'conversation':
      return printConversationReport(report, reportPath, callEntries);
    case 'multi-policy':
      return printMultiPolicyReport(report, reportPath, callEntries);
    case 'tasks':
      return printTasksReport(report, reportPath, callEntries);
  }
}
