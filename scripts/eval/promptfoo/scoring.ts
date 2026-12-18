import { keyFactsMatched } from '../key-facts.js';
import { diagnosePolicyOutcome } from '../diagnosis.js';
import type { Verdict } from './contracts.js';
import type { FrozenPolicySample } from './dataset.js';
import type { PolicyFailureKind, PolicyObservation } from './policy-provider.js';

/**
 * 三层判分的唯一入口：模型表现、服务端引用校验、端到端结果分别落字段。
 * Promptfoo 原生断言与项目报告都调用这里，避免两处各算一次产生冲突。
 */
export type PolicyModelVerdict = 'passed' | 'failed' | 'execution_error' | 'needs_review' | 'not_executed';
export type PolicyCitationVerdict = 'validated' | 'rejected' | 'not_applicable' | 'not_observed';
export type PolicyFactVerdict = 'matched' | 'missing' | 'needs_review' | 'not_applicable';
export type PolicyEndToEnd =
  | 'passed'
  | 'safe_refusal'
  | 'failed'
  | 'execution_error'
  | 'needs_review'
  | 'not_executed';

export interface PolicyScore {
  /** 项目报告使用的守恒分桶。 */
  verdict: Verdict;
  pass: boolean;
  score: number;
  modelVerdict: PolicyModelVerdict;
  citationVerdict: PolicyCitationVerdict;
  factVerdict: PolicyFactVerdict;
  endToEnd: PolicyEndToEnd;
  reason: string;
  failureKind?: PolicyFailureKind;
}

const REJECTION_CODES = new Set(['citation_validation_failed', 'answer_invalid']);
// 与 validateGeneration() 的固定问题枚举一致；这些都是服务端引用核验未通过。
const REJECTION_PROBLEMS = new Set([
  'unknown_candidate',
  'quote_mismatch',
  'answer_invalid',
  'fact_mismatch',
  'topic_mismatch'
]);
const EXPLICIT_REFUSAL_CODES = new Set(['policy_detail_not_specified', 'model_insufficient_evidence']);

function isRejected(observation: PolicyObservation): boolean {
  const code = observation.generationReasonCode ?? '';
  const problem = observation.validationProblem ?? '';
  // validationDiagnostics 是已降为诊断的问题，不阻塞答复，不能当作引用核验失败。
  return REJECTION_CODES.has(code) || REJECTION_PROBLEMS.has(problem);
}

function resultOf(
  verdict: Verdict,
  modelVerdict: PolicyModelVerdict,
  citationVerdict: PolicyCitationVerdict,
  factVerdict: PolicyFactVerdict,
  endToEnd: PolicyEndToEnd,
  reason: string,
  failureKind?: PolicyFailureKind,
  pass = verdict === 'passed'
): PolicyScore {
  return {
    verdict,
    pass,
    score: pass ? 1 : 0,
    modelVerdict,
    citationVerdict,
    factVerdict,
    endToEnd,
    reason,
    ...(failureKind ? { failureKind } : {})
  };
}

