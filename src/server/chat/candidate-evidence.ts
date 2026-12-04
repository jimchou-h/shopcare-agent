import type { FaqEntry } from '../faq/corpus.js';
import { findQuestionTopics } from '../faq/candidates.js';
import { normalizeQuestion, splitQuestionClauses } from '../faq/retrieve.js';
import type { EvidenceReasonCode } from '../tracing/index.js';

/**
 * 候选链路的证据选择。
 *
 * 旧的语义门禁用规则检索结果、主题词与分差否决召回；候选链路改为：
 * 先看重排后的有限候选能否支持用户原问，再交给模型与既有校验复核引用和事实。
 * 分数只决定候选顺序，不单独否决已经召回且适用的条款。
 */

/** 交给模型的条款预算；与生成阶段既有的五条上限一致。 */
const CANDIDATE_BUDGET = 5;

export interface CandidateEvidenceSelection {
  entries: FaqEntry[];
  /** 可作为引用白名单的条款 ID；只包含真正交给模型的条款。 */
  allowedEntryIds: string[];
  /** 无可用证据时的稳定原因；有候选时不填。 */
  reason?: EvidenceReasonCode;
}

function entryText(entry: FaqEntry): string {
  return normalizeQuestion([entry.title, ...entry.questions, ...entry.keywords, entry.excerpt].join(' '));
}

/** 「怎么算 / 多久」这类问法在每条示例问法里都出现，不能算作政策支撑。 */
const GENERIC_BIGRAMS: ReadonlySet<string> = new Set([
  '怎么', '么算', '什么', '多少', '多久', '怎样', '哪些', '可以', '是否', '要求',
  '申请', '有效', '是多'
]);

/** 短泛词在无关条款里也常见，不能单凭它给候选背书。 */
const GENERIC_KEYWORDS: ReadonlySet<string> = new Set([
  '期限', '条件', '运费', '邮费', '谁出', '谁承担', '几天', '多久', '天内', '流程'
]);

function bigrams(text: string): Set<string> {
  const result = new Set<string>();
  for (let index = 0; index < text.length - 1; index += 1) {
    const gram = text.slice(index, index + 2);
    if (!GENERIC_BIGRAMS.has(gram)) {
      result.add(gram);
    }
  }
  return result;
}

/**
 * 原问与条款是否有最低限度的字面支撑。
 *
 * 同义扩展只用于召回，不能凭空给无依据问题背书：这里要求原问命中条款关键词，
 * 或与标题、示例问法、原文有两处以上共同汉字组。判据只用于筛候选，
 * 具体政策事实仍由模型引文与 `validateGeneration` 复核。
 */
function hasMinimalSupport(question: string, entry: FaqEntry): boolean {
  const normalizedQuestion = normalizeQuestion(question);
  const distinctiveKeyword = entry.keywords.some((keyword) => {
    if (keyword.length < 3 || GENERIC_KEYWORDS.has(keyword)) {
      return false;
    }
    return normalizedQuestion.includes(normalizeQuestion(keyword));
  });
  if (distinctiveKeyword) {
    return true;
  }
  const questionBigrams = bigrams(normalizedQuestion);
  const entryBigrams = bigrams(entryText(entry));
  let overlap = 0;
  for (const gram of questionBigrams) {
    if (entryBigrams.has(gram)) {
      overlap += 1;
      if (overlap >= 2) {
        return true;
      }
    }
  }
  return false;
}

/** 分句里明确否定某主题、又不是在问资格时，该条款不能作为答案。 */
function negatesTopic(question: string, topic: string): boolean {
  const normalizedTopic = normalizeQuestion(topic);
  return splitQuestionClauses(question).some((clause) => {
    const index = clause.indexOf(normalizedTopic);
    if (index < 0) {
      return false;
    }
    const before = clause.slice(0, index);
    const negated = /(?:不想|不打算|不要|不用|不需要|不支持|不能|无法|没打算|并非|不是)(?:再|继续)?$/u.test(before);
    const asks = /(?:是否|能否|可否|能不能|可不可以|会不会|是不是)/u.test(clause) ||
      /(?:吗|呢|吧|么)$/u.test(clause);
    return negated && !asks;
  });
}

/**
 * 从原问里保守推断业务主题。
 *
 * 只识别明确的售后动作说法，用来补足「换的货」这类没有连续写成「换货」的同义表达；
 * 推断不到就保持空集，绝不根据检索候选反推主题给无区分条件的问题背书。
 */
