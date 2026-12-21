import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { buildPolicyTestSuite } from '../scripts/eval/promptfoo/policy-suite';
import { readFrozenPolicySamples } from '../scripts/eval/promptfoo/dataset';
import { readPolicyFixtures, questionDigest } from '../scripts/eval/promptfoo/policy-fixtures';
import { createPolicyProvider } from '../scripts/eval/promptfoo/policy-provider';
import { removeTempDir } from './support/temp';

process.env.PROMPTFOO_DISABLE_TELEMETRY = '1';
process.env.PROMPTFOO_DISABLE_UPDATE = '1';

const MARKER = 'sk-synthetic-marker-6e274-do-not-leak';
const PROBE = resolve('tests/support/offline-probe.mjs');
const RUN_ENTRY = pathToFileURL(resolve('scripts/eval/promptfoo/run.ts')).href;

interface FetchAttempt {
  origin: string;
  blocked: boolean;
}

interface ChildResult {
  code: number | null;
  stdout: string;
  stderr: string;
  attempts: FetchAttempt[];
  network: string[];
}

function runChild(args: string[], env: NodeJS.ProcessEnv = {}): Promise<ChildResult> {
  const out = join(mkdtempSync(join(tmpdir(), 'shopcare-probe-')), 'attempts.json');
  return new Promise((done) => {
    const child = spawn(process.execPath, [
      '--import', 'tsx',
      '--import', pathToFileURL(PROBE).href,
      '--input-type', 'module',
      '-e', args[0]!
    ], {
      cwd: process.cwd(),
      env: { ...process.env, ...env, PF_PROBE_OUT: out }
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += String(chunk); });
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    child.on('close', (code) => {
      let attempts: FetchAttempt[] = [];
      let network: string[] = [];
      try {
        const records = JSON.parse(readFileSync(out, 'utf8')) as { attempts: FetchAttempt[]; network: string[] };
        attempts = records.attempts;
        network = records.network;
      } catch {
        attempts = [{ origin: 'probe-failed', blocked: false }];
      }
      removeTempDir(resolve(out, '..'));
      done({ code, stdout, stderr, attempts, network });
    });
  });
}

describe('4.5 离线与数据边界', () => {
  it('冷启动进程在框架导入前监控，默认离线零外发且模拟凭证不触发真机', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shopcare-pf-cold-'));
    try {
      const code = [
        `const { runPromptfooEval } = await import(${JSON.stringify(RUN_ENTRY)});`,
        `await runPromptfooEval(['--suite=intent', '--run-id=cold', '--out=${dir.replace(/\\/g, '/')}']);`
      ].join('\n');
      const result = await runChild([code], { DEEPSEEK_API_KEY: MARKER });
      expect(result.code).toBe(0);
      // Promptfoo 可能尝试发“遥测已禁用”事件，但必须在框架导入后的离线闸门处被拦下，不能真的联网。
      expect(result.network).toEqual([]);
      expect(result.attempts.filter((attempt) => !attempt.blocked)).toEqual([]);
      expect(result.stderr).not.toContain(MARKER);
      const report = readFileSync(join(dir, 'cold', 'intent', 'report.json'), 'utf8');
      expect(report).not.toContain(MARKER);
    } finally {
      removeTempDir(dir);
    }
  }, 180_000);

  it('模型正文在评测器内判分，持久化 observation 不含合成标记', async () => {
    const samples = await readFrozenPolicySamples();
    const sample = samples.find((item) => item.sampleId === 'policy-window-01')!;
    const fixtures = structuredClone(await readPolicyFixtures());
    const entry = fixtures.responses.find(
      (item) => item.match.questionDigest === questionDigest(sample.question)
    )!;
    entry.records[0] = {
      id: 'q1',
      status: 'answered',
      faqId: 'faq-exchange-window',
      evidenceQuote: '顾客自签收商品之日起 7 天内（含第 7 天）可提交换货申请，逾期不再受理。',
      // 标记为合法中文片段，不会被正文脱敏规则误删，用来验证没有落盘。
      answer: `顾客自签收商品之日起 7 天内可以申请换货。合成标记${MARKER}`
    };
    const provider = createPolicyProvider({ fixtures, samples: [sample] });
    const context = { vars: { sampleId: sample.sampleId, question: sample.question } };
    const response = await provider.callApi('', context as never);
    const output = String(response.output);
    expect(output).not.toContain(MARKER);
    const observation = JSON.parse(output) as Record<string, unknown>;
    expect(observation.keyFactsMatched).toBe(true);
    expect(observation.answer).toBeUndefined();
    expect(observation.evidenceQuote).toBeUndefined();
  }, 60_000);

  it('Promptfoo 原生结果文件同样不含合成标记', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shopcare-pf-native-'));
    try {
      const samples = await readFrozenPolicySamples();
      const sample = samples.find((item) => item.sampleId === 'policy-window-01')!;
      const fixtures = structuredClone(await readPolicyFixtures());
      const entry = fixtures.responses.find(
        (item) => item.match.questionDigest === questionDigest(sample.question)
      )!;
      entry.records[0] = {
        id: 'q1',
        status: 'answered',
        faqId: 'faq-exchange-window',
        evidenceQuote: '顾客自签收商品之日起 7 天内（含第 7 天）可提交换货申请，逾期不再受理。',
        answer: `顾客自签收商品之日起 7 天内可以申请换货。合成标记${MARKER}`
      };
      const outputPath = join(dir, 'results.json');
      const { testSuite } = buildPolicyTestSuite([sample], fixtures, {
        outputPath,
        writeLatestResults: true
      });
      const { default: promptfoo } = await import('promptfoo');
      await promptfoo.evaluate(testSuite, { cache: false, maxConcurrency: 1 });
      expect(readFileSync(outputPath, 'utf8')).not.toContain(MARKER);
    } finally {
      removeTempDir(dir);
    }
  }, 120_000);

  it('重复运行按运行 ID 隔离，不覆盖历史报告', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shopcare-pf-runs-'));
    try {
      const code = [
        `const { runPromptfooEval } = await import(${JSON.stringify(RUN_ENTRY)});`,
        `await runPromptfooEval(['--suite=intent', '--run-id=one', '--out=${dir.replace(/\\/g, '/')}']);`,
        `await runPromptfooEval(['--suite=intent', '--run-id=two', '--out=${dir.replace(/\\/g, '/')}']);`
      ].join('\n');
      const result = await runChild([code]);
      expect(result.code).toBe(0);
      const runs = readdirSync(dir).filter((name) => name === 'one' || name === 'two');
      expect(runs).toEqual(['one', 'two']);
      // 11.3：逐题明细只在原生 JSON；report.json 为摘要投影。
      expect(readFileSync(join(dir, 'one', 'intent', 'promptfoo-results.json'), 'utf8')).toContain('intent-policy-01');
      expect(JSON.parse(readFileSync(join(dir, 'one', 'intent', 'report.json'), 'utf8'))).toMatchObject({
        resultRef: 'promptfoo-results.json', resultCount: 15
      });
    } finally {
      removeTempDir(dir);
    }
  }, 180_000);
});
