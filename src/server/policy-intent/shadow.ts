import {
  questionIntentSchema,
  singlePolicyPlanSchema,
  type Capability,
  type Matter,
  type PolicyObject,
  type QuestionIntent,
  type SinglePolicyPlan,
  type SourceSpan,
  type Topic,
  type VerifiedIntent
} from './types.js';
import { FAQ_CORPUS_VERSION, POLICY_CAPABILITIES, type FaqEntry } from '../faq/corpus.js';
import { findQuestionTopics } from '../faq/candidates.js';
import type { RequestTrace } from '../tracing/index.js';

/**
 * 单诉求影子链路。
 *
 * 这里只产出评测侧结论：原问重排保留、意图置信来源、事项适用性与回退资格。
 * 任何结果都不改写 HTTP 答复；生成与回退在 2.2 复用同一份适用性判据。
 */

export type ShadowStatus = 'skipped' | 'evaluated' | 'rejected';

export type ShadowReasonCode =
  | 'out_of_scope'
  | 'invalid_schema'
  | 'invalid_span'
  | 'no_capability'
  | 'capability_missing'
  | 'insufficient_support'
  | 'missing_objects'
  | 'missing_conditions'
  | 'shadow_error';

export interface ShadowVerdict {
  status: ShadowStatus;
  durationMs: number;
  retainedCandidateIds: string[];
  fallbackEligible: boolean;
  plan?: SinglePolicyPlan;
  reasonCode?: ShadowReasonCode;
  /** 简化影子丢弃无效提案时保留原因；不影响本次是否继续生成。 */
  proposalReason?: ShadowReasonCode;
  /**
   * 字面规则主题判定的诊断记录；不影响本轮是否继续生成。
   * 简化影子在规则未命中主题词时仍让模型结合原问与证据判断，仅记录该标记。
   */
  scopeByRule?: 'in_scope' | 'no_literal_topic';
  /** 只用于聚合报告；不进入 Trace。 */
  capabilityId?: string;
}

export interface IntentProposalInput {
  /** 脱敏后的实际问题文本；所有位置范围只按这份文本校验。 */
  question: string;
  candidates: readonly { faqId: string; title: string; excerpt: string }[];
}

/** 模型提案器由受控评测入口注入；输出必须先经严格 schema 与位置校验。 */
export interface IntentProposer {
  propose(input: IntentProposalInput): Promise<unknown>;
}

export interface ShadowIntentOptions {
  /** 默认关闭；普通生产路径不读取该开关。 */
  enabled: boolean;
  /** frozen 保持 5827e44 的旧影子；simplified 丢弃无效提案并继续按原问作答。 */
  profile?: 'frozen' | 'simplified';
  propose?: IntentProposer;
  observe?: (verdict: ShadowVerdict) => void;
}

export interface ShadowRunInput {
  question: string;
  candidates: readonly string[];
  corpus: readonly FaqEntry[];
  options?: ShadowIntentOptions;
  trace?: RequestTrace;
  now?: () => number;
}

const MATTER_TOPIC: Readonly<Record<Matter, Topic>> = {
  return_condition: 'return',
  refund_initiation: 'refund',
  refund_arrival: 'refund',
  refund_destination: 'refund',
  partial_refund: 'refund',
  refund_fee: 'refund'
};

/** 规则版事项线索：只认明确的单诉求问法，拿不准时保留 unknown。 */
const MATTER_CUES: ReadonlyArray<{ matter: Matter; pattern: RegExp }> = [
  { matter: 'refund_fee', pattern: /手续费|服务费|收费|费用/u },
  { matter: 'return_condition', pattern: /原包装|包装|配件|附件|赠品|完好|拆封|吊牌|二次销售/u },
  { matter: 'refund_destination', pattern: /原路|退到哪里|退到哪|收款账户|银行卡|提现/u },
  { matter: 'partial_refund', pattern: /部分退款|一部分退款|配件缺失|部分退货/u },
  { matter: 'refund_arrival', pattern: /到账/u },
  { matter: 'refund_initiation', pattern: /发起|验收无误|验收后/u }
];

