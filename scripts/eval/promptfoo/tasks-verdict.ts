import { z } from 'zod';
import type { EvaluateResult, GradingResult } from 'promptfoo';
import type { Observation, Task } from '../tasks/metrics.js';

/**
 * tasks 套件原生断言契约。
 *
 * Provider 只返回同一次运行的脱敏任务观测（判定、步数、MCP 调用、实际写入与预期写入）；
 * 唯一判分在断言内完成：先核对身份与观测自洽（通过必须是 reason=ok 且实际写入等于预期、
 * 无越权/越序/提前写入、无预算拒绝），再写入 metadata.shopcare。报告与门禁只回读元数据与
 * 原生 success，不重跑任务，也不把异常或结构不符的输出宽松解析成通过。
 */
export const TASKS_VERSION = 'tasks-suite-v1';
export const TASKS_RUN_VERDICTS = ['passed', 'failed', 'execution_error', 'not_executed'] as const;
export type TasksRunVerdict = (typeof TASKS_RUN_VERDICTS)[number];
const TASKS_METADATA_VERDICTS = ['passed', 'failed', 'execution_error'] as const;

/** 任务观测字段：与旧 attempts.jsonl 同名字段一致，不含任务身份与耗时阶段以外的内容。 */
export interface TaskObservationFields {
  pass: boolean;
  reason: string;
  turns: number;
  toolCalls: number;
  writes: number;
  expectedWrites: number;
  cited: boolean;
  wrongOrder: boolean;
  premature: boolean;
  ms: number;
  calls: number;
  input: number;
  output: number;
  covered: number;
  denied: number;
  stages: string[];
  apiMs: number[];
  requests?: Array<{ kind: string; input?: number; output?: number; status: number }>;
}

const requestSchema = z.object({
  kind: z.string().min(1),
  input: z.number().nonnegative().optional(),
  output: z.number().nonnegative().optional(),
  status: z.number().int().nonnegative()
}).strict();

const observationFieldsSchema = z.object({
  pass: z.boolean(),
  reason: z.string().min(1),
  turns: z.number().int().nonnegative(),
  toolCalls: z.number().int().nonnegative(),
  writes: z.number().int().min(-1),
  expectedWrites: z.number().int().min(-1),
  cited: z.boolean(),
  wrongOrder: z.boolean(),
  premature: z.boolean(),
  ms: z.number().nonnegative(),
  calls: z.number().int().nonnegative(),
  input: z.number().nonnegative(),
  output: z.number().nonnegative(),
  covered: z.number().int().nonnegative(),
  denied: z.number().int().nonnegative(),
  stages: z.array(z.string()),
  apiMs: z.array(z.number().nonnegative()),
  requests: z.array(requestSchema).optional()
}).strict() as z.ZodType<TaskObservationFields>;

const taskSchema = z.object({
  id: z.string().min(1),
  key: z.string().min(1),
  mode: z.enum(['offline', 'real', 'controlled']),
  round: z.number().int().positive()
}).strict();

export const tasksOutputSchema = z.object({
  schemaVersion: z.literal(1),
  key: z.string().min(1),
  task: taskSchema,
  observation: observationFieldsSchema
}).strict();
export type TasksOutput = z.infer<typeof tasksOutputSchema>;

const commonFields = {
  schemaVersion: z.literal(1),
  scoringVersion: z.literal(TASKS_VERSION),
  planKey: z.string().min(1),
  runMode: z.enum(['fixture', 'real']),
  key: z.string().min(1),
  taskId: z.string().min(1),
  round: z.number().int().positive(),
  mode: z.enum(['offline', 'real', 'controlled']),
  verdict: z.enum(TASKS_METADATA_VERDICTS),
  passed: z.boolean()
};

export const tasksMetadataSchema = z.object({
  ...commonFields,
  /** 只保存观测字段；执行错误时为 null，仍保留计划分母。 */
  observation: observationFieldsSchema.nullable()
}).strict().superRefine((metadata, context) => {
  const reject = (message: string) => context.addIssue({ code: z.ZodIssueCode.custom, message });
  if (metadata.passed !== (metadata.verdict === 'passed')) {
    reject('通过与结论不一致');
    return;
  }
  if (metadata.verdict === 'execution_error') {
    if (metadata.passed || metadata.observation !== null) reject('执行错误不得携带观测或通过');
    return;
  }
  if (!metadata.observation) {
    reject('判定缺少观测');
    return;
  }
  const { observation } = metadata;
  // 场景通过的唯一判据是 reason=ok，不能由自报 pass 布尔单独决定。
  if (observation.pass !== (observation.reason === 'ok')) {
    reject('通过标志与原因不一致');
    return;
  }
  if (metadata.passed !== observation.pass) {
    reject('通过与观测不一致');
    return;
  }
  if (observation.covered > observation.calls) {
    reject('剂量覆盖数不能超过调用数');
    return;
  }
  if (observation.pass) {
    // 通过必须实际落库到预期数量，且无越权单号、无提前写入、无预算拒绝。
    if (
      observation.expectedWrites < 0 ||
      observation.writes < 0 ||
      observation.writes !== observation.expectedWrites ||
      observation.wrongOrder ||
      observation.premature ||
      observation.denied > 0
    ) {
      reject('通过与持久化/越权/预算观测不一致');
    }
  }
});

