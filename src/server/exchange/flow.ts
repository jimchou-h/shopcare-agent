import type {
  ChatResponse,
  ExchangeFlowAction,
  ExchangeFlowResponse
} from '../../shared/chat.js';
import {
  runFlow,
  type FlowContext,
  type FlowDefinition,
  type FlowProgressStore
} from '../flows/runner.js';
import type {
  ExchangeDeclaration,
  ExchangeReason,
  ExchangeSummary
} from '../../shared/exchange.js';
import type { OrderItem } from '../../shared/orders.js';
import type { DemoRepository } from '../demo-session/repository.js';
import { containsOrderToken, hasOrderQueryPhrase } from '../orders/query.js';
import {
  evaluateExchangeEligibility,
  type ExchangeIneligibleReason
} from './eligibility.js';
import { EXCHANGE_FLOW_MESSAGES, EXCHANGE_MESSAGES } from './messages.js';
import {
  exchangeEligibilitySources,
  exchangeReasonLabel,
  exchangeShippingNotice,
  exchangeSummarySources
} from './policies.js';

export interface ExchangeFlowDeps {
  repository: DemoRepository;
  /** 浏览器 Cookie 令牌的摘要；缺失表示没有演示会话。 */
  tokenHash?: string;
  now: number;
}

const REASON_OPTIONS = ['质量问题', '其他原因'];
const DECLARATION_OPTIONS = ['齐全', '不齐全'];
const CONFIRM_TEXTS = new Set(['确认', '确定', '确认提交', '提交']);

/**
 * 整句命令白名单：只有整句就是命令（可带礼貌前后缀）时才执行动作。
 *
 * 句中含否定、疑问、条件或描述时不在这里匹配，交给当前步骤或问答处理，
 * 因此不需要维护否定词表。
 */
const COMMAND_INTENTS = new Map<string, Intent>([
  ['取消换货', 'cancel'],
  ['取消本次换货', 'cancel'],
  ['取消', 'cancel'],
  ['不换了', 'cancel'],
  ['继续换货', 'resume'],
  ['继续办理换货', 'resume'],
  ['继续', 'resume'],
  ['我想换货', 'start'],
  ['我要换货', 'start'],
  ['换货', 'start'],
  ['申请换货', 'start'],
  ['办理换货', 'start'],
  ['开始换货', 'start'],
  ['换货申请', 'start']
]);

const COMMAND_PREFIX =
  /^(?:请帮我|帮我|请你|请|麻烦你|麻烦|我想|我要|我想要|想要)/;

/**
 * 去掉句末标点、礼貌结束语和语气词，并把「申请一下换货」等口语填充归一。
 *
 * 问号由疑问判断先行处理，不会进入这里。
 */
function normalizeCommandText(text: string): string {
  return text
    .trim()
    .replace(/[。！!]+$/g, '')
    .replace(/[，,\s]*(?:谢谢|多谢|麻烦了|辛苦了)$/g, '')
    .replace(/[吧啊呀哦嘛啦]+$/g, '')
    .replace(/(申请|办理|开始|取消|继续|恢复)一下换货/g, '$1换货')
    .trim();
}

/** 允许连续礼貌前缀，例如「麻烦帮我取消换货」「请你帮我取消换货」。 */
function stripCommandPrefixes(command: string): string {
  let value = command;
  for (let index = 0; index < 3; index += 1) {
    const next = value.replace(COMMAND_PREFIX, '');
    if (next === value) {
      break;
    }
    value = next;
  }
  return value;
}

const INELIGIBLE_MESSAGES: Record<ExchangeIneligibleReason, string> = {
  not_signed: EXCHANGE_MESSAGES.notSigned,
  overdue: EXCHANGE_MESSAGES.overdue,
  condition_not_met: EXCHANGE_MESSAGES.conditionNotMet,
  return_exists: EXCHANGE_MESSAGES.returnExists
};

type Intent = 'start' | 'resume' | 'cancel' | 'confirm' | null;

/** 疑问说法优先按政策问答处理，包括省略问号的口语提问。 */
const QUESTION_PATTERN =
  /怎么|如何|怎样|咋|为什么|为何|是否|能否|可否|能不能|可不可以|可以.*吗|吗\s*$|呢\s*$|多久|多少|几天|方法|办法|步骤|流程|什么(时候|意思|区别|政策|条件|规定|情况)/;

function isQuestionLike(question: string): boolean {
  return question.includes('？') || question.includes('?') || QUESTION_PATTERN.test(question);
}

/**
 * 模型判为换货的文本是否是明确的肯定续办表达。
 *
 * 只有肯定表达在办理中作为「再次要求换货」接续并轮换标识；否定（不继续换货）、
 * 疑问或不含换货诉求的文本只按当前步骤重问、保留标识，避免把否定句当成发起。
 */
const RESUME_NEGATION =
  /(?:不用|不要|不需要|不必|无需|别|不|非|不是|我没|我没有|没有|用不着|犯不着)/u;

export function isAffirmativeExchangeStatement(question: string): boolean {
  const text = question.trim();
  if (!text || isQuestionLike(text) || RESUME_NEGATION.test(text)) {
    return false;
  }
  return text.includes('换货');
}

/**
 * 换货命令识别；导出给跨流程互斥检查复用，避免两套判定在标点或礼貌前缀上分叉。
 */
