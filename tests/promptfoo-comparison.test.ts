import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  applyIntentVariant,
  compareReports,
  readComparisonFixtures,
  type ComparableReport,
  type ComparisonResult
} from '../scripts/eval/promptfoo/comparison';
import { readIntentDataset } from '../scripts/eval/promptfoo/dataset';
import { readIntentFixtures } from '../scripts/eval/promptfoo/intent-fixtures';
import { runPromptfooEval, type PromptfooReport } from '../scripts/eval/promptfoo/run';
import { removeTempDir } from './support/temp';

process.env.PROMPTFOO_DISABLE_TELEMETRY = '1';
process.env.PROMPTFOO_DISABLE_UPDATE = '1';

function tempDir(): string {
  const directory = join(tmpdir(), `shopcare-pf-compare-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  return directory;
}

function reportFixture(): ComparableReport {
  return {
    suite: 'intent',
    suiteVersion: 'intent-dev-v1',
    fixtureVersion: 'intent-fixtures-v1',
    toolVersion: '0.120.0',
    mode: 'fixture',
    variant: 'base',
    planned: 2,
    results: [
      { sampleId: 'a', expected: 'policy', verdict: 'failed' },
      { sampleId: 'b', expected: 'clarify', verdict: 'passed' }
    ]
  };
}

describe('3.2 受控对照夹具', () => {
  it('只替换指定样本的固定响应，不改期望或判分', async () => {
    const dataset = await readIntentDataset();
    const fixtures = await readIntentFixtures();
    const variants = await readComparisonFixtures();
    const base = applyIntentVariant(fixtures, dataset, variants, 'base');
    const candidate = applyIntentVariant(fixtures, dataset, variants, 'candidate');

    expect(base).not.toEqual(fixtures);
    expect(candidate).not.toEqual(base);
    expect(dataset.samples.find((sample) => sample.id === 'intent-policy-01')?.expectation.label).toBe('policy');
    expect(base.responses.find((entry) => entry.match.question === '怎么申请退货？')?.completion.intent).toBe('clarify');
    expect(candidate.responses.find((entry) => entry.match.question === '怎么申请退货？')?.completion.intent).toBe('policy');
  });

  it('缺题、重复、混用模式、同 variant 与判分变化均判不可比', () => {
    const base = reportFixture();
    const candidate: ComparableReport = {
      ...base,
      variant: 'candidate',
      results: [
        { sampleId: 'a', expected: 'policy', verdict: 'passed' },
        { sampleId: 'b', expected: 'clarify', verdict: 'failed' }
      ]
    };
    expect(compareReports(base, candidate).comparable).toBe(true);

    const missing = { ...candidate, results: candidate.results.slice(1), planned: 1 };
    expect(compareReports(base, missing).reasons.join()).toMatch(/题量|ID 集合/);

    const duplicated = { ...candidate, results: [candidate.results[0]!, candidate.results[0]!] };
    expect(compareReports(base, duplicated).reasons).toContain('样本 ID 重复');

    const mixed = { ...candidate, mode: 'real' };
    expect(compareReports(base, mixed).reasons.join()).toMatch(/模式/);

    const sameVariant = { ...candidate, variant: 'base' };
    expect(compareReports(base, sameVariant).reasons.join()).toMatch(/variant/);

    const changedRubric = { ...candidate, results: [{ ...candidate.results[0]!, expected: 'exchange' }, candidate.results[1]!] };
    expect(compareReports(base, changedRubric).reasons.join()).toMatch(/配置或判分/);
  });
});

describe('3.2 两次离线命令与本地对照', () => {
  it('四题受控对照出现改善、退化、持续失败与持续通过，且视图历史保存在本地', async () => {
    const root = tempDir();
    try {
      const base = await runPromptfooEval(['--suite=intent', '--variant=base', `--out=${root}`]) as PromptfooReport;
      const candidate = await runPromptfooEval(['--suite=intent', '--variant=candidate', `--out=${root}`]) as PromptfooReport;
      expect(base.variant).toBe('base');
      expect(candidate.variant).toBe('candidate');
      expect(base.results).toEqual((JSON.parse(readFileSync(join(root, 'base', 'intent', 'report.json'), 'utf8')) as PromptfooReport).results);
      expect(candidate.results).toEqual((JSON.parse(readFileSync(join(root, 'candidate', 'intent', 'report.json'), 'utf8')) as PromptfooReport).results);

      const comparison = await runPromptfooEval([
        '--compare',
        '--suite=intent',
        `--base=${join(root, 'base', 'intent', 'report.json')}`,
        `--candidate=${join(root, 'candidate', 'intent', 'report.json')}`,
        `--out=${root}`
      ]) as ComparisonResult;

      expect(comparison.comparable).toBe(true);
      expect(comparison.conservation).toEqual({ base: true, candidate: true });
      const byId = new Map(comparison.transitions.map((item) => [item.sampleId, item.transition]));
      expect(byId.get('intent-policy-01')).toBe('improved');
      expect(byId.get('intent-exchange-01')).toBe('regressed');
      expect(byId.get('intent-clarify-01')).toBe('persistent_fail');
      expect(byId.get('intent-return-01')).toBe('persistent_pass');
      expect(comparison.disclosure).toMatch(/不代表模型质量/);

      const saved = JSON.parse(readFileSync(join(root, 'comparison.json'), 'utf8')) as ComparisonResult;
      expect(saved).toEqual(comparison);
      expect(readFileSync(join(root, '.promptfoo', 'promptfoo.db'), 'utf8').length).toBeGreaterThan(0);
    } finally {
      removeTempDir(root);
    }
  }, 300_000);
});

describe('3.2 命令与依赖边界', () => {
  it('旧评测命令保留，Promptfoo 只在开发依赖，生产安装仍为 --prod', () => {
    const pkg = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8')) as {
      scripts: Record<string, string>;
      devDependencies: Record<string, string>;
      dependencies: Record<string, string>;
    };
    const docker = readFileSync(join(process.cwd(), 'Dockerfile'), 'utf8');
    expect(pkg.scripts.eval).toBe('tsx scripts/eval/index.ts');
    expect(pkg.scripts['eval:promptfoo']).toBe('tsx scripts/eval/promptfoo/run.ts');
    expect(pkg.devDependencies.promptfoo).toBe('0.120.0');
    expect(pkg.dependencies.promptfoo).toBeUndefined();
    expect(docker).toContain('pnpm install --prod --frozen-lockfile');
  });
});
