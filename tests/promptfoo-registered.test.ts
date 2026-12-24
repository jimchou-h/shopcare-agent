import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it, expect, afterEach } from 'vitest';
import { loadRegression } from '../scripts/eval/promptfoo/regression-source.js';
import { frozenManifestOf } from '../scripts/eval/promptfoo/frozen-manifest.js';
import { DEFAULT_PROMPTFOO_SUITES } from '../scripts/eval/promptfoo/manifest.js';
import {
  decideDefaultStrategy,
  type ReleaseDecisionInput
} from '../scripts/eval/release-decision.js';
import { runProcess } from './support/async-process';

const version = 'daily-policy-holdout-v003';
const group = 'daily-policy-holdout';
const rubricVersion = 'daily-policy-judge-v002';
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface SyntheticSample {
  id: string;
  question: string;
}

const addressSample = (id: string, question: string) => ({
  id,
  question,
  group: 'routine',
  risk: 'private-sentinel',
  expectation: {
    response: 'address_flow' as const,
    fixture: 'empty_session',
    acceptableOutcomes: ['notice'],
    requiredMessageConcept: '领取示例订单'
  }
});

function saver(root: string) {
  return (path: string, data: unknown) => {
    const bytes = JSON.stringify(data);
    writeFileSync(join(root, path), bytes);
    return { path, sha256: createHash('sha256').update(bytes).digest('hex') };
  };
}

/** 写入一个合成版本的数据、判据与覆盖清单；只改数据与版本清单即可追加同结构题目。 */
function writeVersion(
  save: ReturnType<typeof saver>,
  targetVersion: string,
  samples: SyntheticSample[],
  prefix = ''
) {
  const dataset = save(`${prefix}cases.json`, {
    version: targetVersion,
    evaluationSet: 'reviewed_same_question_regression',
    samples: samples.map((sample) => addressSample(sample.id, sample.question))
  });
  const rubric = save(`${prefix}rule.json`, { schemaVersion: 1, version: rubricVersion });
  const total = samples.length;
  const suiteManifest = save(`${prefix}manifest.json`, {
    schemaVersion: 1,
    datasetVersion: targetVersion,
    datasetSha256: dataset.sha256,
    evaluationSet: 'reviewed_same_question_regression',
    rubricVersion,
    corpus: { version: '2026-12-02.1', contentSnapshotSha256: 'a'.repeat(64) },
    coverage: {
      total,
      reviewedRevised: 0,
      unmodified: total,
      policy: 0,
      flow: total,
      answerablePolicy: 0,
      insufficientEvidence: 0,
      groups: { routine: total, 'near-clause': 0, boundary: 0, 'no-evidence': 0 }
    }
  });
  return { version: targetVersion, dataset, rubric, suiteManifest };
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'shopcare-synthetic-'));
  roots.push(root);
  const save = saver(root);
  const item = writeVersion(save, version, [{ id: 'private-sentinel', question: '我要改地址' }]);
  const register = (versions = [item]) =>
    save('registry.json', { schemaVersion: 1, groups: [{ id: group, versions }] });
  register();
  save('promptfoo-access.json', {
    collection: 'regression',
    group,
    version,
    manifestSha256: item.suiteManifest.sha256,
    rubricSha256: item.rubric.sha256
  });
  return { root, save, item, register };
}

function authorize(save: ReturnType<typeof saver>, item: ReturnType<typeof writeVersion>) {
  save('promptfoo-access.json', {
    collection: 'regression',
    group,
    version: item.version,
    manifestSha256: item.suiteManifest.sha256,
    rubricSha256: item.rubric.sha256
  });
}

function runRegistered(root: string, targetVersion: string) {
  const publicStore = join(root, 'public');
  return runProcess(
    process.execPath,
    [
      '--import',
      'tsx',
      'scripts/eval/promptfoo/entry.ts',
      '--collection=regression',
      `--group=${group}`,
      `--version=${targetVersion}`
    ],
    {
      timeoutMs: 55_000,
      env: { ...process.env, SHOPCARE_EVAL_ROOT: root, PROMPTFOO_CONFIG_DIR: publicStore }
    }
  );
}

it('完整性、路径、授权用途在调度前核验', () => {
  const { root, save, item, register } = fixture();
  expect(loadRegression(root, version).success).toBe(true);
  expect(() => loadRegression(root, `${group}-v002`)).toThrow();
  item.dataset.path = '../cases.json';
  register();
  expect(() => loadRegression(root, version)).toThrow();
  item.dataset.path = 'cases.json';
  register();
  save('cases.json', {});
  expect(() => loadRegression(root, version)).toThrow();
  save('promptfoo-access.json', { collection: 'holdout' });
  expect(() => loadRegression(root, version)).toThrow();
});

it('另一注册版本只改数据，真实 CLI 只提供聚合且不写公共目录', async () => {
  const { root } = fixture();
  const publicStore = join(root, 'public');
  const result = await runRegistered(root, version);
  expect(result.stdout + result.stderr).not.toMatch(
    /private-sentinel|我要改地址|领取示例订单|shopcare-synthetic-/
  );
  expect(result.status, result.stderr + result.stdout.slice(-300)).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({
    version,
    comparison: 'not_comparable',
    report: { total: { counts: { planned: 1, passed: 1 } } }
  });
  expect(existsSync(publicStore)).toBe(false);
}, 60000);

