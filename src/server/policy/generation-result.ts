import type { ChatResponse } from '../../shared/chat.js';
import type { DeepSeekFailureReason } from '../deepseek/client.js';
import type { EvidenceReasonCode, GenerationReasonCode, RequestTrace } from '../tracing/index.js';
import type { GenerationProblem } from './validate-generation.js';
import { answerWithSimplifiedChain, SimplifiedUpstreamError, type SimplifiedAnswerInput } from './simplified-answer.js';

/** 上游不可用且无法降级时，由路由转换为受控的错误响应。 */
export class ChatUpstreamError extends Error {
  constructor(readonly reason: DeepSeekFailureReason) {
    super('生成服务暂时不可用。');
    this.name = 'ChatUpstreamError';
  }
}

/** 按最终答复记录证据结论，耗时只计入门禁与校验。 */
export function conclude(
  trace: RequestTrace | undefined,
  answer: ChatResponse,
  reasonCode: EvidenceReasonCode | undefined,
  evidenceDurationMs: number
): ChatResponse {
  const answered = answer.status === 'answered';
  trace?.addSpan(
    'evidence.decision',
    {
      decision: answered ? 'accepted' : 'clarify',
      ...(answered ? { evidenceId: answer.source.id } : {}),
      ...(answered && answer.sources ? { evidenceIds: answer.sources.map(({ id }) => id) } : {}),
      ...(answered ? {} : { status: answer.status }),
      ...(!answered && reasonCode ? { reasonCode } : {})
    },
    evidenceDurationMs
  );
  // 本轮最终采用的回答来源：generated / fallback / preset。
  if ('mode' in answer && answer.mode) {
    trace?.setAttribute('mode', answer.mode);
  }
  return answer;
}

/** 仅记录实际发生的生成调用。上游故障交给 HTTP 层映射，不复用兼容链路的预置回退。 */
export async function generateSimplified(
  input: Pick<SimplifiedAnswerInput, 'question' | 'protectedCandidateIds' | 'verifiedIntent' | 'context' | 'generate' | 'policyReply' | 'corpus'>,
  trace: RequestTrace | undefined
): Promise<ChatResponse> {
  const simplifiedStarted = performance.now();
  // 只记录调用当帧实际入模的名单；没有发起模型调用时保持 undefined，不写占位数组。
  let actualModelInputCandidateIds: string[] | undefined;
  let generationReasonCode: GenerationReasonCode | undefined;
  let validationProblem: GenerationProblem | undefined;
  let validationDiagnostics: GenerationProblem[] | undefined;
  let telemetryAttributes: Record<string, string | number> = {};
  trace?.startSpan('generation.answer', {});
  try {
    const answer = await answerWithSimplifiedChain({
      ...input,
      onCall: (candidateIds) => {
        actualModelInputCandidateIds = [...candidateIds];
      },
      onTelemetry: (telemetry) => {
        // 与旧链路同名字段：经属性白名单校验后由 Langfuse 映射成原生用量。
        telemetryAttributes = {
          ...(telemetry.model ? { model: telemetry.model } : {}),
          ...(telemetry.inputTokens !== undefined ? { inputTokens: telemetry.inputTokens } : {}),
          ...(telemetry.outputTokens !== undefined ? { outputTokens: telemetry.outputTokens } : {})
        };
      },
      onGenerationOutcome: (reasonCode) => {
        generationReasonCode = reasonCode;
      },
      onValidationProblem: (problem) => {
        validationProblem = problem;
      },
      onValidationDiagnostics: (problems) => {
        validationDiagnostics = [...problems];
      }
    });
    const usedFallback = answer.status === 'answered' && answer.mode === 'fallback';
    trace?.addSpan(
      'generation.answer',
      {
        status: answer.status === 'answered' ? 'accepted' : 'clarify',
        ...(answer.status === 'answered' ? { mode: answer.mode, evidenceId: answer.source.id } : {}),
        ...(actualModelInputCandidateIds ? { modelInputCandidateIds: actualModelInputCandidateIds } : {}),
        ...(generationReasonCode ? { generationReasonCode } : {}),
        ...(validationProblem ? { validationProblem } : {}),
        ...(validationDiagnostics ? { validationDiagnostics } : {}),
        ...(usedFallback ? { fallback: true } : {}),
        ...telemetryAttributes
      },
      performance.now() - simplifiedStarted,
      undefined,
      usedFallback ? 'failed' : 'completed'
    );
    return answer;
  } catch (error) {
    if (error instanceof SimplifiedUpstreamError) {
      trace?.addSpan(
        'generation.answer',
        {
          status: 'error',
          ...(actualModelInputCandidateIds ? { modelInputCandidateIds: actualModelInputCandidateIds } : {}),
          generationReasonCode: 'upstream_error',
          ...telemetryAttributes
        },
        performance.now() - simplifiedStarted,
        undefined,
        'failed'
      );
      // 生成故障必须返回可重试错误；候选排名不再触发第二次直答或回退。
      throw new ChatUpstreamError('timeout');
    }
    throw error;
  }
}
