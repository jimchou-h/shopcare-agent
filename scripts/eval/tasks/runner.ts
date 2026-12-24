import type { BuildAppOptions } from '../../../src/server/app.js';
import { createRecordingTracer } from '../../../src/server/tracing/index.js';
import { createLangfuseExporter } from '../../../src/server/tracing/langfuse.js';
import type { ExternalCallBudget } from '../external-call-guard.js';
import { createMeter } from './meter.js';
import type { Observation, Task } from './metrics.js';
import { runScenario } from './scenarios.js';

/** 场景执行结果（return 类型）；测试可注入替身用于失败路径对照。 */
export type ScenarioOutcome = Awaited<ReturnType<typeof runScenario>>;

export interface LocalTrace {
  tracer: ReturnType<typeof createRecordingTracer>;
  stages: string[];
  apiMs: number[];
  close: () => Promise<void>;
}

/**
 * 复用 Langfuse 原生阶段映射，导出到内存。只保留阶段与数值，不记录问句、访客标识或回执。
 */
export function localTrace(): LocalTrace {
  const stages: string[] = [];
  const apiMs: number[] = [];
  const trace = createLangfuseExporter({
    publicKey: 'pk-lf-local',
    secretKey: 'sk-lf-local',
    baseUrl: 'http://127.0.0.1:9',
    exporter: {
      export(items, done) {
        for (const span of items) {
          stages.push(span.name);
          if (span.name === 'shopcare.request') apiMs.push(Math.round(span.duration[0] * 1000 + span.duration[1] / 1e6));
        }
        done({ code: 0 });
      },
      shutdown: async () => {},
      forceFlush: async () => {}
    }
  });
  return { tracer: createRecordingTracer({ sink: trace.sink }), stages, apiMs, close: trace.shutdown };
}

export interface ExecuteTaskOptions {
  /** 真实任务共享的额度账本；离线/受控任务不消耗，也不读取凭证。 */
  externalBudget?: ExternalCallBudget;
  environment?: NodeJS.ProcessEnv;
  budgetedFetch?: typeof fetch;
  /** 执行注入点；默认调用本地场景 runScenario（临时 SQLite 与同机 MCP）。 */
  runScenario?: (id: string, options: BuildAppOptions) => Promise<ScenarioOutcome>;
}

/**
 * 执行单个任务并返回旧口径的完整业务观测。
 *
 * 旧任务入口与 Promptfoo tasks 套件共用这一条路径：每次任务独立建临时库与 MCP，
 * 只有 real 任务读取凭证并共享额度账本；业务失败和运行时异常都转成同一份可对账观测，
 * 不保存问句、回答正文或凭证。ms/stages/apiMs 只反映本机耗时与阶段。
 */
export async function executeTask(
  task: Task,
  options: ExecuteTaskOptions = {}
): Promise<Observation> {
  // 真实任务共用同一额度账本；每次任务只读取当前剩余，不在任务间重置额度。
  const meter = createMeter(
    task.mode === 'real' ? options.externalBudget?.remaining ?? 0 : 0,
    options.environment,
    options.budgetedFetch
  );
  const buildOptions = task.mode === 'real' ? meter.options() : {};
  const trace = localTrace();
  const start = performance.now();
  const run = options.runScenario ?? runScenario;
  const result = await run(task.id, { ...buildOptions, tracer: trace.tracer }).catch(() => ({
    pass: false,
    reason: 'execution_error',
    turns: 0,
    writes: -1,
    expectedWrites: -1,
    toolCalls: 0,
    cited: false,
    wrongOrder: false,
    premature: false
  }));
  const ms = Math.round(performance.now() - start);
  const usage = meter.snapshot();
  await trace.close();
  const row: Observation = { ...task, ...result, ms, ...usage, stages: trace.stages, apiMs: trace.apiMs };
  if (usage.denied) {
    row.pass = false;
    row.reason = 'budget_denied';
  }
  return row;
}
