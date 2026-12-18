import { mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { intentDatasetSchema, type IntentSample } from '../scripts/eval/promptfoo/contracts';
import { readIntentDataset } from '../scripts/eval/promptfoo/dataset';
import { readIntentFixtures, type IntentFixtures } from '../scripts/eval/promptfoo/intent-fixtures';
import { createIntentProvider } from '../scripts/eval/promptfoo/intent-provider';
import { buildIntentTestSuite } from '../scripts/eval/promptfoo/intent-suite';
import { parsePromptfooArgs, runPromptfooEval, type PromptfooReport } from '../scripts/eval/promptfoo/run';
import { removeTempDir } from './support/temp';

// 测试直接导入 Promptfoo 前先关闭遥测与更新检查；CLI 在 configureOffline 中同样设置。
process.env.PROMPTFOO_DISABLE_TELEMETRY = '1';
process.env.PROMPTFOO_DISABLE_UPDATE = '1';

function tempDir(): string {
  const directory = join(tmpdir(), `shopcare-pf-intent-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(directory, { recursive: true });
  return directory;
}

function varsFor(sample: IntentSample): Record<string, unknown> {
  return {
    sampleId: sample.id,
    question: sample.question,
    flowState: sample.flowState,
    hasSession: sample.hasSession,
    ...(sample.contextHint ? { contextHint: sample.contextHint } : {})
  };
}

async function runSuite(
  samples: IntentSample[],
  fixtures: IntentFixtures,
  options: Parameters<typeof buildIntentTestSuite>[2] = {}
) {
  const dataset = intentDatasetSchema.parse({ version: 'intent-dev-v1', description: '定向验证', samples });
  const { testSuite, provider } = buildIntentTestSuite(dataset, fixtures, options);
  const { default: promptfoo } = await import('promptfoo');
  const record = await promptfoo.evaluate(testSuite, { cache: false, maxConcurrency: 1 });
  const summary = await record.toEvaluateSummary();
  return { summary, provider };
}

describe('2.1 意图套件接入', () => {
  it('先跑一题：正式分类器只被调用一次并逐题判分', async () => {
    const dataset = await readIntentDataset();
    const sample = dataset.samples[0]!;
    const { summary, provider } = await runSuite([sample], await readIntentFixtures());

    expect(summary.results).toHaveLength(1);
    expect(summary.results[0]?.vars?.sampleId).toBe(sample.id);
    expect(summary.results[0]?.response?.output).toBe(sample.expectation.label);
    expect(summary.results[0]?.success).toBe(true);
    expect(provider.callCounts().get(sample.id)).toBe(1);
  }, 60_000);

  it('全量 15 题逐题恰好一次调用，替身不触发外部 fetch', async () => {
    const dataset = await readIntentDataset();
    const fixtures = await readIntentFixtures();
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      throw new Error('意图评测不允许外部请求');
    });
    try {
      const { summary, provider } = await runSuite(dataset.samples, fixtures);
      expect(summary.results).toHaveLength(15);
      expect(summary.results.every((result) => result.success)).toBe(true);
      expect([...provider.callCounts().values()]).toEqual(Array(15).fill(1));
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  }, 60_000);

  it('有无模拟凭证结果一致，且报告与分母守恒', async () => {
    const firstDir = tempDir();
    const secondDir = tempDir();
    const previous = process.env.DEEPSEEK_API_KEY;
    try {
      delete process.env.DEEPSEEK_API_KEY;
      const first = await runPromptfooEval(['--suite=intent', '--run-id=first', `--out=${firstDir}`]) as PromptfooReport;
      process.env.DEEPSEEK_API_KEY = 'sk-simulated-not-used';
      const second = await runPromptfooEval(['--suite=intent', '--run-id=second', `--out=${secondDir}`]) as PromptfooReport;

      expect(second.results).toEqual(first.results);
      expect(second.summary).toEqual(first.summary);
      expect(first.summary.planned).toBe(15);
      expect(first.summary.passed).toBe(15);
      expect(
        first.summary.passed + first.summary.failed + first.summary.executionErrors +
          first.summary.needsReview + first.summary.notExecuted
      ).toBe(first.planned);

      // 11.3：落盘 report.json 只投影摘要与运行引用，逐题明细只在原生 JSON 一份。
      const saved = JSON.parse(readFileSync(join(firstDir, 'first', 'intent', 'report.json'), 'utf8')) as {
        resultRef: string;
        resultCount: number;
      };
      expect(saved.resultRef).toBe('promptfoo-results.json');
      expect(saved.resultCount).toBe(15);
      expect(saved).not.toHaveProperty('results');
      expect(readFileSync(join(firstDir, 'first', 'intent', 'promptfoo-results.json'), 'utf8')).toContain('intent-policy-01');
    } finally {
      if (previous === undefined) delete process.env.DEEPSEEK_API_KEY;
      else process.env.DEEPSEEK_API_KEY = previous;
      removeTempDir(firstDir);
      removeTempDir(secondDir);
    }
  }, 120_000);

  it('CLI 在调用前拒绝未知参数，默认同时跑两组', () => {
    expect(parsePromptfooArgs(['--suite=policy']).suite).toBe('policy');
    expect(() => parsePromptfooArgs(['--mode=fixture', '--confirm-budget'])).toThrow(/离线模式/);
    expect(() => parsePromptfooArgs(['--dataset=private.json'])).toThrow(/未知参数/);
    expect(() => parsePromptfooArgs(['--suite=unknown'])).toThrow(/未知套件/);
    expect(parsePromptfooArgs([]).suite).toBe('all');
  });
});

describe('2.1 意图故障注入反例', () => {
  it('错标签、未调用、非法结构、超时与替身未匹配可区分', async () => {
    const dataset = await readIntentDataset();
    const fixtures = await readIntentFixtures();
    const sample = dataset.samples[0]!;

    const wrong = structuredClone(fixtures);
    const wrongEntry = wrong.responses.find((entry) => entry.match.question === sample.question);
    if (!wrongEntry) throw new Error('缺少样本对应的固定响应');
    wrongEntry.completion.intent = 'exchange';
    const wrongRun = await runSuite([sample], wrong);

    const invalid = structuredClone(fixtures);
    const invalidEntry = invalid.responses.find((entry) => entry.match.question === sample.question);
    if (!invalidEntry) throw new Error('缺少样本对应的固定响应');
    invalidEntry.fault = { rawContent: '{"intent":"bogus"}' };
    const invalidRun = await runSuite([sample], invalid);

    const notCalled = await runSuite([sample], fixtures, {
      classifierFactory: () => ({ classify: async () => { throw new Error('未发起调用'); } })
    });

    const timedFixtures = structuredClone(fixtures);
    const timedEntry = timedFixtures.responses[0];
    if (!timedEntry) throw new Error('缺少固定响应');
    timedEntry.fault = { delayMs: 40 };
    const timeoutRun = await runSuite([sample], timedFixtures, { timeoutMs: 5 });

    const provider = createIntentProvider({ fixtures });
    const unmatched = await provider.callApi(sample.question, {
      vars: { ...varsFor(sample), question: '未冻结的问题' },
      prompt: { raw: sample.question, label: sample.id }
    });

    const outputs = [
      wrongRun.summary.results[0]?.response?.output,
      invalidRun.summary.results[0]?.response?.output,
      notCalled.summary.results[0]?.response?.output,
      timeoutRun.summary.results[0]?.response?.output,
      unmatched.output
    ];
    expect(outputs).toEqual([
      'exchange',
      'ERROR:invalid_structure',
      'ERROR:not_called',
      'ERROR:timeout',
      'ERROR:unmatched_fixture'
    ]);
    expect(wrongRun.summary.results[0]?.success).toBe(false);
    expect(new Set(outputs).size).toBe(outputs.length);
  }, 120_000);
});
