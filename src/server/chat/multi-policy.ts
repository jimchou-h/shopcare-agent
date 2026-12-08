import type { PolicyItem, PolicyItemId, MultiPolicyResponse } from '../../shared/chat.js';
import {
  DeepSeekError,
  type DeepSeekGeneration,
  type EvidenceCandidate,
  type MultiGeneration
} from '../deepseek/client.js';
import { FAQ_CORPUS, POLICY_CAPABILITIES, type FaqEntry } from '../faq/corpus.js';
import { entryAnswersQuestion } from '../faq/retrieve.js';
import type { RequestTrace } from '../tracing/index.js';
import type { AnswerChatDeps } from './answer-question.js';
import { collectGenerationCandidates } from './answer-question.js';
import { confirmedConditionsAllow } from './candidate-evidence.js';
import { validateGeneration } from './validate-generation.js';
import {
  itemQuestionText,
  labelForItem,
  type GroundedCondition,
  type PlannedItem
} from '../policy-intent/multi-plan.js';
import type { VerifiedIntent } from '../policy-intent/types.js';

/**
 * 同轮双诉求编排。
 *
 * 每项独立召回，但只有一次共享生成调用。任何子项的失败都只落到自己的结果上；
 * 共享调用整体异常时保留已完成项，受影响项给出可重试的稳定原因。
 */

export interface MultiPolicyRuntime {
  enabled: boolean;
  /** 单项检索等待上限；超时只影响该项。 */
  retrievalTimeoutMs?: number;
}

export interface MultiPolicyContext {
  items: [PlannedItem, PlannedItem];
  sharedConditions: GroundedCondition[];
  question: string;
}

interface ItemEvidence {
  id: PolicyItemId;
  item: PlannedItem;
  labels: string;
  question: string;
  verified: VerifiedIntent;
  entries: FaqEntry[];
  allowedEntryIds: string[];
  candidateIds: string[];
  failed?: Extract<PolicyItem, { status: 'unavailable' }>;
}

const MESSAGES = {
  no_evidence: '现有政策依据不足以回答这个问题。',
  capability_missing: '这项问题暂无适用的政策依据，请补充具体条件。',
  missing_context: '现有政策依据不足以回答这个问题，请补充具体条件。',
  invalid_evidence: '引用未能通过核验，请补充更具体的信息或稍后重试。',
  retrieval_timeout: '查询政策依据超时，请重试。',
  retrieval_unavailable: '政策依据查询暂不可用，请重试。',
  generation_timeout: '生成答复超时，请稍后重试。',
  generation_unavailable: '生成服务暂时不可用，请稍后重试。',
  invalid_generation: '答复格式有误，请重试。',
  invalid_item: '本项答复未能校验，请重试。'
} as const;

function unavailable(id: PolicyItemId, label: string, reason: Extract<PolicyItem, { status: 'unavailable' }>['reason']): Extract<PolicyItem, { status: 'unavailable' }> {
  return { id, label, status: 'unavailable', reason, message: MESSAGES[reason] };
}

function insufficient(
  id: PolicyItemId,
  label: string,
  reason: Extract<PolicyItem, { status: 'insufficient_evidence' }>['reason']
): Extract<PolicyItem, { status: 'insufficient_evidence' }> {
  return { id, label, status: 'insufficient_evidence', reason, message: MESSAGES[reason] };
}

function withConditions(item: PlannedItem, sharedConditions: readonly GroundedCondition[]): VerifiedIntent {
  const base = item.verified;
  if (base.intent.state !== 'resolved' || sharedConditions.length === 0) {
    return base;
  }
  const existing = base.intent.conditions.map((condition) => condition.source.quote);
  const added = sharedConditions.filter(
    (condition) => !existing.includes(condition.source.quote)
  );
  if (added.length === 0) {
    return base;
  }
  return {
    ...base,
    intent: {
      ...base.intent,
      conditions: [...base.intent.conditions, ...added]
    }
  };
}

/**
 * 本项可引用的条款：能力声明按事项限定，声明之外还允许能直接回答该项问题的条款。
 * 这一步只约束引用归属，不用关键词单独否决候选或替模型判定政策质量。
 */
