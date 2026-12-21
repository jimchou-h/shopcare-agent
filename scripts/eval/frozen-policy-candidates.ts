import {
  entryAppliesToQuestion,
  focusedMatters,
  hasMinimalSupport,
  hasUnsupportedRefundMatter,
  isRefundQuestion,
  negatesTopic,
  refundMatterScore,
  type CandidateEvidenceSelection
} from '../../src/server/chat/candidate-evidence.js';
import { findQuestionTopics } from '../../src/server/faq/candidates.js';
import type { FaqEntry } from '../../src/server/faq/corpus.js';
import { normalizeQuestion } from '../../src/server/faq/retrieve.js';
import type { PolicyCandidateSelection } from '../../src/server/policy/collect-candidates.js';
import type { EvidenceReasonCode } from '../../src/server/tracing/index.js';

const FROZEN_CANDIDATE_BUDGET = 5;

/**
 * 从原问里保守推断业务主题。
 *
 * 只识别明确的售后动作说法，用来补足「换的货」这类没有连续写成「换货」的同义表达；
 * 推断不到就保持空集，绝不根据检索候选反推主题给无区分条件的问题背书。
 */
const TOPIC_PHRASES: ReadonlyArray<{ topic: string; pattern: RegExp }> = [
  { topic: '换货', pattern: /换的货|换了货|换货|换一件|换一个/u },
  { topic: '退货', pattern: /退货|退了货|退回|退掉|还能退|能退|退吗|可以退/u },
  { topic: '退款', pattern: /退款|退钱/u },
  // 改地址优先于配送：包裹已在途的问题仍可能是在问改派，动作比运输状态更具体。
  { topic: '改地址', pattern: /改地址|收件地址|改派/u },
  { topic: '配送', pattern: /发货|发出|配送|物流|包裹|快递|代收|拒收|送达|路上|途中|签收/u },
  { topic: '保修', pattern: /保修|维修|故障/u }
];

function inferTopic(question: string, corpus: readonly FaqEntry[]): string | undefined {
  const normalized = normalizeQuestion(question);
  const known = new Set(corpus.map((entry) => entry.topic));
  for (const { topic, pattern } of TOPIC_PHRASES) {
    if (known.has(topic) && pattern.test(normalized)) {
      return topic;
    }
  }
  return undefined;
}

/**
 * 冻结提交 `5827e44` 的候选筛选行为，仅供 A/B/C 对照里的旧影子路线使用。
 *
 * 这里保留当时的主题、事项、分差和字面支撑门禁；新链路不得调用它。
 */
function selectCandidateEvidenceFrozen(
  question: string,
  ranked: ReadonlyArray<{ id: string }>,
  corpus: readonly FaqEntry[]
): Pick<CandidateEvidenceSelection, 'entries' | 'allowedEntryIds' | 'reason'> {
  const entries = ranked
    .slice(0, FROZEN_CANDIDATE_BUDGET)
    .map((candidate) => corpus.find((entry) => entry.id === candidate.id))
    .filter((entry): entry is FaqEntry => !!entry);
  const frozenResult = (
    reason: EvidenceReasonCode | undefined,
    selected: FaqEntry[] = []
  ): Pick<CandidateEvidenceSelection, 'entries' | 'allowedEntryIds' | 'reason'> => ({
    entries: selected,
    allowedEntryIds: selected.map((entry) => entry.id),
    ...(reason ? { reason } : {})
  });
  if (entries.length === 0) {
    return frozenResult('no_candidate');
  }

  const explicitTopics = findQuestionTopics(question, corpus);
  if (explicitTopics.length > 1) {
    return frozenResult('ambiguous_request');
  }
  const topic = explicitTopics[0] ?? inferTopic(question, corpus);
  const hasExplicitTopic = explicitTopics.length === 1;
  const focus = focusedMatters(question);
  const refundQuestion = isRefundQuestion(question);
  if ((focus || refundQuestion) && hasUnsupportedRefundMatter(question, corpus)) {
    return frozenResult('insufficient_support');
  }
  const byMatter = !!focus || refundQuestion;
  const matterScores = byMatter
    ? new Map(entries.map((entry) => [entry.id, refundMatterScore(question, entry)]))
    : undefined;
  const bestMatterScore = matterScores ? Math.max(...matterScores.values()) : 0;

  const eligible = entries.filter((entry) => {
    if (byMatter) {
      if (!entryAppliesToQuestion(question, entry, corpus)) {
        return false;
      }
      if (matterScores!.get(entry.id)! < bestMatterScore) {
        return false;
      }
      if (topic && entry.topic !== topic && !(refundQuestion && entry.topic === '退货')) {
        return false;
      }
      if (!topic && focus?.[0]?.name === 'shippingFee') {
        const genericFee = /包邮|多少钱|收取|收|怎么算/u.test(normalizeQuestion(question));
        if (!genericFee || entry.topic !== '配送') {
          return false;
        }
      }
    } else if (topic && entry.topic !== topic) {
      return false;
    }
    if (!hasExplicitTopic && negatesTopic(question, entry.topic)) {
      return false;
    }
    return hasMinimalSupport(question, entry) || (!!focus && matterScores!.get(entry.id)! > 0);
  });
  if (eligible.length === 0) {
    return frozenResult('insufficient_support');
  }
  if (
    !topic &&
    focus?.[0]?.name !== 'condition' &&
    new Set(eligible.map((entry) => entry.topic)).size > 1
  ) {
    return frozenResult('ambiguous_request');
  }
  return frozenResult(undefined, eligible);
}

/** 历史对照同时固定原精排范围与候选选择语义。 */
export const FROZEN_POLICY_CANDIDATE_SELECTION: PolicyCandidateSelection = {
  rerankPool: FROZEN_CANDIDATE_BUDGET,
  select: selectCandidateEvidenceFrozen
};