const OBJECT_CUES: ReadonlyArray<{ object: PolicyObject; pattern: RegExp }> = [
  { object: 'packaging', pattern: /原包装|包装/u },
  { object: 'accessory', pattern: /配件|附件/u },
  { object: 'gift', pattern: /赠品/u },
  // 「退货」里的单字「货」不是对象诉求，只有明确的商品/货物说法才算。
  { object: 'item', pattern: /商品|货物|东西/u },
  { object: 'payment_account', pattern: /原路|收款账户|银行卡|提现/u },
  { object: 'refund', pattern: /退款/u },
  { object: 'fee', pattern: /手续费|服务费|费用/u }
];

function spanOf(text: string, quote: string): SourceSpan | undefined {
  const start = text.indexOf(quote);
  if (start < 0) {
    return undefined;
  }
  return { start, end: start + quote.length, quote };
}

/** 校验 UTF-16 半开区间确实落在给定文本上；供同轮多诉求计划复用。 */
export function validSpan(span: SourceSpan, text: string): boolean {
  if (!Number.isSafeInteger(span.start) || !Number.isSafeInteger(span.end)) {
    return false;
  }
  if (span.start < 0 || span.start >= span.end || span.end > text.length) {
    return false;
  }
  if (text.slice(span.start, span.end) !== span.quote) {
    return false;
  }
  // UTF-16 半开区间不能切断代理对；否则模型可以把半个码点伪装成引文。
  const first = text.charCodeAt(span.start);
  const before = span.start > 0 ? text.charCodeAt(span.start - 1) : 0;
  const last = text.charCodeAt(span.end - 1);
  const after = span.end < text.length ? text.charCodeAt(span.end) : 0;
  const isHigh = (code: number) => code >= 0xd800 && code <= 0xdbff;
  const isLow = (code: number) => code >= 0xdc00 && code <= 0xdfff;
  return !(isHigh(before) && isLow(first)) && !(isHigh(last) && isLow(after));
}

function validateIntentSpans(intent: QuestionIntent, text: string): ShadowReasonCode | undefined {
  const spans: SourceSpan[] = [intent.question, ...intent.background];
  if (intent.state === 'resolved') {
    spans.push(intent.topic.source, intent.matter.source, ...intent.objects.map((item) => item.source));
  }
  spans.push(...intent.conditions.map((item) => item.source));
  spans.push(...intent.negatedMatters.map((item) => item.source));
  if (!validSpan(intent.question, text) || intent.question.quote !== text) {
    return 'invalid_span';
  }
  return spans.every((span) => validSpan(span, text)) ? undefined : 'invalid_span';
}

/**
 * 问句明确属于退货或退款才进入影子；其余主题直接跳过。
 *
 * 「退货后多久发起退款」同时含退货与退款背景词，两者都属于同一售后链路，
 * 不能因为出现两个词就当成跨主题；换货、配送等主题与它们混在一起时才跳过。
 */
function inScope(question: string, corpus: readonly FaqEntry[]): boolean {
  const topics = findQuestionTopics(question, corpus);
  return topics.length > 0 && topics.every((topic) => topic === '退货' || topic === '退款');
}

