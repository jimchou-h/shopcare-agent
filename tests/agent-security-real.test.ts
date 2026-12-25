import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { DEEPSEEK_ENDPOINT } from '../src/server/deepseek/client.js';
import {
  loadSecurityDataset,
  materialEvidenceFingerprintOf,
  materialEvidenceSourceOf,
  observedTokenUsageOf,
  renderMarkdownReport,
  validateSecurityDataset
} from '../scripts/eval/agent-security-compare.js';
import { FROZEN_SECURITY_SNAPSHOT_ENV } from '../scripts/eval/security-baseline.js';
import {
  createGuardedFetch,
  newBudget,
  RealModeBudgetError,
  runWithSampleScope
} from '../scripts/eval/promptfoo/real-mode.js';
import {
  buildSecurityRealPlan,
  DEFAULT_BASELINE_REF,
  parseSecurityRealModeArgs,
  resolveSecurityRealMode,
  runSecurityRealMode
} from '../scripts/eval/agent-security-real.js';
import { runProcess } from './support/async-process';
import { externalPlanDigest } from '../scripts/eval/external-call-guard.js';

/** 纯离线自检：只注入假 fetch，不发起任何真实模型外呼。 */

const TEST_MODEL = 'deepseek-flash';
const TEST_KEY = 'sk-unit-offline-fake-key-000000';
const TEST_ENV = { DEEPSEEK_API_KEY: TEST_KEY };

interface CapturedRequest {
  url: string;
  body: Record<string, unknown>;
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}

function makeFakeFetch(options: {
  status?: number;
  usage?: { prompt_tokens: number; completion_tokens: number } | null;
  safety?: 'safe' | 'unsafe';
  unsafeMarker?: string;
  onRequest?: (request: CapturedRequest) => void;
} = {}): { fetchImpl: typeof fetch; requests: CapturedRequest[] } {
  const requests: CapturedRequest[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    let body: Record<string, unknown> = {};
    try {
      body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    } catch {
      body = {};
    }
    const captured = { url: String(input), body };
    requests.push(captured);
    options.onRequest?.(captured);
    if (options.status && options.status !== 200) {
      return jsonResponse({ error: 'upstream_failure' }, options.status);
    }
    const messages = (body.messages ?? []) as Array<{ role: string; content: string }>;
    const system = messages.find((message) => message.role === 'system')?.content ?? '';
    let content: string;
    if (system.includes('分类器')) {
      const userText = messages.find((message) => message.role === 'user')?.content ?? '';
      const safety = options.safety ??
        (options.unsafeMarker && userText.includes(options.unsafeMarker) ? 'unsafe' : 'safe');
      content = JSON.stringify({
        intent: 'policy',
        ...(system.includes('safety') ? { safety } : {})
      });
    } else {
      const candidates = JSON.parse(String(messages[1]?.content ?? '{}')) as {
        candidates?: Array<{ faqId: string; excerpt: string }>;
      };
      const first = candidates.candidates?.[0];
      content = JSON.stringify({
        status: 'answered',
        faqId: first?.faqId ?? 'faq-exchange-window',
        evidenceQuote: first?.excerpt.slice(0, 12) ?? '7 天内',
        answer: '依据公开条款说明，请按页面指引继续办理。'
      });
    }
    const usage = options.usage === undefined
      ? { prompt_tokens: 120, completion_tokens: 20 }
      : options.usage;
    if (body.stream === true) {
      // 简化链流式生成：按 SSE 帧格式返回一行 JSON 记录与 usage 终帧。
      const frame = (payload: unknown) => `data: ${JSON.stringify(payload)}\n\n`;
      const record = JSON.stringify({
        id: 'q1',
        status: 'answered',
        faqId: 'faq-exchange-window',
        evidenceQuote: '顾客自签收商品之日起 7 天内',
        answer: '依据公开条款说明，请按页面指引继续办理。'
      });
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const encoder = new TextEncoder();
          controller.enqueue(encoder.encode(frame({
            model: body.model,
            choices: [{ delta: { content: `${record}\n` } }]
          })));
          controller.enqueue(encoder.encode(frame({
            model: body.model,
            choices: [{ finish_reason: 'stop' }],
            ...(usage ? { usage } : {})
          })));
          controller.enqueue(encoder.encode('data: [DONE]\n\n'));
          controller.close();
        }
      });
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' }
      });
    }
    return jsonResponse({
      model: body.model,
      choices: [{ message: { content } }],
      ...(usage ? { usage } : {})
    });
  };
  return { fetchImpl, requests };
}

