import { planTasks, type Task } from '../tasks/metrics.js';
import { scenarios } from '../tasks/scenarios.js';

/**
 * 任务（tasks）套件的冻结身份与计划。
 *
 * 任务定义与判据继续维护在 scripts/eval/tasks/scenarios.ts，套件不另写一份任务实现；
 * 公开离线计划固定为每个场景一轮（12 个任务，其中 2 个受控场景），真实多轮仍由保留的
 * eval:tasks --real 在统一外呼授权下执行。
 */
export const TASKS_FIXTURE_VERSION = 'tasks-offline-v1';

export interface TasksFixtureSet {
  version: string;
  execution: 'offline_local_mcp_sqlite';
  real: 'legacy_authorized_only';
}

export const TASKS_FIXTURES: TasksFixtureSet = {
  version: TASKS_FIXTURE_VERSION,
  execution: 'offline_local_mcp_sqlite',
  real: 'legacy_authorized_only'
};

export type TaskDefinition = (typeof scenarios)[number];

/** 离线任务计划：语义与旧入口 planTasks(scenarios, false) 完全一致。 */
export function tasksPlan(definitions: ReadonlyArray<{ id: string; controlled: boolean }> = scenarios): Task[] {
  return planTasks(definitions, false);
}
