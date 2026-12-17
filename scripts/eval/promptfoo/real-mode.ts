import { DEEPSEEK_ENDPOINT } from '../../../src/server/deepseek/client.js';
import type { PromptfooSuite } from './manifest.js';

/**
 * 真机模式的边界：一次只开放一个套件和一个被测步骤，显式模型与调用上限，
 * 缺凭证、缺预算或未确认预算都在任何外呼之前退出。不复制业务提示词，
 * 不把凭证写进 Promptfoo 配置、结果或日志。
 */
export type RealStep = 'classify' | 'generate';

export interface RealModeRequest {
  suite: PromptfooSuite;
  step: RealStep;
  model: string;
  maxCalls: number;
  confirmBudget: boolean;
  apiKey: string;
  estimatedCalls: number;
}

export interface RealModeBudgetEvent {
  kind: 'request' | 'blocked_destination' | 'model_mismatch' | 'budget_exhausted' | 'aborted';
  sampleId?: string;
}

export interface RealModeBudget {
  calls: number;
  maxCalls: number;
  exhausted: boolean;
  events: RealModeBudgetEvent[];
}

export class RealModeBudgetError extends Error {
  constructor(readonly kind: 'budget_exhausted' | 'blocked_destination' | 'model_mismatch') {
    super(`真实模式调用被拒绝：${kind}`);
    this.name = 'RealModeBudgetError';
  }
}

export interface RealModeArgs {
  suite?: PromptfooSuite;
  step?: RealStep;
  model?: string;
  maxCalls?: number;
  confirmBudget?: boolean;
}

export function parseRealModeArgs(argv: readonly string[], out: RealModeArgs = {}): RealModeArgs {
  for (const arg of argv) {
    if (arg.startsWith('--step=')) {
      const value = arg.slice('--step='.length);
      if (value !== 'classify' && value !== 'generate') throw new Error('--step 只支持 classify 或 generate');
      out.step = value;
    } else if (arg.startsWith('--model=')) {
      const value = arg.slice('--model='.length);
      if (!value) throw new Error('--model 需要显式模型名');
      out.model = value;
    } else if (arg.startsWith('--max-calls=')) {
      const value = Number(arg.slice('--max-calls='.length));
      if (!Number.isSafeInteger(value) || value < 1) throw new Error('--max-calls 需要正整数');
      out.maxCalls = value;
    } else if (arg === '--confirm-budget') {
      out.confirmBudget = true;
    }
  }
  return out;
}

const STEP_BY_SUITE: Record<PromptfooSuite, RealStep> = {
  intent: 'classify',
  policy: 'generate'
};

/** 校验与估算都发生在构造 provider 之前，失败时不产生任何上游调用。 */
export function resolveRealMode(
  args: RealModeArgs,
  plannedSamples: number,
  env: NodeJS.ProcessEnv = process.env
): RealModeRequest {
  if (!args.suite) throw new Error('真实模式必须显式指定单个套件：--suite intent 或 --suite policy');
  const expectedStep = STEP_BY_SUITE[args.suite];
  if (args.step && args.step !== expectedStep) {
    throw new Error(`套件 ${args.suite} 只允许步骤 ${expectedStep}，收到 ${args.step}`);
  }
  if (!args.model) throw new Error('真实模式必须显式指定 --model，禁止使用默认模型');
  if (!args.maxCalls || args.maxCalls < plannedSamples) {
    throw new Error(`预算不足：预计 ${plannedSamples} 次调用，--max-calls 至少为 ${plannedSamples}`);
  }
  if (!args.confirmBudget) {
    throw new Error(`请先确认预算：${plannedSamples} 次上游调用，再显式传入 --confirm-budget`);
  }
  const apiKey = env.DEEPSEEK_API_KEY?.trim();
  if (!apiKey) throw new Error('缺少 DEEPSEEK_API_KEY，真实模式在调用前停止');
  return {
    suite: args.suite,
    step: expectedStep,
    model: args.model,
    maxCalls: args.maxCalls,
    confirmBudget: true,
    apiKey,
    estimatedCalls: plannedSamples
  };
}

/**
 * 包装真实 fetch：只访问官方端点、只使用指定模型、到额立即停止。
 * 事件只记稳定原因与调用序号，不记录 Key、请求体、响应正文或样本原文。
 */
export function createGuardedFetch(
  request: RealModeRequest,
  budget: RealModeBudget,
  fetchImpl: typeof fetch = fetch
): typeof fetch {
  return async (input, init) => {
    if (String(input) !== DEEPSEEK_ENDPOINT) {
      budget.events.push({ kind: 'blocked_destination' });
      throw new RealModeBudgetError('blocked_destination');
    }
    if (budget.calls >= budget.maxCalls) {
      budget.exhausted = true;
      budget.events.push({ kind: 'budget_exhausted' });
      throw new RealModeBudgetError('budget_exhausted');
    }
    const headers = new Headers(init?.headers);
    if (headers.get('authorization') !== `Bearer ${request.apiKey}`) {
      budget.events.push({ kind: 'aborted' });
      throw new RealModeBudgetError('blocked_destination');
    }
    let body: unknown;
    try {
      body = JSON.parse(String(init?.body ?? ''));
    } catch {
      budget.events.push({ kind: 'aborted' });
      throw new RealModeBudgetError('model_mismatch');
    }
    const model = (body as { model?: unknown } | null)?.model;
    if (model !== request.model) {
      budget.events.push({ kind: 'model_mismatch' });
      throw new RealModeBudgetError('model_mismatch');
    }
    budget.calls += 1;
    budget.events.push({ kind: 'request' });
    return fetchImpl(input, init);
  };
}

export function newBudget(maxCalls: number): RealModeBudget {
  return { calls: 0, maxCalls, exhausted: false, events: [] };
}