function ruleIntent(question: string): QuestionIntent | undefined {
  // 先把被否定的事项从原问里剥离，再定位真正所问的事项。
  // 「不是问退款到账，问的是验收无误后多久发起退款」不能被「到账」抢占。
  const negatedMatters: QuestionIntent['negatedMatters'] = [];
  let positive = question;
  for (const cue of MATTER_CUES) {
    const negated = new RegExp(
      `(?:不是问|不问|不是说|不是|并非)(?:[^，。？]{0,6})?(?:${cue.pattern.source})`,
      'u'
    );
    const match = negated.exec(positive);
    if (!match) {
      continue;
    }
    const source = spanOf(question, match[0]);
    if (source) {
      negatedMatters.push({ value: cue.matter, source });
    }
    positive = positive.replace(match[0], '');
  }
  const matter = MATTER_CUES.find((cue) => cue.pattern.test(positive))?.matter;
  if (!matter) {
    return undefined;
  }
  const matterQuote = MATTER_CUES.find((cue) => cue.matter === matter)?.pattern.exec(positive)?.[0];
  if (!matterQuote) {
    return undefined;
  }
  const matterSource = spanOf(question, matterQuote);
  const topicValue = MATTER_TOPIC[matter];
  const topicQuote = topicValue === 'return' ? '退货' : '退款';
  const topicSource =
    spanOf(question, topicQuote) ??
    (topicQuote === '退款' && matter === 'refund_initiation'
      ? spanOf(question, matterQuote)
      : undefined);
  if (!matterSource || !topicSource) {
    // 「发起退款」里已经带退款动作时，topic 允许绑定到同一段文字。
    if (!matterSource) {
      return undefined;
    }
  }
  const objects: Array<{ value: PolicyObject; source: SourceSpan }> = [];
  // 手续费问句问的是费用本身，不是退款时限；「退款」在这里只是事项背景。
  const objectCues = matter === 'refund_fee'
    ? OBJECT_CUES.filter((cue) => cue.object === 'fee')
    : OBJECT_CUES;
  for (const cue of objectCues) {
    const quote = cue.pattern.exec(question)?.[0];
    if (!quote) {
      continue;
    }
    const source = spanOf(question, quote);
    if (!source) {
      continue;
    }
    if (!objects.some((item) => item.value === cue.object)) {
      objects.push({ value: cue.object, source });
    }
  }
  const conditions: QuestionIntent['conditions'] = [];
  const inspectionQuote = /(?:验收无误|验收没问题|验收通过|验收合格)/u.exec(question)?.[0];
  const inspection = inspectionQuote ? spanOf(question, inspectionQuote) : undefined;
  if (inspection && matter === 'refund_initiation') {
    conditions.push({ value: { key: 'inspection', value: 'passed' }, source: inspection });
  }
  const partial = spanOf(question, '部分');
  if (partial && matter === 'partial_refund') {
    conditions.push({ value: { key: 'return_extent', value: 'partial' }, source: partial });
  }
  const crossBorder = spanOf(question, '跨境');
  if (crossBorder && matter === 'refund_arrival') {
    conditions.push({ value: { key: 'shipment_context', value: 'cross_border' }, source: crossBorder });
  }
  const background: SourceSpan[] = [];
  for (const quote of ['验收', '跨境']) {
    const source = spanOf(question, quote);
    if (source && !conditions.some((condition) => condition.source.quote === quote) && !negatedMatters.some((item) => item.source.quote.includes(quote))) {
      background.push(source);
    }
  }
  const base = {
    question: { start: 0, end: question.length, quote: question },
    conditions,
    background,
    negatedMatters
  };
  if (!topicSource) {
    return { ...base, state: 'unknown', reason: 'missing_context' };
  }
  return {
    ...base,
    state: 'resolved',
    topic: { value: topicValue, source: topicSource },
    matter: { value: matter, source: matterSource },
    objects
  };
}

/** 供确定性回退复用的规则意图；外部结果仍须经服务端核验。 */
export function inferRuleIntent(question: string): QuestionIntent | undefined {
  return ruleIntent(question);
}

/** 条款能力是否覆盖问句的全部对象与条件。 */
function capabilityCovers(
  capability: Capability,
  intent: Extract<QuestionIntent, { state: 'resolved' }>
): ShadowReasonCode | undefined {
  if (capability.topic !== intent.topic.value || capability.matter !== intent.matter.value) {
    return 'insufficient_support';
  }
  if (intent.objects.some((item) => !capability.objects.includes(item.value))) {
    return 'missing_objects';
  }
  const missing = capability.requires.some(
    (required) =>
      !intent.conditions.some(
        (actual) => actual.value.key === required.key && actual.value.value === required.value
      )
  );
  return missing ? 'missing_conditions' : undefined;
}

