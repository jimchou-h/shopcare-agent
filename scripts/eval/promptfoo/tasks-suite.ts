import type { EvaluateTestSuite } from 'promptfoo';
import type { Task } from '../tasks/metrics.js';
import { createTasksProvider, type TasksProvider } from './tasks-provider.js';
import { tasksAssertion } from './tasks-verdict.js';

export interface TasksSuite {
  testSuite: EvaluateTestSuite;
  provider: TasksProvider;
}

export interface TasksSuiteOptions {
  outputPath?: string;
  writeLatestResults?: boolean;
  /** 任务执行注入点；默认复用本地场景与临时 SQLite/MCP。 */
  execute?: Parameters<typeof createTasksProvider>[0]['execute'];
}

/**
 * tasks 套件：每个任务键一个原生断言，vars 只含任务编号；
 * 任务定义、场景判据与持久化留在任务执行侧，不进入 prompts。
 */
export function buildTasksTestSuite(
  plan: readonly Task[],
  options: TasksSuiteOptions = {}
): TasksSuite {
  const provider = createTasksProvider({
    plan,
    ...(options.execute ? { execute: options.execute } : {})
  });
  const tests = plan.map((task) => ({
    description: task.key,
    vars: { key: task.key },
    metadata: {
      key: task.key,
      taskId: task.id,
      mode: task.mode,
      round: task.round
    },
    assert: [{ type: 'javascript' as const, value: tasksAssertion(task) }]
  }));
  const testSuite: EvaluateTestSuite = {
    description: 'ShopCare 合成售后任务（离线本地 SQLite 与 MCP）',
    prompts: [{ raw: '{{key}}', label: '任务编号' }],
    providers: [provider.callApi],
    tests,
    sharing: false,
    writeLatestResults: options.writeLatestResults ?? false,
    ...(options.outputPath ? { outputPath: options.outputPath } : {})
  };
  return { testSuite, provider };
}
