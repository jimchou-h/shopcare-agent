import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { comparePublicReports } from '../scripts/eval/promptfoo/run';
import { removeTempDir } from './support/temp';

it('对照不同版本、数据或配置时给出原因和各自覆盖', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'shopcare-expanded-compare-'));
  const baseline = join(dir, 'baseline.json');
  const candidate = join(dir, 'candidate.json');
  const identity = {
    suite: 'intent',
    suiteVersion: 'intent-dev-v1',
    fixtureVersion: 'intent-fixtures-v1',
    toolVersion: '0.120.0',
    scoringVersion: 'scoring-v3',
    corpusVersion: 'fixture-corpus',
    codeCommit: '1234567abcdef',
    datasetDigest: '0123456789ab',
    fixturesDigest: '0123456789ab',
    appliedDigest: '0123456789ab',
    variantsDigest: 'no-variant',
    groups: { core: 9, near_neighbor: 6 },
    mode: 'fixture',
    model: 'fixture-transport',
    step: 'classify',
    runId: 'baseline'
  };
  try {
    writeFileSync(
      baseline,
      JSON.stringify({
        identity,
        resultRef: 'promptfoo-results.json',
        resultCount: 15,
        summary: { planned: 15, notExecuted: 0 }
      })
    );
    writeFileSync(
      candidate,
      JSON.stringify({
        identity: {
          ...identity,
          profile: 'expanded-v1',
          suiteVersion: 'intent-dev-expanded-v1',
          runId: 'candidate',
          datasetDigest: 'ffffffffffab',
          groups: { core: 50, near_neighbor: 50 },
          mode: 'real',
          model: 'deepseek-chat'
        },
        resultRef: 'promptfoo-results.json',
        resultCount: 100,
        summary: { planned: 100, notExecuted: 1 }
      })
    );
    await expect(comparePublicReports(baseline, candidate)).resolves.toMatchObject({
      comparable: false,
      reasons: expect.arrayContaining([
        'profile_mismatch',
        'suite_version_mismatch',
        'dataset_digest_mismatch',
        'groups_mismatch',
        'configuration_mismatch',
        'candidate_coverage_incomplete'
      ]),
      baseline: { planned: 15, executed: 15, diagnosis: 0, notExecuted: 0 },
      candidate: { planned: 100, executed: 99, diagnosis: 0, notExecuted: 1 }
    });
  } finally {
    removeTempDir(dir);
  }
});
