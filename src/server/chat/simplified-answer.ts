import type { ChatResponse } from '../../shared/chat.js';
import type { DeepSeekGeneration, DeepSeekGenerator } from '../deepseek/client.js';
import { policyDetailNotSpecified } from '../faq/answer.js';
import { FAQ_CORPUS, FAQ_CORPUS_VERSION, type FaqEntry } from '../faq/corpus.js';
import { redactAddressInfo, redactPii } from '../guardrails/redact.js';
import {
  buildVerifiedFallbackAnswer,
  type ShadowVerdict
} from '../policy-intent/shadow.js';
import type { GenerationReasonCode } from '../tracing/index.js';
import { confirmedConditionsAllow } from './candidate-evidence.js';
import { validateGeneration, type GenerationProblem } from './validate-generation.js';

/** 简化链路 C 的正式入口参数。 */
export interface SimplifiedAnswerInput {
  question: string;
  /** 原问经可核验字段硬过滤后的候选；空数组表示没有可交证据。 */
  protectedCandidateIds: readonly string[];
  /** 本轮意图判定，仅用于条件核对与确定性回退。 */
  verdict?: ShadowVerdict;
  generate: DeepSeekGenerator;
  corpus?: readonly FaqEntry[];
  /** 记录实际入模名单，评测据此核对候选边界。 */
  onCall?: (candidateIds: readonly string[]) => void;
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

/** 生成出站脱敏：正文中可能的个人信息与原文都要遮盖。 */
function redactGeneration(generation: DeepSeekGeneration): DeepSeekGeneration {
  if (generation.status !== 'answered') {
    return generation;
  }
  return {
    ...generation,
    answer: redactPii(generation.answer),
    evidenceQuote: redactPii(generation.evidenceQuote)
  };
}

/**
 * 简化版 C：用原问和硬过滤候选调用模型，按规则确认的适用条件核对引用。
 *
 * 与原链路的差别是不因字面主题词未命中而跳过生成，也不让意图标签单独否决
 * 已有候选；引用只允许落在确认适用的条款上。校验不通过时有条件地确定性回退，
 * 否则给出证据不足，绝不臆造政策。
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

  // 名单直接来自这次 generate 调用的入参，顺序与模型实际看到的一致。
  const generationCandidates = candidates.map((entry) => ({
    faqId: entry.id,
    title: entry.title,
    questionExamples: [...entry.questions],
    excerpt: entry.excerpt
  }));
  input.onCall?.(generationCandidates.map((entry) => entry.faqId));
  let generation: DeepSeekGeneration;
  try {
    generation = await input.generate.generate({
      question: redactAddressInfo(redactPii(input.question)),
      candidates: generationCandidates
    });
  } catch {
    input.onGenerationOutcome?.('upstream_error');
    throw new SimplifiedUpstreamError();
  }

  let generationReasonCode: GenerationReasonCode | undefined;
  if (generation.status === 'insufficient_evidence') {
    generationReasonCode =
      generation.reason === 'policy_detail_not_specified'
        ? 'policy_detail_not_specified'
        : 'model_insufficient_evidence';
    input.onGenerationOutcome?.(generationReasonCode);
    if (generationReasonCode === 'policy_detail_not_specified') {
      return policyDetailNotSpecified();
    }
  }

  const allowedEntryIds = candidates
    .filter((entry) => confirmedConditionsAllow(entry, input.verdict?.plan?.verified))
    .map((entry) => entry.id);
  const validation = validateGeneration(redactGeneration(generation), candidates, allowedEntryIds);
  if (validation.ok) {
    if (validation.diagnostics?.length) {
      input.onValidationDiagnostics?.(validation.diagnostics);
    }
    return {
      status: 'answered',
      answer: redactPii(validation.answer),
      source: validation.source,
      mode: 'generated'
    };
  }
  // 模型没有主动拒答时，没通过校验说明是服务端引用/事实校验拦下的。
  if (!generationReasonCode) {
    generationReasonCode = 'citation_validation_failed';
    input.onGenerationOutcome?.(generationReasonCode);
    // 只在服务端引用/事实校验真正拦下时附带问题枚举；模型主动拒答不冒充校验失败。
    input.onValidationProblem?.(validation.problem);
  }

  // 回退只在意图判定确认可回退且绑定能力条款时才启用，避免相近政策硬套。
  const verified = input.verdict?.plan?.verified;
  if (input.verdict?.fallbackEligible && verified?.basis === 'rule_verified' && verified.intent.state === 'resolved') {
    const entry = candidates.find((candidate) => candidate.id === input.verdict?.capabilityId);
    const built = entry ? buildVerifiedFallbackAnswer(entry, verified) : undefined;
    if (built) {
      return { status: 'answered', answer: redactPii(built.answer), source: built.source, mode: 'fallback' };
    }
  }

  return { status: 'insufficient_evidence', message: '证据不足。' };
}

/** 供评测核对的语料版本，避免评测脚本另取常量导致版本漂移。 */
export const SIMPLIFIED_CORPUS_VERSION = FAQ_CORPUS_VERSION;