export function detectIntent(question: string): Intent {
  const text = question.trim();

  // 疑问说法是政策咨询，最后再按整句命令白名单识别动作。
  if (isQuestionLike(text)) {
    return null;
  }

  const command = normalizeCommandText(text);
  if (CONFIRM_TEXTS.has(command)) {
    return 'confirm';
  }

  const direct = COMMAND_INTENTS.get(command);
  if (direct) {
    return direct;
  }

  // 只允许剥离连续礼貌前缀；句中含否定、条件或描述时无法还原成白名单命令。
  return COMMAND_INTENTS.get(stripCommandPrefixes(command)) ?? null;
}

const REASON_ANSWERS = new Map<string, ExchangeReason>([
  ['质量问题', 'quality'],
  ['商品坏了', 'quality'],
  ['商品破损', 'quality'],
  ['其他原因', 'other'],
  ['买错了', 'other'],
  ['拍错了', 'other'],
  ['不想要了', 'other']
]);

/** 原因决定运费。只接受整条明确选项，冲突或描述留在当前步骤供顾客选择。 */
function parseReason(question: string): ExchangeReason | null {
  return REASON_ANSWERS.get(question.trim().replace(/[。！!]+$/u, '')) ?? null;
}

/**
 * 商品状态是明确的二选一，不从不完整描述里推断「是否齐全」。
 *
 * 只接受「齐全 / 不齐全」及「完整 / 不完整 / 缺件」这些明确值；
 * 其余自由文本返回 null，由页面继续询问选择。
 */
const DECLARATION_ANSWERS = new Map<string, boolean>([
  ['齐全', true],
  ['完整', true],
  ['不齐全', false],
  ['不完整', false],
  ['缺件', false]
]);

/**
 * 申报步骤里只有明确询问政策主题的内容才转给 FAQ。
 *
 * 其余内容（包括「齐全？」「这个算齐全吗」「齐全了吗」等疑问变体）默认继续
 * 展示二选一，避免用逐句枚举猜测顾客是不是在问政策。
 */
const POLICY_TOPIC =
  /期限|运费|几天|多少天|多久|什么时候|何时|政策|规则|规定|条件|要求|流程|步骤|取消|资格|可以换|能换|能否|换货吗/;

/** 可以与选项分处不同标点段的明确确认词。 */
const CONFIRMATION_SEGMENTS = new Set(['好的', '好吧', '嗯', '确定', '确认', '是', '对', '行', '可以', '好']);
/** 固定的礼貌结束语，只忽略这些白名单词，不忽略任意未知文本。 */
const POLITE_SEGMENTS = new Set(['谢谢', '多谢', '麻烦了', '辛苦了']);
/** 单个分段允许剥离一次前置确认词，例如「是齐全」「对齐全」。 */
const CONFIRMATION_PREFIX = /^(好的|好吧|嗯|确定|确认|是|对|行|可以|好)/;

function matchOption(segment: string): boolean | undefined {
  const direct = DECLARATION_ANSWERS.get(segment);
  if (direct !== undefined) {
    return direct;
  }
  // 只剥离一次；「不是齐全」「不齐全」不以确认词开头，不会被剥成相反选项。
  const stripped = segment.replace(CONFIRMATION_PREFIX, '');
  return stripped === segment ? undefined : DECLARATION_ANSWERS.get(stripped);
}

/** 商品状态选项词；用于识别选项的疑问变体，不据此推断顾客已选择。 */
const DECLARATION_OPTION = /(?:不)?(?:齐全|完整|缺件)/u;

/** 换货步骤；路由据此判断聊天框文字能否作为当前字段的补答。 */
export type ExchangeStep = 'reason' | 'declaration' | 'confirmation';

/** 分段允许剥离的原因语气前缀；不含任何业务诉求词，避免抢走整句。 */
const REASON_TONE_PREFIX = /^(?:不是|并非|我不|我不要|我是|是|我要|我想|我|就是|想要)/u;
const REASON_NEGATION_PREFIX = /^(?:不是|并非|我不|我不要)/u;
/** 句末语气词只做有限白名单归一，不吞掉未知实词。 */
const TONE_SUFFIX = /[吧啊呀哦嘛啦呢吗]+$/u;
/** 申报选项疑问变体的有限包装词。 */
const DECLARATION_QUESTION_PREFIX = /^(?:这个算|这是|是否|是不是|是)/u;
const DECLARATION_QUESTION_SUFFIX = /(?:吗|呢|了|吧|啊|呀|哦|嘛|啦)+$/u;

/** 整句分段结构与 parseDeclaration 共用，空白与常见分隔标点都视为边界。 */
function splitSegments(text: string): string[] {
  return text.split(/[\s，。、,!！：:；;？?]+/u).filter(Boolean);
}

/**
 * 原因选项的疑问或冲突变体（如「不是质量问题，是我买错了」）。
 *
 * 整句每一段都必须能还原成已知原因词、语气词或礼貌语；夹带无法识别的
 * 其它诉求（例如「帮我申请退货」）时返回 false，交给整句分类。
 */
function isReasonOptionVariant(text: string): boolean {
  if (![...REASON_ANSWERS.keys()].some((word) => text.includes(word))) {
    return false;
  }
  const segments = splitSegments(text);
  if (!segments.length) {
    return false;
  }
  const reasons = new Set<ExchangeReason>();
  let negated = false;
  for (const segment of segments) {
    if (CONFIRMATION_SEGMENTS.has(segment) || POLITE_SEGMENTS.has(segment)) {
      continue;
    }
    let value = segment;
    for (let index = 0; index < 3; index += 1) {
      if (REASON_NEGATION_PREFIX.test(value)) {
        negated = true;
      }
      const next = value.replace(REASON_TONE_PREFIX, '');
      if (next === value) {
        break;
      }
      value = next;
    }
    value = value.replace(TONE_SUFFIX, '');
    const reason = REASON_ANSWERS.get(value);
    if (!reason) {
      return false;
    }
    reasons.add(reason);
  }
  // 明确单一原因由 parseReason 接住；这里只接疑问、否定或选项冲突的就地重问。
  return reasons.size > 1 || negated || isQuestionLike(text);
}