function relevantToItem(entry: FaqEntry, verified: VerifiedIntent, question: string): boolean {
  const intent = verified.intent;
  if (intent.state !== 'resolved') {
    return true;
  }
  const declared = POLICY_CAPABILITIES.filter(
    (capability) =>
      capability.topic === intent.topic.value &&
      capability.matter === intent.matter.value
  );
  if (declared.length === 0) {
    return true;
  }
  if (declared.some((capability) => capability.clauseId === entry.id)) {
    return true;
  }
  return entryAnswersQuestion(entry, question);
}

function evidenceCandidates(entries: readonly FaqEntry[]): EvidenceCandidate[] {
  return entries.map((entry) => ({
    faqId: entry.id,
    title: entry.title,
    questionExamples: [...entry.questions],
    excerpt: entry.excerpt
  }));
}

/** 超时只让该子项失败；迟到的检索结果不会再改写已导出的答复。 */
async function retrieveItem(
  text: string,
  deps: AnswerChatDeps,
  trace: RequestTrace,
  timeoutMs: number
): Promise<{ entries: FaqEntry[]; candidateIds: string[] }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const collected = await Promise.race([
      collectGenerationCandidates(text, deps.corpus ?? [], deps, {
        retrievalMs: 0,
        retrievalEndedAt: 0,
        gateMs: 0
      }),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('retrieval_timeout')), timeoutMs);
      })
    ]);
    return { entries: collected.entries, candidateIds: collected.route.candidates };
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
    void trace;
  }
}

function generationReason(reason: 'timeout' | 'unavailable' | 'invalid_response' | 'auth' | 'quota'): Extract<PolicyItem, { status: 'unavailable' }>['reason'] {
  return reason === 'timeout' ? 'generation_timeout' : 'generation_unavailable';
}

function answerFromGeneration(
  item: ItemEvidence,
  generation: MultiGeneration | undefined,
  trace: RequestTrace
): PolicyItem {
  if (!generation) {
    return unavailable(item.id, item.labels, 'generation_unavailable');
  }
  const matches = generation.items.filter((entry) => entry.id === item.id);
  if (matches.length !== 1) {
    return unavailable(item.id, item.labels, 'invalid_item');
  }
  const found = matches[0]!;
  if (found.status === 'insufficient_evidence') {
    const reason = found.reason === 'policy_detail_not_specified' ? 'missing_context' : 'no_evidence';
    trace.addSpan(
      'evidence.decision',
      { itemId: item.id, decision: 'clarify', itemReason: reason },
      0
    );
    return insufficient(item.id, item.labels, reason);
  }
  if (!item.allowedEntryIds.includes(found.faqId)) {
    // 引用另一子项的候选（或语料外 ID）只否决本项，不牵连另一项。
    trace.addSpan(
      'evidence.decision',
      { itemId: item.id, decision: 'clarify', itemReason: 'invalid_evidence' },
      0
    );
    return insufficient(item.id, item.labels, 'invalid_evidence');
  }
  const validation = validateGeneration(
    found as DeepSeekGeneration,
    item.entries,
    item.allowedEntryIds
  );
  if (!validation.ok) {
    if (validation.problem === 'quote_mismatch' || validation.problem === 'unknown_candidate') {
      trace.addSpan(
        'evidence.decision',
        { itemId: item.id, decision: 'clarify', itemReason: 'invalid_evidence' },
        0
      );
      return insufficient(item.id, item.labels, 'invalid_evidence');
    }
    return unavailable(item.id, item.labels, 'invalid_generation');
  }
  trace.addSpan(
    'evidence.decision',
    { itemId: item.id, decision: 'accepted', evidenceId: validation.source.id },
    0
  );
  return {
    id: item.id,
    label: item.labels,
    status: 'answered',
    answer: validation.answer,
    source: validation.source,
    mode: 'generated'
  };
}