const TOPIC_PHRASES: ReadonlyArray<{ topic: string; pattern: RegExp }> = [
  { topic: '换货', pattern: /换的货|换了货|换货|换一件|换一个/u },
  { topic: '退货', pattern: /退货|退了货|退回|退掉/u },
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
 * 退款诉求的可区分线索及权重。
 *
 * 阶段词只作为排序与适用性信号：同一条问句可能同时带「发起」和「到账」，
 * 单凭任一词锁一条 FAQ 会把原路退款、部分退款等相邻政策排除在候选之外。
 * 这里按条款原文中的线索与用户原问的重合度评分，分数只决定哪些候选进入白名单。
 */
const REFUND_INTENT_CUES: ReadonlyArray<{ pattern: RegExp; weight: number }> = [
  { pattern: /验收/u, weight: 2 },
  { pattern: /发起/u, weight: 1 },
  { pattern: /到账/u, weight: 2 },
  { pattern: /跨境/u, weight: 2 },
  { pattern: /原路/u, weight: 2 },
  { pattern: /收款账户/u, weight: 2 },
  { pattern: /银行卡/u, weight: 2 },
  { pattern: /提现/u, weight: 2 },
  { pattern: /一部分/u, weight: 2 },
  { pattern: /部分/u, weight: 2 },
  { pattern: /配件/u, weight: 2 },
  { pattern: /缺失/u, weight: 1 },
  { pattern: /扣除/u, weight: 2 },
  { pattern: /金额/u, weight: 1 },
  { pattern: /退回/u, weight: 1 }
];

/** 被顾客明确否定的诉求不参与定位；正向问法保持原样。 */
function stripNegatedRefundCues(question: string): string {
  return normalizeQuestion(question).replace(
    /(?:不是问|不问|不是说|不是|并非|别问|没问|不谈|不关心)(?:退款)?(?:原路|原支付账户|收款账户|银行卡|提现|到账|发起|部分退款|部分退货)/gu,
    ''
  );
}

/** 条款标题与关键词定义它真正支持的诉求；摘录里的顺带措辞不算诉求。 */
function entryIntentText(entry: FaqEntry): string {
  return normalizeQuestion([entry.title, ...entry.keywords].join(' '));
}

/** 条款诉求与用户原问在退款诉求上的重合度；0 表示没有可区分的退款诉求。 */
function refundIntentScore(question: string, entry: FaqEntry): number {
  const asked = stripNegatedRefundCues(question);
  const supported = entryIntentText(entry);
  let score = 0;
  for (const { pattern, weight } of REFUND_INTENT_CUES) {
    if (pattern.test(asked) && pattern.test(supported)) {
      score += weight;
    }
  }
  return score;
}

/**
 * 回退前单独复核条款是否真的回答原问。
 *
 * 退款问句若没有可区分的诉求线索，即使本轮只剩一条相近候选，
 * 也不能把它当成确定性结论；其它主题沿用调用方已有的支撑判断。
 */
export function entryAppliesToQuestion(question: string, entry: FaqEntry): boolean {
  if (/退款|退钱/u.test(normalizeQuestion(question))) {
    return refundIntentScore(question, entry) > 0;
  }
  return true;
}

/**
 * 从重排后的候选中选出可交给模型的条款。
 *
 * 排名靠前的候选只支持相近政策、原问否定该主题、多个主题混在一起或缺少字面支撑时，
 * 返回稳定原因让调用方澄清；不再因为规则检索判歧义或分差不足而拒绝全部候选。
 */
export function selectCandidateEvidence(
  question: string,
  ranked: readonly { id: string }[],
  corpus: readonly FaqEntry[]
): CandidateEvidenceSelection {
  const entries = ranked
    .slice(0, CANDIDATE_BUDGET)
    .map((candidate) => corpus.find((entry) => entry.id === candidate.id))
    .filter((entry): entry is FaqEntry => !!entry);
  if (entries.length === 0) {
    return { entries: [], allowedEntryIds: [], reason: 'no_candidate' };
  }

  const explicitTopics = findQuestionTopics(question, corpus);
  if (explicitTopics.length > 1) {
    return { entries: [], allowedEntryIds: [], reason: 'ambiguous_request' };
  }
  const topic = explicitTopics[0] ?? inferTopic(question, corpus);
  const hasExplicitTopic = explicitTopics.length === 1;
  // 退款诉求按条款内容与问法的重合度筛选；跨主题条款（如退货退款时限）同样可用。
  // 分数只挑出更能回答该诉求的条款，单个阶段词不再排除原路退款或部分退款。
  const intentScores = new Map(entries.map((entry) => [entry.id, refundIntentScore(question, entry)]));
  const bestIntentScore = Math.max(...intentScores.values());
  const hasRefundIntent = bestIntentScore > 0;

  const eligible = entries.filter((entry) => {
    if (hasRefundIntent) {
      if (intentScores.get(entry.id)! < bestIntentScore) {
        return false;
      }
    } else if (topic && entry.topic !== topic) {
      return false;
    }
    if (!hasExplicitTopic && negatesTopic(question, entry.topic)) {
      return false;
    }
    return hasMinimalSupport(question, entry);
  });
  if (eligible.length === 0) {
    return { entries: [], allowedEntryIds: [], reason: 'insufficient_support' };
  }
  // 原问既没有明确主题也推断不出业务动作时，跨主题的相近条款不能同时进白名单：
  // 「运费谁承担」可能是换货也可能是退货，必须由顾客补充条件后再定位条款。
  if (!topic && new Set(eligible.map((entry) => entry.topic)).size > 1) {
    return { entries: [], allowedEntryIds: [], reason: 'ambiguous_request' };
  }

  return {
    entries: eligible,
    allowedEntryIds: eligible.map((entry) => entry.id)
  };
}
