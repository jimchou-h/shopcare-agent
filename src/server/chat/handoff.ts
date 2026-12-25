import { detectIntent as detectExchangeIntent } from '../exchange/flow.js';
import { detectIntent as detectAddressIntent } from '../address/flow.js';
import { isExplicitOrderRequest } from '../orders/query.js';
import { FAQ_CORPUS, FAQ_CORPUS_VERSION } from '../faq/corpus.js';
import { DIRECT_ANSWER_SET, matchDirectAnswer } from '../faq/direct-answers.js';
import type { ConversationResponse } from '../../shared/chat.js';

/**
 * 自由文本的意图识别默认走模型分类。
 *
 * 规则层只保留审核通过的肯定整句短指令，用来省一次分类调用；句中有分隔标点、
 * 否定、问号，或只是转述/复合诉求时，一律返回「未判定」交给模型看整轮。
 */
/** 分类不可用或结果仍不确定时的澄清文案；不携带政策结论或订单详情。 */
export const HANDOFF_CLARIFY_MESSAGE =
  '请问你希望办理什么？可以查询订单、办理换货或咨询售后政策。';

/** 同句多项办理诉求且主诉不明时，只问先办哪一项，不自动启动任何流程。 */
export const MULTI_INTENT_CLARIFY_MESSAGE =
  '你想先办哪一项？可以告诉我先办理换货还是改收货地址。';

/** 分类服务超时或失败：只给可重试提示，不臆造业务结论。 */
export const CLASSIFY_RETRY_MESSAGE =
  '意图判断服务暂时不可用，请稍后重试。';

/** 三分类结果的稳定标识；保留给既有替身与 1.4 用例。 */
export type HandoffClassification = 'handoff' | 'continue_route' | 'clarify';

/** 统一单轮意图，分类器只返回业务标签。 */
export type IntentName =
  | 'policy'
  | 'exchange'
  | 'address'
  | 'return_request'
  | 'handoff'
  | 'order_query'
  | 'product_qa'
  | 'product_policy_qa'
  | 'clarify'
  | 'chitchat'
  | 'complaint';

export type ConversationKind = ConversationResponse['kind'];

export const CHITCHAT_FALLBACK_MESSAGE =
  '我可以帮你查订单、看商品资料，或咨询退换货。';

export const COMPLAINT_GUIDE_MESSAGE =
  '抱歉让你有不好的体验。可以说说具体问题，或回复“转人工”联系模拟坐席。';

/** 仅审核通过的五个精确整句走短答查表；问号、标点串联、否定或额外文字不命中。 */
const EXACT_CHITCHAT_REPLIES: ReadonlyMap<string, string> = new Map([
  ['你好', '你好，我可以帮你查订单、看商品资料，或咨询退换货。'],
  ['您好', '您好，我可以帮你查订单、看商品资料，或咨询退换货。'],
  ['谢谢', '不客气，我可以帮你查订单、看商品资料，或咨询退换货。'],
  ['再见', '再见，需要售后帮助时随时回来找我。'],
  ['你能做什么', CHITCHAT_FALLBACK_MESSAGE]
]);

export function exactChitchatResponse(question: string): ConversationResponse | undefined {
  const message = EXACT_CHITCHAT_REPLIES.get(question.trim());
  return message === undefined
    ? undefined
    : { status: 'conversation', kind: 'chitchat', message };
}

export function isConversationIntent(
  intent: IntentName | 'continue'
): intent is ConversationKind {
  return intent === 'chitchat' || intent === 'complaint';
}

export function conversationResponseForIntent(
  intent: ConversationKind
): ConversationResponse {
  return intent === 'complaint'
    ? { status: 'conversation', kind: 'complaint', message: COMPLAINT_GUIDE_MESSAGE }
    : { status: 'conversation', kind: 'chitchat', message: CHITCHAT_FALLBACK_MESSAGE };
}

/** 当前办理状态枚举，不含订单号、姓名或地址原文。 */
export type FlowState = 'none' | 'exchange' | 'address' | 'return_request';

/**
 * 分类器可选的上下文提示。
 *
 * 只允许已核实的咨询类型与公开标识（目录型号或公开政策主题）：
 * 不传历史消息、候选列表、页句柄、会话凭证或上一轮答复，
 * 分类器仍只输出一个业务标签，不生成 SKU、槽位或独立问句。
 */
export interface IntentContextHint {
  kind: 'product' | 'joint' | 'policy';
  /** 公开型号，例如 `L1`；来自当前版本目录，不是模型生成的称呼。 */
  model?: string;
  /** 公开政策主题标识；本票不产生，留给联合问答与政策焦点。 */
  policyTopic?: string;
}

export interface IntentClassifierInput {
  question: string;
  flowState: FlowState;
  hasSession: boolean;
  /** 仅历史评测的替身使用此标识，正式分类器只返回业务标签。 */
  policyPlanning?: boolean;
  /** 已核实的最近咨询类型与公开标识；缺省时请求体不带该字段。 */
  contextHint?: IntentContextHint;
}