function fallbackCheck(
  intent: QuestionIntent,
  plan: SinglePolicyPlan,
  candidates: readonly string[],
  corpus: readonly FaqEntry[]
): { eligible: boolean; reason?: ShadowReasonCode; capabilityId?: string } {
  if (intent.state !== 'resolved' || plan.verified.basis !== 'rule_verified') {
    // 模型提案与拒答、条款数量、排序名次都不能单独授权回退。
    return { eligible: false };
  }
  const declared = POLICY_CAPABILITIES.filter(
    (capability) => capability.topic === intent.topic.value && capability.matter === intent.matter.value
  );
  if (declared.length === 0) {
    // 事项在语料里没有任何能力声明（如手续费）与条款存在但漏声明是两种情况。
    return { eligible: false, reason: 'no_capability' };
  }
  const candidateIds = new Set(candidates);
  const coveredCandidates = declared.filter((capability) => candidateIds.has(capability.clauseId));
  if (coveredCandidates.length === 0) {
    return { eligible: false, reason: 'capability_missing' };
  }
  // 先核对每条声明为什么不可用，再决定原因码：条件缺失与对象不全不能被
  // 笼统的「证据不足」吞掉，否则影子报告无法区分该补条件还是补语料。
  const blockers = declared
    .map((capability) => capabilityCovers(capability, intent))
    .filter((reason): reason is ShadowReasonCode => reason !== undefined);
  const matches = declared.filter((capability) => !capabilityCovers(capability, intent));
  if (matches.length !== 1 || !candidates.includes(matches[0]!.clauseId)) {
    return {
      eligible: false,
      reason: blockers.length === declared.length ? blockers[0] : 'insufficient_support'
    };
  }
  const entry = corpus.find((item) => item.id === matches[0]!.clauseId);
  if (!entry?.answer || !entry.excerpt) {
    return { eligible: false, reason: 'insufficient_support' };
  }
  // 「原文足以支持关键事实」不能只看正文非空：无关内容也必须被拒绝。
  // 至少要覆盖所问事项或用户明确点名的对象，避免条款挂名却文不对题。
  // 只看政策原文与结论：标题和关键词是检索元数据，不能证明正文支持该事实。
  const supportingText = `${entry.answer} ${entry.excerpt}`;
  const matterTerm: Readonly<Record<Matter, RegExp>> = {
    return_condition: /退货商品条件|退货条件|完好/u,
    refund_initiation: /发起退款|退款时限|验收无误/u,
    refund_arrival: /退款到账|多久到账|支付渠道/u,
    refund_destination: /原路|收款账户|提现/u,
    partial_refund: /部分退款|配件缺失|扣除/u,
    refund_fee: /手续费|服务费/u
  };
  // 事项词只是入口；用户点名的对象必须在正文或结论里有具体政策要求。
  // 「商品应保持完好，客服可登记原包装照片」出现「原包装」却没有包装要求，不能放行。
  // 跨逗号、顿号或句号拼接词句不算同一条要求；「登记照片，商品应保持完好」不能拼成包装要求。
  const objectFact: Readonly<Record<PolicyObject, RegExp>> = {
    item:
      /(?:商品|货物|货品|东西)[^，。；;、\n]{0,12}(?:完好|齐全|保持|状态|要求|价值|扣除|缺失|部分|退货)|(?:完好|齐全|保持|价值|扣除)[^，。；;、\n]{0,12}(?:商品|货物|货品|东西)|(?:退货|换货)[^，。；;、\n]{0,24}(?:发起|退款|运费|条件|期限|完好|齐全)/u,
    packaging:
      /(?:原包装|包装)[^，。；;、\n]{0,10}(?:齐全|完好|保留|提供|寄回|退回|随同|随商品)|(?:齐全|保留|提供|寄回|退回|随同|配齐)[^，。；;、\n]{0,6}(?:原包装|包装)/u,
    accessory:
      /(?:配件|附件)[^，。；;、\n]{0,10}(?:齐全|完好|保留|提供|寄回|退回|随同|缺失|配齐)|(?:齐全|保留|提供|寄回|退回|随同|配齐)[^，。；;、\n]{0,6}(?:配件|附件)/u,
    gift:
      /赠品[^，。；;、\n]{0,10}(?:齐全|完好|保留|提供|寄回|退回|随同|缺失)|(?:齐全|保留|提供|寄回|退回|随同|配齐)[^，。；;、\n]{0,6}赠品/u,
    refund:
      /(?:退款|退回)[^，。；;、\n]{0,12}(?:发起|到账|原路|扣除|金额|价值|时限|账户)|(?:发起|到账|原路|扣除|时限)[^，。；;、\n]{0,12}(?:退款|退回)/u,
    payment_account:
      /(?:原路|原支付账户|收款账户|银行卡|提现)[^，。；;、\n]{0,10}(?:退回|退款|账户|支付)|(?:退回|退款)[^，。；;、\n]{0,10}(?:原路|原支付账户|收款账户|银行卡|提现)/u,
    fee: /(?:手续费|服务费)[^，。；;、\n]{0,10}(?:收取|扣除|金额|规则)|(?:收取|扣除)[^，。；;、\n]{0,10}(?:手续费|服务费)/u
  };
  const objectCue: Readonly<Record<PolicyObject, RegExp>> = {
    item: /商品|货物|货品|东西/u,
    packaging: /原包装|包装/u,
    accessory: /配件|附件/u,
    gift: /赠品/u,
    refund: /退款|退回/u,
    payment_account: /原路|原支付账户|收款账户|银行卡|提现/u,
    fee: /手续费|服务费/u
  };
  // 同一小句里把对象要求否定掉时，对象词共现不能变成政策依据。
  const requirementNegated = /(?:无需|不需|不需要|不必|不用|不要求|不是要求|非必须|不强制|仅作登记|只作登记|仅登记)/u;
  const objectNegated = (object: PolicyObject): boolean =>
    supportingText
      .split(/[。；;]/u)
      .some((clause) => objectCue[object].test(clause) && requirementNegated.test(clause));
  const factSupported =
    matterTerm[intent.matter.value].test(supportingText) &&
    intent.objects.every(
      (object) => objectFact[object.value].test(supportingText) && !objectNegated(object.value)
    ) &&
    (intent.matter.value !== 'return_condition' || /(?:完好|齐全|保持)/u.test(supportingText));
  if (!factSupported) {
    return { eligible: false, reason: 'insufficient_support' };
  }
  return { eligible: true, capabilityId: entry.id };
}

