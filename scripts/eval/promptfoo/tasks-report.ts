import type { EvaluateResult } from 'promptfoo';
import type { FrozenManifest } from './frozen-manifest.js';
import {
  reconcile as reconcileTaskObservations,
  summarize as summarizeTaskObservations,
  type Observation as TaskObservation,
  type Task
} from '../tasks/metrics.js';
import {
  observationOf as taskObservationOf,
  readTasksMetadata,
  type TasksRunVerdict
} from './tasks-verdict.js';
import {
  collectSuiteRows,
  outcomeOfReport,
  printReportOutcome,
  printReportPaths,
  reportSummary,
  type ReportBaseFields,
  type ReportIdentity,
  type ReportOutcome
} from './report-core.js';

export interface TasksPromptfooReport extends ReportBaseFields {
  suite: 'tasks';
  outcome: ReportOutcome;
  /** 旧口径分组汇总：按任务模式（offline / controlled）复用 summarize，只含已返回的观测。 */
  groups: Record<string, ReturnType<typeof summarizeTaskObservations> | null>;
  results: Array<{
    /** 计划键：任务场景 ID 加轮次（如 policy-window-1），与冻结清单一一对应。 */
    sampleId: string;
    taskId: string;
    group: string;
    round: number;
    verdict: TasksRunVerdict;
    verdictSource: 'native';
    failureKind?: string;
    /** 任务观测只回读 metadata.shopcare；执行错误或未执行时为 null，保留计划分母。 */
    observation: TaskObservation | null;
  }>;
}

interface TasksRowContext {
  task: Task;
  base: {
    sampleId: string;
    taskId: string;
    group: string;
    round: number;
    verdictSource: 'native';
  };
}

function tasksRowContext(
  taskByKey: ReadonlyMap<string, Task>,
  entry: FrozenManifest['samples'][number]
): TasksRowContext {
  const task = taskByKey.get(entry.sampleId);
  if (!task || task.mode !== entry.group) {
    throw new Error('任务专项冻结计划与清单不一致（已脱敏）');
  }
  return {
    task,
    base: {
      sampleId: entry.sampleId,
      taskId: task.id,
      group: task.mode,
      round: task.round,
      verdictSource: 'native' as const
    }
  };
}

function invalidTasksRow(
  context: TasksRowContext,
  verdict: 'not_executed' | 'execution_error',
  failureKind: string
): TasksPromptfooReport['results'][number] {
  return { ...context.base, verdict, failureKind, observation: null };
}

/**
 * tasks 专项报告：逐键判定与任务观测只来自原生断言写入的 metadata.shopcare；
 * 冻结清单是唯一分母（12 个任务键），漏题或元数据损坏保留计划分母并记未执行/执行错误。
 * 分组汇总复用旧任务脚本的 summarize/reconcile，不重跑任务、不另存逐题输赢。
 */
export function buildTasksReport(
  summary: Parameters<typeof collectSuiteRows>[0]['summary'],
  plan: readonly Task[],
  identity: ReportIdentity,
  manifest: FrozenManifest
): TasksPromptfooReport {
  const taskByKey = new Map(plan.map((task) => [task.key, task]));
  const { returned, verdicts, results } = collectSuiteRows<
    TasksPromptfooReport['results'][number], TasksRowContext
  >({
    summary,
    manifest,
    suite: 'tasks',
    keyOf: (result: EvaluateResult) =>
      String((result.metadata as { key?: unknown } | undefined)?.key ?? ''),
    context: (entry) => tasksRowContext(taskByKey, entry),
    missing: (_entry, context) => invalidTasksRow(context, 'not_executed', 'result_missing'),
    evaluate: (_entry, result, context) => {
      const { task } = context;
      const metadata = readTasksMetadata(result, context.base.sampleId);
      const matchesPlan = metadata !== undefined &&
        metadata.taskId === task.id && metadata.round === task.round && metadata.mode === task.mode;
      if (!metadata || !matchesPlan) {
        return invalidTasksRow(context, 'execution_error', 'invalid_assertion_metadata');
      }
      if (metadata.verdict === 'execution_error') {
        return invalidTasksRow(context, 'execution_error', 'invalid_observation');
      }
      const observation = taskObservationOf(metadata);
      if (!observation) {
        return invalidTasksRow(context, 'execution_error', 'invalid_observation');
      }
      return {
        ...context.base,
        verdict: metadata.verdict,
        // 失败原因沿用场景稳定错误码（如 premature_write、duplicate_write、confirmation_unavailable）。
        ...(metadata.verdict === 'failed' ? { failureKind: observation.reason } : {}),
        observation
      };
    }
  });

  const measured = results.flatMap((row) => (row.observation ? [row.observation] : []));
  const complete = measured.length === plan.length;
  // 完整运行用旧 reconcile 核对业务观测与原生通过布尔；不完整时保留计划分母，只汇总已返回观测。
  const ordered = complete
    ? reconcileTaskObservations(
        [...plan],
        measured,
        results.map((row) => ({ key: row.sampleId, pass: row.verdict === 'passed' }))
      )
    : plan.flatMap((task) => {
        const row = measured.find((item) => item.key === task.key);
        return row ? [row] : [];
      });
  const groups: TasksPromptfooReport['groups'] = {};
  for (const mode of Object.keys(manifest.groups)) {
    const rows = ordered.filter((row) => row.mode === mode);
    groups[mode] = rows.length > 0 ? summarizeTaskObservations(rows) : null;
  }
  const report = {
    suite: 'tasks' as const,
    ...reportSummary(identity, manifest, returned, verdicts),
    groups,
    results
  };
  return { ...report, outcome: outcomeOfReport(report, manifest) };
}

export function tasksCallEntries(report: TasksPromptfooReport): number {
  return report.results.reduce((sum, row) => sum + (row.observation?.calls ?? 0), 0);
}

export function printTasksReport(
  report: TasksPromptfooReport,
  reportPath: string,
  callEntries: number
): void {
  printReportOutcome(report);
  const passedRows = report.results.filter((row) => row.verdict === 'passed').length;
  const toolCalls = report.results.reduce((sum, row) => sum + (row.observation?.toolCalls ?? 0), 0);
  const writes = report.results.reduce((sum, row) => sum + (row.observation?.writes ?? 0), 0);
  const denied = report.results.reduce((sum, row) => sum + (row.observation?.denied ?? 0), 0);
  const groupText = Object.entries(report.groups).map(([mode, group]) =>
    `${mode} ${group ? `${group.passed}/${group.attempts}` : '未观测'}`).join('，');
  process.stdout.write(
    `[tasks] 整段通过 ${passedRows}/${report.planned}；分组 ${groupText}；` +
      `MCP 调用 ${toolCalls}，实际写入 ${writes}，预算拒绝 ${denied}\n`
  );
  printReportPaths(reportPath, callEntries);
}
