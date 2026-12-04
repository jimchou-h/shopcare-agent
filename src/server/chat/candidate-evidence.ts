import { FAQ_CORPUS, type FaqEntry } from '../faq/corpus.js';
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
  '申请', '有效', '是多', '么办', '了怎', '办无'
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
 * 退款诉求按「问的是什么事项」分类，而不是按任意重合词判断。
 *
 * 「跨境」只是到账时限的修饰语，出现它并不能让到账条款回答手续费问题；
 * 每个事项都要同时满足用户问法与条款标题/关键词，才认为条款适用。
 */
interface RefundMatter {
  name: string;
  /** global 对所有问题生效；refund 只在明确问退款动作时生效。 */
  scope: 'global' | 'refund';
  /** 背景里出现也算该事项，例如「退款到账后」提到了到账。 */
  asked: RegExp;
  /** 明确在问该事项时才用；按问句里的位置选择，而不是按数组顺序。 */
  focus?: RegExp;
  supported: RegExp;
  weight: number;
}

// 焦点事项排在前面：同一句里「到账」是背景、「会收服务费吗」才是问题时按收费处理。
const REFUND_MATTERS: readonly RefundMatter[] = [
  // 语料没有收费政策：问到它就没有任何条款适用，背景词不能改变这一结论。
  {
    name: 'fee',
    scope: 'global',
    asked: /手续费|服务费|收费|费用|扣费/u,
    focus: /手续费|服务费|收费|费用|扣费|会收.{0,4}吗|要收.{0,4}吗/u,
    supported: /(?!) /u,
    weight: 0
  },
  {
    name: 'condition',
    scope: 'global',
    asked: /保持什么状态|什么状态|需要保持|原包装|包装|赠品|配件|附件|完好|拆封|吊牌|二次销售/u,
    focus: /保持什么状态|什么状态|需要保持|保持完好|原包装|包装.{0,6}(?:要求|保留|齐全)|赠品.{0,6}(?:要求|齐全|少)|配件.{0,6}(?:要求|齐全)|附件.{0,6}(?:要求|齐全)|完好|拆封|吊牌|二次销售/u,
    supported: /退货商品条件|退货条件|换货商品条件|换货条件/u,
    weight: 3
  },
  {
    name: 'shippingFee',
    scope: 'global',
    asked: /运费|邮费|包邮|报销/u,
    focus: /运费|邮费|包邮|报销/u,
    supported: /运费|邮费|包邮/u,
    weight: 2
  },
  {
    name: 'deduction',
    scope: 'refund',
    asked: /部分|一部分|配件|缺失|扣除|金额|价值/u,
    focus: /部分退款|配件|扣除|金额怎么算|价值/u,
    supported: /部分退款|部分退货|配件缺失|扣除/u,
    weight: 2
  },
  {
    name: 'route',
    scope: 'refund',
    asked: /原路|收款账户|银行卡|提现|退到哪里|退到/u,
    focus: /原路|收款账户|银行卡|提现|退到哪里|退到/u,
    supported: /退款原路|原路退回|收款账户|提现/u,
    weight: 2
  },
  {
    name: 'arrival',
    scope: 'refund',
    asked: /到账|多久到账/u,
    focus: /到账|多久到账|什么时候到账/u,
    supported: /退款到账|多久到账|退款时间|跨境/u,
    weight: 3
  },
  {
    name: 'initiate',
    scope: 'refund',
    asked: /验收|发起|签收后|退货后/u,
    focus: /几天内发起|验收.{0,10}发起|把退款发起|发起退款时限|多久.{0,4}发起|退款.{0,6}发起/u,
    supported: /退货退款|退款时限|多久退款|验收/u,
    weight: 1
  }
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

function isRefundQuestion(question: string): boolean {
  // 只有退款动作或明确的发起诉求才进入退款事项判断；
  // 「到账」「原路」「验收」单独出现时只是运费、配送或签收的背景词。
  const asked = stripNegatedRefundCues(question);
  return /退款|退钱|退货退款|发起/u.test(asked);
}

/** 当前问句可用的事项：通用事项始终可用，退款事项只在退款问句里可用。 */
function activeMatters(question: string): readonly RefundMatter[] {
  const refund = isRefundQuestion(question);
  return REFUND_MATTERS.filter((matter) => matter.scope === 'global' || refund);
}

/**
 * 用户明确在问的事项。
 *
 * 多个事项同时出现时取问句里最后出现的一个：那是顾客最终落到的诉求，
 * 而「到账」「验收」等前置成分通常只是背景。
 */
function focusedMatters(question: string): readonly RefundMatter[] | undefined {
  const asked = stripNegatedRefundCues(question);
  let chosen: RefundMatter | undefined;
  let position = -1;
  for (const matter of activeMatters(question)) {
    const match = matter.focus?.exec(asked);
    if (match && match.index >= position) {
      chosen = matter;
      position = match.index;
    }
  }
  return chosen ? [chosen] : undefined;
}

/** 条款诉求与用户原问在事项上的重合度；0 表示条款回答不了本题事项。 */
function refundMatterScore(question: string, entry: FaqEntry): number {
  const asked = stripNegatedRefundCues(question);
  const supported = entryIntentText(entry);
  const matters = focusedMatters(question) ?? activeMatters(question);
  let score = 0;
  for (const matter of matters) {
    if (matter.asked.test(asked) && matter.supported.test(supported)) {
      score += matter.weight;
    }
  }
  return score;
}

/** 问到了语料没有的事项（如手续费）时，任何条款都不能充当证据。 */
function hasUnsupportedRefundMatter(question: string, corpus: readonly FaqEntry[]): boolean {
  const asked = stripNegatedRefundCues(question);
  const matters = focusedMatters(question) ?? activeMatters(question);
  return matters.some(
    (matter) =>
      matter.asked.test(asked) &&
      !corpus.some((entry) => matter.supported.test(entryIntentText(entry)))
  );
}

/**
 * 生成与回退共用的事项适用性判据。
 *
 * 通用事项（收费、商品状态）对所有问句生效；退款事项只在明确问退款时生效。
 * 仅有修饰词或背景词重合不算适用。
 */
export function entryAppliesToQuestion(
  question: string,
  entry: FaqEntry,
  corpus: readonly FaqEntry[] = FAQ_CORPUS
): boolean {
  const focus = focusedMatters(question);
  if (!focus && !isRefundQuestion(question)) {
    return true;
  }
  if (hasUnsupportedRefundMatter(question, corpus)) {
    return false;
  }
  return refundMatterScore(question, entry) > 0;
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
  // 问句焦点优先于主题过滤：背景词（验收、签收、到账）不能把包装、收费等诉求
  // 导向退款时限条款。生成与回退随后复用 entryAppliesToQuestion 再核对一次。
  const focus = focusedMatters(question);
  const refundQuestion = isRefundQuestion(question);
  if ((focus || refundQuestion) && hasUnsupportedRefundMatter(question, corpus)) {
    return { entries: [], allowedEntryIds: [], reason: 'insufficient_support' };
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
      // 明确主题仍要约束跨主题条款；退款链路的「退货退款时限」是唯一例外。
      if (topic && entry.topic !== topic && !(refundQuestion && entry.topic === '退货')) {
        return false;
      }
      // 没有明确售后主题时，只有包邮/收费金额这类通用运费问题才用配送条款回答；
      // 「运费谁承担」仍可能属于换货或退货，继续要求补充条件。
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
    // 焦点已经确认条款支持该事项时，不再要求原问凑够两个字面二元组。
    return hasMinimalSupport(question, entry) || (!!focus && matterScores!.get(entry.id)! > 0);
  });
  if (eligible.length === 0) {
    return { entries: [], allowedEntryIds: [], reason: 'insufficient_support' };
  }
  // 没有焦点也没有明确主题时，跨主题的相近条款不能同时进白名单：
  // 「运费谁承担」可能是换货也可能是退货，必须由顾客补充条件后再定位条款。
  if (
    !topic &&
    focus?.[0]?.name !== 'condition' &&
    new Set(eligible.map((entry) => entry.topic)).size > 1
  ) {
    return { entries: [], allowedEntryIds: [], reason: 'ambiguous_request' };
  }

  return {
    entries: eligible,
    allowedEntryIds: eligible.map((entry) => entry.id)
  };
}
