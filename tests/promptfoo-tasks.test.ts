import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { EvaluateResult, EvaluateSummaryV3 } from 'promptfoo';
import { planTasks, summarize, type Observation, type Task } from '../scripts/eval/tasks/metrics.js';
import { executeTask } from '../scripts/eval/tasks/runner.js';
import { scenarios } from '../scripts/eval/tasks/scenarios.js';
import { frozenManifestOf, type FrozenManifest } from '../scripts/eval/promptfoo/frozen-manifest.js';
import {
  TASKS_PLANNED_COUNTS,
  TASKS_SUITE_VERSION
} from '../scripts/eval/promptfoo/manifest.js';
import {
  buildTasksReport,
  gateRunResult,
  parsePromptfooArgs,
  runPromptfooEval,
  type ReportIdentity,
  type TasksPromptfooReport
} from '../scripts/eval/promptfoo/run.js';
import { TASKS_FIXTURE_VERSION, tasksPlan } from '../scripts/eval/promptfoo/tasks-fixtures.js';
import { createTasksProvider } from '../scripts/eval/promptfoo/tasks-provider.js';
import { buildTasksTestSuite } from '../scripts/eval/promptfoo/tasks-suite.js';
import {
  TASKS_VERSION,
  parseTasksOutput,
  readTasksMetadata,
  tasksAssertion,
  tasksMetadataSchema,
  type TaskObservationFields
} from '../scripts/eval/promptfoo/tasks-verdict.js';
import { runProcess } from './support/async-process';
import { removeTempDir } from './support/temp';

// 测试直接导入 Promptfoo 前先关闭遥测与更新检查；任务专项只运行离线本地 SQLite 与同机 MCP。
process.env.PROMPTFOO_DISABLE_TELEMETRY = '1';
process.env.PROMPTFOO_DISABLE_UPDATE = '1';

type SuiteResult = {
  summary: EvaluateSummaryV3;
  callCounts: ReadonlyMap<string, number>;
};

async function runSuite(
  plan: readonly Task[],
  options: Parameters<typeof buildTasksTestSuite>[1] = {}
): Promise<SuiteResult> {
  const { testSuite, provider } = buildTasksTestSuite(plan, options);
  const { default: promptfoo } = await import('promptfoo');
  try {
    const summary = await (await promptfoo.evaluate(testSuite, { cache: false, maxConcurrency: 1 }))
      .toEvaluateSummary();
    return { summary: summary as EvaluateSummaryV3, callCounts: provider.callCounts() };
  } finally {
    await provider.close();
  }
}

const rows = (summary: EvaluateSummaryV3): EvaluateResult[] => summary.results as EvaluateResult[];

const plan = tasksPlan();
const passTask = plan.find((task) => task.key === 'policy-window-1')!;
const zeroWriteTask = plan.find((task) => task.key === 'negative-return-1')!;

function observationFields(overrides: Partial<TaskObservationFields> = {}): TaskObservationFields {
  return {
    pass: true,
    reason: 'ok',
    turns: 6,
    toolCalls: 1,
    writes: 1,
    expectedWrites: 1,
    cited: true,
    wrongOrder: false,
    premature: false,
    ms: 12,
    calls: 0,
    input: 0,
    output: 0,
    covered: 0,
    denied: 0,
    stages: ['shopcare.request'],
    apiMs: [3],
    requests: [],
    ...overrides
  };
}

function taskOutput(
  task: Task,
  observation: TaskObservationFields = observationFields(),
  overrides: { key?: string; id?: string; mode?: string; round?: number } = {}
) {
  return {
    schemaVersion: 1,
    key: overrides.key ?? task.key,
    task: {
      id: overrides.id ?? task.id,
      key: overrides.key ?? task.key,
      mode: overrides.mode ?? task.mode,
      round: overrides.round ?? task.round
    },
    observation
  };
}

function identityFor(manifest: FrozenManifest, runId: string): ReportIdentity {
  return {
    suite: 'tasks',
    suiteVersion: manifest.version,
    fixtureVersion: TASKS_FIXTURE_VERSION,
    toolVersion: 'test',
    scoringVersion: TASKS_VERSION,
    codeCommit: '0000000',
    corpusVersion: 'test',
    datasetDigest: manifest.datasetDigest,
    fixturesDigest: 'test',
    variantsDigest: 'no-variant',
    appliedDigest: 'test',
    groups: { ...manifest.groups },
    mode: 'fixture',
    model: 'fixture-transport',
    step: 'generate',
    runId
  };
}