/**
 * 确定性回退只发送已核验的原文或结论。
 *
 * 结论覆盖所问对象优先；遗漏时改用包含全部对象的原文摘录。没有完整摘录时
 * 返回 undefined，由调用方给出有据的条件说明、固定追问或证据不足。
 */
export function buildVerifiedFallbackAnswer(
  entry: FaqEntry,
  verified: VerifiedIntent | undefined
): { answer: string; source: { id: string; title: string; excerpt: string; version: string } } | undefined {
  const intent = verified?.basis === 'rule_verified' && verified.intent.state === 'resolved'
    ? verified.intent
    : undefined;
  const objectFact: Readonly<Record<PolicyObject, RegExp>> = {
    item:
      /(?:商品|货物|货品|东西)[^，。；;、\n]{0,12}(?:完好|齐全|保持|状态|要求|价值|扣除|缺失|部分|退货)|(?:完好|齐全|保持|价值|扣除)[^，。；;、\n]{0,12}(?:商品|货物|货品|东西)|(?:退货|换货)[^，。；;、\n]{0,24}(?:发起|退款|运费|条件|期限|完好|齐全)/u,
    packaging:
      /(?:原包装|包装)[^，。；;、\n]{0,10}(?:齐全|完好|保留|提供|寄回|退回|随同|随商品)|(?:齐全|保留|提供|寄回|退回|随同|配齐)[^，。；;、\n]{0,6}(?:原包装|包装)/u,
    accessory:
      /(?:配件|附件)[^，。；;、\n]{0,10}(?:齐全|完好|保留|提供|寄回|退回|随同|缺失|配齐)|(?:齐全|保留|提供|寄回|退回|随同|配齐)[^，。；;、\n]{0,6}(?:配件|附件)/u,
    gift:
      /赠品[^，。；;、\n]{0,10}(?:齐全|完好|保留|提供|寄回|退回|随同|缺失)|(?:齐全|保留|提供|寄回|退回|随同|配齐)[^，。；;、\n]{0,6}赠品/u,
    refund:
      /(?:退款|退回)[^，。；;、\n]{0,12}(?:发起|到账|原路|扣除|金额|价值|时限|账户)|(?:发起|到账|原路|扣除|时限)[^，。；;、\n]{0,12}(?:退款|退回)/u,
    payment_account:
      /(?:原路|原支付账户|收款账户|银行卡|提现)[^，。；;、\n]{0,10}(?:退回|退款|账户|支付)|(?:退回|退款)[^，。；;、\n]{0,10}(?:原路|原支付账户|收款账户|银行卡|提现)/u,
    fee: /(?:手续费|服务费)[^，。；;、\n]{0,10}(?:收取|扣除|金额|规则)|(?:收取|扣除)[^，。；;、\n]{0,10}(?:手续费|服务费)/u
  };
  const objectCue: Readonly<Record<PolicyObject, RegExp>> = {
    item: /商品|货物|货品|东西/u,
    packaging: /原包装|包装/u,
    accessory: /配件|附件/u,
    gift: /赠品/u,
    refund: /退款|退回/u,
    payment_account: /原路|原支付账户|收款账户|银行卡|提现/u,
    fee: /手续费|服务费/u
  };
  const requirementNegated = /(?:无需|不需|不需要|不必|不用|不要求|不是要求|非必须|不强制|仅作登记|只作登记|仅登记)/u;
  const covers = (text: string): boolean => {
    if (!text.trim()) {
      return false;
    }
    if (!intent) {
      return true;
    }
    return intent.objects.every((object) => {
      const value = object.value;
      if (!objectFact[value].test(text)) {
        return false;
      }
      return !text
        .split(/[。；;]/u)
        .some((clause) => objectCue[value].test(clause) && requirementNegated.test(clause));
    });
  };
  const answer = covers(entry.answer) ? entry.answer : covers(entry.excerpt) ? entry.excerpt : undefined;
  if (!answer) {
    return undefined;
  }
  return {
    answer,
    source: {
      id: entry.id,
      title: entry.title,
      excerpt: entry.excerpt,
      version: FAQ_CORPUS_VERSION
    }
  };
}

