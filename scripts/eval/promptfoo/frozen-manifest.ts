import { readFileSync } from 'node:fs';
import { CANDIDATES, loadSecurityDataset } from '../agent-security-compare.js';
import { loadInputs } from '../contextual-query-compare.js';
import { evaluationDatasetSchema } from '../contracts.js';
import { DEFAULT_DATASET_PATH } from '../dataset.js';
import {
  intentDatasetSchema,
  policyGroupManifestSchema,
  type IntentDataset,
  type PolicyGroupManifest
} from './contracts.js';
import { conversationScenarios } from './conversation-fixtures.js';
import { loadMultiPolicyDataset, multiPolicyPlans } from './multi-policy-fixtures.js';
import { INTENT_DATASET_PATH, POLICY_GROUP_MANIFEST_PATH } from './dataset.js';
import { securityPlanKey } from './security-fixtures.js';
import { scenarios } from '../tasks/scenarios.js';
import { tasksPlan } from './tasks-fixtures.js';
import {
  CONVERSATION_SUITE_VERSION,
  INTENT_SUITE_VERSION,
  MULTI_POLICY_SUITE_VERSION,
  POLICY_SUITE_VERSION,
  SECURITY_SUITE_VERSION,
  TASKS_SUITE_VERSION,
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
let securityManifest: FrozenManifest | undefined;
let conversationManifest: FrozenManifest | undefined;
let multiPolicyManifest: FrozenManifest | undefined;
let tasksManifest: FrozenManifest | undefined;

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

  if (suite === 'security') {
    if (!securityManifest) {
      // 安全专项计划键是「样本×候选」，60 题 × A/B0/B = 180；分母不随候选实际返回数缩减。
      const { dataset } = loadSecurityDataset();
      const samples = dataset.samples.flatMap((sample) => CANDIDATES.map((candidate) => ({
        sampleId: securityPlanKey(sample.id, candidate),
        group: sample.group,
        digest: contentDigest({ candidate, sample })
      })));
      securityManifest = manifestOf(samples, 'security', SECURITY_SUITE_VERSION);
    }
    return securityManifest;
  }

  if (suite === 'conversation') {
    if (!conversationManifest) {
      // 对话专项计划键是「来源×对话组×候选」，75 个键固定；分组按来源核对覆盖与门禁。
      // 场景由公开开发集与冻结来源清单派生，不含任何留出集或真实凭证。
      const { dev } = loadInputs();
      const conversationPlanScenarios = conversationScenarios(dev);
      const samples = conversationPlanScenarios.map((scenario) => ({
        sampleId: scenario.key,
        group: scenario.source,
        digest: contentDigest({
          source: scenario.source,
          dialogueGroup: scenario.dialogueGroup,
          candidate: scenario.candidate,
          sampleIds: scenario.sampleIds,
          fault: scenario.fault ?? null
        })
      }));
      conversationManifest = manifestOf(samples, 'conversation', CONVERSATION_SUITE_VERSION);
    }
    return conversationManifest;
  }

  if (suite === 'multi-policy') {
    if (!multiPolicyManifest) {
      // 双问专项计划键：每个用例的整轮与两条单问基线，外加可选单问控制；
      // digest 覆盖对应用例/控制全文，题面改写后必须失去与旧运行的摘要一致性。
      const dataset = loadMultiPolicyDataset();
      const plans = multiPolicyPlans(dataset);
      const casesById = new Map(dataset.cases.map((testCase) => [testCase.id, testCase]));
      const controlsById = new Map((dataset.singleControls ?? []).map((control) => [control.id, control]));
      const samples = plans.map((plan) => {
        const source = plan.arm === 'control'
          ? controlsById.get(plan.controlId ?? '') ?? null
          : casesById.get(plan.caseId ?? '') ?? null;
        if (!source) throw new Error('双问专项计划键引用不存在的用例');
        return {
          sampleId: plan.key,
          group: plan.group,
          digest: contentDigest({
            arm: plan.arm,
            caseId: plan.caseId ?? null,
            itemId: plan.itemId ?? null,
            controlId: plan.controlId ?? null,
            source
          })
        };
      });
      multiPolicyManifest = manifestOf(samples, 'multi-policy', MULTI_POLICY_SUITE_VERSION);
    }
    return multiPolicyManifest;
  }

  if (suite === 'tasks') {
    if (!tasksManifest) {
      // 任务专项计划键由静态场景定义派生（每场景一轮，含 2 个受控场景），
      // digest 覆盖场景定义与预期写入，场景清单或判据变化必须失去与旧运行的摘要一致性。
      const definitions = new Map(scenarios.map((item) => [item.id, item]));
      const plan = tasksPlan();
      const samples = plan.map((task) => {
        const definition = definitions.get(task.id);
        if (!definition) throw new Error('任务专项计划键引用不存在的场景');
        return {
          sampleId: task.key,
          group: task.mode,
          digest: contentDigest({
            id: task.id,
            key: task.key,
            round: task.round,
            mode: task.mode,
            controlled: definition.controlled,
            expectedWrites: definition.expectedWrites
          })
        };
      });
      tasksManifest = manifestOf(samples, 'tasks', TASKS_SUITE_VERSION);
    }
    return tasksManifest;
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