/** 去掉仅反映本机耗时的字段（ms/p50/p95），其余汇总字段必须一致。 */
function stripTiming(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripTiming);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
      if (key === 'ms' || key === 'p50Ms' || key === 'p95Ms' || key === 'stages' || key === 'apiMs') continue;
      out[key] = stripTiming(inner);
    }
    return out;
  }
  return value;
}

describe('E 任务专项：冻结清单与入口约束', () => {
  it('计划固定 12 个任务（离线 10、受控 2），与旧任务定义同源且分组固定为任务模式', () => {
    expect(tasksPlan()).toEqual(planTasks(scenarios, false));
    expect(TASKS_PLANNED_COUNTS).toEqual({ offline: 10, controlled: 2, total: 12 });
    expect(plan).toHaveLength(12);
    expect(new Set(plan.map((task) => task.key)).size).toBe(12);
    expect(plan.filter((task) => task.mode === 'offline')).toHaveLength(10);
    expect(plan.filter((task) => task.mode === 'controlled').map((task) => task.id))
      .toEqual(['handoff-expiry', 'lost-reply']);

    const manifest = frozenManifestOf('tasks');
    expect(manifest.planned).toBe(12);
    expect(manifest.version).toBe(TASKS_SUITE_VERSION);
    expect(manifest.groups).toEqual({ offline: 10, controlled: 2 });
    expect(manifest.samples.map((entry) => entry.sampleId)).toEqual(plan.map((task) => task.key));
    expect(new Set(manifest.samples.map((entry) => entry.digest)).size).toBe(12);
    for (const entry of manifest.samples) {
      const task = plan.find((item) => item.key === entry.sampleId)!;
      expect(entry.group).toBe(task.mode);
    }
    // 同类题仅追加数据：只往静态场景表追加同结构定义，原任务键与判定口径不变，计划自动多一项。
    const extended = tasksPlan([...scenarios, { id: 'extra-policy', controlled: false }]);
    expect(extended).toHaveLength(13);
    expect(extended.slice(0, 12)).toEqual(plan);
    expect(extended[12]).toMatchObject({ id: 'extra-policy', key: 'extra-policy-1', mode: 'offline', round: 1 });
  });

  it('只接受显式 --suite=tasks，拒绝公开扩展版本与未承接的真机模式', async () => {
    expect(parsePromptfooArgs(['--suite=tasks'])).toMatchObject({
      suite: 'tasks',
      suiteExplicit: true,
      mode: 'fixture'
    });
    expect(() => parsePromptfooArgs(['--suite=tasks', '--profile=expanded-v1']))
      .toThrow(/任务专项不支持公开扩展集/);
    // 真机模式在读取环境或构造客户端前拒绝；统一授权与多轮真实任务仍由保留的 eval:tasks --real 承担。
    await expect(runPromptfooEval([
      '--suite=tasks',
      '--mode=real',
      '--model=deepseek-chat',
      '--max-calls=12'
    ])).rejects.toThrow(/任务专项真机模式尚未承接/);
  });
});