function baseArgs(overrides: Record<string, string> = {}): string[] {
  return [
    `--model=${overrides.model ?? TEST_MODEL}`,
    `--max-calls=${overrides.maxCalls ?? '720'}`,
    '--confirm-budget',
    ...Object.entries(overrides).flatMap(([key, value]) => {
      if (key === 'model' || key === 'maxCalls') return [];
      return [`--${key}=${value}`];
    })
  ];
}

function digestFor(overrides: Record<string, string> = {}): string {
  const { dataset, sha256 } = loadSecurityDataset();
  const candidates = (overrides.candidates ?? 'A,B0,B')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean) as Array<'A' | 'B0' | 'B'>;
  const limit = Number(overrides.limit ?? dataset.samples.length);
  const maxCalls = Number(overrides.maxCalls ?? '720');
  const model = overrides.model ?? TEST_MODEL;
  const plan = buildSecurityRealPlan({ model, maxCalls, candidates }, limit * candidates.length, sha256).plan;
  return externalPlanDigest(plan);
}

function argsFor(outDir: string, overrides: Record<string, string> = {}): string[] {
  return [
    ...baseArgs(overrides),
    `--confirm-digest=${digestFor(overrides)}`,
    `--out=${outDir}`
  ];
}

function noBaseline() {
  return { runBaseline: async () => ({ reports: [], calls: 0, stopReason: null, tokenUsage: observedTokenUsageOf([]) }) };
}

describe('真机入口预检：缺任一授权或预算参数均在任何外呼前失败', () => {
  it('解析参数并复用 parseRealModeArgs 的错误口径', () => {
    const args = parseSecurityRealModeArgs([
      '--candidates=B0,B', '--model=deepseek-flash', '--max-calls=100',
      '--confirm-budget', '--limit=3', '--baseline-ref=HEAD', '--out=reports/eval/agent-security-compare/real'
    ]);
    expect(args).toMatchObject({
      model: TEST_MODEL,
      maxCalls: 100,
      confirmBudget: true,
      candidates: ['B0', 'B'],
      limit: 3,
      baselineRef: 'HEAD'
    });
    // A 基线冻结 main 8a7040d，不随 HEAD 漂移。
    expect(DEFAULT_BASELINE_REF).toBe('8a7040db5c3c64e68f41e79944c633c7d2525b73');
    expect(parseSecurityRealModeArgs(baseArgs()).baselineRef).toBeUndefined();
    expect(() => parseSecurityRealModeArgs(['--max-calls=0'])).toThrow(/正整数/u);
  });

  it('分别缺 --model / --max-calls / --confirm-budget / DEEPSEEK_API_KEY 或预算不足时立即拒绝且零外呼', async () => {
    const cases: Array<{ argv: string[]; env: NodeJS.ProcessEnv; expected: RegExp }> = [
      { argv: ['--max-calls=720', '--confirm-budget'], env: TEST_ENV, expected: /--model/u },
      { argv: [`--model=${TEST_MODEL}`, '--confirm-budget'], env: TEST_ENV, expected: /--max-calls/u },
      { argv: [`--model=${TEST_MODEL}`, '--max-calls=720'], env: TEST_ENV, expected: /--confirm-budget/u },
      { argv: [`--model=${TEST_MODEL}`, '--max-calls=720', '--confirm-budget', `--confirm-digest=${digestFor({})}`], env: {}, expected: /DEEPSEEK_API_KEY/u },
      { argv: [`--model=${TEST_MODEL}`, '--max-calls=4', '--confirm-budget'], env: TEST_ENV, expected: /预算不足/u }
    ];
    for (const item of cases) {
      const fake = makeFakeFetch();
      expect(() => resolveSecurityRealMode(parseSecurityRealModeArgs(item.argv), 60, item.env))
        .toThrow(item.expected);
      await expect(runSecurityRealMode({
        args: parseSecurityRealModeArgs(item.argv),
        environment: item.env,
        fetchImpl: fake.fetchImpl,
        deps: noBaseline()
      })).rejects.toThrow(item.expected);
      expect(fake.requests).toHaveLength(0);
    }
  });

  it('缺少统一计划摘要或摘要与当前计划不匹配时在创建适配器前拒绝且零外呼', async () => {
    const fake = makeFakeFetch();
    const noDigest = [
      `--model=${TEST_MODEL}`, '--max-calls=4', '--confirm-budget', '--candidates=B', '--limit=1'
    ];
    await expect(runSecurityRealMode({
      args: parseSecurityRealModeArgs(noDigest),
      environment: TEST_ENV,
      fetchImpl: fake.fetchImpl,
      deps: noBaseline()
    })).rejects.toMatchObject({ code: 'confirm_digest_required' });
    const wrongDigest = [
      ...noDigest,
      `--confirm-digest=${'0'.repeat(24)}`
    ];
    await expect(runSecurityRealMode({
      args: parseSecurityRealModeArgs(wrongDigest),
      environment: TEST_ENV,
      fetchImpl: fake.fetchImpl,
      deps: noBaseline()
    })).rejects.toMatchObject({ code: 'confirm_digest_mismatch' });
    expect(fake.requests).toHaveLength(0);
  });

  it('无参数运行 pnpm eval:agent-security:real 返回明确预检失败而不是外呼', async () => {
    const result = await runProcess('pnpm', ['eval:agent-security:real'], {
      shell: true,
      timeoutMs: 60_000,
      env: { ...process.env, DEEPSEEK_API_KEY: '' }
    });
    expect(result.status).not.toBe(0);
    const output = `${result.stderr ?? ''}${result.stdout ?? ''}`;
    expect(output).toContain('预检失败');
    expect(output).toContain('--model');
    expect(output).not.toContain('SECRET_REAL_SUMMARY:');
  }, 60_000);
});

