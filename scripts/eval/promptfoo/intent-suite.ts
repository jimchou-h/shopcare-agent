import type { EvaluateTestSuite } from 'promptfoo';
import type { IntentSample } from './contracts.js';
import type { IntentFixtureSet } from './intent-fixtures.js';
import { createIntentProvider, type IntentProvider, type IntentProviderOptions } from './intent-provider.js';

export interface IntentSuite {
  testSuite: EvaluateTestSuite;
  provider: IntentProvider;
}

/**
 * prompt 只放公开问句；样本 ID 用于回读调用次数，期望标签只进入断言闭包。
 * 缓存、分享、最新结果写入分别关闭，结果只落到本地显式目录。
 */
export function buildIntentTestSuite(
  dataset: { samples: readonly IntentSample[] },
  fixtures: IntentFixtureSet,
  options: Omit<IntentProviderOptions, 'fixtures'> & { outputPath?: string; writeLatestResults?: boolean } = {}
): IntentSuite {
  const provider = createIntentProvider({ ...options, fixtures });
  const testSuite: EvaluateTestSuite = {
    description: 'ShopCare 公开意图分类开发集（固定传输响应）',
    prompts: [{ raw: '{{question}}', label: '公开问句' }],
    providers: [provider.callApi],
    // 7.1：逐题判断交给 Promptfoo 原生 equals，期望标签只进原生断言配置；
    // provider 失败时输出 ERROR:* 天然不等于合法标签，未调用也无法被最终路由掩盖。
    tests: dataset.samples.map((sample) => ({
      description: sample.id,
      vars: {
        sampleId: sample.id,
        question: sample.question,
        flowState: sample.flowState,
        hasSession: sample.hasSession,
        ...(sample.contextHint ? { contextHint: sample.contextHint } : {})
      },
      metadata: { sampleId: sample.id, group: sample.group },
      assert: [{ type: 'equals', value: sample.expectation.label }]
    })),
    sharing: false,
    writeLatestResults: options.writeLatestResults ?? false,
    ...(options.outputPath ? { outputPath: options.outputPath } : {})
  };
  return { testSuite, provider };
}
