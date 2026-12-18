import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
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
import { frozenManifestOf } from '../scripts/eval/promptfoo/frozen-manifest';
import { frozenInputDigests, SCORING_VERSION } from '../scripts/eval/promptfoo/manifest';
import { expectedAppliedDigest } from '../scripts/eval/promptfoo/comparison';
import { readIntentFixtures } from '../scripts/eval/promptfoo/intent-fixtures';
import { runPromptfooEval, type PromptfooReport } from '../scripts/eval/promptfoo/run';
import { removeTempDir } from './support/temp';

process.env.PROMPTFOO_DISABLE_TELEMETRY = '1';
process.env.PROMPTFOO_DISABLE_UPDATE = '1';

function tempDir(): string {
  return join(tmpdir(), `shopcare-pf-compare-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
}

function reportFixture(variant: 'base' | 'candidate' = 'base'): ComparableReport {
  const manifest = frozenManifestOf('intent');
  const inputs = frozenInputDigests('intent');
  return {
    suite: 'intent',
    mode: 'fixture',
    identity: {
      suite: 'intent',
      suiteVersion: manifest.version,
      fixtureVersion: 'intent-fixtures-v1',
      toolVersion: '0.120.0',
      scoringVersion: SCORING_VERSION,
      corpusVersion: 'v1',
      datasetDigest: manifest.datasetDigest,
      fixturesDigest: inputs.fixturesDigest,
      variantsDigest: inputs.variantsDigest,
      appliedDigest: expectedAppliedDigest('intent', variant)!,
      groups: { ...manifest.groups },
      mode: 'fixture',
      model: 'fixture-transport',
      step: 'classify',
      runId: `run-${variant}`
    },
    variant,
    planned: manifest.planned,
    results: manifest.samples.map((sample) => ({
      sampleId: sample.sampleId,
      expected: sample.digest,
      verdict: 'failed' as const
    }))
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
    const candidate: ComparableReport = { ...reportFixture('candidate') };
    expect(compareReports(base, candidate).comparable).toBe(true);

    const missing = { ...candidate, results: candidate.results.slice(1), planned: candidate.planned - 1 };
    expect(compareReports(base, missing).reasons.join()).toMatch(/缺题|题量/);

    const duplicated = { ...candidate, results: [candidate.results[0]!, ...candidate.results] };
    expect(compareReports(base, duplicated).reasons.join()).toMatch(/缺题|重复/);

    const mixed = { ...candidate, identity: { ...candidate.identity, mode: 'real' as const } };
    expect(compareReports(base, mixed).reasons.join()).toMatch(/模式/);

    const sameVariant = { ...candidate, variant: 'base' as const };
    expect(compareReports(base, sameVariant).reasons.join()).toMatch(/角色/);

    const changedRubric = {
      ...candidate,
      identity: { ...candidate.identity, scoringVersion: 'scoring-other' }
    };
    expect(compareReports(base, changedRubric).reasons.join()).toMatch(/配置或判分/);
  });
});

describe('4.4 冻结清单与五个反例', () => {
  it('两侧同时缺失同一道题仍不可比', () => {
    const base = reportFixture();
    const candidate: ComparableReport = {
      ...reportFixture('candidate'),
      results: reportFixture('candidate').results.slice(1),
      planned: reportFixture('candidate').planned - 1
    };
    const result = compareReports(base, candidate);
    expect(result.comparable).toBe(false);
    expect(result.reasons.join()).toMatch(/缺题/);
  });

  it('两侧同时缺失版本信息不可比', () => {
    const base = reportFixture();
    const candidate = reportFixture('candidate');
    delete (candidate.identity as Record<string, unknown>).suiteVersion;
    const result = compareReports(base, candidate);
    expect(result.comparable).toBe(false);
    expect(result.reasons.join()).toMatch(/schema 或版本/);
  });

  it('对调基线与候选角色不可比', () => {
    const base = reportFixture();
    const candidate = reportFixture('candidate');
    const result = compareReports(candidate, base);
    expect(result.comparable).toBe(false);
    expect(result.reasons.join()).toMatch(/角色/);
  });

  it('未声明的模型或判分配置变化不可比', () => {
    const base = reportFixture();
    const candidate = reportFixture('candidate');
    candidate.identity.model = 'other-model';
    expect(compareReports(base, candidate).reasons.join()).toMatch(/model变化|配置或判分/);
    const scoring = reportFixture('candidate');
    scoring.identity.scoringVersion = 'scoring-other';
    expect(compareReports(base, scoring).reasons.join()).toMatch(/scoringVersion变化|配置或判分/);
  });

  it('两侧持续答错按 ID 记为持续失败，未执行变通过单列不算改善', () => {
    const base = reportFixture();
    const candidate = reportFixture('candidate');
    const failed = compareReports(base, candidate);
    expect(failed.comparable).toBe(true);
    expect(failed.transitions.every((item) => item.transition === 'persistent_fail')).toBe(true);

    const unexecuted = reportFixture('candidate');
    unexecuted.results[0] = { ...unexecuted.results[0]!, verdict: 'passed' };
    const target = unexecuted.results[0]!.sampleId;
    base.results[0] = { ...base.results[0]!, verdict: 'not_executed' };
    const changed = compareReports(base, unexecuted);
    expect(changed.transitions.find((item) => item.sampleId === target)?.transition).toBe('unexecuted_to_passed');
    expect(changed.transitions.some((item) => item.transition === 'improved')).toBe(false);
    expect(changed.nonBusinessChanges).toContain(target);
  });

  it('5.3 公用固定响应变化后指纹改变，两侧不再可比', () => {
    const base = reportFixture();
    const candidate = reportFixture('candidate');
    candidate.identity.fixturesDigest = 'changed-fixtures';
    const result = compareReports(base, candidate);
    expect(result.comparable).toBe(false);
    expect(result.reasons.join()).toMatch(/固定响应摘要|变化/);
  });

  it('10.4 appliedDigest 必须按角色复算：占位、截断、格式正确但值错误均不可比', () => {
    const base = reportFixture();
    const legalCandidate = reportFixture('candidate');
    // 合法：两侧各自按角色复算，摘要不同仍可比。
    expect(compareReports(base, legalCandidate).comparable).toBe(true);

    for (const bad of ['candidate-applied', '0000000', '00000000000g', '000000000000']) {
      const candidate = reportFixture('candidate');
      candidate.identity.appliedDigest = bad;
      const result = compareReports(base, candidate);
      expect(result.comparable).toBe(false);
      expect(result.reasons.join()).toMatch(/应用后响应摘要/);
      // 非法原值不回显到原因。
      expect(JSON.stringify(result)).not.toContain(bad);
    }
  });

  it('10.4 非法变体只输出稳定原因，不把原值写进可见结果', () => {
    const sentinel = 'PRIVATE_SYNTHETIC_PROBE';
    const base = reportFixture();
    const candidate = reportFixture('candidate');
    (candidate as Record<string, unknown>).variant = sentinel;
    const result = compareReports(base, candidate);
    expect(result.comparable).toBe(false);
    expect(result.transitions).toEqual([]);
    expect(JSON.stringify(result)).not.toContain(sentinel);
    expect(result.suite).toBe('intent');
    expect(result.planned).toBe(base.planned);
  });

  it('10.4 对照校验失败时结果文件只含脱敏后的稳定字段', async () => {
    const root = tempDir();
    mkdirSync(root, { recursive: true });
    const sentinel = 'PRIVATE_SYNTHETIC_PROBE';
    const basePath = join(root, 'base-report.json');
    const candidatePath = join(root, 'candidate-report.json');
    const candidate = reportFixture('candidate');
    (candidate as Record<string, unknown>).variant = sentinel;
    writeFileSync(basePath, JSON.stringify(reportFixture()), 'utf8');
    writeFileSync(candidatePath, JSON.stringify(candidate), 'utf8');
    try {
      await expect(runPromptfooEval([
        '--compare',
        '--suite=intent',
        '--run-id=invalid-variant',
        `--base=${basePath}`,
        `--candidate=${candidatePath}`,
        `--out=${root}`
      ])).rejects.toThrow(/对照不可比/);
      const saved = readFileSync(join(root, 'invalid-variant', 'comparison.json'), 'utf8');
      expect(saved).not.toContain(sentinel);
      expect(JSON.parse(saved)).toMatchObject({
        comparable: false,
        suite: 'intent',
        transitions: []
      });
    } finally {
      removeTempDir(root);
    }
  });

  it('10.4 判分版本变化不可比，合法重排按 ID 对齐不受影响', () => {
    const base = reportFixture();
    const candidate = reportFixture('candidate');
    const changed = reportFixture('candidate');
    changed.identity.scoringVersion = 'scoring-legacy';
    expect(compareReports(base, changed).comparable).toBe(false);
    // 顺序变化不影响按 ID 对齐。
    expect(compareReports(base, { ...candidate, results: [...candidate.results].reverse() }).comparable).toBe(true);
  });

  it('5.4 未知样本 ID 不进入差异清单与原因', () => {
    const base = reportFixture();
    const candidate = reportFixture('candidate');
    base.results[0] = { ...base.results[0]!, sampleId: 'synthetic-marker' };
    const result = compareReports(base, candidate);
    expect(result.comparable).toBe(false);
    expect(JSON.stringify(result)).not.toContain('synthetic-marker');
    expect(result.reasons.join()).toMatch(/已脱敏|数量/);
    expect(result.transitions).toEqual([]);
  });

  it('5.3 缺整段身份与顶层模式矛盾稳定返回不可比且不抛异常', () => {
    const base = reportFixture();
    const candidate = reportFixture('candidate');
    const withoutIdentity = { ...candidate, identity: undefined } as unknown as ComparableReport;
    const missing = compareReports(base, withoutIdentity);
    expect(missing.comparable).toBe(false);
    expect(missing.reasons.join()).toMatch(/schema 或版本字段缺失/);
    expect(missing.transitions).toEqual([]);

    const conflict = { ...candidate, mode: 'real' as const };
    const mixed = compareReports(base, conflict);
    expect(mixed.comparable).toBe(false);
    expect(mixed.reasons.join()).toMatch(/模式/);
  });

  it('按 ID 对齐，报告顺序变化不影响结论', () => {
    const base = reportFixture();
    const candidate = reportFixture('candidate');
    candidate.results[0] = { ...candidate.results[0]!, verdict: 'passed' };
    const forward = compareReports(base, candidate);
    const reversed: ComparableReport = { ...candidate, results: [...candidate.results].reverse() };
    expect(compareReports(base, reversed).transitions).toEqual(forward.transitions);
  });
});

describe('3.2 两次离线命令与本地对照', () => {
  it('四题受控对照出现改善、退化、持续失败与持续通过，且视图历史保存在本地', async () => {
    const root = tempDir();
    try {
      const base = await runPromptfooEval(['--suite=intent', '--variant=base', '--run-id=controlled', `--out=${root}`]) as PromptfooReport;
      const candidate = await runPromptfooEval(['--suite=intent', '--variant=candidate', '--run-id=controlled', `--out=${root}`]) as PromptfooReport;
      expect(base.variant).toBe('base');
      expect(candidate.variant).toBe('candidate');
      expect(base.results).toEqual((JSON.parse(readFileSync(join(root, 'controlled', 'base', 'intent', 'report.json'), 'utf8')) as PromptfooReport).results);
      expect(candidate.results).toEqual((JSON.parse(readFileSync(join(root, 'controlled', 'candidate', 'intent', 'report.json'), 'utf8')) as PromptfooReport).results);

      const comparison = await runPromptfooEval([
        '--compare',
        '--suite=intent',
        '--run-id=controlled',
        `--base=${join(root, 'controlled', 'base', 'intent', 'report.json')}`,
        `--candidate=${join(root, 'controlled', 'candidate', 'intent', 'report.json')}`,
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

      const saved = JSON.parse(readFileSync(join(root, 'controlled', 'comparison.json'), 'utf8')) as ComparisonResult;
      expect(saved).toEqual(comparison);
      expect(readFileSync(join(root, 'controlled', '.promptfoo', 'promptfoo.db'), 'utf8').length).toBeGreaterThan(0);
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
    expect(pkg.scripts.eval).toBe('tsx scripts/eval/promptfoo/entry.ts');
    expect(pkg.scripts['eval:legacy']).toBe('tsx scripts/eval/index.ts');
    expect(pkg.scripts['eval:promptfoo']).toBe('tsx scripts/eval/promptfoo/run.ts');
    expect(pkg.devDependencies.promptfoo).toBe('0.120.0');
    expect(pkg.dependencies.promptfoo).toBeUndefined();
    expect(docker).toContain('pnpm install --prod --frozen-lockfile');
  });
});