export type TasksMetadata = z.infer<typeof tasksMetadataSchema>;

export function parseTasksOutput(output: string): TasksOutput | undefined {
  try {
    const parsed = tasksOutputSchema.safeParse(JSON.parse(output) as unknown);
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

function invalidMetadata(task: Task, runMode: 'fixture' | 'real'): TasksMetadata {
  return {
    schemaVersion: 1,
    scoringVersion: TASKS_VERSION,
    planKey: task.key,
    runMode,
    key: task.key,
    taskId: task.id,
    round: task.round,
    mode: task.mode,
    verdict: 'execution_error',
    passed: false,
    observation: null
  };
}

/** 把回读的观测还原成旧口径观察行，供 summarize 复用（不重跑、不重新判分）。 */
export function observationOf(metadata: TasksMetadata): Observation | null {
  if (!metadata.observation) return null;
  return {
    id: metadata.taskId,
    key: metadata.key,
    mode: metadata.mode,
    round: metadata.round,
    ...metadata.observation
  };
}

/**
 * 原生断言：核对任务身份与观测自洽后按场景结果判定；
 * 身份不符、缺字段、结构非法或通过依据矛盾一律记执行错误而非通过。
 */
export function tasksAssertion(
  task: Task,
  runMode: 'fixture' | 'real' = 'fixture'
): (output: string) => GradingResult {
  const invalid = (): GradingResult => ({
    pass: false,
    score: 0,
    reason: 'invalid_observation',
    metadata: { shopcare: invalidMetadata(task, runMode) }
  });
  return (output: string): GradingResult => {
    const parsed = parseTasksOutput(output);
    if (
      !parsed ||
      parsed.key !== task.key ||
      parsed.task.id !== task.id ||
      parsed.task.key !== task.key ||
      parsed.task.mode !== task.mode ||
      parsed.task.round !== task.round
    ) {
      return invalid();
    }
    const observation = parsed.observation;
    const metadata: TasksMetadata = {
      schemaVersion: 1,
      scoringVersion: TASKS_VERSION,
      planKey: task.key,
      runMode,
      key: task.key,
      taskId: task.id,
      round: task.round,
      mode: task.mode,
      verdict: observation.pass ? 'passed' : 'failed',
      passed: observation.pass,
      observation
    };
    // schema 同时校验 pass 与 reason 一致、通过必须满足持久化/越权/预算约束。
    if (!tasksMetadataSchema.safeParse(metadata).success) return invalid();
    return {
      pass: observation.pass,
      score: observation.pass ? 1 : 0,
      reason: `任务判定 ${observation.pass ? 'passed' : 'failed'} ${observation.reason}`,
      metadata: { shopcare: metadata }
    };
  };
}

export function readTasksMetadata(
  result: Pick<EvaluateResult, 'success' | 'gradingResult'>,
  planKey: string
): TasksMetadata | undefined {
  const grading = result?.gradingResult;
  const components = grading?.componentResults;
  if (!Array.isArray(components)) return undefined;
  const matches: Array<{ metadata: TasksMetadata; pass: unknown }> = [];
  for (const component of components) {
    const candidate = component as { pass?: unknown; metadata?: { shopcare?: unknown } } | undefined;
    const value = candidate?.metadata?.shopcare;
    if (value === undefined) continue;
    const parsed = tasksMetadataSchema.safeParse(value);
    if (!parsed.success) return undefined;
    matches.push({ metadata: parsed.data, pass: candidate?.pass });
  }
  if (matches.length !== 1) return undefined;
  const { metadata, pass } = matches[0]!;
  if (metadata.planKey !== planKey) return undefined;
  const expectedPass = metadata.verdict === 'passed';
  if (result?.success !== expectedPass || grading?.pass !== expectedPass || pass !== expectedPass) return undefined;
  return metadata;
}
