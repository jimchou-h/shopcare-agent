import { describe, expect, it, vi } from 'vitest';
import {
  authorizeExternalPlan,
  createAuthorizedFetch,
  ExternalCallAuthorizationError,
  ExternalCallBudget,
  ExternalCallBudgetError,
  externalPlanDigest,
  parseConfirmArgs,
  type ExternalCallPlan
} from '../scripts/eval/external-call-guard';

/**
 * 票 B（2.1–2.3）统一外呼授权与额度账本单元测试。
 * 全部使用合成计划与本地计数，不创建供应商客户端、不读取 .env、不发出任何请求。
 */
function plan(overrides: Partial<ExternalCallPlan> = {}): ExternalCallPlan {
  return {
    entry: 'suite:security',
    suite: 'security',
    steps: ['classify', 'generate'],
    candidates: ['A', 'B0', 'B'],
    providers: ['deepseek'],
    models: ['deepseek-chat'],
    datasetDigest: '0123456789abcdef',
    maxCalls: 120,
    minRequiredCalls: 60,
    ...overrides
  };
}

function confirmOf(target: ExternalCallPlan): string[] {
  return ['--confirm-budget', `--confirm-digest=${externalPlanDigest(target)}`];
}

describe('B 2.1 外呼授权在客户端与索引前绑定计划', () => {
  it('同计划、显式预算确认与摘要匹配时冻结授权', () => {
    const target = plan();
    const args = parseConfirmArgs(confirmOf(target));
    expect(args).toEqual({ confirmBudget: true, confirmDigest: externalPlanDigest(target) });
    const grant = authorizeExternalPlan(target, args);
    expect(grant.maxCalls).toBe(120);
    expect(grant.digest).toBe(externalPlanDigest(target));
    expect(grant.digest).toMatch(/^[0-9a-f]{24}$/);
  });

  it('缺预算确认、缺摘要或摘要不匹配均拒绝且不输出凭证', () => {
    const target = plan();
    const digest = externalPlanDigest(target);
    expect(() => authorizeExternalPlan(target, { confirmBudget: false, confirmDigest: digest }))
      .toThrowError(expect.objectContaining({ code: 'confirm_budget_required' }));
    expect(() => authorizeExternalPlan(target, { confirmBudget: true }))
      .toThrowError(expect.objectContaining({ code: 'confirm_digest_required' }));
    const wrong = 'f'.repeat(24);
    let message = '';
    try {
      authorizeExternalPlan(target, { confirmBudget: true, confirmDigest: wrong });
    } catch (error) {
      expect(error).toBeInstanceOf(ExternalCallAuthorizationError);
      message = (error as Error).message;
      expect((error as ExternalCallAuthorizationError).code).toBe('confirm_digest_mismatch');
    }
    expect(message).toContain(digest);
    expect(message).not.toContain(wrong);
  });

  it('预算、数据摘要、模型、候选、步骤、供应商或入口变化都会使旧确认失效', () => {
    const target = plan();
    const original = externalPlanDigest(target);
    const variants: ExternalCallPlan[] = [
      plan({ maxCalls: 121 }),
      plan({ datasetDigest: 'fedcba9876543210' }),
      plan({ models: ['deepseek-reasoner'] }),
      plan({ candidates: ['A', 'B'] }),
      plan({ candidates: ['B', 'A'] }),
      plan({ steps: ['generate', 'classify'] }),
      plan({ providers: ['siliconflow'] }),
      plan({ entry: 'suite:conversation' }),
      plan({ suite: 'conversation' })
    ];
    for (const variant of variants) {
      expect(externalPlanDigest(variant)).not.toBe(original);
      expect(() => authorizeExternalPlan(variant, { confirmBudget: true, confirmDigest: original }))
        .toThrowError(expect.objectContaining({ code: 'confirm_digest_mismatch' }));
    }
  });

  it('计划最低需求超过额度时在执行索引准备前拒绝', () => {
    const target = plan({ maxCalls: 99, minRequiredCalls: 100 });
    expect(() => authorizeExternalPlan(target, parseConfirmArgs(confirmOf(target))))
      .toThrowError(expect.objectContaining({ code: 'budget_insufficient' }));
  });

  it('非法摘要、重复确认、非法模型或可疑凭证样值仅给稳定原因不回显原值', () => {
    expect(() => parseConfirmArgs(['--confirm-digest=nothex']))
      .toThrowError(expect.objectContaining({ code: 'confirm_digest_mismatch' }));
    expect(() => parseConfirmArgs(['--confirm-digest=' + 'a'.repeat(24), '--confirm-digest=' + 'b'.repeat(24)]))
      .toThrowError(expect.objectContaining({ code: 'plan_invalid' }));
    const suspicious = 'sk-secret-marker';
    let message = '';
    try {
      authorizeExternalPlan(plan({ models: [suspicious] }), { confirmBudget: true, confirmDigest: 'a'.repeat(24) });
    } catch (error) {
      message = (error as Error).message;
      expect((error as ExternalCallAuthorizationError).code).toBe('plan_invalid');
    }
    expect(message).not.toContain(suspicious);
    expect(() => authorizeExternalPlan(plan({ datasetDigest: 'short' }), { confirmBudget: true, confirmDigest: 'a'.repeat(24) }))
      .toThrowError(expect.objectContaining({ code: 'plan_invalid' }));
  });
});

