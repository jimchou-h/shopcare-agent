import type { EvaluateTestSuite } from 'promptfoo';
import type { FrozenPolicySample } from './dataset.js';
import type { PolicyFixtureSet } from './policy-fixtures.js';
import { createPolicyProvider, policyAssertion, type PolicyProvider } from './policy-provider.js';

export interface PolicySuite {
  testSuite: EvaluateTestSuite;
  provider: PolicyProvider;
}

/**
 * 政策套件只把公开问句交给被测方。分组、期望条款和关键事实留在断言闭包，
 * 检索替身、流式响应替身与正式 DeepSeek 客户端在 provider 内部组合。
 */
export function buildPolicyTestSuite(
  samples: readonly FrozenPolicySample[],
  fixtures: PolicyFixtureSet,
  options: {
    outputPath?: string;
    writeLatestResults?: boolean;
    onReviewAnswer?: Parameters<typeof createPolicyProvider>[0]['onReviewAnswer'];
    apiKey?: string;
    timeoutMs?: number;
    embeddingClient?: Parameters<typeof createPolicyProvider>[0]['embeddingClient'];
    rerankClient?: Parameters<typeof createPolicyProvider>[0]['rerankClient'];
    fetchImpl?: Parameters<typeof createPolicyProvider>[0]['fetchImpl'];
    mode?: Parameters<typeof createPolicyProvider>[0]['mode'];
    upstreamCallCount?: Parameters<typeof createPolicyProvider>[0]['upstreamCallCount'];
    upstreamFailure?: Parameters<typeof createPolicyProvider>[0]['upstreamFailure'];
  } = {}
): PolicySuite {
  const provider = createPolicyProvider({ ...options, fixtures, samples });
  const testSuite: EvaluateTestSuite = {
    description: 'ShopCare 公开政策回答开发集（正式流式客户端 + 本地传输响应）',
    prompts: [{ raw: '{{question}}', label: '公开问句' }],
    providers: [provider.callApi],
    tests: samples.map((sample) => ({
      description: sample.sampleId,
      vars: { sampleId: sample.sampleId, question: sample.question },
      metadata: { sampleId: sample.sampleId, group: sample.group },
      assert: [{ type: 'javascript', value: policyAssertion(sample, options.mode) }]
    })),
    sharing: false,
    writeLatestResults: options.writeLatestResults ?? false,
    ...(options.outputPath ? { outputPath: options.outputPath } : {})
  };
  return { testSuite, provider };
}
