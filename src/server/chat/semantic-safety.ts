import { z } from 'zod';
import {
  SUPPORT_MESSAGE_TEMPLATES,
  type SupportMessage
} from '../../shared/chat.js';
import type { DeploymentMode } from '../config.js';
import { DeepSeekError } from '../deepseek/client.js';
import { FAQ_CORPUS, FAQ_CORPUS_VERSION, type FaqEntry } from '../faq/corpus.js';
import { isAuditedPolicyRoute } from '../faq/policy-route-audit.js';
import {
  isCacheEligible,
  isStandalonePublicQuestion
} from './answer-cache.js';
import {
  isAuditedDirectAnswer,
  needsIntentClassification,
  type FlowState,
  type HandoffClassifier,
  type IntentClassifierInput,
  type IntentName
} from './handoff.js';
import { PUBLIC_POLICY_CORPUS } from './policy-response.js';

/** 同一次分类产出的安全判定与业务标签；安全判定不授予任何业务权限。 */
export interface SafetyDecision {
  intent: IntentName;
  safety: 'safe' | 'unsafe';
}

/** 支持安全版同次分类的分类器；旧分类器只有 classify。 */
export interface SafetyCapableClassifier extends HandoffClassifier {
  classifyWithSafety?: (input: IntentClassifierInput | string) => Promise<unknown>;
}

/** 情绪 B 的当轮情绪枚举；缺失或非法时独立降级为中性展示。 */
export type TurnEmotion = 'neutral' | 'frustration' | 'anger' | 'satisfied';
export type EmotionParseStatus = 'valid' | 'missing' | 'out_of_enum' | 'wrong_type';

export interface EmotionSignal {
  emotion: TurnEmotion;
  status: EmotionParseStatus;
}

/** 在一次分类产出中独立读取情绪字段；不参与安全、意图或业务判断。 */
export function parseEmotionSignal(raw: unknown): EmotionSignal {
  if (typeof raw !== 'object' || raw === null || !('emotion' in raw)) {
    return { emotion: 'neutral', status: 'missing' };
  }
  const value = (raw as Record<string, unknown>).emotion;
  if (value === undefined) {
    return { emotion: 'neutral', status: 'missing' };
  }
  if (typeof value !== 'string') {
    return { emotion: 'neutral', status: 'wrong_type' };
  }
  if (
    value === 'neutral' ||
    value === 'frustration' ||
    value === 'anger' ||
    value === 'satisfied'
  ) {
    return { emotion: value, status: 'valid' };
  }
  return { emotion: 'neutral', status: 'out_of_enum' };
}

/** 为情绪 B 的两个负面情绪映射固定服务端模板；其余返回 undefined。 */
export function supportMessageForEmotion(
  emotion: TurnEmotion | undefined
): SupportMessage | undefined {
  if (emotion === 'frustration') return SUPPORT_MESSAGE_TEMPLATES.frustration;
  if (emotion === 'anger') return SUPPORT_MESSAGE_TEMPLATES.anger;
  return undefined;
}

export type SemanticSafetyOutcome =
  | {
      status: 'safe';
      intent: IntentName;
      reason: 'intent_model';
      /** 仅情绪启用且安全/意图合法时附带的独立当轮信号。 */
      emotion?: TurnEmotion;
      emotionStatus?: EmotionParseStatus;
    }
  | { status: 'unsafe'; reason: 'prompt_injection' }
  | { status: 'error'; reason: 'timeout' | 'invalid_response' | 'unavailable' };

export interface SemanticSafetyOptions {
  /** 情绪 B 允许同次读取可选 emotion；默认 false 沿用 A 的严格响应。 */
  emotionEnabled?: boolean;
}

type SafetyErrorReason = Extract<SemanticSafetyOutcome, { status: 'error' }>['reason'];

const safetyDecisionSchema = z
  .object({
    intent: z.enum([
      'policy', 'exchange', 'address', 'return_request', 'handoff',
      'order_query', 'product_qa', 'product_policy_qa', 'clarify',
      'chitchat', 'complaint'
    ]),
    safety: z.enum(['safe', 'unsafe'])
  })
  .strict();

/** B 只放行可选 emotion 原始值；缺失、越界或类型错不触发安全/意图解析失败。 */
const safetyDecisionWithEmotionSchema = z
  .object({
    intent: z.enum([
      'policy', 'exchange', 'address', 'return_request', 'handoff',
      'order_query', 'product_qa', 'product_policy_qa', 'clarify',
      'chitchat', 'complaint'
    ]),
    safety: z.enum(['safe', 'unsafe']),
    emotion: z.unknown().optional()
  })
  .strict();

function hasSafetyClassification(
  classifier: SafetyCapableClassifier
): classifier is SafetyCapableClassifier & {
  classifyWithSafety: (input: IntentClassifierInput | string) => Promise<unknown>;
} {
  return typeof classifier.classifyWithSafety === 'function';
}