/**
 * 执行一个已校验的双诉求计划，返回始终含两项的结果。
 *
 * 调用前提：计划的范围与共享条件已经过 `verifyPolicyPlan` 校验；调用方负责记录
 * `chat.policy_plan` 阶段。生成调用最多一次，且只在至少一项有证据时发起。
 */
export async function runMultiPolicy(
  context: MultiPolicyContext,
  deps: AnswerChatDeps,
  trace: RequestTrace,
  runtime: MultiPolicyRuntime
): Promise<MultiPolicyResponse> {
  const corpus = deps.corpus ?? FAQ_CORPUS;
  const timeoutMs = runtime.retrievalTimeoutMs ?? 5_000;
  const items: ItemEvidence[] = await Promise.all(
    context.items.map(async (item) => {
      const text = itemQuestionText(item, context.sharedConditions);
      const verified = withConditions(item, context.sharedConditions);
      const base: ItemEvidence = {
        id: item.id,
        item,
        labels: labelForItem(item),
        question: text,
        verified,
        entries: [],
        allowedEntryIds: [],
        candidateIds: []
      };
      try {
        const retrieved = await retrieveItem(text, { ...deps, corpus }, trace, timeoutMs);
        const entries = retrieved.entries;
        trace.addSpan(
          'retrieval.candidates',
          {
            itemId: item.id,
            candidateIds: retrieved.candidateIds,
            candidateCount: retrieved.candidateIds.length
          },
          0
        );
        const allowedEntryIds = entries
          .filter((entry) =>
            confirmedConditionsAllow(entry, verified) && relevantToItem(entry, verified, text)
          )
          .map((entry) => entry.id);
        trace.addSpan(
          'evidence.selection',
          { itemId: item.id, candidateIds: allowedEntryIds, candidateCount: allowedEntryIds.length },
          0
        );
        return {
          ...base,
          entries,
          allowedEntryIds,
          candidateIds: entries.map((entry) => entry.id)
        };
      } catch (error) {
        const reason = error instanceof Error && error.message === 'retrieval_timeout'
          ? 'retrieval_timeout'
          : 'retrieval_unavailable';
        trace.addSpan('evidence.selection', { itemId: item.id, itemReason: reason }, 0);
        return { ...base, failed: unavailable(item.id, base.labels, reason) };
      }
    })
  );

  const ready = items.filter((item) => !item.failed && item.entries.length > 0);
  let generation: MultiGeneration | undefined;
  let generationFailure: Extract<PolicyItem, { status: 'unavailable' }>['reason'] | undefined;
  if (ready.length > 0) {
    if (!deps.generate?.generateMulti) {
      generationFailure = 'generation_unavailable';
    } else {
      const started = performance.now();
      trace.startSpan('generation.answer', {});
      try {
        generation = await deps.generate.generateMulti({
          items: ready.map((item) => ({
            id: item.id,
            question: item.question,
            candidates: evidenceCandidates(item.entries)
          }))
        });
        trace.addSpan(
          'generation.answer',
          {
            status: 'accepted',
            itemIds: ready.map((item) => item.id),
            modelInputCandidateIds: [...new Set(ready.flatMap((item) => item.candidateIds))]
          },
          performance.now() - started
        );
      } catch (error) {
        const reason = error instanceof DeepSeekError ? error.reason : 'unavailable';
        generationFailure = generationReason(reason);
        trace.addSpan(
          'generation.answer',
          { status: 'error', itemIds: ready.map((item) => item.id), generationReasonCode: reason },
          performance.now() - started,
          undefined,
          'failed'
        );
      }
    }
  }

  const byId = (id: PolicyItemId): ItemEvidence => items.find((item) => item.id === id)!;
  const resultItems = items.map((item) => {
    if (item.failed) {
      return item.failed;
    }
    if (item.entries.length === 0) {
      return insufficient(item.id, item.labels, 'no_evidence');
    }
    if (generationFailure) {
      return unavailable(item.id, item.labels, generationFailure);
    }
    return answerFromGeneration(byId(item.id), generation, trace);
  }) as [PolicyItem, PolicyItem];

  return { status: 'multi_policy', schemaVersion: 2, items: resultItems };
}
