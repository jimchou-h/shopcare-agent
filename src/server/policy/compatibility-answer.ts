import type { ChatResponse } from '../../shared/chat.js';
import { DeepSeekError, type DeepSeekGeneration, type DeepSeekGenerator } from '../deepseek/client.js';
import { answerQuestion as answerFromFaq, policyDetailNotSpecified } from '../faq/answer.js';
import type { FaqEntry } from '../faq/corpus.js';
import { entryAppliesToQuestion } from '../chat/candidate-evidence.js';
import { redactPolicyText } from '../guardrails/redact.js';
import { buildVerifiedFallbackAnswer, inferRuleIntent } from '../policy-intent/rule-intent.js';
import type { VerifiedIntent } from '../policy-intent/types.js';
import type { GenerationReasonCode } from '../tracing/index.js';
import { insufficientForEvidence, toEvidenceCandidate, type AnswerChatDeps, type collectGenerationCandidates } from './collect-candidates.js';
import { validateGeneration, type GenerationProblem } from './validate-generation.js';
import { ChatUpstreamError, conclude } from './generation-result.js';

/**
 * 模型拒答或校验失败时的确定性回退。
 *
 * 只在本轮证据里找唯一适用条款，并检查真正要发送的文案是否覆盖所问对象。
 * 结论遗漏时改用包含全部对象的已核验原文；没有完整摘录就澄清，不臆造政策。
 */
function fallbackOrClarify(
  question: string,
  matched: boolean,
  corpus: readonly FaqEntry[],
  evidence: readonly FaqEntry[],
  strict: boolean
): ChatResponse {
  const ruleIntent = inferRuleIntent(question);
  const verified: VerifiedIntent | undefined =
    (ruleIntent ? { intent: ruleIntent, basis: 'rule_verified' } : undefined);

  const applicable = evidence.filter((entry) =>
    entryAppliesToQuestion(question, entry, corpus));
  if (applicable.length === 1) {
    const built = buildVerifiedFallbackAnswer(applicable[0]!, verified);
    if (built) {
      return { status: 'answered', ...built, mode: 'fallback' };
    }
  }

  // 候选链路只接受本轮可核验证据；规则检索的结论不能越权复用。
  if (strict) {
    return insufficientForEvidence();
  }
  const preset = answerFromFaq(question, corpus);
  // 只有模型这条线此前唯一命中过同一政策、且预置回答确实给出结论时，
  // 才以 fallback 模式复用该结论；否则保留澄清文案，不臆造政策。
  if (matched && preset.status === 'answered') {
    return { ...preset, mode: 'fallback' };
  }
  return preset;
}