/**
 * 申报选项的疑问或冲突变体（如「齐全？」「齐全 不齐全」「是否齐全」）。
 *
 * 整句每一段都必须能还原成明确选项、确认词或礼貌语；夹带其它诉求时
 * 返回 false，交给整句分类，不因含「齐全」就抢走整句。
 */
function isDeclarationOptionVariant(text: string): boolean {
  if (!DECLARATION_OPTION.test(text)) {
    return false;
  }
  const segments = splitSegments(text);
  if (!segments.length) {
    return false;
  }
  const values: boolean[] = [];
  for (const segment of segments) {
    if (CONFIRMATION_SEGMENTS.has(segment) || POLITE_SEGMENTS.has(segment)) {
      continue;
    }
    const value = matchOption(
      segment.replace(DECLARATION_QUESTION_PREFIX, '').replace(DECLARATION_QUESTION_SUFFIX, '')
    );
    if (value === undefined) {
      return false;
    }
    values.push(value);
  }
  if (!values.length) {
    return false;
  }
  // 明确单一选项已由 parseDeclaration 接住；这里只接疑问或选项冲突。
  return isQuestionLike(text) || values.some((value) => value !== values[0]);
}

/**
 * 当前换货步骤能否明确接住这条消息；只读判断，不推进状态。
 *
 * 只认明确控制指令、当前字段的明确选项，以及有限验证过的选项疑问/冲突
 * 变体。陈述句不再因为缺少问号或政策词就自动落入补答，未命中时交回路由
 * 按整句分类一次，让聊天框可以表达新诉求。步骤缺省时保持保守，只放行
 * 控制指令，兼容不传步骤的旧调用。
 */
export function isStepAnswer(question: string, step?: ExchangeStep): boolean {
  const text = question.trim();
  // 整句控制指令（发起/继续/取消/确认）在任何步骤都保留零分类入口。
  if (detectIntent(text) !== null) {
    return true;
  }
  if (!step) {
    return false;
  }
  if (step === 'reason') {
    if (parseReason(text) !== null) {
      return !isQuestionLike(text);
    }
    return isReasonOptionVariant(text);
  }
  if (step === 'declaration') {
    if (parseDeclaration(text) !== null) {
      return true;
    }
    return isDeclarationOptionVariant(text);
  }
  // 确认步骤不接收原因或申报；控制指令已在上方放行，其余按整句分类。
  return false;
}

function parseDeclaration(question: string): ExchangeDeclaration | null {
  // 问号表示疑问，保留下来交给二选一提示，而不是当作已选择。
  if (/[？?]/.test(question)) {
    return null;
  }

  // 只允许确认词 / 礼貌结束语 / 明确选项；其它无法识别的分段一律回到选择提示。
  const segments = question.split(/[\s，。、,!！：:；;]+/).filter(Boolean);
  let answer: boolean | undefined;
  for (const segment of segments) {
    if (CONFIRMATION_SEGMENTS.has(segment) || POLITE_SEGMENTS.has(segment)) {
      continue;
    }
    const value = matchOption(segment);
    if (value === undefined) {
      return null;
    }
    // 允许多个相同含义的选项（齐全 齐全 / 齐全 完整），但拒绝冲突（齐全 不齐全）。
    if (answer !== undefined && answer !== value) {
      return null;
    }
    answer = value;
  }

  if (answer === undefined) {
    return null;
  }
  return {
    itemIntact: answer,
    accessoriesComplete: answer,
    originalPackaging: answer,
    giftComplete: answer
  };
}

interface StepTarget {
  orderId: string;
  item?: OrderItem;
}

export function reasonStep(
  target: StepTarget,
  interactionId: string,
  replacesInteractionId?: string,
  message?: string
): ExchangeFlowResponse {
  return {
    status: 'exchange_flow',
    outcome: 'step',
    step: 'reason',
    ...target,
    interactionId,
    // 只有同一步接续轮换标识时才指向上一标识；首问与重提示都不生成。
    ...(replacesInteractionId ? { replacesInteractionId } : {}),
    message: message ?? EXCHANGE_FLOW_MESSAGES.reasonStep,
    options: REASON_OPTIONS
  };
}

function declarationStep(
  target: StepTarget,
  reason: ExchangeReason,
  interactionId: string,
  reasonNote?: string,
  replacesInteractionId?: string
): ExchangeFlowResponse {
  return {
    status: 'exchange_flow',
    outcome: 'step',
    step: 'declaration',
    ...target,
    interactionId,
    reason,
    // 说明按纯文本随步骤回读，只有填写过才生成字段。
    ...(reasonNote ? { reasonNote } : {}),
    // 只有同一步接续轮换标识时才指向上一标识。
    ...(replacesInteractionId ? { replacesInteractionId } : {}),
    message: `已记录换货原因：${exchangeReasonLabel(reason)}。${EXCHANGE_FLOW_MESSAGES.declarationStep}`,
    options: DECLARATION_OPTIONS
  };
}

function declarationUnknownStep(
  target: StepTarget,
  reason: ExchangeReason,
  interactionId: string,
  reasonNote?: string
): ExchangeFlowResponse {
  return {
    status: 'exchange_flow',
    outcome: 'step',
    step: 'declaration',
    ...target,
    interactionId,
    reason,
    ...(reasonNote ? { reasonNote } : {}),
    message: EXCHANGE_FLOW_MESSAGES.declarationUnknown,
    options: DECLARATION_OPTIONS
  };
}

