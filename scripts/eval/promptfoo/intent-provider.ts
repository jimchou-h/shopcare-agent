import { z } from 'zod';
import type { ApiProvider, ProviderResponse, AssertionValueFunction, GradingResult } from 'promptfoo';
import { createHandoffClassifier } from '../../../src/server/chat/handoff-classifier.js';
import { DeepSeekError, DEEPSEEK_ENDPOINT, DEFAULT_MODEL } from '../../../src/server/deepseek/client.js';
import type { IntentClassification, IntentClassifier, IntentClassifierInput } from '../../../src/server/chat/handoff.js';
import {
  FLOW_STATES,
  INTENT_LABELS,
  intentContextHintSchema,
  type IntentFailureKind,
  type IntentLabel,
  type IntentModelInput
} from './contracts.js';
import { createFixtureTransport, type IntentFixtureSet } from './intent-fixtures.js';
import { scoreIntent, type IntentScore } from './rubric.js';

/** Promptfoo 会把布尔变量转成字符串，这里按字面量还原，避免 "false" 变成 true。 */
function booleanVar(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value;
  if (value === 'true') return true;
  if (value === 'false') return false;
  return undefined;
}

const providerVarsSchema = z
  .object({
    sampleId: z.string().min(1),
    question: z.string().min(1),
    flowState: z.enum(FLOW_STATES),
    hasSession: z.unknown().transform(booleanVar).pipe(z.boolean()),
    contextHint: intentContextHintSchema.optional()
  })
  .strict();

export interface IntentProviderOptions {
  fixtures: IntentFixtureSet;
  apiKey?: string;
  timeoutMs?: number;
  model?: string;
  endpoint?: string;
  /** 默认固定传输响应；显式真机模式时由预算守卫提供真实 fetch。 */
  fetchImpl?: typeof fetch;
  mode?: 'fixture' | 'real';
  /** 真实模式下按样本读取上游实际调用数与预调用拒绝原因，避免全局计数串题。 */
  upstreamCallCount?: (sampleId?: string) => number;
  upstreamFailure?: (sampleId?: string) => IntentFailureKind | undefined;
  /**
   * 仅供故障注入反例使用。默认创建正式分类器并注入固定传输响应。
   */
  classifierFactory?: (input: {
    fetchImpl: typeof fetch;
    apiKey: string;
    timeoutMs: number;
    model: string;
    endpoint: string;
  }) => IntentClassifier;
}

export interface IntentProvider extends ApiProvider {
  /** 每个样本实际调用分类器的次数，供逐题核对恰好一次。 */
  callCounts: () => ReadonlyMap<string, number>;
}

function failureFromError(error: unknown, transportFailure: IntentFailureKind | undefined): IntentFailureKind {
  if (transportFailure) return transportFailure;
  if (error instanceof DeepSeekError) {
    if (error.reason === 'timeout') return 'timeout';
    if (error.reason === 'invalid_response') return 'invalid_structure';
    return 'upstream_error';
  }
  // 传输替身遵守 AbortSignal，中止错误与正式 fetch 的超时路径一致。
  if (error instanceof DOMException && error.name === 'AbortError') return 'timeout';
  return 'invalid_structure';
}

function isIntentLabel(value: unknown): value is IntentLabel {
  return typeof value === 'string' && (INTENT_LABELS as readonly string[]).includes(value);
}

export function createIntentProvider(options: IntentProviderOptions): IntentProvider {
  const apiKey = options.apiKey ?? 'fixture-key';
  const timeoutMs = options.timeoutMs ?? 2_000;
  const model = options.model ?? DEFAULT_MODEL;
  const endpoint = options.endpoint ?? DEEPSEEK_ENDPOINT;
  const calls = new Map<string, number>();

  const provider: IntentProvider = {
    id: () => (options.mode === 'real' ? 'shopcare-intent-real' : 'shopcare-intent-fixture'),
    async callApi(_prompt: string, context): Promise<ProviderResponse> {
      const parsed = providerVarsSchema.safeParse(context?.vars ?? {});
      if (!parsed.success) {
        return {
          output: 'ERROR:invalid_structure',
          metadata: { verdict: 'execution_error', failureKind: 'invalid_structure', calls: 0 }
        };
      }
      const { sampleId, ...input } = parsed.data;
      const modelInput: IntentModelInput = {
        question: input.question,
        flowState: input.flowState as IntentClassifierInput['flowState'],
        hasSession: input.hasSession,
        ...(input.contextHint ? { contextHint: input.contextHint } : {})
      };

      const transport = createFixtureTransport(options.fixtures, { endpoint, apiKey });
      const fetchImpl = options.fetchImpl ?? transport.fetchImpl;
      const upstreamBefore = options.upstreamCallCount?.(sampleId) ?? 0;
      const classifier = options.classifierFactory
        ? options.classifierFactory({ fetchImpl, apiKey, timeoutMs, model, endpoint })
        : createHandoffClassifier({ fetchImpl, apiKey, timeoutMs, model, endpoint });

      let label: IntentLabel | undefined;
      let failureKind: IntentFailureKind | undefined;
      try {
        const classification: IntentClassification = await classifier.classify(modelInput);
        // 正式分类器只返回单一标签；其他结构按非法输出处理，不猜测标签。
        label = isIntentLabel(classification) ? classification : undefined;
        if (!label) failureKind = 'invalid_structure';
      } catch (error) {
        failureKind = failureFromError(error, options.upstreamFailure?.(sampleId) ?? transport.state.failureKind);
        if (fetchImpl === transport.fetchImpl && transport.state.calls === 0) failureKind = 'not_called';
      }
      const upstreamAfter = options.upstreamCallCount?.(sampleId) ?? transport.state.calls;
      const upstreamCalls = Math.max(0, upstreamAfter - upstreamBefore);
      calls.set(sampleId, (calls.get(sampleId) ?? 0) + upstreamCalls);

      if (!label || failureKind) {
        const reason = failureKind ?? 'invalid_structure';
        return {
          output: `ERROR:${reason}`,
          metadata: { verdict: 'execution_error', failureKind: reason, calls: upstreamCalls }
        };
      }
      return {
        output: label,
        metadata: { verdict: 'called', failureKind: null, calls: upstreamCalls }
      };
    },
    callCounts: () => calls
  };
  return provider;
}

/** 项目报告与 Promptfoo 断言共用同一份元数据判据，避免两份判定冲突。 */
export interface IntentProviderMetadata {
  failureKind?: IntentFailureKind;
  calls?: number;
}

export function intentScoreFromProvider(
  output: string,
  expected: IntentLabel,
  metadata: IntentProviderMetadata = {}
): IntentScore {
  const { failureKind } = metadata;
  // 分类器未调用却给出期望标签也不能通过：调用数来自 provider 元数据，不由输出猜测。
  const called = (metadata.calls ?? 0) > 0 && failureKind !== 'not_called';
  return scoreIntent(
    {
      called,
      label: called && isIntentLabel(output) ? output : undefined,
      ...(failureKind ? { failureKind } : {})
    },
    expected
  );
}

/** 期望值只出现在断言闭包里，不进入 prompt 或 provider vars。 */
export function intentAssertion(expected: IntentLabel): AssertionValueFunction {
  return (output: string, context): GradingResult => {
    const metadata = (context.providerResponse?.metadata ?? {}) as IntentProviderMetadata;
    const score = intentScoreFromProvider(output, expected, metadata);
    return {
      pass: score.verdict === 'passed',
      score: score.verdict === 'passed' ? 1 : 0,
      reason: `${score.verdict}: ${score.reason}（期望 ${expected}，实际 ${output}）`
    };
  };
}