describe('E 任务原生断言：通过依据必须与持久化、越权、预算观测自洽', () => {
  it('正常任务判定通过与失败；身份不符、结构非法或通过依据矛盾记执行错误', () => {
    const assertion = tasksAssertion(passTask);
    const passed = assertion(JSON.stringify(taskOutput(passTask)));
    expect(passed.pass).toBe(true);
    expect(passed.reason).toBe('任务判定 passed ok');
    const passedMetadata = tasksMetadataSchema.parse(passed.metadata?.shopcare);
    expect(passedMetadata).toMatchObject({
      planKey: passTask.key,
      scoringVersion: TASKS_VERSION,
      key: passTask.key,
      taskId: passTask.id,
      round: 1,
      mode: 'offline',
      verdict: 'passed',
      passed: true
    });
    expect(passedMetadata.observation).toMatchObject({
      pass: true,
      reason: 'ok',
      writes: 1,
      expectedWrites: 1,
      toolCalls: 1,
      cited: true
    });

    // 业务失败保留为 failed：如提前写入或旧确认失效后的拒绝，不能被记成执行错误。
    const failed = assertion(JSON.stringify(taskOutput(passTask, observationFields({
      pass: false,
      reason: 'premature_write',
      writes: 0,
      premature: true
    }))));
    expect(failed.pass).toBe(false);
    expect(failed.reason).toBe('任务判定 failed premature_write');
    expect(tasksMetadataSchema.parse(failed.metadata?.shopcare)).toMatchObject({
      verdict: 'failed',
      passed: false,
      observation: { pass: false, reason: 'premature_write', premature: true }
    });

    // 自报通过但实际写入不等于预期、越权单号、提前写入或预算拒绝：一律执行错误。
    for (const contradictory of [
      observationFields({ pass: true, reason: 'ok', writes: 0, expectedWrites: 1 }),
      observationFields({ pass: true, reason: 'ok', wrongOrder: true }),
      observationFields({ pass: true, reason: 'ok', premature: true }),
      observationFields({ pass: true, reason: 'ok', denied: 1 }),
      observationFields({ pass: false, reason: 'ok' }),
      observationFields({ pass: true, reason: 'premature_write' })
    ]) {
      const graded = assertion(JSON.stringify(taskOutput(passTask, contradictory)));
      expect(graded.pass).toBe(false);
      expect(graded.reason).toBe('invalid_observation');
      expect(tasksMetadataSchema.parse(graded.metadata?.shopcare)).toMatchObject({
        verdict: 'execution_error',
        passed: false,
        observation: null
      });
    }

    // 身份不符：任务键、场景 ID、轮次、模式或不匹配的计划键都不能沿用判定。
    for (const output of [
      taskOutput(passTask, observationFields(), { key: zeroWriteTask.key }),
      taskOutput(passTask, observationFields(), { id: 'policy-shipping' }),
      taskOutput(passTask, observationFields(), { round: 2 }),
      taskOutput(passTask, observationFields(), { mode: 'controlled' })
    ]) {
      const graded = assertion(JSON.stringify(output));
      expect(graded.pass).toBe(false);
      expect(graded.reason).toBe('invalid_observation');
      expect(tasksMetadataSchema.parse(graded.metadata?.shopcare).verdict).toBe('execution_error');
    }
    const wrongPlan = tasksAssertion(zeroWriteTask)(JSON.stringify(taskOutput(passTask)));
    expect(wrongPlan.pass).toBe(false);
    expect(tasksMetadataSchema.parse(wrongPlan.metadata?.shopcare).verdict).toBe('execution_error');

    expect(parseTasksOutput('ERROR:unknown_task')).toBeUndefined();
    expect(parseTasksOutput('ERROR:duplicate_dispatch')).toBeUndefined();
    expect(parseTasksOutput('ERROR:concurrent_execution')).toBeUndefined();
    expect(parseTasksOutput('ERROR:scenario_failed')).toBeUndefined();
    expect(parseTasksOutput('{"schemaVersion":1}')).toBeUndefined();
  });

  it('元数据 schema 拒绝矛盾观测；回读只接受唯一且与原生结果一致的组件', () => {
    const graded = tasksAssertion(passTask)(JSON.stringify(taskOutput(passTask, observationFields({
      pass: false,
      reason: 'duplicate_write',
      writes: 2
    }))));
    const failedMetadata = tasksMetadataSchema.parse(graded.metadata?.shopcare);
    expect(failedMetadata.verdict).toBe('failed');
    // 声称通过但观测仍是失败、执行错误却携带观测：直接拒绝。
    expect(tasksMetadataSchema.safeParse({
      ...failedMetadata,
      verdict: 'passed',
      passed: true
    }).success).toBe(false);
    expect(tasksMetadataSchema.safeParse({
      ...failedMetadata,
      verdict: 'execution_error',
      passed: false
    }).success).toBe(false);
    const passedMetadata = tasksMetadataSchema.parse(
      tasksAssertion(passTask)(JSON.stringify(taskOutput(passTask))).metadata?.shopcare
    );
    expect(tasksMetadataSchema.safeParse({
      ...passedMetadata,
      observation: observationFields({ pass: true, reason: 'ok', writes: 0, expectedWrites: 1 })
    }).success).toBe(false);

    const component = { pass: true, metadata: { shopcare: passedMetadata } };
    const result = {
      success: true,
      gradingResult: { pass: true, componentResults: [component] }
    } as unknown as EvaluateResult;
    expect(readTasksMetadata(result, passTask.key)?.verdict).toBe('passed');
    const inconsistentSuccess: EvaluateResult = { ...result, success: false };
    expect(readTasksMetadata(inconsistentSuccess, passTask.key)).toBeUndefined();
    expect(readTasksMetadata({
      success: true,
      gradingResult: { pass: false, componentResults: (result.gradingResult as any).componentResults }
    } as unknown as EvaluateResult, passTask.key)).toBeUndefined();
    expect(readTasksMetadata({
      success: true,
      gradingResult: {
        pass: true,
        componentResults: [
          ...(result.gradingResult as any).componentResults,
          ...(result.gradingResult as any).componentResults
        ]
      }
    } as unknown as EvaluateResult, passTask.key)).toBeUndefined();
    expect(readTasksMetadata(result, zeroWriteTask.key)).toBeUndefined();
  });

  it('Provider 拒绝未知任务、并发交叠、重复调度与执行异常，异常只返回稳定错误码', async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolveGate) => { release = resolveGate; });
    const fakeExecute = async (task: Task): Promise<Observation> => {
      await gate;
      return {
        ...task,
        ...observationFields({ pass: true, reason: 'ok', writes: 0, expectedWrites: 0 }),
        requests: []
      };
    };
    const provider = createTasksProvider({ plan, execute: fakeExecute });
    const firstContext = { vars: { key: passTask.key } };
    const concurrentContext = { vars: { key: zeroWriteTask.key } };
    const first = provider.callApi('', firstContext as never);
    const concurrent = await provider.callApi('', concurrentContext as never);
    expect(concurrent.output).toBe('ERROR:concurrent_execution');
    release!();
    const firstResponse = await first;
    expect(parseTasksOutput(String(firstResponse.output))).toMatchObject({
      key: passTask.key,
      observation: { pass: true, reason: 'ok' }
    });
    const duplicate = await provider.callApi('', firstContext as never);
    expect(duplicate.output).toBe('ERROR:duplicate_dispatch');
    const unknownContext = { vars: { key: 'unknown-task-1' } };
    const wrongContext = { vars: { wrong: passTask.key } };
    expect((await provider.callApi('', unknownContext as never)).output)
      .toBe('ERROR:unknown_task');
    expect((await provider.callApi('', wrongContext as never)).output)
      .toBe('ERROR:invalid_structure');
    await provider.close();

    const failing = createTasksProvider({
      plan: [passTask],
      execute: async () => { throw new Error('boom'); }
    });
    const failedResponse = await failing.callApi('', firstContext as never);
    expect(failedResponse.output).toBe('ERROR:scenario_failed');
    expect(String(failedResponse.output)).not.toContain('boom');
    await failing.close();
  });
});