function stepResponse(
  flow: FlowRecord,
  deps: ExchangeFlowDeps,
  interactionId?: string,
  replacesInteractionId?: string
): ExchangeFlowResponse {
  // 旧进度没有交互标识时补发一个，页面按钮随后可携带它提交。
  const currentInteractionId =
    interactionId ?? flow.interactionId ?? deps.repository.rotateFlowInteraction(flow.visitorId, deps.now, flow.revision) ?? '';
  const target = stepTarget(flow, deps);
  // 处于原因步骤或还没记录原因时先问原因；已有原因则进入商品申报。
  if (flow.step === 'reason' || !flow.reason) {
    return reasonStep(target, currentInteractionId, replacesInteractionId);
  }
  return declarationStep(
    target, flow.reason, currentInteractionId,
    flow.reasonNote ?? undefined, replacesInteractionId
  );
}

function summaryResponse(input: {
  orderId: string;
  item: OrderItem;
  reason: ExchangeReason;
  confirmationId: string;
  expiresAt: number;
  reasonNote?: string;
}): ExchangeFlowResponse {
  // 摘要展示用的原因名、运费承担与政策出处都取自 policies，保证与 FAQ 口径一致。
  const summary: ExchangeSummary = {
    orderId: input.orderId,
    productName: input.item.productName,
    item: input.item,
    reason: input.reason,
    reasonLabel: exchangeReasonLabel(input.reason),
    shipping: exchangeShippingNotice(input.reason),
    sources: exchangeSummarySources(),
    ...(input.reasonNote ? { reasonNote: input.reasonNote } : {})
  };
  return {
    status: 'exchange_flow',
    outcome: 'summary',
    confirmationId: input.confirmationId,
    expiresAt: input.expiresAt,
    summary
  };
}

function notice(
  message: string,
  lifecycleReason?: 'expired'
): ExchangeFlowResponse {
  return {
    status: 'exchange_flow',
    outcome: 'notice',
    message,
    ...(lifecycleReason ? { lifecycleReason } : {})
  };
}

function cancelled(): ExchangeFlowResponse {
  return { status: 'exchange_flow', outcome: 'cancelled', message: EXCHANGE_FLOW_MESSAGES.cancelled };
}

function sessionRequired(): ExchangeFlowResponse {
  return {
    status: 'exchange_flow',
    outcome: 'session_required',
    message: EXCHANGE_FLOW_MESSAGES.sessionRequired
  };
}

function alreadySubmitted(application: {
  applicationId: string;
  status: 'submitted';
}): ExchangeFlowResponse {
  return {
    status: 'exchange_flow',
    outcome: 'already_submitted',
    application,
    message: EXCHANGE_FLOW_MESSAGES.alreadySubmitted
  };
}

function ineligible(reason: ExchangeIneligibleReason): ExchangeFlowResponse {
  // 只附上解释该原因的政策条目，避免无关条款干扰顾客判断。
  return {
    status: 'exchange_flow',
    outcome: 'ineligible',
    reason,
    message: INELIGIBLE_MESSAGES[reason],
    sources: exchangeEligibilitySources(reason)
  };
}

export interface ExchangeFlowRequest {
  question?: string;
  /** 结构化动作由运行器按类型认领；非换货动作原样交回分发链。 */
  action?: unknown;
  /**
   * 路由已判定的意图。模型把办理中的消息判为换货时传 `resume`，避免按原句
   * 变成发起而重置原因、说明与摘要；普通整句命令仍由运行器识别。
   */
  intent?: Exclude<Intent, null>;
  /** 本站已核验的购买动作传入具体目标，流程再次核对实际归属。 */
  target?: { orderId: string; itemId: string };
  /**
   * 分类开始前看到的办理关联标识。恢复时若与当前标识不一致，说明另一页已
   * 取消并重开同单，迟到结果只展示当前步骤，不轮换新卡、不迁移草稿。
   */
  expectedFlowId?: string;
}

interface ExchangeSession {
  visitorId: string;
  orderId: string;
}

type FlowRecord = NonNullable<ReturnType<DemoRepository['findFlow']>>;

function stepTarget(flow: FlowRecord, deps: ExchangeFlowDeps): StepTarget {
  const selected = deps.repository.findOrderItem(flow.visitorId, flow.orderId, flow.itemId);
  return { orderId: flow.orderId, item: selected?.item };
}

function ensureInteraction(flow: FlowRecord, deps: ExchangeFlowDeps): string {
  // 已有标识直接复用；旧进度没有标识时轮换一个新的供本轮按钮携带。
  return (
    flow.interactionId ??
    deps.repository.rotateFlowInteraction(flow.visitorId, deps.now, flow.revision) ??
    ''
  );
}