export type IntentClassification = IntentName | HandoffClassification | {
  intent: IntentName;
  policyPlan?: unknown;
  splitConfidence?: unknown;
};

/** 整轮业务意图分类入口。 */
export interface IntentClassifier {
  classify: (input: IntentClassifierInput | string) => Promise<IntentClassification>;
}

/** 兼容 1.4 的注入名称。 */
export type HandoffClassifier = IntentClassifier;

/** 办理中插问时，澄清要针对当前流程，而不是泛泛问「希望办理什么」。 */
export function clarifyMessageFor(flowState: FlowState): string {
  if (flowState === 'exchange' || flowState === 'address') {
    return '你是想继续当前办理，还是咨询政策、办理其它业务或转人工？';
  }
  return HANDOFF_CLARIFY_MESSAGE;
}

/** 规则判定：整句审核肯定指令直达，其余都需要模型消歧。 */
export type HandoffRule = 'clear_yes' | 'needs_classification' | 'no_signal';

export type RuleOutcome = 'matched' | 'undetermined';

export interface RuleDecision {
  outcome: RuleOutcome;
  reason: string;
  intent?: 'handoff' | 'business' | 'policy';
  flow?: 'exchange' | 'address';
  /** 无分类服务的本地预置模式可安全回退的入口；缺省只澄清。 */
  fallbackIntent?: 'policy';
}

export interface RuleOptions {
  /** 已审核问法直答是否启用；只有启用时冻结问法才走零分类快路径。 */
  directAnswerEnabled?: boolean;
}

/** 只要出现人工相关词就可能需要消歧；是否快路径由整句审核短指令决定。 */
const HANDOFF_TOPIC = /(人工|真人|客服)/u;

/** 审核通过的转人工整句肯定指令。 */
const AUDITED_HANDOFF_COMMANDS: ReadonlySet<string> = new Set([
  '转人工',
  '转人工客服',
  '人工',
  '我要人工',
  '我要转人工',
  '我想转人工',
  '帮我转人工',
  '请转人工',
  '联系人工',
  '联系人工客服',
  '找人工',
  '找人工客服',
  '我要找人工',
  '我要联系人工'
]);

/** 首版审核通过的整句换货指令；短词「换货」「换货申请」不在其中。 */
const AUDITED_EXCHANGE_COMMANDS: ReadonlySet<string> = new Set([
  '我要换货',
  '我想换货',
  '申请换货',
  '办理换货',
  '开始换货',
  '帮我申请换货'
]);

/** 改地址常用说法并列登记，但同样只认整句。 */
const AUDITED_ADDRESS_COMMANDS: ReadonlySet<string> = new Set([
  '改地址',
  '改收货地址',
  '我要改地址',
  '我想改地址',
  '换地址',
  '我要换地址',
  '我想换地址',
  '修改地址',
  '修改收货地址',
  '更换地址',
  '更换收货地址'
]);

const POLITE_PREFIX = /^(?:请帮我|麻烦帮我|请|麻烦你|麻烦|帮我|我想|我要)/u;
/** 只归一陈述句末标点；问号属于疑问语义，绝不剥离。 */
const COMMAND_TAIL = /[。！!~～\s]+$/u;
const SEPARATORS = /[，,。；;！!？?、\n]/u;
const NEGATION =
  /(?:不用|不要|不需要|不必|无需|别|不|非|不是|我没|我没有|没有|用不着|犯不着)/u;

/**
 * 整句是否是一条审核过的肯定短指令。
 *
 * 分隔标点、否定和问号都会让规则放弃快路径；这是规则误触发的主要防线，
 * 复合句与疑问语气交给模型按整轮判断，不需要为规则补分句或时序特例。
 */
function isAuditedWholeCommand(question: string, audited: ReadonlySet<string>): boolean {
  const text = question.trim().replace(COMMAND_TAIL, '');
  if (!text || SEPARATORS.test(text) || NEGATION.test(text) || /[？?]/u.test(text)) {
    return false;
  }
  if (audited.has(text)) {
    return true;
  }
  let normalized = text;
  for (let index = 0; index < 3; index += 1) {
    const next = normalized.replace(POLITE_PREFIX, '').trim();
    if (next === normalized) {
      break;
    }
    normalized = next;
    if (audited.has(normalized)) {
      return true;
    }
  }
  return false;
}

export function isAuditedDirectAnswer(question: string): boolean {
  return matchDirectAnswer(question, FAQ_CORPUS, DIRECT_ANSWER_SET, {
    corpusVersion: FAQ_CORPUS_VERSION
  }).matched;
}

export function classifyHandoffByRule(question: string): HandoffRule {
  if (isAuditedWholeCommand(question, AUDITED_HANDOFF_COMMANDS)) {
    return 'clear_yes';
  }
  return HANDOFF_TOPIC.test(question) ? 'needs_classification' : 'no_signal';
}