describe('B 2.2 额度在请求出口占用且共享对账', () => {
  it('两个候选竞争最后一次额度时最多放行一次，失败不回补额度', () => {
    const budget = new ExternalCallBudget(1);
    const results: Error[] = [];
    const attempt = (candidate: string) => {
      try {
        budget.reserve();
        throw new Error(`发出后失败：${candidate}`);
      } catch (error) {
        results.push(error instanceof Error ? error : new Error(String(error)));
      }
    };
    // 两个执行单元都在同步出口先占用额度，再各自进入异步失败路径。
    attempt('A');
    attempt('B');
    expect(results.map((error) => error.message).sort()).toEqual([
      '外部调用预算已耗尽，未再发出请求',
      '发出后失败：A'
    ].sort());
    expect(budget.snapshot()).toMatchObject({
      maxCalls: 1,
      calls: 1,
      remaining: 0,
      exhausted: true,
      rejected: 1
    });
    expect(budget.snapshot().events.map((event) => event.kind)).toEqual(['reserved', 'rejected_exhausted']);
  });

  it('失败、超时或响应异常仍计入已发送次数，不按成功响应统计', () => {
    const budget = new ExternalCallBudget(3);
    for (const outcome of ['ok', 'http_5xx', 'timeout'] as const) {
      budget.reserve();
      expect(outcome).toBeTruthy();
    }
    expect(budget.snapshot()).toMatchObject({ calls: 3, remaining: 0, exhausted: true });
    expect(() => budget.reserve()).toThrowError(ExternalCallBudgetError);
    expect(budget.snapshot().calls).toBe(3);
  });

  it('父进程为子进程串行分配额度，剩余不足时停止分配且不放宽上限', () => {
    const parent = new ExternalCallBudget(100);
    const reserved = parent.allocateChildCalls(99);
    expect(reserved).toBe(99);
    expect(parent.snapshot()).toMatchObject({ calls: 99, remaining: 1 });
    expect(() => parent.allocateChildCalls(2)).toThrowError(expect.objectContaining({ code: 'budget_exhausted' }));
    expect(parent.snapshot().halted).toBe(true);
  });

  it('出口 fetch 先核对官方端点、POST 与模型，占用额度后才发往底层替身', async () => {
    const upstream = vi.fn(async () => new Response('{}', { status: 200 }));
    const budget = new ExternalCallBudget(1);
    const guarded = createAuthorizedFetch({
      budget,
      provider: 'deepseek',
      model: 'deepseek-chat',
      endpoints: ['https://api.deepseek.com/chat/completions'],
      fetchImpl: upstream as unknown as typeof fetch
    });
    const request = (model: string) => ({
      method: 'POST',
      body: JSON.stringify({ model })
    });
    await expect(guarded('https://evil.example/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ model: 'deepseek-chat' })
    })).rejects.toThrow('blocked_destination');
    await expect(guarded('https://api.deepseek.com/chat/completions', request('deepseek-reasoner')))
      .rejects.toThrow('model_mismatch');
    expect(budget.snapshot()).toMatchObject({ calls: 0, rejected: 0 });
    expect(upstream).not.toHaveBeenCalled();

    await guarded('https://api.deepseek.com/chat/completions', request('deepseek-chat'));
    expect(budget.snapshot()).toMatchObject({ calls: 1, remaining: 0 });
    await expect(guarded('https://api.deepseek.com/chat/completions', request('deepseek-chat')))
      .rejects.toThrow('外部调用预算已耗尽');
    expect(upstream).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(budget.snapshot())).not.toContain('deepseek-reasoner');
  });

  it('子进程正常并报告实际调用数后退回剩余；异常、缺报告或超报均停止新增请求且不重置额度', () => {
    const ok = new ExternalCallBudget(100);
    const reserved = ok.allocateChildCalls(60);
    ok.settleChildCalls(reserved, { ok: true, reportedCalls: 40 });
    expect(ok.snapshot()).toMatchObject({ calls: 40, remaining: 60, halted: false });

    for (const outcome of [
      { ok: false, reportedCalls: 10 },
      { ok: true },
      { ok: true, reportedCalls: 61 }
    ]) {
      const parent = new ExternalCallBudget(100);
      const child = parent.allocateChildCalls(60);
      parent.settleChildCalls(child, outcome);
      expect(parent.snapshot()).toMatchObject({ calls: 60, remaining: 40, halted: true });
      expect(() => parent.reserve()).toThrowError(expect.objectContaining({ code: 'budget_halted' }));
      expect(parent.snapshot().calls).toBe(60);
    }
  });
});
