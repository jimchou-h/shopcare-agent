import { describe, expect, it } from 'vitest';
import { readFrozenPolicySamples } from '../scripts/eval/promptfoo/dataset';
import { intentScoreFromProvider } from '../scripts/eval/promptfoo/intent-provider';
import {
  createPolicyProvider,
  type PolicyFailureKind
} from '../scripts/eval/promptfoo/policy-provider';
import { readPolicyFixtures } from '../scripts/eval/promptfoo/policy-fixtures';
import {
  createGuardedFetch,
  newBudget,
  runWithSampleScope,
  type RealModeRequest
} from '../scripts/eval/promptfoo/real-mode';

process.env.PROMPTFOO_DISABLE_TELEMETRY = '1';
process.env.PROMPTFOO_DISABLE_UPDATE = '1';

const API_KEY = 'sk-synthetic-failure-stage';

function realRequest(maxCalls = 3): RealModeRequest {
  return {
    suite: 'policy',
    step: 'generate',
    model: 'deepseek-chat',
    maxCalls,
    confirmBudget: true,
    apiKey: API_KEY,
    estimatedCalls: maxCalls
  };
}

/**
 * 5.1：传输边界按样本区分失败阶段，未真正发出时不填占位入模名单。
 * 所有 fetch 都是本地替身，不访问网络；时间为客户端短超时。
 */
describe('5.1 失败阶段与入模观测', () => {
  async function observe(fetchImpl: typeof fetch, budget = newBudget(3)) {
    const samples = await readFrozenPolicySamples();
    const sample = samples.find((item) => item.sampleId === 'policy-window-01')!;
    const guarded = createGuardedFetch(realRequest(), budget, fetchImpl);
    const provider = createPolicyProvider({
      samples,
      fixtures: await readPolicyFixtures(),
      fetchImpl: guarded,
      mode: 'real',
      model: 'deepseek-chat',
      apiKey: API_KEY,
      timeoutMs: 40,
      upstreamCallCount: (id) => budget.callsBySample.get(id ?? '') ?? 0,
      upstreamFailure: (id) => budget.failuresBySample.get(id ?? '') as PolicyFailureKind | undefined
    });
    const context = { vars: { sampleId: sample.sampleId, question: sample.question } };
    const raw = await runWithSampleScope(sample.sampleId, () =>
      provider.callApi('', context as never));
    return { observation: JSON.parse(String(raw.output)) as Record<string, unknown>, budget };
  }

  it('超时、主动中止、HTTP 5xx、预算耗尽分别记录稳定原因', async () => {
    const timeout = await observe(
      async (_input, init) =>
        new Promise((_, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('expired', 'AbortError')), { once: true });
        })
    );
    expect(timeout.observation.failure).toBe('generation_timeout');
    expect(timeout.observation.generationCalls).toBe(1);

    const aborted = await observe(async () => {
      throw new DOMException('cancel', 'AbortError');
    });
    expect(aborted.observation.failure).toBe('aborted');

    const http5xx = await observe(async () => new Response('', { status: 503 }));
    expect(http5xx.observation.failure).toBe('http_5xx');

    // 预算已在前面三次调用中耗尽；本次在发出前退出，不得显示已入模。
    const spent = newBudget(3);
    for (let index = 0; index < 3; index += 1) {
      await observe(async () => new Response('', { status: 200 }), spent);
    }
    const exhausted = await observe(async () => {
      throw new Error('unexpected call');
    }, spent);
    expect(exhausted.observation.failure).toBe('budget_exhausted');
    expect(exhausted.observation.generationCalls).toBe(0);
    expect(exhausted.observation.modelInputObserved).toBe(false);
    expect(exhausted.observation.modelInputCandidates).toEqual([]);
    expect((exhausted.observation.candidates as string[]).length).toBeGreaterThan(0);
  });

  it('10.3 传输入口按实际 HTTP 状态区分鉴权、限流与服务异常', async () => {
    const auth = await observe(async () => new Response('', { status: 401 }));
    expect(auth.observation.failure).toBe('http_auth');
    expect(auth.budget.events.map((event) => event.kind)).toContain('http_auth');

    const limited = await observe(async () => new Response('', { status: 429 }));
    expect(limited.observation.failure).toBe('http_rate_limited');
    expect(limited.budget.events.map((event) => event.kind)).toContain('http_rate_limited');

    const server = await observe(async () => new Response('', { status: 503 }));
    expect(server.observation.failure).toBe('http_5xx');
    expect(server.budget.events.map((event) => event.kind)).toContain('http_5xx');

    expect(new Set([auth.observation.failure, limited.observation.failure, server.observation.failure]).size).toBe(3);
  });

  it('10.6 发送前被拒（invalid_request）时不得显示已入模名单', async () => {
    const samples = await readFrozenPolicySamples();
    const sample = samples.find((item) => item.sampleId === 'policy-window-01')!;
    const fetched = newBudget(2);
    // 守卫用不同 apiKey 构造，请求在交给底层 fetch 前被 invalid_request 拒绝。
    const guarded = createGuardedFetch(
      { ...realRequest(), apiKey: 'different-synthetic-key' },
      fetched,
      async () => new Response('', { status: 200 })
    );
    const provider = createPolicyProvider({
      samples,
      fixtures: await readPolicyFixtures(),
      fetchImpl: guarded,
      mode: 'real',
      model: 'deepseek-chat',
      apiKey: API_KEY,
      timeoutMs: 200,
      upstreamCallCount: (id) => fetched.callsBySample.get(id ?? '') ?? 0,
      upstreamFailure: (id) => fetched.failuresBySample.get(id ?? '') as PolicyFailureKind | undefined
    });
    const context = { vars: { sampleId: sample.sampleId, question: sample.question } };
    const raw = await runWithSampleScope(sample.sampleId, () =>
      provider.callApi('', context as never));
    const observation = JSON.parse(String(raw.output)) as Record<string, unknown>;
    expect(observation.generationCalls).toBe(0);
    expect(observation.modelInputCandidates).toEqual([]);
    expect(observation.modelInputObserved).toBe(false);
    // 检索候选是发送前的准备名单，仍独立保留，不与入模混淆。
    expect((observation.candidates as string[]).length).toBeGreaterThan(0);
  });

  it('意图侧零调用的预算失败保留具体原因，不改写为未调用', () => {
    const score = intentScoreFromProvider('ERROR:budget_exhausted', 'policy', {
      calls: 0,
      failureKind: 'budget_exhausted'
    });
    expect(score.failureKind).toBe('budget_exhausted');
    expect(score.verdict).toBe('execution_error');
    // 无明确失败原因的零调用仍记未调用，不误判为成功标签。
    expect(intentScoreFromProvider('policy', 'policy', { calls: 0 }).failureKind).toBe('not_called');
  });
});