function summaryFromFlow(
  flow: FlowRecord,
  visitorId: string,
  deps: ExchangeFlowDeps
): ExchangeFlowResponse | null {
  // 只有停在确认步骤且摘要信息齐全时才展示摘要，否则视为尚未生成。
  if (
    flow.step !== 'confirmation' ||
    !flow.reason ||
    !flow.confirmationId ||
    flow.expiresAt === null
  ) {
    return null;
  }
  if (flow.needsReview) return notice(EXCHANGE_FLOW_MESSAGES.legacyReview);
  // 摘要过期时不再拼出带确认标识的可提交卡片：页面否则会显示可点确认，
  // 只有点击后才报 expired。这里直接返回失效提示，引导顾客重新核对。
  if (flow.expiresAt <= deps.now) {
    return notice(EXCHANGE_FLOW_MESSAGES.confirmExpired, 'expired');
  }
  // 订单查不到时同样不展示摘要，避免引用失效订单的信息。
  const target = deps.repository.findOrderItem(visitorId, flow.orderId, flow.itemId);
  if (!target) {
    return null;
  }
  return summaryResponse({
    orderId: flow.orderId,
    item: target.item,
    reason: flow.reason,
    confirmationId: flow.confirmationId,
    expiresAt: flow.expiresAt,
    reasonNote: flow.reasonNote ?? undefined
  });
}

/**
 * 换货专属：重复发起或恢复时接续本人当前进度，不重建进度。
 *
 * 已提交只回原回执；有效摘要原样复用确认标识与截止时间，不续期、不新建预览；
 * 原因/申报步骤轮换交互标识并带上 `replacesInteractionId` 供同页同一步迁移草稿。
 * `rotate` 为 false 时（分类迟到、办理已被另一页重开）只展示当前步骤，不动新卡。
 */
function resumeOwnFlow(
  session: ExchangeSession,
  flow: FlowRecord,
  deps: ExchangeFlowDeps,
  rotate: boolean,
  explicitlyResuming: boolean
): ChatResponse {
  function allowSwitch(reference: string | null, binding: 'confirmation' | 'interaction') {
    if (rotate && explicitlyResuming && reference) {
      deps.repository.allowSwitchAfterResume?.(flow, reference, binding);
    }
  }

  // 已受理的订单不再推进，清理遗留进度并返回原回执。
  const application = deps.repository.findExchangeApplication(
    session.visitorId, flow.orderId, flow.itemId
  );
  if (application) {
    deps.repository.clearFlow(session.visitorId, flow.revision);
    return alreadySubmitted(application);
  }

  if (flow.needsReview) {
    const reviewed = rotate ? deps.repository.reopenLegacyFlow(flow, deps.now) : null;
    if (reviewed) allowSwitch(reviewed.interactionId, 'interaction');
    return reviewed ? stepResponse(reviewed, deps) : notice(EXCHANGE_FLOW_MESSAGES.legacyReview);
  }

  // 明确再次发起或恢复时，过期确认不再只给提示：先原子作废旧摘要、清空说明并
  // 重置进度，再返回可执行的原因步骤。陈旧分类结果（rotate=false）不改状态，
  // 仍可得到带 lifecycleReason 的过期提示；不延长旧确认、不迁移旧草稿。
  if (
    rotate &&
    flow.step === 'confirmation' &&
    flow.expiresAt !== null &&
    flow.expiresAt <= deps.now
  ) {
    const restarted = deps.repository.restartExpiredFlow(session.visitorId, deps.now, flow.revision);
    if (restarted.outcome === 'restarted') {
      allowSwitch(restarted.interactionId, 'interaction');
      return reasonStep(
        stepTarget(flow, deps),
        restarted.interactionId,
        undefined,
        EXCHANGE_FLOW_MESSAGES.expiredRestart
      );
    }
    // 并发提交等预条件变化：回读本人回执，不按旧快照写任何东西。
    const submitted = deps.repository.findExchangeApplication(
      session.visitorId, flow.orderId, flow.itemId
    );
    if (submitted) {
      deps.repository.clearFlow(session.visitorId, flow.revision);
      return alreadySubmitted(submitted);
    }
  }

  // 有效确认摘要：原标识、原截止时间，不轮换、不续期。
  const summary = summaryFromFlow(flow, session.visitorId, deps);
  if (summary) {
    if (summary.outcome === 'summary') allowSwitch(summary.confirmationId, 'confirmation');
    return summary;
  }

  // 尚未生成摘要（原因/申报步骤）：恢复当前步骤。
  const oldInteractionId = flow.interactionId ?? undefined;
  const interactionId = rotate
    ? deps.repository.rotateFlowInteraction(session.visitorId, deps.now, flow.revision)
    : oldInteractionId ?? ensureInteraction(flow, deps);
  if (!interactionId) return latestStep(flow.visitorId, deps);
  allowSwitch(interactionId, 'interaction');
  return stepResponse(flow, deps, interactionId, rotate ? oldInteractionId : undefined);
}

function declarationFromValue(value: 'complete' | 'incomplete'): ExchangeDeclaration {
  const flag = value === 'complete';
  return {
    itemIntact: flag,
    accessoriesComplete: flag,
    originalPackaging: flag,
    giftComplete: flag
  };
}

