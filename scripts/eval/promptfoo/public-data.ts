import { loadSecurityDataset, type SecuritySample } from '../agent-security-compare.js';
import type { IntentSample } from './contracts.js';
import { readFrozenPolicySamples, readIntentDataset, type FrozenPolicySample } from './dataset.js';
import { frozenManifestOf, manifestOf, type FrozenManifest } from './frozen-manifest.js';
import { readIntentFixtures, type IntentFixtureSet } from './intent-fixtures.js';
import { readPolicyFixtures, type PolicyFixtureSet } from './policy-fixtures.js';
import { SECURITY_FIXTURES, type SecurityFixtureSet } from './security-fixtures.js';
import { CONVERSATION_FIXTURES, type ConversationFixtureSet } from './conversation-fixtures.js';
import { loadConversationRuntime, type ConversationRuntime } from './conversation-provider.js';
import {
  MULTI_POLICY_FIXTURES,
  loadMultiPolicyDataset,
  multiPolicyPlans,
  type MultiPolicyFixtureSet,
  type MultiPolicyPlan
} from './multi-policy-fixtures.js';
import type { MultiDataset } from '../multi-policy.js';
import type { Task } from '../tasks/metrics.js';
import { TASKS_FIXTURES, tasksPlan, type TasksFixtureSet } from './tasks-fixtures.js';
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
} | {
  suite: 'security';
  samples: readonly SecuritySample[];
  fixtures: SecurityFixtureSet;
  manifest: FrozenManifest;
} | {
  suite: 'conversation';
  runtime: ConversationRuntime;
  fixtures: ConversationFixtureSet;
  manifest: FrozenManifest;
} | {
  suite: 'multi-policy';
  dataset: MultiDataset;
  plans: readonly MultiPolicyPlan[];
  fixtures: MultiPolicyFixtureSet;
  manifest: FrozenManifest;
} | {
  suite: 'tasks';
  plan: readonly Task[];
  fixtures: TasksFixtureSet;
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
  if (suite === 'security') {
    // 安全专项没有公开扩展集；--profile 仅适用于 intent/policy，入口会在参数解析时拒绝混用。
    if (expanded) throw new Error('安全专项不支持公开扩展集版本');
    const { dataset } = loadSecurityDataset();
    return { suite, samples: dataset.samples, fixtures: SECURITY_FIXTURES, manifest: frozenManifestOf('security') };
  }
  if (suite === 'conversation') {
    // 对话专项同样只跑公开开发集与冻结来源清单；不承接扩展版本或真机模式。
    if (expanded) throw new Error('对话专项不支持公开扩展集版本');
    const runtime = await loadConversationRuntime();
    const manifest = frozenManifestOf('conversation');
    if (runtime.scenarios.length !== manifest.planned) throw new Error('对话专项冻结场景数与清单不一致');
    return { suite, runtime, fixtures: CONVERSATION_FIXTURES, manifest };
  }
  if (suite === 'multi-policy') {
    // 双问专项只回放公开冻结题集与固定替身；不承接扩展版本或真机模式。
    if (expanded) throw new Error('双问专项不支持公开扩展集版本');
    const dataset = loadMultiPolicyDataset();
    const plans = multiPolicyPlans(dataset);
    const manifest = frozenManifestOf('multi-policy');
    if (plans.length !== manifest.planned) throw new Error('双问专项计划数与清单不一致');
    return { suite, dataset, plans, fixtures: MULTI_POLICY_FIXTURES, manifest };
  }
  if (suite === 'tasks') {
    // 任务专项复用静态任务定义与离线单轮计划；真实多轮仍走保留的 eval:tasks --real。
    if (expanded) throw new Error('任务专项不支持公开扩展集版本');
    const plan = tasksPlan();
    const manifest = frozenManifestOf('tasks');
    if (plan.length !== manifest.planned) throw new Error('任务专项计划数与清单不一致');
    return { suite, plan, fixtures: TASKS_FIXTURES, manifest };
  }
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