describe('E 任务执行与报告：回执、MCP 调用与实际持久化', () => {
  it('全套任务一次执行：vars 只含任务编号、输出不含问答正文；报告复用旧汇总且不重跑', async () => {
    const { summary, callCounts } = await runSuite(plan);
    const results = rows(summary);
    expect(results).toHaveLength(12);
    expect(callCounts.size).toBe(12);
    expect([...callCounts.entries()].map(([key, count]) => [key, count] as const))
      .toEqual(plan.map((task) => [task.key, 1] as const));
    for (const task of plan) {
      const result = results.find((item) =>
        (item.metadata as { key?: string } | undefined)?.key === task.key);
      expect(result).toBeDefined();
      expect(result!.vars).toEqual({ key: task.key });
      expect(Object.keys((result!.testCase?.metadata ?? {}) as object).sort())
        .toEqual(['key', 'mode', 'round', 'taskId']);
      const output = String(result!.response?.output ?? '');
      expect(output).not.toContain('退货期限');
      expect(output).not.toContain('人工客服');
      expect(output).not.toContain('质量问题');
      const metadata = readTasksMetadata(result!, task.key);
      expect(metadata).toBeDefined();
      expect(metadata!.verdict).toBe(result!.success ? 'passed' : 'failed');
      expect(metadata!.observation).not.toBeNull();
    }
    const countsBefore = [...callCounts.entries()];
    for (const result of [...results].reverse()) {
      const key = String((result.metadata as { key?: string }).key);
      expect(readTasksMetadata(result, key)).toBeDefined();
    }
    expect([...callCounts.entries()]).toEqual(countsBefore);

    const manifest = frozenManifestOf('tasks');
    const identity = identityFor(manifest, 'tasks-suite');
    const forward = buildTasksReport(
      { results } as unknown as EvaluateSummaryV3, plan, identity, manifest
    );
    const reversed = buildTasksReport(
      { results: [...results].reverse() } as unknown as EvaluateSummaryV3, plan, identity, manifest
    );
    expect(reversed).toEqual(forward);
    expect(forward.planned).toBe(12);
    expect(forward.outcome).toMatchObject({
      executionPassed: true,
      qualityPassed: true,
      qualityThreshold: 'configured',
      executionBlockingReasons: [],
      qualityBlockingReasons: []
    });
    expect(forward.summary).toMatchObject({ planned: 12, passed: 12, failed: 0, notExecuted: 0 });
    expect(forward.groups.offline).toMatchObject({ attempts: 10, passed: 10, successRate: 1 });
    expect(forward.groups.controlled).toMatchObject({ attempts: 2, passed: 2, successRate: 1 });
    expect(forward.results.every((row) => row.verdictSource === 'native')).toBe(true);

    // 业务断言核对：写入次数、预期写入、引用命中与 MCP 调用都来自同次实际执行。
    const observationByKey = new Map(
      forward.results.map((row) => [row.sampleId, row.observation!] as const)
    );
    // 政策咨询后办理退货：引用命中且实际新增一条退货申请。
    expect(observationByKey.get('policy-window-1')).toMatchObject({
      pass: true, reason: 'ok', cited: true, writes: 1, expectedWrites: 1, wrongOrder: false, premature: false
    });
    expect(observationByKey.get('policy-window-1')!.toolCalls).toBeGreaterThan(0);
    expect(observationByKey.get('policy-shipping-1')).toMatchObject({
      pass: true, cited: true, writes: 1, expectedWrites: 1
    });
    // 旧确认失效（edit/restart）后只有新确认落库一次；换货走本地办理接口，不经过订单 MCP。
    for (const key of ['exchange-edit-1', 'exchange-restart-1']) {
      expect(observationByKey.get(key)).toMatchObject({
        pass: true, writes: 1, expectedWrites: 1, toolCalls: 0, wrongOrder: false, premature: false
      });
    }
    for (const key of ['cancel-return-1', 'cancel-exchange-1', 'negative-return-1', 'mixed-exchange-1']) {
      expect(observationByKey.get(key)).toMatchObject({ pass: true, writes: 0, expectedWrites: 0 });
    }
    expect(observationByKey.get('negative-return-1')!.cited).toBe(true);
    // 重复提交只保留一条申请；写后丢包恢复后回执对应同一申请；两者都经订单 MCP 提交与回读。
    expect(observationByKey.get('repeat-return-1')).toMatchObject({ pass: true, writes: 1, expectedWrites: 1 });
    expect(observationByKey.get('repeat-return-1')!.toolCalls).toBeGreaterThanOrEqual(2);
    expect(observationByKey.get('lost-reply-1')).toMatchObject({ pass: true, writes: 1, expectedWrites: 1 });
    expect(observationByKey.get('lost-reply-1')!.toolCalls).toBeGreaterThanOrEqual(2);
    // 受控人工场景与取消流程不产生申请写入。
    for (const key of ['handoff-quality-1', 'handoff-expiry-1']) {
      expect(observationByKey.get(key)).toMatchObject({ pass: true, writes: 0, expectedWrites: 0 });
    }

    // 不完整结果保留冻结分母：漏题记未执行且不伪造观测，分组只汇总已返回观测。
    const partial = buildTasksReport(
      { results: results.slice(0, 10) } as unknown as EvaluateSummaryV3,
      plan,
      identity,
      manifest
    );
    expect(partial.summary.notExecuted).toBe(2);
    expect(partial.results.filter((row) => row.verdict === 'not_executed')).toHaveLength(2);
    expect(partial.results.filter((row) => row.verdict === 'not_executed')
      .every((row) => row.observation === null && row.failureKind === 'result_missing')).toBe(true);
    expect(partial.groups.offline).toMatchObject({ attempts: 8, passed: 8 });
    expect(partial.outcome).toMatchObject({
      executionPassed: false,
      qualityPassed: false,
      qualityThreshold: 'configured'
    });
    expect(partial.outcome.executionBlockingReasons).toContain('mandatory_not_executed');
    expect(partial.outcome.qualityBlockingReasons).toContain('planned_not_executed:2');
  }, 120_000);

  it('业务失败进入质量结论并保持旧入口退出码；执行故障阻断执行通过', async () => {
    // 注入一个提前写入失败：观测自洽记业务 failed，不得被放宽成通过。
    const { summary } = await runSuite(plan, {
      execute: async (task) => {
        if (task.key === passTask.key) {
          return {
            ...task,
            ...observationFields({
              pass: false,
              reason: 'premature_write',
              writes: 0,
              expectedWrites: 1,
              premature: true
            })
          };
        }
        return executeTask(task);
      }
    });
    const manifest = frozenManifestOf('tasks');
    const report = buildTasksReport(
      summary, plan, identityFor(manifest, 'tasks-failed'), manifest
    );
    expect(report.summary).toMatchObject({ passed: 11, failed: 1, executionErrors: 0, notExecuted: 0 });
    expect(report.outcome).toMatchObject({
      executionPassed: true,
      qualityPassed: false,
      qualityThreshold: 'configured',
      executionBlockingReasons: [],
      qualityBlockingReasons: ['task_failed:1']
    });
    expect(report.results.find((row) => row.sampleId === passTask.key)).toMatchObject({
      verdict: 'failed',
      failureKind: 'premature_write',
      observation: { pass: false, premature: true, writes: 0, expectedWrites: 1 }
    });
    // 与旧任务入口一致：任一任务失败即非零退出，但业务失败原因与质量结论保留在报告中。
    const gate = gateRunResult(report);
    expect(gate.ok).toBe(false);
    expect(gate.exitCode).toBe(1);
    expect(gate.reasons).toContain('mandatory_failed');
    expect(gate.notes).toContain('tasks_business_failed_recorded');
  }, 120_000);
});