export function isAuditedExchangeInstruction(question: string): boolean {
  return isAuditedWholeCommand(question, AUDITED_EXCHANGE_COMMANDS);
}

export function hasSelectedAddressInstruction(question: string): boolean {
  return isAuditedWholeCommand(question, AUDITED_ADDRESS_COMMANDS);
}

/** 查单明确短句仍走只读工具，不调用分类；其余文本默认分类。 */
export function needsIntentClassification(
  question: string,
  options: RuleOptions = {}
): boolean {
  if (isExplicitOrderRequest(question)) {
    return false;
  }
  if (isAuditedFlowControl(question)) {
    return false;
  }
  if (
    classifyHandoffByRule(question) === 'clear_yes' ||
    isAuditedExchangeInstruction(question) ||
    hasSelectedAddressInstruction(question)
  ) {
    return false;
  }
  if (options.directAnswerEnabled && isAuditedDirectAnswer(question)) {
    return false;
  }
  return true;
}

/**
 * 整轮规则判定。只有审核整句和启用的冻结直答是 `matched`；其他自由文本
 * 一律 `undetermined`，由路由层调用一次分类器。
 */
export function classifyIntentByRule(
  question: string,
  options: RuleOptions = {}
): RuleDecision {
  if (classifyHandoffByRule(question) === 'clear_yes') {
    return { outcome: 'matched', intent: 'handoff', reason: 'handoff_rule' };
  }
  if (isExplicitOrderRequest(question)) {
    return { outcome: 'matched', intent: 'business', reason: 'rule_continue' };
  }
  if (isAuditedFlowControl(question)) {
    return { outcome: 'matched', intent: 'business', reason: 'rule_continue' };
  }
  if (options.directAnswerEnabled && isAuditedDirectAnswer(question)) {
    return { outcome: 'matched', intent: 'policy', reason: 'direct_rule' };
  }
  if (isAuditedExchangeInstruction(question)) {
    return { outcome: 'matched', intent: 'business', reason: 'rule_continue', flow: 'exchange' };
  }
  if (hasSelectedAddressInstruction(question)) {
    return { outcome: 'matched', intent: 'business', reason: 'rule_continue', flow: 'address' };
  }
  return {
    outcome: 'undetermined',
    reason: 'rule_undetermined',
    // 本地预置模式没有分类器；政策问法退回既有问答，其余只澄清。
    ...(POLICY_TOPIC.test(question) && !HANDOFF_TOPIC.test(question)
      ? { fallbackIntent: 'policy' as const }
      : {})
  };
}

/** 仅用于无分类服务的本地预置模式回退，不是规则快路径。 */
const POLICY_TOPIC =
  /期限|运费|邮费|几天|多少天|多久|什么时候|何时|政策|规则|规定|条件|要求|流程|步骤|资格|退款|到账|可以换|能换|能否|怎么|如何|什么|吗|呢/u;

/** 规则层允许「先换货」「先改地址」这类带时序前缀的识别，仅用于跨流程互斥检查。 */
const RULE_SEQUENCE_PREFIX = /^(?:先|首先|第一步|咱们先|我先|我要先|我想先)/u;
const CLAUSE_SPLIT = /[，,。；;！!？?、\n]/u;

/** 分句命中办理命令；只供跨流程互斥检查复用，不参与快路径判定。 */
export function hasExplicitStart(question: string, flow: 'exchange' | 'address'): boolean {
  const detect = flow === 'exchange' ? detectExchangeIntent : detectAddressIntent;
  return question.split(CLAUSE_SPLIT).some((clause) => {
    const normalized = clause.trim().replace(RULE_SEQUENCE_PREFIX, '').trim();
    return detect(normalized) === 'start';
  });
}

/** 跨流程互斥：同句出现两项办理诉求时不能固定先办其一。 */
export function hasMultipleBusinessIntents(question: string): boolean {
  return hasExplicitStart(question, 'exchange') && hasExplicitStart(question, 'address');
}

export function explicitStartFlow(
  question: string
): 'exchange' | 'address' | undefined {
  if (isExplicitOrderRequest(question)) {
    return undefined;
  }
  if (hasMultipleBusinessIntents(question)) {
    return undefined;
  }
  return hasExplicitStart(question, 'exchange')
    ? 'exchange'
    : hasExplicitStart(question, 'address')
      ? 'address'
      : undefined;
}

export function hasExplicitBusinessRequest(question: string): boolean {
  if (isExplicitOrderRequest(question)) {
    return true;
  }
  return hasExplicitStart(question, 'exchange') || hasExplicitStart(question, 'address');
}

/** 取消、继续、确认等整句流程控制命令沿用既有流程，不调用分类。 */
export function isAuditedFlowControl(question: string): boolean {
  const text = question.trim().replace(COMMAND_TAIL, '');
  const exchangeIntent = detectExchangeIntent(text);
  const addressIntent = detectAddressIntent(text);
  return (
    Boolean(exchangeIntent && exchangeIntent !== 'start') ||
    Boolean(addressIntent && addressIntent !== 'start')
  );
}
