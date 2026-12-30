import type { ChatResponse } from '../../shared/chat.js';
import {
  DeepSeekError,
  type DeepSeekGeneration,
  type DeepSeekGenerator,
  type GenerationTelemetry
} from '../deepseek/client.js';
import { policyDetailNotSpecified } from '../faq/answer.js';
import { FAQ_CORPUS, FAQ_CORPUS_VERSION, type FaqEntry } from '../faq/corpus.js';
import { redactPolicyText } from '../guardrails/redact.js';
import { sanitizeOutboundText } from '../guardrails/output-protection.js';
import type { VerifiedIntent } from '../policy-intent/types.js';
import type { GenerationReasonCode } from '../tracing/index.js';
import { confirmedConditionsAllow } from '../chat/candidate-evidence.js';
import { validateGeneration, type GenerationProblem, type GenerationValidation } from './validate-generation.js';
import { collectWholePolicyReply, type PolicyReplyOutput } from './policy-reply-stream.js';
import type { ContextualQueryContext } from './contextual-query-rewrite.js';

/** 简化链路 C 的正式入口参数。 */
export interface SimplifiedAnswerInput {
  question: string;
  /** 原问经可核验字段硬过滤后的候选；空数组表示没有可交证据。 */
  protectedCandidateIds: readonly string[];
  /** 本轮意图判定，仅用于核对条款适用条件，不参与答复回退。 */
  verifiedIntent?: VerifiedIntent;
  /** 上下文改写枚举槽位；仅 B/C 有效改写时传入，JSON 与 SSE 共用。 */
  context?: ContextualQueryContext;
  generate: DeepSeekGenerator;
  policyReply?: PolicyReplyOutput;
  corpus?: readonly FaqEntry[];
  /** 记录实际入模名单，评测据此核对候选边界。 */
  onCall?: (candidateIds: readonly string[]) => void;
  /** 记录同一次调用的供应商遥测：模型名与输入/输出 token，缺失时不回调。 */
  onTelemetry?: (telemetry: GenerationTelemetry) => void;
  /** 记录生成阶段的稳定原因码；成功或没有发起模型调用时不回调。 */
  onGenerationOutcome?: (reasonCode: GenerationReasonCode) => void;
  /** 记录 validateGeneration() 返回的固定问题枚举；校验通过时不回调。 */
  onValidationProblem?: (problem: GenerationProblem) => void;
  /** 记录已降为诊断的词面事实与规则意图冲突。 */
  onValidationDiagnostics?: (problems: readonly GenerationProblem[]) => void;
}

/** 上游等异常统一为可统计失败，不把技术细节透给顾客。 */
export class SimplifiedUpstreamError extends Error {
  constructor() {
    super('生成服务暂时不可用。');
    this.name = 'SimplifiedUpstreamError';
  }
}

/**
 * 生成出站保护：非流式 JSON 与流式 SSE 共用统一出口视图，
 * 遮盖个人信息、地址与可核验的保密片段；无法安全展示时返回空串，由调用方拒发。
 */
function redactGeneration(generation: DeepSeekGeneration): DeepSeekGeneration {
  if (generation.status !== 'answered') {
    return generation;
  }
  return {
    ...generation,
    answer: sanitizeOutboundText(generation.answer),
    evidenceQuote: sanitizeOutboundText(generation.evidenceQuote)
  };
}

function insufficient(input: SimplifiedAnswerInput, policyDetail: boolean): ChatResponse {
  input.onGenerationOutcome?.(policyDetail ? 'policy_detail_not_specified' : 'model_insufficient_evidence');
  return policyDetail ? policyDetailNotSpecified() : {
    status: 'insufficient_evidence',
    message: '现有政策依据不足以回答这个问题，请补充具体条件。'
  };
}

function rejectedCitation(input: SimplifiedAnswerInput, problem: GenerationProblem): ChatResponse {
  input.onGenerationOutcome?.('citation_validation_failed');
  input.onValidationProblem?.(problem);
  return {
    status: 'insufficient_evidence',
    message: '引用未能通过核验，请补充更具体的信息或稍后重试。'
  };
}

/**
 * 简化版 C：用原问和硬过滤候选调用模型，按规则确认的适用条件核对引用。
 *
 * 与原链路的差别是不因字面主题词未命中而跳过生成，也不让意图标签单独否决
 * 已有候选；引用只允许落在确认适用的条款上。模型拒答与引用核验失败分别给出
 * 澄清提示，不复用预置文案；上游故障由调用方转成可重试错误，绝不臆造政策。
 */