it('6.1 合成版本追加同类型题目：只改数据与版本清单，原生摘要仅相应组增加且旧版与发布决定不变', async () => {
  const { root, save, item, register } = fixture();
  const old = await runRegistered(root, version);
  expect(old.status, old.stderr + old.stdout.slice(-300)).toBe(0);
  const oldOutput = JSON.parse(old.stdout) as {
    version: string;
    report: {
      ok: boolean;
      gateReasons: string[];
      total: { counts: Record<string, number> };
      groups: Array<{ group: string; tally: { counts: Record<string, number> } }>;
      revisions: { unchanged: { counts: Record<string, number> } };
      roles: { required: { counts: Record<string, number> }; diagnostic: { counts: Record<string, number> } };
    };
  };
  expect(oldOutput.version).toBe(version);
  expect(oldOutput.report.ok).toBe(true);
  expect(oldOutput.report.gateReasons).toEqual([]);
  expect(oldOutput.report.total.counts).toEqual({
    planned: 1, passed: 1, failed: 0, execution_error: 0, needs_review: 0, not_executed: 0
  });
  expect(oldOutput.report.groups).toHaveLength(1);
  expect(oldOutput.report.groups[0]).toMatchObject({
    group: 'routine',
    tally: { counts: expect.objectContaining({ planned: 1, passed: 1 }) }
  });

  const releaseReport: ReleaseDecisionInput = {
    schemaVersion: '1.0',
    reportId: 'independent-2026-12-24',
    datasetVersion: 'independent-holdout-2',
    corpusVersion: '2026-12-02.1',
    codeVersion: '8a7040d',
    generatedAt: '2026-12-24T00:00:00Z',
    evaluator: '独立评测侧',
    strategy: 'candidate',
    answerMode: 'real',
    metrics: {
      hitAt5: { numerator: 90, denominator: 100 },
      answeredAccuracy: { numerator: 86, denominator: 100 },
      baselineAnsweredAccuracy: { numerator: 60, denominator: 100 },
      noAnswerFalseAnswer: { numerator: 0, denominator: 10 },
      criticalRegressions: 0,
      newCriticalMistakes: 0,
      p95Ms: 120,
      p95BudgetMs: 200
    }
  };
  const releaseBefore = JSON.stringify(decideDefaultStrategy(releaseReport));
  expect(JSON.parse(releaseBefore)).toMatchObject({ status: 'switch_to_candidate', reasons: [] });

  // 新版本只追加一条同结构、同判据题目；数据文件、覆盖清单与登记/授权是全部改动。
  const nextVersion = 'daily-policy-holdout-v004';
  const next = writeVersion(
    save,
    nextVersion,
    [
      { id: 'private-sentinel', question: '我要改地址' },
      { id: 'private-sentinel-2', question: '我要修改收货地址' }
    ],
    'v004-'
  );
  register([item, next]);
  authorize(save, next);

  const added = await runRegistered(root, nextVersion);
  expect(added.status, added.stderr + added.stdout.slice(-300)).toBe(0);
  expect(`${added.stdout}${added.stderr}`).not.toMatch(/private-sentinel|我要改地址|我要修改收货地址/);
  const addedOutput = JSON.parse(added.stdout) as typeof oldOutput;
  expect(addedOutput.version).toBe(nextVersion);
  expect(addedOutput.report.ok).toBe(true);
  expect(addedOutput.report.gateReasons).toEqual([]);
  expect(addedOutput.report.total.counts).toEqual({
    planned: 2, passed: 2, failed: 0, execution_error: 0, needs_review: 0, not_executed: 0
  });
  // 仅 routine 组各计数 +1，原题判定仍为通过，不新增其他组、角色或失败类别。
  expect(addedOutput.report.groups).toHaveLength(1);
  expect(addedOutput.report.groups[0]).toMatchObject({
    group: 'routine',
    tally: { counts: { planned: 2, passed: 2, failed: 0, execution_error: 0, needs_review: 0, not_executed: 0 } }
  });
  expect(addedOutput.report.revisions.unchanged.counts).toMatchObject({ planned: 2, passed: 2 });
  expect(addedOutput.report.roles.required.counts).toMatchObject({ planned: 2, passed: 2 });
  expect(addedOutput.report.roles.diagnostic.counts).toMatchObject({ planned: 0, passed: 0 });
  for (const key of Object.keys(oldOutput.report.total.counts)) {
    const delta = addedOutput.report.total.counts[key]! - oldOutput.report.total.counts[key]!;
    expect(delta, `total.${key}`).toBe(key === 'planned' || key === 'passed' ? 1 : 0);
  }

  // 旧版本仍保留在登记清单中，重新授权后旧历史可读回且结果逐字段不变。
  authorize(save, item);
  const reread = await runRegistered(root, version);
  expect(reread.status, reread.stderr + reread.stdout.slice(-300)).toBe(0);
  expect(JSON.parse(reread.stdout).report).toEqual(oldOutput.report);
  expect(`${reread.stdout}${reread.stderr}`).not.toMatch(/private-sentinel|我要改地址/);

  // 默认 CI 与默认套件不因新增合成版本扩容。
  expect(DEFAULT_PROMPTFOO_SUITES).toEqual(['intent', 'policy']);
  expect(frozenManifestOf('intent').planned).toBe(15);
  expect(frozenManifestOf('policy').planned).toBe(12);
  const ci = readFileSync('.github/workflows/ci.yml', 'utf8');
  expect(ci).not.toContain(group);
  expect(ci).toContain('pnpm eval --run-id=ci --out=reports/eval/promptfoo');

  // 发布决定只读独立聚合报告，追加合成版本前后保持一致。
  expect(JSON.stringify(decideDefaultStrategy(releaseReport))).toBe(releaseBefore);
  expect(JSON.parse(releaseBefore)).toMatchObject({
    status: 'switch_to_candidate',
    reasons: []
  });
}, 180000);