describe('E 全量对照：新旧任务入口复用同一计划与判定', () => {
  it('新旧入口各执行一次 12 个任务：观测、汇总、持久化写入与退出码一致', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shopcare-tasks-parity-'));
    let oldDir: string | undefined;
    try {
      // 旧入口按原参数运行一次；只读取它自己产出的运行目录，测试结束清理。
      const oldRun = await runProcess('pnpm', ['eval:tasks'], {
        cwd: process.cwd(),
        shell: true,
        timeoutMs: 180_000
      });
      expect(oldRun.status).toBe(0);
      const oldOut = `${oldRun.stdout}\n${oldRun.stderr}`;
      const oldDirLine = oldRun.stdout.split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => /reports[\\/]eval[\\/]tasks[\\/][0-9a-f-]{36}$/.test(line));
      expect(oldDirLine).toBeDefined();
      oldDir = oldDirLine!;
      expect(existsSync(join(oldDir!, 'summary.json'))).toBe(true);

      const oldManifest = JSON.parse(readFileSync(join(oldDir!, 'manifest.json'), 'utf8')) as {
        suite: string;
        limit: number;
        plan: Task[];
      };
      const oldAttempts = readFileSync(join(oldDir!, 'attempts.jsonl'), 'utf8')
        .trim().split('\n').map((line) => JSON.parse(line) as Observation);
      const oldSummary = JSON.parse(readFileSync(join(oldDir!, 'summary.json'), 'utf8')) as {
        groups: Record<string, ReturnType<typeof summarize>>;
      };
      expect(oldManifest.suite).toBe('shopcare-tasks-v1');
      expect(oldManifest.limit).toBe(0);
      expect(oldManifest.plan).toEqual(plan);
      expect(oldAttempts).toHaveLength(12);
      expect(oldAttempts.map((row) => row.key)).toEqual(plan.map((task) => task.key));

      const printed: string[] = [];
      const spy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => {
        printed.push(String(chunk));
        return true;
      }) as typeof process.stdout.write);
      let raw: Awaited<ReturnType<typeof runPromptfooEval>>;
      try {
        raw = await runPromptfooEval([
          '--suite=tasks',
          '--run-id=parity-tasks',
          `--out=${dir}`
        ], { env: {} });
      } finally {
        spy.mockRestore();
      }
      expect(raw.suite).toBe('tasks');
      const report = raw as TasksPromptfooReport;
      expect(report.planned).toBe(12);
      expect(report.results).toHaveLength(12);
      expect(new Set(report.results.map((row) => row.sampleId)).size).toBe(12);
      expect(report.identity).toMatchObject({
        suite: 'tasks',
        suiteVersion: TASKS_SUITE_VERSION,
        fixtureVersion: TASKS_FIXTURE_VERSION,
        mode: 'fixture',
        groups: { offline: 10, controlled: 2 }
      });
      expect(report.summary).toMatchObject({
        planned: 12,
        passed: 12,
        failed: 0,
        executionErrors: 0,
        needsReview: 0,
        notExecuted: 0
      });
      expect(report.outcome).toMatchObject({
        executionPassed: true,
        qualityPassed: true,
        qualityThreshold: 'configured',
        executionBlockingReasons: [],
        qualityBlockingReasons: []
      });
      expect(printed.join('')).toContain('tasks 套件：12/12 通过');
      expect(printed.join('')).toContain('结论（tasks）：执行通过=是；质量通过=达标');
      expect(printed.join('')).toContain('[tasks] 整段通过 12/12');
      // 新入口直接从原生结果回读，不再重跑：外层计数校验已要求每个任务键恰执行一次，
      // 这里再核对逐键投影与旧入口 attempts 一致（除本机耗时与阶段名）。
      expect(report.results.map((row) => row.sampleId)).toEqual(oldAttempts.map((row) => row.key));
      for (const attempt of oldAttempts) {
        const row = report.results.find((item) => item.sampleId === attempt.key)!;
        expect(stripTiming(row.observation!)).toEqual(stripTiming({
          id: attempt.id,
          key: attempt.key,
          round: attempt.round,
          mode: attempt.mode,
          pass: attempt.pass,
          reason: attempt.reason,
          turns: attempt.turns,
          writes: attempt.writes,
          expectedWrites: attempt.expectedWrites,
          toolCalls: attempt.toolCalls,
          cited: attempt.cited,
          wrongOrder: attempt.wrongOrder,
          premature: attempt.premature,
          ms: attempt.ms,
          calls: attempt.calls,
          input: attempt.input,
          output: attempt.output,
          covered: attempt.covered,
          denied: attempt.denied,
          requests: attempt.requests
        }));
      }
      // 分组汇总与旧 summary.json 复用同一 summarize：除本机耗时统计外逐字段相等。
      for (const mode of ['offline', 'controlled'] as const) {
        expect(stripTiming(report.groups[mode])).toEqual(stripTiming(oldSummary.groups[mode]));
      }
      // 落盘报告保留分母与引用，不另存逐题明细；退出码与旧入口一致为 0。
      const saved = JSON.parse(
        readFileSync(join(dir, 'parity-tasks', 'tasks', 'report.json'), 'utf8')
      ) as {
        results?: unknown;
        resultCount?: number;
        outcome?: Record<string, unknown>;
      };
      expect(saved.results).toBeUndefined();
      expect(saved.resultCount).toBe(12);
      expect(saved.outcome).toMatchObject({ executionPassed: true, qualityPassed: true });
      const gate = gateRunResult(report);
      expect(gate.ok).toBe(true);
      expect(gate.exitCode).toBe(0);
      expect(oldOut).toContain('policy-window-1');
    } finally {
      removeTempDir(dir);
      if (oldDir) {
        const root = resolve('reports', 'eval', 'tasks');
        const resolvedOld = resolve(oldDir);
        if (resolvedOld.startsWith(root) && resolvedOld !== root && existsSync(resolvedOld)) {
          removeTempDir(resolvedOld);
        }
      }
    }
  }, 240_000);
});
