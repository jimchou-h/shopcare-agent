import { readFileSync } from 'node:fs';
import { evaluationDatasetSchema } from '../contracts.js';
import { DEFAULT_DATASET_PATH } from '../dataset.js';
import {
  intentDatasetSchema,
  policyGroupManifestSchema,
  type IntentDataset,
  type PolicyGroupManifest
} from './contracts.js';
import { INTENT_DATASET_PATH, POLICY_GROUP_MANIFEST_PATH } from './dataset.js';
import {
  INTENT_SUITE_VERSION,
  POLICY_SUITE_VERSION,
  contentDigest,
  type PromptfooSuite
} from './manifest.js';

/**
 * 对照分母来自运行前冻结的清单，绝不从实际返回的题目数反推。
 * 内容与分组同时取摘要：少题、换题或改组都会让两侧失去可比性。
 */
export interface FrozenSampleEntry {
  sampleId: string;
  group: string;
  digest: string;
}

export interface SamplePair {
  left: string;
  right: string;
  reason: string;
}

export interface FrozenManifest {
  suite: PromptfooSuite;
  version: string;
  planned: number;
  groups: Record<string, number>;
  samples: FrozenSampleEntry[];
  datasetDigest: string;
  pairs?: readonly SamplePair[];
}

function readSchemaSync<T>(path: string | URL, schema: { parse: (value: unknown) => T }): T {
  const raw: unknown = JSON.parse(readFileSync(path, 'utf8'));
  return schema.parse(raw);
}

export function manifestOf(
  samples: FrozenSampleEntry[],
  suite: PromptfooSuite,
  version: string,
  pairs?: readonly SamplePair[]
): FrozenManifest {
  const groups: Record<string, number> = {};
  for (const sample of samples) groups[sample.group] = (groups[sample.group] ?? 0) + 1;
  const stable = samples.map(({ sampleId, group, digest }) => ({ sampleId, group, digest }));
  return {
    suite,
    version,
    planned: samples.length,
    groups,
    samples: stable,
    datasetDigest: contentDigest(pairs ? { samples: stable, pairs } : stable),
    ...(pairs ? { pairs } : {})
  };
}

let intentManifest: FrozenManifest | undefined;
let policyManifest: FrozenManifest | undefined;

export function frozenManifestOf(suite: PromptfooSuite): FrozenManifest {
  if (suite === 'intent') {
    if (!intentManifest) {
      const dataset = readSchemaSync<IntentDataset>(INTENT_DATASET_PATH, intentDatasetSchema);
      intentManifest = manifestOf(
        dataset.samples.map((sample) => ({
          sampleId: sample.id,
          group: sample.group,
          digest: contentDigest({
            question: sample.question,
            expectation: sample.expectation,
            flowState: sample.flowState,
            hasSession: sample.hasSession,
            contextHint: sample.contextHint ?? null
          })
        })),
        'intent',
        INTENT_SUITE_VERSION
      );
    }
    return intentManifest;
  }

  if (!policyManifest) {
    const manifest = readSchemaSync<PolicyGroupManifest>(POLICY_GROUP_MANIFEST_PATH, policyGroupManifestSchema);
    const dataset = readSchemaSync(DEFAULT_DATASET_PATH, evaluationDatasetSchema);
    const byId = new Map(
      dataset.samples
        .filter((sample) => sample.subset === 'dev' && sample.kind === 'policy')
        .map((sample) => [sample.id, sample])
    );
    const samples = manifest.samples.map((entry) => {
      const source = byId.get(entry.sampleId);
      if (!source || source.kind !== 'policy') throw new Error(`政策冻结清单引用非开发题：${entry.sampleId}`);
      return {
        sampleId: source.id,
        group: entry.group,
        digest: contentDigest({ question: source.question, expectation: source.expectation })
      };
    });
    policyManifest = manifestOf(samples, 'policy', POLICY_SUITE_VERSION);
  }
  return policyManifest;
}
