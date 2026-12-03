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
 * 退款链路的阶段定位。
 *
 * 「退货退款」条款属于退款链路，却挂在「退货」主题下；只按主题过滤会把
 * 「验收后发起退款」的候选剔掉，只剩「退款到账」条款，模型答非所问。
 * 这里用明确的阶段词先把候选收窄到对应条款，再走既有支撑与引用校验。
 * 到账是退款的终点，优先于发起词，避免「发起退款后多久到账」落回发起条款。
 */
function refundStageFaqId(question: string): string | undefined {
  // 「我不是问到账，我问验收后几天发起」里的到账是被否定的引用，不能抢占阶段。
  // 只剥离带否定词的诉求；「发起退款后多久到账」的正向诉求保持原样。
  const negatedArrival = /(?:不是问|不问|不是说|不是|并非|别问|没问|不谈|不关心)(?:退款)?(?:到账|原路|原支付账户|收款账户|银行卡|提现)/gu;
  const normalized = normalizeQuestion(question).replace(negatedArrival, '');
  if (/到账|原路|收款账户|银行卡|提现/u.test(normalized)) {
    return 'faq-refund-timeline';
  }
  if (/验收|发起|签收后|退货后|退回/u.test(normalized)) {
    return 'faq-return-refund';
  }
  return undefined;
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
  // 退款链路按阶段收窄，允许「退货」条款服务退款诉求；其它主题继续按主题词过滤。
  const refundStage = refundStageFaqId(question);

  const eligible = entries.filter((entry) => {
    if (refundStage) {
      if (entry.id !== refundStage) {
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
