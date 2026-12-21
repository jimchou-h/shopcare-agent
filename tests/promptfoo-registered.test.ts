import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it, expect, afterEach } from 'vitest';
import { loadRegression } from '../scripts/eval/promptfoo/regression-source.js';

const version = 'daily-policy-holdout-v003';
const group = 'daily-policy-holdout';
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'shopcare-synthetic-'));
  roots.push(root);
  const save = (path: string, data: unknown) => {
    const bytes = JSON.stringify(data);
    writeFileSync(join(root, path), bytes);
    return { path, sha256: createHash('sha256').update(bytes).digest('hex') };
  };
  const dataset = save('cases.json', {
    version,
    evaluationSet: 'reviewed_same_question_regression',
    samples: [
      {
        id: 'private-sentinel',
        question: '我要改地址',
        group: 'routine',
        risk: 'private-sentinel',
        expectation: {
          response: 'address_flow',
          fixture: 'empty_session',
          acceptableOutcomes: ['notice'],
          requiredMessageConcept: '领取示例订单'
        }
      }
    ]
  });
  const rubricVersion = 'daily-policy-judge-v002';
  const rubric = save('rule.json', { schemaVersion: 1, version: rubricVersion });
  const suiteManifest = save('manifest.json', {
    schemaVersion: 1,
    datasetVersion: version,
    datasetSha256: dataset.sha256,
    evaluationSet: 'reviewed_same_question_regression',
    rubricVersion,
    corpus: { version: '2026-12-02.1', contentSnapshotSha256: 'a'.repeat(64) },
    coverage: {
      total: 1,
      reviewedRevised: 0,
      unmodified: 1,
      policy: 0,
      flow: 1,
      answerablePolicy: 0,
      insufficientEvidence: 0,
      groups: { routine: 1, 'near-clause': 0, boundary: 0, 'no-evidence': 0 }
    }
  });
  const item = { version, dataset, rubric, suiteManifest };
  const register = () =>
    save('registry.json', { schemaVersion: 1, groups: [{ id: group, versions: [item] }] });
  register();
  save('promptfoo-access.json', {
    collection: 'regression',
    group,
    version,
    manifestSha256: suiteManifest.sha256,
    rubricSha256: rubric.sha256
  });
  return { root, save, item, register };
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

it('另一注册版本只改数据，真实 CLI 只提供聚合且不写公共目录', () => {
  const { root } = fixture();
  const publicStore = join(root, 'public');
  const result = spawnSync(
    process.execPath,
    [
      '--import',
      'tsx',
      'scripts/eval/promptfoo/entry.ts',
      '--collection=regression',
      `--group=${group}`,
      `--version=${version}`
    ],
    {
      encoding: 'utf8',
      timeout: 55000,
      env: { ...process.env, SHOPCARE_EVAL_ROOT: root, PROMPTFOO_CONFIG_DIR: publicStore }
    }
  );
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
