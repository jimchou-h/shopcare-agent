import { mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { DEEPSEEK_ENDPOINT } from '../src/server/deepseek/client';
import {
  createGuardedFetch,
  newBudget,
  RealModeBudgetError,
  resolveRealMode,
  runWithSampleScope
} from '../scripts/eval/promptfoo/real-mode';
import { buildPromptfooRealPlan, runPromptfooEval, type PromptfooReport } from '../scripts/eval/promptfoo/run';
import { loadSuite } from '../scripts/eval/promptfoo/public-data';
import { externalPlanDigest } from '../scripts/eval/external-call-guard';
import { removeTempDir } from './support/temp';

process.env.PROMPTFOO_DISABLE_TELEMETRY = '1';
process.env.PROMPTFOO_DISABLE_UPDATE = '1';

const SECRET_MARKER = 'sk-synthetic-marker-do-not-leak';

function tempDir(): string {
  const directory = join(tmpdir(), `shopcare-pf-real-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(directory, { recursive: true });
  return directory;
}

function request(model = 'deepseek-chat') {
  return {
    suite: 'intent' as const,
    step: 'classify' as const,
    model,
    maxCalls: 2,
    confirmBudget: true,
    apiKey: SECRET_MARKER,
    estimatedCalls: 2
  };
}

function classifierResponse(): Response {
  return new Response(
    JSON.stringify({ choices: [{ message: { content: '{"intent":"policy"}' } }] }),
    { status: 200, headers: { 'content-type': 'application/json' } }
  );
}

describe('3.1 真实模式预检', () => {
  it('缺套件、模型、预算确认、凭证或预算不足时在外呼前退出', () => {
    const base = { model: 'deepseek-chat', maxCalls: 3, confirmBudget: true };
    expect(() => resolveRealMode({ ...base, suite: undefined }, 3, {})).toThrow(/单个套件/);
    expect(() => resolveRealMode({ ...base, suite: 'intent', model: undefined }, 3, {})).toThrow(/显式指定 --model/);
    expect(() => resolveRealMode({ ...base, suite: 'intent', maxCalls: 2 }, 3, { DEEPSEEK_API_KEY: SECRET_MARKER }))
      .toThrow(/预算不足/);
    expect(() => resolveRealMode({ ...base, suite: 'intent', confirmBudget: false }, 3, { DEEPSEEK_API_KEY: SECRET_MARKER }))
      .toThrow(/确认预算/);
    expect(() => resolveRealMode({ ...base, suite: 'intent' }, 3, {})).toThrow(/DEEPSEEK_API_KEY/);
    expect(() => resolveRealMode({ ...base, suite: 'intent', step: 'generate' }, 3, { DEEPSEEK_API_KEY: SECRET_MARKER }))
      .toThrow(/只允许步骤 classify/);
  });

  it('预检通过后得到单套件单步骤的显式配置', () => {
    const resolved = resolveRealMode(
      { suite: 'policy', model: 'deepseek-chat', maxCalls: 12, confirmBudget: true },
      12,
      { DEEPSEEK_API_KEY: SECRET_MARKER }
    );
    expect(resolved).toMatchObject({
      suite: 'policy',
      step: 'generate',
      model: 'deepseek-chat',
      maxCalls: 12,
      estimatedCalls: 12
    });
  });
});

describe('3.1 预算守卫', () => {
  it('只访问官方端点、只用声明模型、到额立即停且事件不含凭证', async () => {
    const budget = newBudget(2);
    const spy = vi.fn(async () => classifierResponse());
    const guarded = createGuardedFetch(request(), budget, spy as unknown as typeof fetch);
    const init = {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${SECRET_MARKER}` },
      body: JSON.stringify({ model: 'deepseek-chat' })
    };

    await guarded(DEEPSEEK_ENDPOINT, init);
    await guarded(DEEPSEEK_ENDPOINT, init);
    expect(budget.calls).toBe(2);
    await expect(guarded(DEEPSEEK_ENDPOINT, init)).rejects.toBeInstanceOf(RealModeBudgetError);
    expect(budget.exhausted).toBe(true);
    expect(budget.events.filter((event) => event.kind === 'request')).toHaveLength(2);
    expect(JSON.stringify(budget.events)).not.toContain(SECRET_MARKER);

    // 到额后守卫立即停止；用独立预算继续核对错配目的地与模型，避免被耗尽分支掩盖。
    const otherBudget = newBudget(2);
    const otherGuarded = createGuardedFetch(request(), otherBudget, spy as unknown as typeof fetch);
    await expect(otherGuarded('https://example.com/chat', init)).rejects.toThrow(/blocked_destination/);
    await expect(otherGuarded(DEEPSEEK_ENDPOINT, {
      ...init,
      body: JSON.stringify({ model: 'other-model' })
    })).rejects.toThrow(/model_mismatch/);
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('显式真机模式逐题外发，本地结果与导出不含合成凭证', async () => {
    const dir = tempDir();
    const spy = vi.fn(async () => classifierResponse());
    const intentSuite = await loadSuite('intent');
    const digest = externalPlanDigest(buildPromptfooRealPlan(intentSuite, {
      suite: 'intent',
      model: 'deepseek-chat',
      maxCalls: 15,
      confirmBudget: true
    }));
    try {
      const report = await runPromptfooEval(
        [
          '--suite=intent',
          '--mode=real',
          '--model=deepseek-chat',
          '--max-calls=15',
          '--confirm-budget',
          `--confirm-digest=${digest}`,
          '--run-id=real',
          `--out=${dir}`
        ],
        { env: { DEEPSEEK_API_KEY: SECRET_MARKER }, fetchImpl: spy as unknown as typeof fetch }
      ) as PromptfooReport;

      expect(report.mode).toBe('real');
      expect(report.real).toMatchObject({ model: 'deepseek-chat', step: 'classify', planned: 15, calls: 15 });
      expect(spy).toHaveBeenCalledTimes(15);
      const [url, init] = spy.mock.calls[0] as unknown as [string, RequestInit];
      expect(url).toBe(DEEPSEEK_ENDPOINT);
      expect((init.headers as Record<string, string>).authorization).toBe(`Bearer ${SECRET_MARKER}`);

      const files = ['real/intent/report.json', 'real/intent/promptfoo-results.json'];
      for (const file of files) {
        const text = readFileSync(join(dir, file), 'utf8');
        expect(text).not.toContain(SECRET_MARKER);
      }
      expect(JSON.stringify(report.real?.events ?? [])).not.toContain(SECRET_MARKER);
    } finally {
      removeTempDir(dir);
    }
  }, 180_000);

  it('4.1 缺套件或 all 时预算 15 也零调用退出', async () => {
    const dir = tempDir();
    const spy = vi.fn(async () => classifierResponse());
    const common = ['--mode=real', '--model=deepseek-chat', '--max-calls=15', '--confirm-budget', `--out=${dir}`];
    try {
      await expect(runPromptfooEval(common, {
        env: { DEEPSEEK_API_KEY: SECRET_MARKER }, fetchImpl: spy as unknown as typeof fetch
      })).rejects.toThrow(/单个 --suite/);
      await expect(runPromptfooEval(['--suite=all', ...common], {
        env: { DEEPSEEK_API_KEY: SECRET_MARKER }, fetchImpl: spy as unknown as typeof fetch
      })).rejects.toThrow(/all/);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      removeTempDir(dir);
    }
  }, 60_000);

  it('4.1 并发时按样本归属调用，耗尽与中止保留具体原因', async () => {
    const budget = newBudget(3);
    const spy = vi.fn(async () => classifierResponse());
    const guarded = createGuardedFetch(request(), budget, spy as unknown as typeof fetch);
    const init = {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${SECRET_MARKER}` },
      body: JSON.stringify({ model: 'deepseek-chat' })
    };
    await Promise.all([
      runWithSampleScope('a', () => guarded(DEEPSEEK_ENDPOINT, init)),
      runWithSampleScope('b', () => guarded(DEEPSEEK_ENDPOINT, init)),
      runWithSampleScope('a', () => guarded(DEEPSEEK_ENDPOINT, init))
    ]);
    expect(budget.calls).toBe(3);
    expect(budget.callsBySample.get('a')).toBe(2);
    expect(budget.callsBySample.get('b')).toBe(1);
    await expect(runWithSampleScope('b', () => guarded(DEEPSEEK_ENDPOINT, init)))
      .rejects.toThrow(/budget_exhausted/);
    expect(budget.failuresBySample.get('b')).toBe('budget_exhausted');
    expect(budget.callsBySample.get('b')).toBe(1);
    expect(budget.events.filter((event) => event.sampleId === 'a')).toHaveLength(2);
  });

  it('有模拟凭证时默认模式仍是离线，不外发', async () => {
    const dir = tempDir();
    const spy = vi.fn(async () => classifierResponse());
    const previous = process.env.DEEPSEEK_API_KEY;
    try {
      process.env.DEEPSEEK_API_KEY = SECRET_MARKER;
      const report = await runPromptfooEval(
        ['--suite=intent', `--out=${dir}`],
        { fetchImpl: spy as unknown as typeof fetch }
      ) as PromptfooReport;
      expect(report.mode).toBe('fixture');
      expect(report.real).toBeUndefined();
      expect(spy).not.toHaveBeenCalled();
    } finally {
      if (previous === undefined) delete process.env.DEEPSEEK_API_KEY;
      else process.env.DEEPSEEK_API_KEY = previous;
      removeTempDir(dir);
    }
  }, 120_000);
});