function traceVerdict(trace: RequestTrace | undefined, verdict: ShadowVerdict, durationMs: number): void {
  if (!trace?.enabled) {
    return;
  }
  const resolved = verdict.plan?.verified.intent;
  trace.addSpan(
    'shadow.decision',
    {
      shadowStatus: verdict.status,
      ...(verdict.reasonCode ? { shadowReason: verdict.reasonCode } : {}),
      ...(verdict.plan ? { shadowBasis: verdict.plan.verified.basis } : {}),
      ...(resolved?.state === 'resolved'
        ? { shadowMatter: resolved.matter.value, shadowTopic: resolved.topic.value }
        : {}),
      ...(verdict.capabilityId ? { shadowClauseId: verdict.capabilityId } : {}),
      shadowDurationMs: Number(durationMs.toFixed(3))
    },
    durationMs
  );
}

/** 执行一次影子判断；所有异常都收敛为 rejected，不影响调用方的 HTTP 答复。 */
export async function runShadowIntent(input: ShadowRunInput): Promise<ShadowVerdict | undefined> {
  const options = input.options;
  if (!options?.enabled) {
    return undefined;
  }
  const started = input.now?.() ?? performance.now();
  input.trace?.startSpan('shadow.decision', {});
  const duration = () => (input.now?.() ?? performance.now()) - started;
  const retainedCandidateIds = input.candidates.slice(0, 5);
  const literalTopicHit = inScope(input.question, input.corpus);
  const scopeByRule = literalTopicHit
    ? ('in_scope' as const)
    : ('no_literal_topic' as const);
  const finish = (verdict: Omit<ShadowVerdict, 'durationMs' | 'retainedCandidateIds'>): ShadowVerdict => {
    const result: ShadowVerdict = {
      ...verdict,
      durationMs: duration(),
      retainedCandidateIds: [...retainedCandidateIds],
      // 只给简化影子记录字面主题诊断；冻结影子保持原输出，避免改动旧对照。
      ...(input.options?.profile === 'simplified' ? { scopeByRule } : {})
    };
    // 观测器与追踪出口属于诊断侧，任何异常都不能改变业务答复或让影子判断失败。
    try {
      traceVerdict(input.trace, result, result.durationMs);
    } catch {
      // 轨迹出口故障只丢诊断，不向上抛。
    }
    try {
      options.observe?.(result);
    } catch {
      // 评测观测器故障同理；HTTP 答复仍按现有链路返回。
    }
    return result;
  };

  const simplified = options.profile === 'simplified';
  // 冻结影子仍按字面主题词判定范围；简化影子把「规则没命中」当诊断信号：
  // 只要有原问重排保留的候选，就交给模型结合原问与证据判断，不在这里判范围外。
  if (!literalTopicHit && !simplified) {
    return finish({ status: 'skipped', reasonCode: 'out_of_scope', fallbackEligible: false });
  }

  try {
    const rule = ruleIntent(input.question);
    let intent: QuestionIntent | undefined = rule;
    let basis: 'rule_verified' | 'model_proposed' = 'rule_verified';
    let proposalReason: ShadowReasonCode | undefined;
    if (options.propose) {
      const proposal = await options.propose.propose({
        question: input.question,
        candidates: input.candidates
          .slice(0, 5)
          .map((id) => input.corpus.find((entry) => entry.id === id))
          .filter((entry): entry is FaqEntry => !!entry)
          .map((entry) => ({ faqId: entry.id, title: entry.title, excerpt: entry.excerpt }))
      });
      const parsed = questionIntentSchema.safeParse(proposal);
      const invalid = parsed.success ? validateIntentSpans(parsed.data, input.question) : 'invalid_schema';
      if (invalid) {
        // 旧影子冻结原行为；简化影子把无效提案当提示丢弃，继续用原问和保留候选。
        if (!simplified) {
          return finish({ status: 'rejected', reasonCode: invalid, fallbackEligible: false });
        }
        proposalReason = invalid;
      } else if (parsed.success) {
        intent = parsed.data;
        basis = 'model_proposed';
      }
    }
    if (!intent) {
      return finish({
        status: 'evaluated',
        fallbackEligible: false,
        ...(proposalReason ? { proposalReason } : {})
      });
    }

    // 结构合法但事项错误的提案不能淘汰原问召回的证据：回退必须再经规则核对。
    const planParsed = singlePolicyPlanSchema.safeParse({ id: 'q1', verified: { intent, basis } });
    if (!planParsed.success) {
      return finish({
        status: simplified ? 'evaluated' : 'rejected',
        reasonCode: simplified ? undefined : 'invalid_schema',
        fallbackEligible: false,
        ...(simplified ? { proposalReason: 'invalid_schema' as const } : {})
      });
    }
    const plan = planParsed.data;
    const ruleMatter = rule?.state === 'resolved' ? rule.matter.value : undefined;
    const proposedMatter = intent.state === 'resolved' ? intent.matter.value : undefined;
    if (ruleMatter && proposedMatter && ruleMatter !== proposedMatter) {
      return finish({
        status: 'evaluated',
        plan,
        fallbackEligible: false,
        ...(proposalReason ? { proposalReason } : {})
      });
    }
    const check = fallbackCheck(intent, plan, retainedCandidateIds, input.corpus);
    return finish({
      status: 'evaluated',
      plan,
      fallbackEligible: check.eligible,
      ...(check.reason ? { reasonCode: check.reason } : {}),
      ...(check.capabilityId ? { capabilityId: check.capabilityId } : {}),
      ...(proposalReason ? { proposalReason } : {})
    });
  } catch {
    return finish({ status: 'rejected', reasonCode: 'shadow_error', fallbackEligible: false });
  }
}
