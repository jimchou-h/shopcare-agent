import { AsyncLocalStorage } from 'node:async_hooks';
import { DEEPSEEK_ENDPOINT } from '../../../src/server/deepseek/client.js';
import type { PromptfooSuite } from './manifest.js';

/**
 * 并发评测时把当前样本 ID 绑到异步调用链。预算守卫据此把每次外发归属到题目，
 * 单题调用数直接读取自己的计数，不用全局计数前后差推算。
 */
const sampleScope = new AsyncLocalStorage<string>();

export function runWithSampleScope<T>(sampleId: string, run: () => T): T {
  return sampleScope.run(sampleId, run);
}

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

/**
 * 传输边界的事件类型：request 表示确实发出一次上游请求，其余是失败阶段。
 * 失败类型直接采用可供判分消费的稳定码，便于提供者和项目报告共用。
 */
export type RealTransportReason =
  | 'blocked_destination'
  | 'model_mismatch'
  | 'budget_exhausted'
  | 'invalid_request'
  | 'generation_timeout'
  | 'aborted'
  | 'http_auth'
  | 'http_rate_limited'
  | 'http_5xx'
  | 'upstream_error';

/** 10.3：把 HTTP 状态折叠成稳定的失败阶段码，鉴权与限流不再混为服务异常。 */
export function httpStatusTransportReason(status: number): RealTransportReason {
  if (status === 401 || status === 403) return 'http_auth';
  if (status === 402 || status === 429) return 'http_rate_limited';
  return 'http_5xx';
}

export interface RealModeBudgetEvent {
  kind: 'request' | RealTransportReason;
  sampleId?: string;
}

export interface RealModeBudget {
  calls: number;
  maxCalls: number;
  exhausted: boolean;
  events: RealModeBudgetEvent[];
  /** 按样本 ID 记录的实际上游调用数；并发时各题独立，不与总数互相推算。 */
  callsBySample: Map<string, number>;
  /** 按样本 ID 保留最后一次具体失败原因，避免全局事件串到别的题。 */
  failuresBySample: Map<string, RealTransportReason>;
}

export class RealModeBudgetError extends Error {
  constructor(readonly kind: RealTransportReason) {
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
  confirmDigest?: string;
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
    } else if (arg.startsWith('--confirm-digest=')) {
      const digest = arg.slice('--confirm-digest='.length);
      if (!/^[0-9a-f]{24}$/.test(digest)) throw new Error('--confirm-digest 格式无效（已脱敏）');
      out.confirmDigest = digest;
    }
  }
  return out;
}

const STEP_BY_SUITE: Record<PromptfooSuite, RealStep> = {
  intent: 'classify',
  policy: 'generate',
  // 安全/对话/双问/任务专项真机模式尚未承接；入口在到达这里前明确拒绝，保留映射仅为穷尽类型。
  security: 'generate',
  conversation: 'generate',
  'multi-policy': 'generate',
  tasks: 'generate'
};

/** 校验与估算都发生在构造 provider 之前，失败时不产生任何上游调用。 */
export function resolveRealMode(
  args: RealModeArgs,
  plannedSamples: number,
  env: NodeJS.ProcessEnv = process.env
): RealModeRequest {
  if (!args.suite) throw new Error('真实模式必须显式指定单个套件：--suite intent 或 --suite policy');
  if (args.suite === 'security') {
    throw new Error('安全专项真机模式尚未承接；请使用保留的 eval:agent-security:real（同受统一授权约束）');
  }
  if (args.suite === 'conversation') {
    throw new Error('对话专项真机模式尚未承接；本轮仅支持离线固定替身');
  }
  if (args.suite === 'multi-policy') {
    throw new Error('双问专项真机模式尚未承接；本轮仅支持离线固定替身');
  }
  if (args.suite === 'tasks') {
    throw new Error('任务专项真机模式尚未承接；请使用保留的 eval:tasks --real（同受统一授权约束）');
  }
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
  fetchImpl: typeof fetch = fetch,
  onSend?: (sampleId: string, body: unknown) => void
): typeof fetch {
  // 事件只记稳定原因、样本 ID 与序号；不记 Key、请求体或响应正文。
  const record = (kind: RealModeBudgetEvent['kind']): void => {
    const sampleId = sampleScope.getStore();
    budget.events.push({ kind, ...(sampleId ? { sampleId } : {}) });
    if (sampleId && kind !== 'request') budget.failuresBySample.set(sampleId, kind);
  };
  const reject = (kind: RealTransportReason): never => {
    record(kind);
    if (kind === 'budget_exhausted') budget.exhausted = true;
    throw new RealModeBudgetError(kind);
  };
  return async (input, init) => {
    if (String(input) !== DEEPSEEK_ENDPOINT) reject('blocked_destination');
    if (budget.calls >= budget.maxCalls) reject('budget_exhausted');
    const headers = new Headers(init?.headers);
    if (headers.get('authorization') !== `Bearer ${request.apiKey}`) reject('invalid_request');
    let body: unknown;
    try {
      body = JSON.parse(String(init?.body ?? ''));
    } catch {
      reject('invalid_request');
    }
    const model = (body as { model?: unknown } | null)?.model;
    if (model !== request.model) reject('model_mismatch');
    budget.calls += 1;
    const sampleId = sampleScope.getStore();
    if (sampleId) budget.callsBySample.set(sampleId, (budget.callsBySample.get(sampleId) ?? 0) + 1);
    // 只有越过所有守卫、真正交给底层 fetch 的事件才算已发出；失败仍占一次调用。
    record('request');
    if (sampleId) onSend?.(sampleId, body);
    try {
      const response = await fetchImpl(input, init);
      if (!response.ok) record(httpStatusTransportReason(response.status));
      return response;
    } catch (error) {
      // 超时与主动中止在传输层都表现为 AbortError，用 signal 状态区分失败阶段。
      const aborted = error instanceof DOMException && error.name === 'AbortError';
      if (!aborted) record('upstream_error');
      else record(init?.signal?.aborted ? 'generation_timeout' : 'aborted');
      throw error;
    }
  };
}

export function newBudget(maxCalls: number): RealModeBudget {
  return {
    calls: 0,
    maxCalls,
    exhausted: false,
    events: [],
    callsBySample: new Map(),
    failuresBySample: new Map()
  };
}
