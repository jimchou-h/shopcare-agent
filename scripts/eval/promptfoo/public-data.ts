import type { IntentSample } from './contracts.js';
import { readFrozenPolicySamples, readIntentDataset, type FrozenPolicySample } from './dataset.js';
import { frozenManifestOf, manifestOf, type FrozenManifest } from './frozen-manifest.js';
import { readIntentFixtures, type IntentFixtureSet } from './intent-fixtures.js';
import { readPolicyFixtures, type PolicyFixtureSet } from './policy-fixtures.js';
import { contentDigest, EXPANDED_PROFILE, type PromptfooSuite } from './manifest.js';

export type LoadedSuite = {
  suite: 'intent';
  samples: readonly IntentSample[];
  fixtures: IntentFixtureSet;
  manifest: FrozenManifest;
} | {
  suite: 'policy';
  samples: readonly FrozenPolicySample[];
  fixtures: PolicyFixtureSet;
  manifest: FrozenManifest;
};

function expandedManifest(suite: PromptfooSuite, samples: ReadonlyArray<IntentSample | FrozenPolicySample>, pairs: Parameters<typeof manifestOf>[3], planned: number, groups: Record<string, number>) {
  const manifest = manifestOf(samples.map((sample) => ({
    sampleId: 'id' in sample ? sample.id : sample.sampleId, group: sample.group, digest: contentDigest(sample)
  })), suite, `${suite === 'intent' ? 'intent-dev' : 'policy-groups'}-${EXPANDED_PROFILE}`, pairs);
  return { ...manifest, planned, groups };
}

/** 用加载器已校验的样本标识与来源组建立门禁清单，固定计划数来自版本配额。 */
export async function loadSuite(suite: PromptfooSuite, expanded?: typeof import('./expanded-data.js')): Promise<LoadedSuite> {
  if (expanded) {
    const { total: planned, ...groups } = expanded.expandedCounts[suite];
    if (suite === 'intent') {
      const data = expanded.loadExpandedIntent();
      const manifest = expandedManifest(suite, data.samples, data.pairs, planned, groups);
      return { suite, ...data, manifest };
    }
    const data = expanded.loadExpandedPolicy();
    const manifest = expandedManifest(suite, data.samples, data.pairs, planned, groups);
    return { suite, ...data, manifest };
  }

  const manifest = frozenManifestOf(suite);
  if (suite === 'intent') {
    const [dataset, fixtures] = await Promise.all([readIntentDataset(), readIntentFixtures()]);
    return { suite, samples: dataset.samples, fixtures, manifest };
  }
  const [samples, fixtures] = await Promise.all([readFrozenPolicySamples(), readPolicyFixtures()]);
  return { suite, samples, fixtures, manifest };
}