/** 申报通过后生成摘要；文本与按钮两条入口共用同一资格与写入逻辑。 */
function completeDeclaration(
  flow: FlowRecord,
  declaration: ExchangeDeclaration,
  session: ExchangeSession,
  deps: ExchangeFlowDeps
): ChatResponse {
  // 缺少原因或会话摘要时无法生成确认，退回当前步骤继续补问。
  if (!flow.reason || !deps.tokenHash) {
    return stepResponse(flow, deps);
  }

  // 订单已不存在则结束办理并提示，避免对失效订单生成摘要。
  const target = deps.repository.findOrderItem(session.visitorId, flow.orderId, flow.itemId);
  if (!target) {
    deps.repository.cancelFlow(session.visitorId, deps.now, flow.revision);
    return notice(EXCHANGE_MESSAGES.notFound);
  }
  const { order, item } = target;
  if (deps.repository.hasSubmittedReturn(session.visitorId, order.orderId, item.itemId)) {
    deps.repository.cancelFlow(session.visitorId, deps.now, flow.revision);
    return ineligible('return_exists');
  }

  // 用服务端签收时间与顾客申报重新判定资格，不沿用此前步骤的结论。
  const eligibility = evaluateExchangeEligibility({
    signedAt: order.status === '已签收' ? order.signedAt : null,
    now: deps.now,
    declaration
  });
  if (!eligibility.eligible) {
    // 不满足条件时结束本次办理，顾客可重新发起并核对新的申报。
    deps.repository.cancelFlow(session.visitorId, deps.now, flow.revision);
    return ineligible(eligibility.reason);
  }

  // 申报、摘要和确认步骤在同一事务迁移，防止旧按钮推进换行后的新流程。
  const preview = deps.repository.replacePreview({
    tokenHash: deps.tokenHash,
    visitorId: session.visitorId,
    orderId: flow.orderId,
    itemId: flow.itemId,
    reason: flow.reason,
    declaration,
    now: deps.now,
    // 说明从办理进度复制到摘要，确认时从摘要还原。
    ...(flow.reasonNote ? { reasonNote: flow.reasonNote } : {}),
    flow: { interactionId: flow.interactionId, flowId: flow.flowId, revision: flow.revision }
  });
  if (!preview) {
    if (deps.repository.hasSubmittedReturn(session.visitorId, order.orderId, item.itemId)) {
      deps.repository.cancelFlow(session.visitorId, deps.now, flow.revision);
      return ineligible('return_exists');
    }
    const current = deps.repository.findFlow(session.visitorId);
    return current ? repromptCurrent(current, deps) : notice(EXCHANGE_FLOW_MESSAGES.noActiveFlow);
  }

  return summaryResponse({
    orderId: flow.orderId,
    item,
    reason: flow.reason,
    confirmationId: preview.confirmationId,
    expiresAt: preview.expiresAt,
    reasonNote: flow.reasonNote ?? undefined
  });
}

function latestStep(visitorId: string, deps: ExchangeFlowDeps): ChatResponse {
  const current = deps.repository.findFlow(visitorId);
  return current ? repromptCurrent(current, deps) : notice(EXCHANGE_FLOW_MESSAGES.noActiveFlow);
}

/** 交互标识不匹配时只重新提示当前步骤并回传仍有效的标识，不轮换、不推进。 */
function repromptCurrent(flow: FlowRecord, deps: ExchangeFlowDeps): ChatResponse {
  if (flow.step === 'confirmation') {
    return summaryFromFlow(flow, flow.visitorId, deps) ?? notice(EXCHANGE_FLOW_MESSAGES.confirmHint);
  }
  if (flow.step === 'reason' || !flow.reason) {
    return reasonStep(stepTarget(flow, deps), ensureInteraction(flow, deps));
  }
  return declarationUnknownStep(
    stepTarget(flow, deps), flow.reason, ensureInteraction(flow, deps), flow.reasonNote ?? undefined
  );
}

/**
 * 处理按钮提交的结构化动作。
 *
 * 动作必须与当前步骤及交互标识同时匹配才推进；过期、跨轮、跨订单或乱序的
 * 动作只返回当前步骤提示，不读取文本、不写摘要。
 */
function handleAction(
  action: ExchangeFlowAction,
  session: ExchangeSession | null,
  deps: ExchangeFlowDeps
): ChatResponse {
  // 没有会话归属时按钮动作无从校验，提示先领取订单。
  if (!session) {
    return sessionRequired();
  }

  // 没有进行中的办理时动作无效，提示当前没有可继续或取消的流程。
  const flow = deps.repository.findFlow(session.visitorId);
  if (!flow) {
    return notice(EXCHANGE_FLOW_MESSAGES.noActiveFlow);
  }

  // 返回修改先撤销当前进度：成功后即使没有生成新摘要，旧申报和旧确认都不可用。
  if (action.type === 'exchange_edit_reason') {
    const result = deps.repository.editReason(
      flow.visitorId,
      {
        ...(action.interactionId ? { interactionId: action.interactionId } : {}),
        ...(action.confirmationId ? { confirmationId: action.confirmationId } : {})
      },
      deps.now
    );
    if (result.outcome === 'already_submitted') {
      deps.repository.clearFlow(flow.visitorId, flow.revision);
      return alreadySubmitted(result.application);
    }
    if (result.outcome === 'invalid') {
      // 预条件已变化：只回当前步骤，不轮换标识、不改状态。
      return repromptCurrent(flow, deps);
    }
    // 原原因和说明都不自动带入新卡，顾客必须重新选择并核对。
    const editedFlow: FlowRecord = {
      ...flow,
      step: 'reason',
      reason: null,
      reasonNote: null,
      interactionId: result.interactionId,
      confirmationId: null,
      expiresAt: null
    };
    return stepResponse(editedFlow, deps, result.interactionId);
  }

  // 摘要已生成时重复点击同一按钮直接返回原摘要，不重复写入。
  if (flow.step === 'confirmation') {
    return summaryFromFlow(flow, session.visitorId, deps) ?? notice(EXCHANGE_FLOW_MESSAGES.confirmHint);
  }

  // 交互标识必须存在且与按钮携带的一致，防止过期按钮跨步骤误触发。
  const tokenMatches =
    flow.interactionId !== null && flow.interactionId === action.interactionId;

  if (action.type === 'exchange_reason') {
    // 只有当前在原因步骤且标识匹配才记录原因并进入申报，否则只重提示当前步骤。
    if (flow.step !== 'reason' || !tokenMatches) {
      return repromptCurrent(flow, deps);
    }
    // 只有「其他原因」的整句说明会随原因落库；质量问题或未填一律清除旧说明。
    const note = action.value === 'other' ? action.reasonNote?.trim() || undefined : undefined;
    const interactionId = deps.repository.setFlowReason(
      flow.visitorId, action.value, deps.now, flow.revision, note
    );
    return interactionId ? declarationStep(stepTarget(flow, deps), action.value, interactionId, note) : latestStep(flow.visitorId, deps);
  }

  // 申报按钮同样要求处于申报步骤、已有原因且标识匹配。
  if (flow.step !== 'declaration' || !flow.reason || !tokenMatches) {
    return repromptCurrent(flow, deps);
  }
  return completeDeclaration(flow, declarationFromValue(action.value), session, deps);
}

