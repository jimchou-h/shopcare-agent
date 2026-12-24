import { z } from 'zod';
import type { ApiProvider, ProviderResponse } from 'promptfoo';
import type { Observation, Task } from '../tasks/metrics.js';
import { executeTask } from '../tasks/runner.js';
import type { TaskObservationFields } from './tasks-verdict.js';

const providerVarsSchema = z.object({ key: z.string().min(1) }).strict();

export interface TasksProviderOptions {
  plan: readonly Task[];
  /**
   * 任务执行注入点；默认复用本地场景 runScenario（临时 SQLite 与同机 MCP）。
   * 测试用它可以构造业务失败或挂起调用以核对陈旧判定、重复与并发调度。
   */
  execute?: (task: Task) => Promise<Observation>;
}

export interface TasksProvider extends ApiProvider {
  callCounts: () => ReadonlyMap<string, number>;
  /** 释放句柄；当前离线实现无跨任务共享资源，保留与套件接口一致。 */
  close: () => Promise<void>;
}

function observationFieldsOf(row: Observation): TaskObservationFields {
  return {
    pass: row.pass,
    reason: row.reason,
    turns: row.turns,
    toolCalls: row.toolCalls,
    writes: row.writes,
    expectedWrites: row.expectedWrites,
    cited: row.cited === true,
    wrongOrder: row.wrongOrder === true,
    premature: row.premature === true,
    ms: row.ms,
    calls: row.calls,
    input: row.input,
    output: row.output,
    covered: row.covered,
    denied: row.denied,
    stages: row.stages ?? [],
    apiMs: row.apiMs ?? [],
    // 只保留旧汇总需要的计量字段，去掉供应商/模型细节，避免无关配置进入公开元数据。
    requests: (row.requests ?? []).map((request) => ({
      kind: request.kind,
      ...(request.input !== undefined ? { input: request.input } : {}),
      ...(request.output !== undefined ? { output: request.output } : {}),
      status: request.status
    }))
  };
}

/**
 * tasks Provider：一次调用只执行一个计划任务，返回脱敏任务观测 JSON。
 *
 * 与旧任务入口共用 executeTask 的同一份场景定义与本地隔离（临时 SQLite + 同机 MCP），
 * 判定不在 Provider 内进行，由原生断言核对观测并写入 metadata.shopcare。
 * 同一计划键重复调度或并发交叠会被拒绝而不是再跑一次或串用临时库。
 */
export function createTasksProvider(options: TasksProviderOptions): TasksProvider {
  const taskByKey = new Map(options.plan.map((task) => [task.key, task]));
  const calls = new Map<string, number>();
  const seen = new Set<string>();
  let inFlight = false;
  const execute = options.execute ?? ((task: Task) => executeTask(task));

  const provider: TasksProvider = {
    id: () => 'shopcare-tasks-harness',
    async callApi(_prompt: string, context): Promise<ProviderResponse> {
      const parsed = providerVarsSchema.safeParse(context?.vars ?? {});
      if (!parsed.success) return { output: 'ERROR:invalid_structure' };
      const key = parsed.data.key;
      const task = taskByKey.get(key);
      if (!task) return { output: 'ERROR:unknown_task' };
      calls.set(key, (calls.get(key) ?? 0) + 1);
      // 并发守卫先于重复检查：交叠调用不能各自拿到一份独立临时库再互相覆盖。
      if (inFlight) return { output: 'ERROR:concurrent_execution' };
      if (seen.has(key)) return { output: 'ERROR:duplicate_dispatch' };
      seen.add(key);
      inFlight = true;
      try {
        const row = await execute(task);
        return {
          output: JSON.stringify({
            schemaVersion: 1,
            key,
            task: { id: task.id, key: task.key, mode: task.mode, round: task.round },
            observation: observationFieldsOf(row)
          })
        };
      } catch {
        // 异常可能含请求体或内部路径，只返回稳定错误码，由断言记为执行错误。
        return { output: 'ERROR:scenario_failed' };
      } finally {
        inFlight = false;
      }
    },
    callCounts: () => calls,
    async close() {
      // 每个任务自建并清理临时库与 MCP；这里只做显式收尾，不缓存任务结果。
    }
  };
  return provider;
}
