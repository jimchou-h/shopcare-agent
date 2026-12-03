import type { FailureCategory } from './contracts.js';

/**
 * 政策问答的失败阶段。
 *
 * 按最早出现的可验证偏差归因：先看正确条款是否进入候选，再看是否排在可用范围，
 * 其次看证据判定是否拒绝，最后才看引用与关键事实。阶段只用于评测报告，
 * 不进入对外响应，避免把内部排名与门禁细节暴露给顾客。
 */
export type PolicyFailureStage = 'recall' | 'ranking' | 'evidence' | 'final';

export const POLICY_FAILURE_STAGES: readonly PolicyFailureStage[] = [
  'recall',
  'ranking',
  'evidence',
  'final'
];

/** 逐题可核对的诊断摘要：只保留条款 ID、稳定原因与路线，不含问句或回答正文。 */
export interface PolicyDiagnosis {
  stage: PolicyFailureStage;
  reason: string;
  candidates: string[];
  route: string;
  degraded: boolean;
  evidenceReason?: string;
}

export interface PolicyDiagnosisInput {
  expectAnswered: boolean;
  expectedIds: readonly string[];
  keyFacts: readonly string[];
  status: string;
  evidenceId?: string;
  candidates: readonly string[];
  keyFactsMatched: boolean;
  evidenceReason?: string;
}

export interface PolicyDiagnosisResult {
  stage: PolicyFailureStage | null;
  reason: string | null;
  failureCategory: FailureCategory | null;
}

/** 命中前五个候选才算回答阶段可用；与 Hit@5 的报告口径保持一致。 */
const USABLE_CANDIDATE_DEPTH = 5;

/**
 * 按阶段给出稳定归因。
 *
 * 已经答复的题先核对引用与关键事实；仍未答复时才按候选名次归因：
 * 正确条款不在候选里是召回问题，在候选但排在前五之外是排序问题，
 * 已进入前五却没答则是证据判定拒绝。无答案题的误答单独记为最终失败。
 */
export function diagnosePolicyOutcome(input: PolicyDiagnosisInput): PolicyDiagnosisResult {
  if (!input.expectAnswered) {
    return input.status === 'answered'
      ? { stage: 'final', reason: 'false_answer', failureCategory: 'answer_unexpected' }
      : { stage: null, reason: null, failureCategory: null };
  }

  // 已经给出答复时，引用与事实就是最早能验证的偏差；候选名次只用于解释未答复的题。
  // 观测器缺失导致 candidates 为空，也不能把回答正确的题倒推成召回失败。
  if (input.status === 'answered') {
    if (!input.evidenceId || !input.expectedIds.includes(input.evidenceId)) {
      return { stage: 'final', reason: 'wrong_citation', failureCategory: 'final_citation' };
    }
    if (!input.keyFactsMatched) {
      return { stage: 'final', reason: 'key_fact_missing', failureCategory: 'final_fact' };
    }
    return { stage: null, reason: null, failureCategory: null };
  }

  const rank = input.candidates.findIndex((id) => input.expectedIds.includes(id));
  if (rank < 0) {
    return {
      stage: 'recall',
      reason: 'expected_evidence_not_in_candidates',
      failureCategory: 'recall_miss'
    };
  }
  if (rank >= USABLE_CANDIDATE_DEPTH) {
    return {
      stage: 'ranking',
      reason: 'expected_evidence_below_top5',
      failureCategory: 'ranking_miss'
    };
  }
  return {
    stage: 'evidence',
    reason: input.evidenceReason ?? 'evidence_rejected',
    failureCategory: 'evidence_rejected'
  };
}