/** 把换货仓储的进度操作适配为运行器的进度存储；业务字段仍由换货用例解释。 */
function createProgressStore(repository: DemoRepository, itemId?: string): FlowProgressStore {
  return {
    start({ visitorId, orderId, now }) {
      if (itemId === undefined) throw new Error('换货办理需要明确商品明细。');
      return repository.startFlow({ visitorId, orderId, itemId, now });
    },
    find(visitorId) {
      return repository.findFlow(visitorId);
    },
    rotateInteraction(visitorId, now, progress) {
      return progress.revision ? repository.rotateFlowInteraction(visitorId, now, progress.revision) : null;
    },
    clear(visitorId, progress) {
      if (progress?.revision) repository.clearFlow(visitorId, progress.revision);
    },
    cancel(visitorId, now, progress) {
      return Boolean(progress.revision && repository.cancelFlow(visitorId, now, progress.revision));
    }
  };
}

/** 把按钮动作中的交互标识交给运行器校验，动作本体仍由步骤处理函数消费。 */
function claimExchangeAction(action: unknown) {
  const value = action as ExchangeFlowAction | undefined;
  if (!value) {
    return null;
  }
  if (value.type === 'exchange_edit_reason') {
    // 修改动作在摘要挂起态也要进入匹配；二选一由共用入口和仓储双重校验。
    if (Boolean(value.interactionId) === Boolean(value.confirmationId)) {
      return null;
    }
    return {
      type: value.type,
      interactionId: value.interactionId ?? '',
      ...(value.confirmationId ? { confirmationId: value.confirmationId } : {})
    };
  }
  if (value.type !== 'exchange_reason' && value.type !== 'exchange_declaration') {
    return null;
  }
  return { type: value.type, interactionId: value.interactionId };
}

/** 按当前步骤处理确认或补充文本；运行器已过滤命令、插问与查单输入。 */
function handleExchangeText(
  question: string,
  ctx: FlowContext,
  deps: ExchangeFlowDeps
): ChatResponse {
  const flow = deps.repository.findFlow(ctx.session.visitorId);
  if (!flow) {
    return notice(EXCHANGE_FLOW_MESSAGES.noActiveFlow);
  }

  if (ctx.intent === 'confirm') {
    // 已到确认步骤时提示点击按钮；其它步骤的确认只重述当前问题，不越过步骤。
    if (flow.step === 'confirmation') {
      return notice(EXCHANGE_FLOW_MESSAGES.confirmHint);
    }
    return stepResponse(flow, deps);
  }

  if (flow.step === 'reason') {
    // 原因步骤只接受明确的原因词；识别不出就重问，不推进到申报。
    const reason = parseReason(question);
    if (!reason) {
      return {
        status: 'exchange_flow',
        outcome: 'step',
        step: 'reason',
        ...stepTarget(flow, deps),
        interactionId: ensureInteraction(flow, deps),
        message: EXCHANGE_FLOW_MESSAGES.reasonUnknown,
        options: REASON_OPTIONS
      };
    }
    // 识别成功后记录原因并进入申报，返回的新标识供下一轮按钮携带。
    const interactionId = deps.repository.setFlowReason(flow.visitorId, reason, deps.now, flow.revision);
    return interactionId ? declarationStep(stepTarget(flow, deps), reason, interactionId) : latestStep(flow.visitorId, deps);
  }

  if (flow.step === 'declaration') {
    // 申报步骤只接受明确的齐全/不齐全选项，识别不出继续追问。
    const declaration = parseDeclaration(question);
    if (!declaration) {
      // 连原因都缺失说明进度异常，退回原因步骤重新开始。
      if (!flow.reason) {
        return stepResponse(flow, deps);
      }
      return declarationUnknownStep(
        stepTarget(flow, deps), flow.reason, ensureInteraction(flow, deps)
      );
    }
    return completeDeclaration(flow, declaration, ctx.session, deps);
  }

  // 确认步骤收到非确认文本时只提示点击按钮，不重复写入摘要。
  return notice(EXCHANGE_FLOW_MESSAGES.confirmHint);
}

