import type { EvaluateTestSuite } from 'promptfoo';
import type { QueryGroup } from '../contextual-query-metrics.js';
import {
  CONVERSATION_CANDIDATES,
  type ConversationScenario
} from './conversation-fixtures.js';
import {
  createConversationProvider,
  type ClockForSample,
  type ConversationProvider,
  type ConversationRuntime
} from './conversation-provider.js';
import { conversationAssertion } from './conversation-verdict.js';

export interface ConversationSuite {
  testSuite: EvaluateTestSuite;
  provider: ConversationProvider;
}

export interface ConversationSuiteOptions {
  /** 仅测试/试点使用：限制场景或候选；正式入口始终使用冻结全集。 */
  scenarios?: readonly ConversationScenario[];
  candidates?: readonly QueryGroup[];
  outputPath?: string;
  writeLatestResults?: boolean;
  /** 仅测试反例使用：跳过隔离步骤。 */
  skipIsolation?: boolean;
  /** 固定计时序列注入（测试用）：新旧聚合在同序列下逐毫秒核对。 */
  clockForSample?: ClockForSample;
}

/**
 * conversation 套件：公开开发集 5 个对话组 × 5 类来源（固定快照、完整对话、
 * 三类受控故障）× A/B/C 三候选，共 75 个计划键。vars 只含计划键；
 * 逐轮问答数据、标注和隔离事件留在 Provider 与断言闭包内，不进入 prompts。
 */
export function buildConversationTestSuite(
  runtime: ConversationRuntime,
  options: ConversationSuiteOptions = {}
): ConversationSuite {
  const candidates = options.candidates ?? CONVERSATION_CANDIDATES;
  const scenarios = (options.scenarios ?? runtime.scenarios)
    .filter((scenario) => candidates.includes(scenario.candidate));
  const provider = createConversationProvider({
    runtime,
    ...(options.skipIsolation === true ? { skipIsolation: true } : {}),
    ...(options.clockForSample ? { clockForSample: options.clockForSample } : {})
  });
  const tests = scenarios.map((scenario) => ({
    description: scenario.key,
    vars: { planKey: scenario.key },
    metadata: {
      planKey: scenario.key,
      source: scenario.source,
      dialogueGroup: scenario.dialogueGroup,
      candidate: scenario.candidate
    },
    assert: [{ type: 'javascript' as const, value: conversationAssertion(scenario) }]
  }));
  const testSuite: EvaluateTestSuite = {
    description: 'ShopCare 上下文改写对话专项（固定替身，按场景×候选逐轮执行）',
    prompts: [{ raw: '{{planKey}}', label: '场景计划键' }],
    providers: [provider.callApi],
    tests,
    sharing: false,
    writeLatestResults: options.writeLatestResults ?? false,
    ...(options.outputPath ? { outputPath: options.outputPath } : {})
  };
  return { testSuite, provider };
}
