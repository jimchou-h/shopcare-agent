import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { installOfflineFetchGuard } from '../scripts/eval/promptfoo/offline-guard';
import { runPromptfooEval, type PolicyPromptfooReport, type PromptfooReport } from '../scripts/eval/promptfoo/run';
import { removeTempDir } from './support/temp';

process.env.PROMPTFOO_DISABLE_TELEMETRY = '1';
process.env.PROMPTFOO_DISABLE_UPDATE = '1';
installOfflineFetchGuard('fixture');

/**
 * 5.3：框架返回的题数不是分母。模拟框架漏掉首题，报告仍需以运行前冻结清单为主表，
 * 缺失样本按 ID 补为未执行，组别与应执行数保持不变。
 */
describe('5.3 冻结分母', () => {
  /** 用系统临时目录而非 /dev/null：Linux 与 Windows 均可创建，不污染工作区。 */
  function isolatedOut(): { dir: string; cleanup: () => void } {
    const dir = mkdtempSync(join(tmpdir(), 'shopcare-denominator-'));
    return { dir, cleanup: () => removeTempDir(dir) };
  }

  async function withMutatedResults<T>(run: () => Promise<T>, mutation: 'missing' | 'diagnosis' | 'reverse' | 'duplicate' | 'unknown' = 'missing'): Promise<T> {
    const { default: promptfoo } = await import('promptfoo');
    const original = promptfoo.evaluate;
    promptfoo.evaluate = (async (suite: { tests: unknown[] } & Record<string, unknown>) => {
      const results: Array<{ vars: unknown; response: unknown }> = [];
      const providers = suite.providers as unknown;
      const provider = (Array.isArray(providers) ? providers[0] : providers) as (
        prompt: string,
        context: { vars?: unknown }
      ) => Promise<unknown>;
      const tests = suite.tests as Array<{ vars?: { sampleId?: string } }>;
      let selected = tests;
      if (mutation === 'missing') selected = tests.slice(1);
      else if (mutation === 'diagnosis') {
        selected = tests.filter((candidate) => candidate.vars?.sampleId !== 'policy-ambiguous-01');
      }
      for (const test of selected) {
        results.push({ vars: test.vars, response: await provider('', { vars: test.vars }) });
      }
      if (mutation === 'reverse') results.reverse();
      if (mutation === 'duplicate') results.push(results[0]!);
      if (mutation === 'unknown') results.push({ vars: { sampleId: 'private-sentinel' }, response: {} });
      return { toEvaluateSummary: async () => ({ results }) };
    }) as unknown as typeof promptfoo.evaluate;
    try {
      return await run();
    } finally {
      promptfoo.evaluate = original;
    }
  }

  it('意图漏首题仍是 15 题，首题补为未执行', async () => {
    const out = isolatedOut();
    try {
      const report = await withMutatedResults(() =>
        runPromptfooEval(['--suite=intent', '--run-id=missing-intent', `--out=${out.dir}`])) as PromptfooReport;
      expect(report.planned).toBe(15);
      expect(report.summary.planned).toBe(15);
      expect(report.summary.notExecuted).toBe(1);
      expect(report.results).toHaveLength(15);
      expect(report.results.find((item) => item.sampleId === 'intent-policy-01')?.verdict).toBe('not_executed');
      expect(report.identity.groups).toEqual({ core: 9, near_neighbor: 6 });
    } finally {
      out.cleanup();
    }
  }, 180_000);

  it('政策漏首题仍是 12 题，组别与未执行保留', async () => {
    const out = isolatedOut();
    try {
      const report = await withMutatedResults(() =>
        runPromptfooEval(['--suite=policy', '--run-id=missing-policy', `--out=${out.dir}`])) as PolicyPromptfooReport;
      expect(report.planned).toBe(12);
      expect(report.summary.planned).toBe(12);
      expect(report.summary.notExecuted).toBe(1);
      expect(report.results).toHaveLength(12);
      expect(report.results.find((item) => item.sampleId === 'policy-window-01')?.verdict).toBe('not_executed');
      expect(report.groups.answered.planned).toBe(10);
      expect(report.groups.no_evidence.planned).toBe(1);
      expect(report.groups.diagnosis.planned).toBe(1);
    } finally {
      out.cleanup();
    }
  }, 180_000);
  it('缺诊断题仍保留计划数及诊断分组', async () => {
    const out = isolatedOut();
    try {
      const report = await withMutatedResults(() => runPromptfooEval([
        '--suite=policy', '--run-id=missing-diagnosis', `--out=${out.dir}`
      ]), 'diagnosis') as PolicyPromptfooReport;
      expect(report.planned).toBe(12);
      expect(report.groups.diagnosis.planned).toBe(1);
      expect(report.summary.notExecuted).toBe(1);
      expect(report.results.find((row) => row.sampleId === 'policy-ambiguous-01')?.verdict).toBe('not_executed');
    } finally { out.cleanup(); }
  }, 180_000);

  for (const suite of ['intent', 'policy'] as const) {
    it(`${suite} 扩展集乱序恢复清单顺序，缺题仍保留 100 分母`, async () => {
      const out = isolatedOut();
      try {
        const args = [`--suite=${suite}`, '--profile=expanded-v1', `--out=${out.dir}`];
        const ordered = await withMutatedResults(() => runPromptfooEval([...args, '--run-id=reverse']), 'reverse') as PromptfooReport | PolicyPromptfooReport;
        const missing = await withMutatedResults(() => runPromptfooEval([...args, '--run-id=missing'])) as PromptfooReport | PolicyPromptfooReport;
        expect(ordered.planned).toBe(100);
        expect(ordered.results.map((row) => row.sampleId)).toEqual(missing.results.map((row) => row.sampleId));
        expect(missing.summary.notExecuted).toBe(1);
        expect(missing.results[0]?.verdict).toBe('not_executed');
      } finally { out.cleanup(); }
    }, 180_000);

    for (const mutation of ['duplicate', 'unknown'] as const) {
      it(`${suite} 拒绝${mutation}结果且不泄露 ID`, async () => {
        const out = isolatedOut();
        try {
          const error = await withMutatedResults(() => runPromptfooEval([
            `--suite=${suite}`, '--profile=expanded-v1', '--run-id=invalid', `--out=${out.dir}`
          ]), mutation).then(() => undefined, (reason: unknown) => reason);
          expect(error).toBeInstanceOf(Error);
          expect((error as Error).message).toContain('已脱敏');
          expect((error as Error).message).not.toContain('private-sentinel');
        } finally { out.cleanup(); }
      }, 180_000);
    }
  }
});