/** 保留 legacy、rewrite 与 candidate 的既有回退，正式 C 不进入此分支。 */
export async function answerCompatibilityQuestion(
  question: string,
  corpus: readonly FaqEntry[],
  collected: Awaited<ReturnType<typeof collectGenerationCandidates>>,
  gateMs: number,
  deps: Pick<AnswerChatDeps, 'answerChain' | 'trace'> & { generate: DeepSeekGenerator }
): Promise<ChatResponse> {
  const { entries: evidence, matched, allowedEntryIds, reason } = collected;
  // 没有任何证据就不发模型请求，直接澄清（或由确定性检索给出结论）。
  if (evidence.length === 0) {
    return conclude(
      deps.trace,
      deps.answerChain === 'candidate' ? insufficientForEvidence() : answerFromFaq(question, corpus),
      reason ?? 'no_candidate',
      gateMs
    );
  }

  try {
    // 检索与证据判断用原始问题；只有构造模型请求时才脱敏个人信息与地址原文。
    // 地址属于顾客业务数据，不能发给第三方模型；generate 只拿到脱敏问题和有限候选。
    const generationStarted = performance.now();
    deps.trace?.startSpan('generation.answer', {});
    // 与简化链路一致：遥测里的入模名单直接来自本次模型调用的 candidates。
    const generationCandidates = evidence.map(toEvidenceCandidate);
    const actualModelInputCandidateIds = generationCandidates.map((entry) => entry.faqId);
    let generationReasonCode: GenerationReasonCode | undefined;
    let validationProblem: GenerationProblem | undefined;
    let validationDiagnostics: GenerationProblem[] | undefined;
    let generation: DeepSeekGeneration;
    let telemetryAttributes: Record<string, string | number> = {};
    function checkAnswer(result: Extract<DeepSeekGeneration, { status: 'answered' }>) {
      const validationStarted = performance.now();
      const validation = validateGeneration(result, evidence, allowedEntryIds);
      // 线上核对条款适用性，不读取影子判定。
      const applicable = deps.answerChain !== 'candidate' || !validation.ok ||
        entryAppliesToQuestion(question, validation.entry, corpus);
      return { validation, applicable, validationMs: Number((performance.now() - validationStarted).toFixed(3)) };
    }
    let checked: ReturnType<typeof checkAnswer> | undefined;
    try {
      generation = await deps.generate.generate({
        question: redactPolicyText(question),
        candidates: generationCandidates,
        verify: (result) => {
          if (result.status === 'insufficient_evidence') return true;
          checked = checkAnswer(result);
          return checked.validation.ok && checked.applicable;
        }
      });
      // 遥测来自同一次调用：模型名与用量随结果返回，接受/拒绝/回退都记录同一份，
      // 避免在不同分支重复计数或漏记。
      const { telemetry } = generation;
      telemetryAttributes = {
        ...(telemetry?.model ? { model: telemetry.model } : {}),
        ...(telemetry?.inputTokens !== undefined ? { inputTokens: telemetry.inputTokens } : {}),
        ...(telemetry?.outputTokens !== undefined ? { outputTokens: telemetry.outputTokens } : {})
      };
    } catch (error) {
      // 上游失败也要留下阶段与稳定原因，否则只看到 502 却不知道卡在模型。
      deps.trace?.addSpan(
        'generation.answer',
        {
          status: 'error',
          ...(error instanceof DeepSeekError && error.outbound === false ? {} : {
            modelInputCandidateIds: actualModelInputCandidateIds
          }),
          generationReasonCode: 'upstream_error',
          ...(error instanceof DeepSeekError ? { reason: error.reason } : {}),
          ...(matched ? { fallback: true } : {})
        },
        performance.now() - generationStarted,
        undefined,
        'failed'
      );
      throw error;
    }
    const generationMs = performance.now() - generationStarted;

    // 政策缺少所问细节时，通用条款无法补齐该信息，直接返回固定说明。
    if (generation.status === 'insufficient_evidence') {
      const detailNotSpecified = generation.reason === 'policy_detail_not_specified';
      generationReasonCode = detailNotSpecified
        ? 'policy_detail_not_specified'
        : 'model_insufficient_evidence';
      const usedFallback = matched && !detailNotSpecified;
      deps.trace?.addSpan(
        'generation.answer',
        {
          status: 'insufficient_evidence',
          modelInputCandidateIds: actualModelInputCandidateIds,
          generationReasonCode,
          ...(usedFallback ? { fallback: true } : {}),
          ...telemetryAttributes
        },
        generationMs,
        undefined,
        usedFallback ? 'failed' : 'completed'
      );
      if (detailNotSpecified) {
        return conclude(deps.trace, policyDetailNotSpecified(), 'insufficient_support', gateMs);
      }
      return conclude(
        deps.trace,
        fallbackOrClarify(
          question,
          matched,
          corpus,
          evidence,
          deps.answerChain === 'candidate'
        ),
        'insufficient_support',
        gateMs
      );
    }

    // validateGeneration 核对候选身份、结构、引文、原文事实与出站范围，未通过不得展示。
    // 只有校验通过的条款 ID 才能作为 evidenceId 导出，模型自报的 faqId 一律不采信。
    const { validation, applicable, validationMs } = checked ?? checkAnswer(generation);
    if (!validation.ok) {
      validationProblem = validation.problem;
    } else if (validation.diagnostics?.length) {
      validationDiagnostics = [...validation.diagnostics];
    }
    const usedFallback = !validation.ok || !applicable;
    if (usedFallback && !generationReasonCode) {
      generationReasonCode = 'citation_validation_failed';
    }
    deps.trace?.addSpan(
      'generation.answer',
      {
        status: validation.ok && applicable ? 'accepted' : 'rejected',
        modelInputCandidateIds: actualModelInputCandidateIds,
        ...(generationReasonCode ? { generationReasonCode } : {}),
        ...(validationProblem ? { validationProblem } : {}),
        ...(validationDiagnostics ? { validationDiagnostics } : {}),
        ...(validation.ok && applicable
          ? { evidenceId: validation.source.id }
          : { ...(matched ? { fallback: true } : {}) }),
        ...telemetryAttributes
      },
      generationMs,
      undefined,
      usedFallback ? 'failed' : 'completed'
    );
    // 校验或适用性失败同样降级：唯一命中时复用预置结论，否则澄清。
    if (!validation.ok || !applicable) {
      return conclude(
        deps.trace,
        fallbackOrClarify(
          question,
          matched,
          corpus,
          evidence,
          deps.answerChain === 'candidate'
        ),
        'insufficient_support',
        gateMs + validationMs
      );
    }

    return conclude(
      deps.trace,
      {
        status: 'answered',
        // 结构、引用与政策事实校验通过后才遮盖正文；出处是固定语料字段，不受影响。
        answer: redactPolicyText(validation.answer),
        source: validation.source,
        mode: 'generated'
      },
      undefined,
      gateMs + validationMs
    );
  } catch (error) {
    // 只有上游 DeepSeek 故障才走降级；其它异常原样抛出交框架处理。
    if (error instanceof DeepSeekError) {
      // 此前唯一命中过政策、或候选链路已有本轮可核验证据时，上游故障仍能安全回退。
      if (matched || deps.answerChain === 'candidate') {
        return conclude(
          deps.trace,
          fallbackOrClarify(
            question,
            true,
            corpus,
            evidence,
            deps.answerChain === 'candidate'
          ),
          'insufficient_support',
          gateMs
        );
      }
      // 没有可独立确认的政策，转成受控上游错误由路由返回可重试提示。
      throw new ChatUpstreamError(error.reason);
    }
    throw error;
  }
}