/** 注册到共用运行器的换货流程定义；编排由运行器负责，这里只声明业务语义。 */
function createExchangeDefinition(deps: ExchangeFlowDeps, selectedItemId?: string): FlowDefinition {
  return {
    type: 'exchange',
    initialStep: 'reason',
    steps: ['reason', 'declaration', 'confirmation'],
    actionSteps: {
      exchange_reason: ['reason'],
      exchange_declaration: ['declaration'],
      exchange_edit_reason: ['declaration', 'confirmation']
    },
    detectIntent,
    claimAction: claimExchangeAction,
    isSuspended: (step) => step === 'confirmation',
    // 只有返回修改能在挂起的摘要上重新核对，其余按钮仍被挂起态挡住。
    allowsActionWhileSuspended: (type) => type === 'exchange_edit_reason',
    matchesAction(ref, progress) {
      if (ref.type !== 'exchange_edit_reason') {
        return undefined;
      }
      // 申报卡按交互标识绑定；摘要卡按确认标识绑定，二者不能互换。
      if (progress.step === 'declaration') {
        return Boolean(ref.interactionId) && progress.interactionId === ref.interactionId;
      }
      if (progress.step === 'confirmation') {
        return Boolean(ref.confirmationId) && progress.confirmationId === ref.confirmationId;
      }
      return false;
    },
    yieldsToOtherCapability: (question) =>
      containsOrderToken(question) || POLICY_TOPIC.test(question),
    isConflictingQuery: (question) =>
      (hasOrderQueryPhrase(question) && !containsOrderToken(question)) ||
      /^(?:我想|我要|请帮我|帮我|麻烦)?(?:改地址|修改地址|修改收货地址|更换地址)$/.test(question.trim()),
    findCompleted(session, intent) {
      const flow = deps.repository.findFlow(session.visitorId);
      const application = deps.repository.findExchangeApplication(
        session.visitorId,
        flow?.orderId ?? session.orderId,
        flow?.itemId ?? selectedItemId
      );
      if (!application) {
        return null;
      }
      // 发起时即使已受理也要结束待补单号状态，保证下一轮只推进一项补问流程。
      if (intent === 'start' && deps.tokenHash) {
        deps.repository.setPending(deps.tokenHash, false, deps.now);
      }
      return alreadySubmitted(application);
    },
    onStart(ctx) {
      // 发起换货结束待补单号状态，保证下一轮只推进一项补问流程。
      if (ctx.tokenHash) {
        deps.repository.setPending(ctx.tokenHash, false, ctx.now);
      }
      const flow = deps.repository.findFlow(ctx.session.visitorId);
      return flow ? stepResponse(flow, deps) : notice(EXCHANGE_FLOW_MESSAGES.noActiveFlow);
    },
    resumeResponse(ctx) {
      const flow = deps.repository.findFlow(ctx.session.visitorId);
      return flow ? summaryFromFlow(flow, ctx.session.visitorId, deps) : null;
    },
    onCancel() {
      return cancelled();
    },
    reprompt(ctx) {
      const flow = deps.repository.findFlow(ctx.session.visitorId);
      if (!flow) {
        return notice(EXCHANGE_FLOW_MESSAGES.noActiveFlow);
      }
      // 恢复时展示当前步骤的完整提示（含已记录原因）；动作不匹配时只重问选项。
      // 两种场景共用运行器的重问出口，由 intent 区分文案。
      if (ctx.intent === 'resume') {
        return stepResponse(flow, deps, ctx.progress.interactionId ?? undefined);
      }
      return repromptCurrent(flow, deps);
    },
    onAction(action, _ctx) {
      // 结构化动作仍走原步骤处理：运行器已校验步骤与交互标识，这里负责业务写入。
      return handleAction(action as ExchangeFlowAction, _ctx.session, deps);
    },
    onText: (question, ctx) => handleExchangeText(question, ctx, deps),
    messages: {
      sessionRequired,
      noActiveFlow: () => notice(EXCHANGE_FLOW_MESSAGES.noActiveFlow),
      conflict: () => notice(EXCHANGE_FLOW_MESSAGES.orderQueryConflict),
      confirmHint: () => notice(EXCHANGE_FLOW_MESSAGES.confirmHint)
    }
  };
}

/**
 * 识别并推进一轮对话内的换货办理。
 *
 * 返回 `null` 表示本轮与换货办理无关，交由查单或政策问答处理；只有明确办理、
 * 恢复、取消或补充当前步骤时才返回 `exchange_flow` 结果。换货全程不调用模型。
 *
 * 办理进度按访客持久化，办理期间政策提问不会改变当前步骤；缺单号的查单请求
 * 需要先完成或取消换货，避免两个补问流程同时推进。
 */
export function handleExchangeFlow(
  input: ExchangeFlowRequest,
  deps: ExchangeFlowDeps
): ChatResponse | null {
  const intent = input.intent ?? detectIntent(input.question ?? '');
  const session = deps.tokenHash ? deps.repository.findSession(deps.tokenHash, deps.now) : null;
  let selectedItemId: string | undefined;
  let flowSession = session;
  if (session && (intent === 'start' || intent === 'resume')) {
    const flow = deps.repository.findFlow(session.visitorId);
    if (flow) {
      if (input.target && (
        input.target.orderId !== flow.orderId || input.target.itemId !== flow.itemId
      )) {
        return notice(EXCHANGE_FLOW_MESSAGES.targetConflict);
      }
      // 分类迟到且期间被另一页重开时只展示当前步骤，不轮换按钮。
      const rotate = input.expectedFlowId === undefined || flow.flowId === input.expectedFlowId;
      return resumeOwnFlow(session, flow, deps, rotate, detectIntent(input.question ?? '') === 'resume');
    }
    if (intent === 'start') {
      const selected = deps.repository.findOrderItem(
        session.visitorId, input.target?.orderId ?? session.orderId, input.target?.itemId
      );
      if (!selected) return notice(EXCHANGE_MESSAGES.notFound);
      selectedItemId = selected.item.itemId;
      flowSession = { ...session, orderId: selected.order.orderId };
    }
  }

  return runFlow(input, {
    store: createProgressStore(deps.repository, selectedItemId),
    tokenHash: deps.tokenHash,
    now: deps.now,
    findSession: () => flowSession
  }, createExchangeDefinition(deps, selectedItemId));
}
