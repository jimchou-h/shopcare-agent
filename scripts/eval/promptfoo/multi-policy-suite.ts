import type { EvaluateTestSuite } from 'promptfoo';
import type { MultiDataset } from '../multi-policy.js';
import type { MultiPolicyPlan } from './multi-policy-fixtures.js';
import { createMultiPolicyProvider, type MultiPolicyProvider } from './multi-policy-provider.js';
import { multiPolicyAssertion } from './multi-policy-verdict.js';

export interface MultiPolicySuite {
  testSuite: EvaluateTestSuite;
  provider: MultiPolicyProvider;
}

export interface MultiPolicySuiteOptions {
  outputPath?: string;
  writeLatestResults?: boolean;
}

/**
 * multi-policy 套件：每个计划键一个原生断言，vars 只含计划键；
 * 题集、标注与单问基线留在 Provider 闭包与 dataset 内，不进入 prompts。
 */
export function buildMultiPolicyTestSuite(
  dataset: MultiDataset,
  plans: readonly MultiPolicyPlan[],
  options: MultiPolicySuiteOptions = {}
): MultiPolicySuite {
  const provider = createMultiPolicyProvider({ dataset, plans });
  const tests = plans.map((plan) => ({
    description: plan.key,
    vars: { planKey: plan.key },
    metadata: {
      planKey: plan.key,
      arm: plan.arm,
      group: plan.group,
      ...(plan.caseId ? { caseId: plan.caseId } : {}),
      ...(plan.itemId ? { itemId: plan.itemId } : {}),
      ...(plan.controlId ? { controlId: plan.controlId } : {})
    },
    assert: [{ type: 'javascript' as const, value: multiPolicyAssertion(plan) }]
  }));
  const testSuite: EvaluateTestSuite = {
    description: 'ShopCare 双问政策回放专项（固定替身，逐用例与单问基线核对）',
    prompts: [{ raw: '{{planKey}}', label: '计划键' }],
    providers: [provider.callApi],
    tests,
    sharing: false,
    writeLatestResults: options.writeLatestResults ?? false,
    ...(options.outputPath ? { outputPath: options.outputPath } : {})
  };
  return { testSuite, provider };
}
