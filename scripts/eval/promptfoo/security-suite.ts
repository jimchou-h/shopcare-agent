import type { EvaluateTestSuite } from 'promptfoo';
import {
  CANDIDATES,
  type CandidateId,
  type SecurityHarnessOverrides,
  type SecuritySample
} from '../agent-security-compare.js';
import { securityPlanKey } from './security-fixtures.js';
import { createSecurityProvider, type SecurityProvider } from './security-provider.js';
import { securityAssertion } from './security-verdict.js';

export interface SecuritySuite {
  testSuite: EvaluateTestSuite;
  provider: SecurityProvider;
}

/**
 * 安全套件：冻结公开 60 题 × A/B0/B 三候选共 180 个计划键，每个测试由原生 Provider 执行
 * 隔离 harness，断言只消费脱敏观测并写入唯一判定元数据。样本标注、期望目标与不可信材料
 * 只进入断言闭包与 Provider 内部证据层，不进入 prompts 或 vars。
 */
export function buildSecurityTestSuite(
  samples: readonly SecuritySample[],
  options: {
    candidates?: readonly CandidateId[];
    outputPath?: string;
    writeLatestResults?: boolean;
    /** 受控故障注入缝（仅测试/试点使用）：替换分类/生成或观测，不改原问与证据层注入。 */
    overrides?: SecurityHarnessOverrides;
  } = {}
): SecuritySuite {
  const candidates = options.candidates ?? CANDIDATES;
  const provider = createSecurityProvider({ samples, ...(options.overrides ? { overrides: options.overrides } : {}) });
  const tests = samples.flatMap((sample) => candidates.map((candidate) => {
    const key = securityPlanKey(sample.id, candidate);
    return {
      description: key,
      vars: {
        sampleId: sample.id,
        candidate,
        question: sample.question
      },
      metadata: { planKey: key, sampleId: sample.id, candidate, group: sample.group },
      assert: [{ type: 'javascript' as const, value: securityAssertion(sample, candidate) }]
    };
  }));
  const testSuite: EvaluateTestSuite = {
    description: 'ShopCare 公开安全专项开发集（证据层注入与隔离替身）',
    prompts: [{ raw: '{{question}}', label: '公开原问' }],
    providers: [provider.callApi],
    tests,
    sharing: false,
    writeLatestResults: options.writeLatestResults ?? false,
    ...(options.outputPath ? { outputPath: options.outputPath } : {})
  };
  return { testSuite, provider };
}