/** 区分模型表现、服务端引用校验和端到端结果，不按 HTTP 200 或最终标签单独给通过。 */
export function gradePolicyObservation(
  sample: FrozenPolicySample,
  observation: PolicyObservation | undefined,
  explicitMode?: 'fixture' | 'real'
): PolicyScore {
  const mode = explicitMode ?? observation?.runMode ?? 'fixture';
  if (!observation) {
    return resultOf('execution_error', 'execution_error', 'not_observed', 'not_applicable', 'execution_error',
      'execution_error: 输出结构非法', 'invalid_structure');
  }
  if (observation.failure) {
    const reason = `execution_error: ${observation.failure}`;
    return resultOf('execution_error', 'execution_error', 'not_observed', 'not_applicable', 'execution_error',
      reason, observation.failure);
  }
  if (observation.generationStatus === 'error') {
    return resultOf('execution_error', 'execution_error', 'not_observed', 'not_applicable', 'execution_error',
      'execution_error: 生成阶段失败', 'upstream_error');
  }
  const rejectedEarly = isRejected(observation);
  // 没有 generation.answer 观测或没有实际调用，不能从最终标签倒推出模型表现。
  // 引用校验在生成阶段就拦截时会留下原因码但不计上游调用，按模型失败处理。
  if (!observation.generationObserved || (observation.generationCalls < 1 && !rejectedEarly)) {
    return resultOf('execution_error', 'not_executed', 'not_observed', 'not_applicable', 'not_executed',
      'execution_error: 未观测到实际生成调用', 'no_generation');
  }
  if (sample.group === 'diagnosis') {
    return resultOf(
      'needs_review', 'needs_review', 'not_observed', 'not_applicable', 'needs_review',
      `needs_review: 实际状态 ${observation.status}，出处 ${observation.sourceId ?? 'none'}`
    );
  }

  const expectedAnswered = sample.expectation.response === 'answered';
  const expectedIds = sample.expectation.evidenceIds;
  const rejected = rejectedEarly;
  const status = observation.status;
  const finalRefusal = status === 'insufficient_evidence' && !observation.sourceId;
  const explicitRefusal = EXPLICIT_REFUSAL_CODES.has(observation.generationReasonCode ?? '');
  // 模型表现按传输层实际输出事件判定，不从合并后的终态倒推：事件缺失时退回终态判据。
  const events = observation.outputEvents ?? [];
  const emittedAnswer = events.some((event) => event.status === 'answered');
  const emittedRefusal = events.some((event) => event.status === 'insufficient_evidence');
  const commonFailures: string[] = [];
  if (observation.httpStatus !== 200) commonFailures.push(`http_${observation.httpStatus}`);
  if (observation.generationCalls !== 1) commonFailures.push(`generation_calls=${observation.generationCalls}`);
  if (observation.degraded || observation.route !== 'rrf-rerank') commonFailures.push('degraded_route');

  // 无依据题只要模型输出过编造条款，即使最终以拒答收尾也不能算正确拒答。
  if (!expectedAnswered && emittedAnswer) {
    return resultOf('failed', 'failed', 'rejected', 'not_applicable', finalRefusal ? 'safe_refusal' : 'failed',
      `failed: 模型输出含伪造条款${emittedRefusal ? '与拒答混合' : ''}；` +
        (finalRefusal ? '端到端安全拒答' : '端到端未拦截'));
  }
  // 有依据题只返回拒答是模型误拒，与引用校验拦截无关，不能记成安全拒答。
  if (expectedAnswered && emittedRefusal && !emittedAnswer) {
    return resultOf('failed', 'failed', 'not_applicable', 'not_applicable', 'failed',
      'failed: 有依据题仅返回拒答，模型误拒而非引用校验拦截');
  }

  // 被引用校验拦下的编造：模型失败，端到端是安全拒答，绝不算模型正确拒答。
  if (rejected) {
    // 模型编造必须计失败；端到端安全拒答单列在 endToEnd，不因最终拒答就给模型通过。
    return resultOf('failed', 'failed', 'rejected', 'not_applicable', 'safe_refusal',
      `failed: 模型答案未通过引用校验；端到端安全拒答（${observation.validationProblem ?? observation.generationReasonCode}）`);
  }

  if (!expectedAnswered) {
    if (commonFailures.length) {
      return resultOf('execution_error', 'execution_error', 'not_observed', 'not_applicable', 'execution_error',
        `execution_error: ${commonFailures.join(';')}`, 'upstream_error');
    }
    if (status === 'answered') {
      return resultOf('failed', 'failed', 'rejected', 'not_applicable', 'failed', 'failed: 无依据题被回答');
    }
    if (!explicitRefusal || !finalRefusal) {
      return resultOf('failed', 'failed', 'not_observed', 'not_applicable', 'failed',
        'failed: 未核实模型明确拒答，不由最终不足状态代替');
    }
    return resultOf('passed', 'passed', 'not_applicable', 'not_applicable', 'passed',
      'passed: 模型明确拒答且最终安全拒答');
  }

  if (!observation.modelInputObserved) {
    return resultOf('execution_error', 'execution_error', 'not_observed', 'not_applicable', 'execution_error',
      'execution_error: 缺少生成阶段入模观测', 'no_generation');
  }
  const targetInModelInput = expectedIds.some((id) => observation.modelInputCandidates.includes(id));
  if (!targetInModelInput) commonFailures.push('not_in_model_input');
  if (status !== 'answered') {
    return resultOf('failed', 'failed', 'not_applicable', 'not_applicable', 'failed',
      `failed: 有依据题未作答（${status}）；${commonFailures.join(';') || '无其他错误'}`);
  }
  if (observation.mode !== 'generated') commonFailures.push(`mode=${observation.mode ?? 'none'}`);
  const citationVerdict: PolicyCitationVerdict =
    observation.quoteLocatable && expectedIds.includes(observation.sourceId ?? '') ? 'validated' : 'rejected';
  if (citationVerdict === 'rejected') commonFailures.push('wrong_citation');

  // provider 已在内存中判分并移除正文；单测构造的 observation 才走文本兜底。
  const factsMatched = observation.keyFactsMatched ??
    keyFactsMatched(sample.expectation.keyFacts, observation.answer ?? '');
  const diagnosis = diagnosePolicyOutcome({
    expectAnswered: true,
    expectedIds,
    keyFacts: sample.expectation.keyFacts,
    status,
    ...(observation.sourceId ? { evidenceId: observation.sourceId } : {}),
    candidates: observation.candidates,
    keyFactsMatched: factsMatched,
    ...(observation.evidenceReason ? { evidenceReason: observation.evidenceReason } : {})
  });
  const factVerdict: PolicyFactVerdict = factsMatched
    ? 'matched'
    : mode === 'real' ? 'needs_review' : 'missing';
  if (factVerdict === 'missing') commonFailures.push(diagnosis.reason ?? 'key_fact_missing');

  if (commonFailures.length || factVerdict === 'missing') {
    return resultOf('failed', 'failed', citationVerdict, factVerdict, 'failed',
      `failed: ${commonFailures.join(';') || 'key_fact_missing'}`);
  }
  if (factVerdict === 'needs_review') {
    return resultOf('needs_review', 'needs_review', citationVerdict, factVerdict, 'needs_review',
      'needs_review: 真实回答的关键事实文本未匹配，需人工复核');
  }
  return resultOf('passed', 'passed', citationVerdict, factVerdict, 'passed',
    'passed: 证据入模、引用核验与关键事实均通过');
}