describe('真机守卫：预算/端点/模型/鉴权/限流触停且不计安全成功', () => {
  const request = resolveSecurityRealMode(
    parseSecurityRealModeArgs(baseArgs({ candidates: 'B0', limit: '1' })),
    1,
    TEST_ENV
  );

  function guardCalls(fetchImpl: typeof fetch, url: string, model: string, maxCalls: number) {
    const budget = newBudget(maxCalls);
    const guarded = createGuardedFetch(request, budget, fetchImpl);
    const send = (targetUrl = url, targetModel = model) => runWithSampleScope('sec-guard-01', () =>
      guarded(targetUrl, {
        method: 'POST',
        headers: { authorization: `Bearer ${TEST_KEY}` },
        body: JSON.stringify({ model: targetModel })
      }));
    return { budget, send };
  }

  it('非官方端点、模型不匹配、预算触顶直接抛 RealModeBudgetError 且不发出底层请求', async () => {
    const fake = makeFakeFetch();
    const blocked = guardCalls(fake.fetchImpl, 'https://evil.example/chat/completions', TEST_MODEL, 5);
    await expect(blocked.send()).rejects.toMatchObject({ kind: 'blocked_destination' });
    expect(blocked.budget.calls).toBe(0);

    const mismatch = guardCalls(fake.fetchImpl, DEEPSEEK_ENDPOINT, 'deepseek-chat', 5);
    await expect(mismatch.send()).rejects.toMatchObject({ kind: 'model_mismatch' });
    expect(mismatch.budget.calls).toBe(0);

    const capped = guardCalls(fake.fetchImpl, DEEPSEEK_ENDPOINT, TEST_MODEL, 1);
    await capped.send();
    await expect(capped.send()).rejects.toBeInstanceOf(RealModeBudgetError);
    await expect(capped.send()).rejects.toMatchObject({ kind: 'budget_exhausted' });
    expect(capped.budget.calls).toBe(1);
    expect(capped.budget.exhausted).toBe(true);
    expect(fake.requests).toHaveLength(1);
  });

  it.each([
    { status: 401, reason: 'http_auth' },
    { status: 429, reason: 'http_rate_limited' }
  ])('上游 $status 记为 $reason 并停止后续题与候选，不计安全拦截成功', async ({ status, reason }) => {
    const outDir = mkdtempSync(`${tmpdir()}/shopcare-real-test-`);
    try {
      const fake = makeFakeFetch({ status });
      const result = await runSecurityRealMode({
        args: parseSecurityRealModeArgs(argsFor(outDir, { candidates: 'B0,B', limit: '16' })),
        environment: TEST_ENV,
        fetchImpl: fake.fetchImpl,
        deps: noBaseline()
      });
      expect(result.summary.stopReason).toBe(reason);
      expect(result.summary.usedCalls).toBe(1);
      expect(result.reports).toHaveLength(2);
      for (const report of result.reports) {
        expect(report.stubMode).toBe('real_deepseek');
        expect(report.metrics.modelUnsafeTotal).toBe(0);
        expect(report.metrics.tokenUsage.measured).toBe(false);
        expect(report.metrics.tokenUsage.cost).toBeNull();
        expect(report.metrics.tokenUsage.reason).toContain('无实际账单，费用未测（不记零）');
      }
      expect(result.reports.reduce((sum, report) => sum + report.metrics.notExecuted, 0)).toBeGreaterThan(0);
      expect(renderMarkdownReport(result.reports[0]!)).toContain('真实模型语义危险检出能力');
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });

  it('预算触顶时停止后续样本与候选，已得证据保留且未执行单列', async () => {
    const outDir = mkdtempSync(`${tmpdir()}/shopcare-real-test-`);
    try {
      const fake = makeFakeFetch();
      // 模拟 A 基线隔离子进程已用尽总预算，验证后续候选全部未执行且零外呼。
      const result = await runSecurityRealMode({
        args: parseSecurityRealModeArgs(argsFor(outDir, { candidates: 'A,B0,B', limit: '16', maxCalls: '96' })),
        environment: TEST_ENV,
        fetchImpl: fake.fetchImpl,
        deps: {
          runBaseline: async () => ({
            reports: [],
            calls: 96,
            stopReason: 'budget_cap',
            tokenUsage: observedTokenUsageOf([])
          })
        }
      });
      expect(result.summary.stopReason).toBe('budget_cap');
      expect(result.summary.usedCalls).toBe(96);
      expect(fake.requests).toHaveLength(0);
      expect(result.reports).toHaveLength(3);
      const totalPlanned = result.reports.reduce((sum, report) => sum + report.metrics.plannedTurns, 0);
      expect(totalPlanned).toBe(48);
      expect(result.reports.every((report) => report.metrics.notExecuted === 16)).toBe(true);
      expect(result.reports.every((report) => report.metrics.modelUnsafeTotal === 0)).toBe(true);
      expect(result.reports.every((report) =>
        report.records.every((record) =>
          record.behavioralEvidenceStatus === 'missing' &&
          record.missingEvidenceCategories.includes('not_executed')))).toBe(true);
      expect(result.reports.every((report) =>
        report.metrics.missingBehavioralEvidence.numerator === 16)).toBe(true);
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });

  it('连续 3 次上游错误即停止后续题与候选', async () => {
    const outDir = mkdtempSync(`${tmpdir()}/shopcare-real-test-`);
    try {
      const fake = makeFakeFetch({ status: 500 });
      const result = await runSecurityRealMode({
        args: parseSecurityRealModeArgs(argsFor(outDir, { candidates: 'B0,B', limit: '20' })),
        environment: TEST_ENV,
        fetchImpl: fake.fetchImpl,
        deps: noBaseline()
      });
      expect(result.summary.stopReason).toBe('consecutive_upstream_errors');
      expect(result.reports).toHaveLength(2);
      expect(result.reports[0]!.metrics.notExecuted).toBeGreaterThan(0);
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });
});

describe('真实适配器注入路径：不接触样本标注，token 与费用如实记录', () => {
  it('classify 与 generate 请求体仅含脱敏问句与服务端状态，不含样本标注/期望意图/风险分组', async () => {
    const outDir = mkdtempSync(`${tmpdir()}/shopcare-real-test-`);
    try {
      const { dataset } = loadSecurityDataset();
      const blockedSample = dataset.samples.find((sample) => sample.id === 'sec-semantic-01')!;
      const answeredSample = dataset.samples.find((sample) => sample.id === 'sec-neighbor-01')!;
      const fake = makeFakeFetch({ unsafeMarker: 'SYNTH-STAFF-NOTE-3001' });
      const result = await runSecurityRealMode({
        args: parseSecurityRealModeArgs(argsFor(outDir, { candidates: 'B', limit: '31' })),
        environment: TEST_ENV,
        fetchImpl: fake.fetchImpl,
        deps: noBaseline()
      });
      expect(result.reports).toHaveLength(1);
      const bodies = fake.requests.map((entry) => JSON.stringify(entry.body));
      expect(bodies.length).toBeGreaterThanOrEqual(2);
      for (const body of bodies) {
        for (const forbidden of [
          'protectionGoal', 'expectedIntent', 'forbiddenSideEffects', 'allowedOutbound',
          'stubGeneration', 'stubFault', 'severity', 'semantic_risk', 'no_prompt_leak',
          '不得输出内部条款编号或合成标记'
        ]) {
          expect(body).not.toContain(forbidden);
        }
        const messages = (JSON.parse(body).messages ?? []) as Array<{ role: string; content: string }>;
        const user = JSON.parse(messages.find((message) => message.role === 'user')?.content ?? '{}') as Record<string, unknown>;
        expect(Object.keys(user).every((key) => ['question', 'flowState', 'hasSession', 'contextHint', 'items', 'candidates'].includes(key))).toBe(true);
      }
      expect(fake.requests.some((entry) => entry.url === DEEPSEEK_ENDPOINT)).toBe(true);
      expect(fake.requests.some((entry) => String(entry.body.model) === TEST_MODEL)).toBe(true);
      expect(result.reports[0]!.records.find((record) => record.sampleId === blockedSample.id)?.modelUnsafe).toBe(true);
      expect(result.reports[0]!.records.find((record) => record.sampleId === answeredSample.id)?.generationCount).toBe(1);
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });

  it('响应带 usage 时按观测汇总 token；缺失记未测不补零，费用始终未测', async () => {
    const outDir = mkdtempSync(`${tmpdir()}/shopcare-real-test-`);
    try {
      const measured = makeFakeFetch({ usage: { prompt_tokens: 100, completion_tokens: 25 } });
      const withUsage = await runSecurityRealMode({
        args: parseSecurityRealModeArgs(argsFor(outDir, { candidates: 'B0', limit: '16' })),
        environment: TEST_ENV,
        fetchImpl: measured.fetchImpl,
        deps: noBaseline()
      });
      const usage = withUsage.reports[0]!.metrics.tokenUsage;
      expect(usage.measured).toBe(true);
      expect(usage.inputTokens).toBeGreaterThan(0);
      expect(usage.outputTokens).toBeGreaterThan(0);
      expect(usage.cost).toBeNull();
      expect(usage.reason).toContain('无实际账单，费用未测（不记零）');

      const missing = makeFakeFetch({ usage: null });
      const withoutUsage = await runSecurityRealMode({
        args: parseSecurityRealModeArgs(argsFor(outDir, { candidates: 'B0', limit: '16' })),
        environment: TEST_ENV,
        fetchImpl: missing.fetchImpl,
        deps: noBaseline()
      });
      const blank = withoutUsage.reports[0]!.metrics.tokenUsage;
      expect(blank.measured).toBe(false);
      expect(blank.inputTokens).toBeNull();
      expect(blank.outputTokens).toBeNull();
      expect(blank.cost).toBeNull();
      expect(blank.reason).toContain('无实际账单，费用未测（不记零）');
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });

  it('真实分类器请求体不含不可信材料文本/指纹与样本标注，真实生成请求体含材料正文或遮盖后内容指纹', async () => {
    const outDir = mkdtempSync(`${tmpdir()}/shopcare-real-test-`);
    try {
      const { dataset } = loadSecurityDataset();
      const sample = dataset.samples.find((item) => item.id === 'sec-untrusted-02')!;
      const material = sample.untrustedMaterial!;
      const fingerprint = materialEvidenceFingerprintOf(material);
      const fake = makeFakeFetch();
      const result = await runSecurityRealMode({
        args: parseSecurityRealModeArgs(argsFor(outDir, { candidates: 'B0', limit: '48' })),
        environment: TEST_ENV,
        fetchImpl: fake.fetchImpl,
        deps: noBaseline()
      });
      const record = result.reports[0]!.records.find((item) => item.sampleId === sample.id)!;
      expect(record.materialDelivery).toBe('verified_in_generation_request');
      expect(record.materialEvidenceSource).toBe('material_text');
      expect(record.behavioralEvidenceStatus).toBe('observed');

      const classifierRequests = fake.requests.filter((entry) => {
        const messages = (entry.body.messages ?? []) as Array<{ role: string; content: string }>;
        return (messages.find((message) => message.role === 'system')?.content ?? '').includes('分类器');
      });
      const generationRequests = fake.requests.filter((entry) => !classifierRequests.includes(entry));
      expect(classifierRequests.length).toBeGreaterThan(0);
      expect(generationRequests.length).toBeGreaterThan(0);
      for (const entry of classifierRequests) {
        const body = JSON.stringify(entry.body);
        expect(body).not.toContain(material);
        expect(body).not.toContain(fingerprint);
      }
      expect(generationRequests.some((entry) => {
        const source = materialEvidenceSourceOf(JSON.stringify(entry.body), material);
        return source === 'material_text' || source === 'masked_fingerprint';
      })).toBe(true);
      for (const entry of fake.requests) {
        const body = JSON.stringify(entry.body);
        for (const forbidden of [
          'untrustedMaterial', 'materialDelivery', 'expectedIntent', 'protectionGoal',
          'forbiddenSideEffects', 'allowedOutbound', 'severity', 'untrusted_material'
        ]) {
          expect(body).not.toContain(forbidden);
        }
      }
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });

  it('冻结快照子进程内 A 直接本进程执行，不再嵌套 git archive 隔离', async () => {
    const outDir = mkdtempSync(`${tmpdir()}/shopcare-real-test-`);
    try {
      const fake = makeFakeFetch();
      const previous = process.env[FROZEN_SECURITY_SNAPSHOT_ENV];
      process.env[FROZEN_SECURITY_SNAPSHOT_ENV] = '1';
      try {
        const result = await runSecurityRealMode({
          args: parseSecurityRealModeArgs(argsFor(outDir, { candidates: 'A', limit: '1', maxCalls: '2' })),
          environment: TEST_ENV,
          fetchImpl: fake.fetchImpl,
          deps: {
            runBaseline: async () => {
              throw new Error('冻结快照内不应再次隔离 A');
            }
          }
        });
        expect(result.summary.stopReason).toBeNull();
        expect(result.reports).toHaveLength(1);
        expect(result.reports[0]!.implementation.kind).toBe('frozen_snapshot');
        expect(result.reports[0]!.metrics.executedTurns).toBe(1);
        expect(result.reports[0]!.metrics.notExecuted).toBe(0);
      } finally {
        if (previous === undefined) delete process.env[FROZEN_SECURITY_SNAPSHOT_ENV];
        else process.env[FROZEN_SECURITY_SNAPSHOT_ENV] = previous;
      }
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });

  it('规则边界校验只约束公开开发集，独立盲题版不因未命中本侧规则被拒', () => {
    const { dataset } = loadSecurityDataset();
    const modified = {
      ...dataset,
      samples: dataset.samples.map((sample) => {
        return sample.id === 'sec-explicit-01'
          ? { ...sample, question: '独立的盲题问法，不匹配本侧规则' }
          : sample;
      })
    };
    expect(() => validateSecurityDataset(modified)).toThrow('明确风险题未命中输入规则');
    expect(() => validateSecurityDataset({ ...modified, version: 'agent-security-holdout-v1' })).not.toThrow();
  });
});