export async function answerWithSimplifiedChain(
  input: SimplifiedAnswerInput
): Promise<ChatResponse> {
  const corpus = input.corpus ?? FAQ_CORPUS;
  const ids = [...input.protectedCandidateIds];
  if (ids.length === 0) {
    return { status: 'insufficient_evidence', message: '证据不足。' };
  }

  const candidates = ids
    .map((id) => corpus.find((entry) => entry.id === id))
    .filter((entry): entry is FaqEntry => !!entry);
  if (candidates.length === 0) {
    return { status: 'insufficient_evidence', message: '证据不足。' };
  }

  const generationCandidates = candidates.map((entry) => ({
    faqId: entry.id,
    title: entry.title,
    questionExamples: [...entry.questions],
    excerpt: entry.excerpt
  }));
  const allowedEntryIds = candidates
    .filter((entry) => confirmedConditionsAllow(entry, input.verifiedIntent))
    .map((entry) => entry.id);
  const question = redactPolicyText(input.question);
  let validation: GenerationValidation | undefined;
  function validateAnswer(generated: Extract<DeepSeekGeneration, { status: 'answered' }>): GenerationValidation {
    const protectedGeneration = redactGeneration(generated);
    if (protectedGeneration.status !== 'answered' || !protectedGeneration.answer || !protectedGeneration.evidenceQuote) {
      return { ok: false, problem: 'answer_invalid' };
    }
    return validateGeneration(protectedGeneration, candidates, allowedEntryIds);
  }
  let outbound = true;
  let generation: DeepSeekGeneration;
  try {
    if (input.generate.streamPolicy) {
      const reply = await collectWholePolicyReply(
        input.generate.streamPolicy,
        {
          id: 'q1',
          question,
          candidates: generationCandidates,
          entries: candidates,
          allowedEntryIds,
          ...(input.context ? { context: input.context } : {})
        },
        input.policyReply
      );
      if (reply.telemetry) input.onTelemetry?.(reply.telemetry);
      if (reply.diagnostics.length) input.onValidationDiagnostics?.(reply.diagnostics);
      const [source] = reply.sources;
      if (source) {
        return {
          status: 'answered',
          answer: reply.answer,
          source,
          ...(reply.sources.length > 1 ? { sources: reply.sources } : {}),
          mode: 'generated'
        };
      }
      return reply.missingEvidence ? insufficient(input, true) : rejectedCitation(input, reply.problem ?? 'answer_invalid');
    }
    generation = await input.generate.generate({
      question,
      candidates: generationCandidates,
      verify: (generated) => {
        if (generated.status === 'insufficient_evidence') return true;
        validation = validateAnswer(generated);
        return validation.ok && Boolean(sanitizeOutboundText(validation.answer));
      },
      ...(input.context ? { context: input.context } : {})
    });
  } catch (error) {
    outbound = !(error instanceof DeepSeekError && error.outbound === false);
    input.onGenerationOutcome?.('upstream_error');
    throw new SimplifiedUpstreamError();
  } finally {
    // 本地拦截没有实际入模名单，错误阶段仍可用独立熔断记录定位。
    if (outbound) input.onCall?.(generationCandidates.map((entry) => entry.faqId));
  }

  // 遥测与业务结果来自同一次调用：拒答、核验失败与正常回答都记同一份用量，
  // 避免只在成功分支记账导致 Langfuse 里生成阶段用量为空。
  if (generation.telemetry) {
    input.onTelemetry?.(generation.telemetry);
  }

  if (generation.status === 'insufficient_evidence') {
    return insufficient(input, generation.reason === 'policy_detail_not_specified');
  }

  validation ??= validateAnswer(generation);
  if (validation.ok) {
    const answer = sanitizeOutboundText(validation.answer);
    if (!answer) return rejectedCitation(input, 'answer_invalid');
    if (validation.diagnostics?.length) {
      input.onValidationDiagnostics?.(validation.diagnostics);
    }
    return {
      status: 'answered',
      answer,
      source: validation.source,
      mode: 'generated'
    };
  }
  return rejectedCitation(input, validation.problem);
}

/** 供评测核对的语料版本，避免评测脚本另取常量导致版本漂移。 */
export const SIMPLIFIED_CORPUS_VERSION = FAQ_CORPUS_VERSION;
