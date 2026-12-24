import { DEFAULT_MODEL } from '../../../src/server/deepseek/client.js';
import { parseConfirmArgs, type ConfirmArgs, type ExternalCallPlan } from '../external-call-guard.js';
import { planTasks } from './metrics.js';
import { scenarios } from './scenarios.js';
import { DEFAULT_EMBEDDING_MODEL, DEFAULT_RERANK_MODEL } from './meter.js';

/** 历史真实任务运行的默认上限；不传 --max-calls 时沿用，但仍须显式确认。 */
export const TASKS_DEFAULT_MAX_CALLS = 240;

export interface TasksCliOptions {
  real: boolean;
  maxCalls?: number;
  confirmArgs?: ConfirmArgs;
}

/**
 * 解析即售后任务入口参数。默认离线；显式 --real 后仍须统一授权参数，
 * 未知参数与离线混用真机旗标都在读取 .env 或构造客户端前拒绝。
 */
export function parseTasksArgs(argv: readonly string[]): TasksCliOptions {
  let real = false;
  let maxCalls: number | undefined;
  let hasRealFlags = false;
  for (const arg of argv) {
    if (arg === '--real') {
      real = true;
    } else if (arg.startsWith('--max-calls=')) {
      const value = Number(arg.slice('--max-calls='.length));
      if (!Number.isSafeInteger(value) || value < 1) throw new Error('--max-calls 需要正整数');
      maxCalls = value;
      hasRealFlags = true;
    } else if (arg === '--confirm-budget' || arg.startsWith('--confirm-digest=')) {
      hasRealFlags = true;
    } else {
      throw new Error(
        '仅支持无参数、--real 及统一外呼授权参数（--max-calls/--confirm-budget/--confirm-digest）'
      );
    }
  }
  if (!real && hasRealFlags) {
    throw new Error('离线模式不接受真机参数；请显式使用 --real');
  }
  if (!real) return { real: false };
  return {
    real: true,
    ...(maxCalls !== undefined ? { maxCalls } : {}),
    confirmArgs: parseConfirmArgs(argv)
  };
}

/**
 * 冻结任务真机计划：静态任务定义先算套件摘要与真实任务数，授权前不读 .env 凭证。
 * 真实任务至少各发生一次模型调用，因此最低计划需求取真实任务数；其余按共享上限计量。
 */
export function buildTasksRealPlan(
  options: TasksCliOptions,
  suiteHash: string,
  env: NodeJS.ProcessEnv = process.env
): { plan: ExternalCallPlan; confirmArgs: ConfirmArgs; maxCalls: number } {
  if (!options.real) throw new Error('只有 --real 才需要外呼计划');
  if (!/^[0-9a-f]{64}$/.test(suiteHash)) throw new Error('任务套件摘要格式无效');
  const maxCalls = options.maxCalls ?? TASKS_DEFAULT_MAX_CALLS;
  const realTasks = planTasks(scenarios, true).filter((task) => task.mode === 'real').length;
  return {
    plan: {
      entry: 'eval:tasks',
      suite: 'shopcare-tasks-v1',
      steps: ['classify', 'embedding', 'rerank', 'generate'],
      candidates: ['current'],
      providers: ['deepseek', 'siliconflow'],
      models: [
        DEFAULT_MODEL,
        env.EMBEDDING_MODEL?.trim() || DEFAULT_EMBEDDING_MODEL,
        env.RERANK_MODEL?.trim() || DEFAULT_RERANK_MODEL
      ],
      datasetDigest: suiteHash,
      maxCalls,
      minRequiredCalls: realTasks
    },
    confirmArgs: options.confirmArgs ?? { confirmBudget: false },
    maxCalls
  };
}

/** 供运行入口在授权后核对 .env 解析出的检索模型与计划一致，避免换模型沿用旧确认。 */
export function tasksRuntimeModels(env: NodeJS.ProcessEnv): {
  deepseek: string;
  embedding: string;
  rerank: string;
} {
  return {
    deepseek: DEFAULT_MODEL,
    embedding: env.EMBEDDING_MODEL?.trim() || DEFAULT_EMBEDDING_MODEL,
    rerank: env.RERANK_MODEL?.trim() || DEFAULT_RERANK_MODEL
  };
}
