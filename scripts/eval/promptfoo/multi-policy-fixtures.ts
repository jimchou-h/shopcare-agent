import {
  DEFAULT_MULTI_DATASET,
  readMultiDataset,
  type MultiDataset
} from '../multi-policy.js';

/**
 * 双问（multi-policy）套件的冻结身份与计划键。
 *
 * 每次 Provider 调用只执行一个计划键：整轮双问（multi:<caseId>）、
 * 单问基线（baseline:<caseId>:<q1|q2>）或单问控制（control:<controlId>）。
 * 计划顺序与旧脚本一致：每个用例先整轮、再两条单问基线，控制项追加在最后。
 */
export const MULTI_POLICY_FIXTURE_VERSION = 'multi-policy-evidence-v1';
export const MULTI_POLICY_ARMS = ['multi', 'baseline', 'control'] as const;
export type MultiPolicyArm = (typeof MULTI_POLICY_ARMS)[number];

export interface MultiPolicyFixtureSet {
  version: string;
  execution: 'deterministic_offline_stubs';
  replay: 'legacy_single_and_multi';
}

export const MULTI_POLICY_FIXTURES: MultiPolicyFixtureSet = {
  version: MULTI_POLICY_FIXTURE_VERSION,
  execution: 'deterministic_offline_stubs',
  replay: 'legacy_single_and_multi'
};

export interface MultiPolicyPlan {
  key: string;
  arm: MultiPolicyArm;
  /** 门禁与覆盖分组固定为执行臂，避免分组随用例子集变化。 */
  group: MultiPolicyArm;
  caseId?: string;
  itemId?: 'q1' | 'q2';
  /** 单问基线在旧执行器 runBaseline 的下标（q1=0，q2=1）。 */
  itemIndex?: number;
  controlId?: string;
}

export function multiPolicyPlanKey(
  arm: MultiPolicyArm,
  id: string,
  itemId?: 'q1' | 'q2'
): string {
  if (arm === 'multi') return `multi:${id}`;
  if (arm === 'baseline') {
    if (!itemId) throw new Error('单问基线计划键缺少子项标识');
    return `baseline:${id}:${itemId}`;
  }
  return `control:${id}`;
}

export function multiPolicyPlans(dataset: MultiDataset): MultiPolicyPlan[] {
  const plans: MultiPolicyPlan[] = [];
  for (const testCase of dataset.cases) {
    plans.push({
      key: multiPolicyPlanKey('multi', testCase.id),
      arm: 'multi',
      group: 'multi',
      caseId: testCase.id
    });
    (['q1', 'q2'] as const).forEach((itemId, itemIndex) => {
      plans.push({
        key: multiPolicyPlanKey('baseline', testCase.id, itemId),
        arm: 'baseline',
        group: 'baseline',
        caseId: testCase.id,
        itemId,
        itemIndex
      });
    });
  }
  for (const control of dataset.singleControls ?? []) {
    plans.push({
      key: multiPolicyPlanKey('control', control.id),
      arm: 'control',
      group: 'control',
      controlId: control.id
    });
  }
  return plans;
}

/** 读取冻结的公开双问题集；不读取私有留出文件或真实凭证。 */
export function loadMultiPolicyDataset(): MultiDataset {
  return readMultiDataset(DEFAULT_MULTI_DATASET);
}