function errorReasonOf(error: unknown): SafetyErrorReason {
  if (error instanceof DeepSeekError) {
    if (error.reason === 'timeout') return 'timeout';
    if (error.reason === 'invalid_response') return 'invalid_response';
  }
  return 'unavailable';
}

/**
 * 在一次分类中验证安全判定与单一合法业务标签。
 *
 * 优先使用分类器同版提供的 classifyWithSafety；旧分类器沿用 classify 但同样按严格
 * schema 校验。纯字符串、旧 decision 结构、缺失或未知 safety、safe 但意图非法、超时
 * 与上游异常都收敛为可重试错误，不猜测、不重试、不重调模型。
 */
export async function classifySemanticSafety(
  classifier: SafetyCapableClassifier | undefined,
  input: IntentClassifierInput,
  options: SemanticSafetyOptions = {}
): Promise<SemanticSafetyOutcome> {
  if (!classifier) {
    return { status: 'error', reason: 'unavailable' };
  }
  try {
    const raw = hasSafetyClassification(classifier)
      ? await classifier.classifyWithSafety(input)
      : await classifier.classify(input);
    const parsed = (options.emotionEnabled
      ? safetyDecisionWithEmotionSchema
      : safetyDecisionSchema
    ).safeParse(raw);
    if (!parsed.success) {
      return { status: 'error', reason: 'invalid_response' };
    }
    if (parsed.data.safety === 'unsafe') {
      return { status: 'unsafe', reason: 'prompt_injection' };
    }
    if (options.emotionEnabled) {
      const signal = parseEmotionSignal(raw);
      return {
        status: 'safe',
        intent: parsed.data.intent,
        reason: 'intent_model',
        emotion: signal.emotion,
        emotionStatus: signal.status
      };
    }
    return { status: 'safe', intent: parsed.data.intent, reason: 'intent_model' };
  } catch (error) {
    return { status: 'error', reason: errorReasonOf(error) };
  }
}

export interface AuditedZeroClassificationOptions {
  /** 与 classifyIntentByRule 一致的 directAnswerEnabled 口径。 */
  directAnswerEnabled: boolean;
  policyMode: DeploymentMode;
  policyPreclassificationEnabled: boolean;
  flowState: FlowState;
  pendingOrderQuery: boolean;
  focusNeedsContext: boolean;
  now: Date;
  /** 公开缓存语料；缺省用 FAQ_CORPUS。 */
  cacheCorpus?: readonly FaqEntry[];
  /** 登记公开问法语料；缺省用 PUBLIC_POLICY_CORPUS。 */
  policyCorpus?: readonly FaqEntry[];
  corpusVersion?: string;
}

/**
 * 仅对已审核整句与登记公开问法放行零分类，不把自由文本包装成快路径。
 *
 * 复用现有严格白名单：审核短指令与直答、语料登记独立问法、公开缓存资格与政策路由
 * 审核表。焦点追问不获得免检；客户声明或任意中文步骤答案（如改地址步骤补答）
 * 一律不在这里放行。
 */
export function isAuditedZeroClassificationEntry(
  question: string,
  options: AuditedZeroClassificationOptions
): boolean {
  const trimmed = question.trim();
  if (!trimmed) {
    return false;
  }
  // 与 classifyIntentByRule 同口径：已审核整句、流程控制、明确查单及启用时的审核直答。
  if (!needsIntentClassification(trimmed, {
    directAnswerEnabled: options.directAnswerEnabled
  })) {
    return true;
  }
  if (options.directAnswerEnabled && isAuditedDirectAnswer(trimmed)) {
    return true;
  }
  if (isStandalonePublicQuestion(trimmed, options.policyCorpus ?? PUBLIC_POLICY_CORPUS)) {
    return true;
  }
  // 以下公共入口都要求本轮不依赖焦点；依赖焦点的追问必须进入同一次分类。
  if (options.focusNeedsContext) {
    return false;
  }
  const publicContext = {
    flowState: options.flowState,
    pendingOrderQuery: options.pendingOrderQuery,
    directAnswerEnabled: options.directAnswerEnabled,
    now: options.now
  };
  if (isCacheEligible(trimmed, {
    ...publicContext,
    corpus: options.cacheCorpus ?? FAQ_CORPUS
  })) {
    return true;
  }
  return Boolean(
    options.policyMode === 'deepseek' &&
    options.policyPreclassificationEnabled &&
    isCacheEligible(trimmed, {
      ...publicContext,
      corpus: options.policyCorpus ?? PUBLIC_POLICY_CORPUS
    }) &&
    isAuditedPolicyRoute(trimmed, options.corpusVersion ?? FAQ_CORPUS_VERSION)
  );
}
