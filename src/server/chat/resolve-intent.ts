import type { DeploymentMode, DirectAnswerConfig } from '../config.js';
import type { RequestTrace } from '../tracing/index.js';
import {
  classifyIntentByRule,
  hasMultipleBusinessIntents,
  MULTI_INTENT_CLARIFY_MESSAGE,
  type FlowState,
  type HandoffClassifier,
  type IntentContextHint,
  type IntentName
} from './handoff.js';
import {
  classifySemanticSafety,
  type TurnEmotion
} from './semantic-safety.js';

export type BusinessFlow = Exclude<FlowState, 'none'>;

/**
 * 意图分流只需要的依赖，不导入共用入口。
 * 入口负责在拿到结果后重读办理状态，本模块只负责一次判断本身。
 */
export interface IntentDeps {
  mode: DeploymentMode;
  policyPreclassificationEnabled?: boolean;
  directAnswer?: DirectAnswerConfig;
  handoffClassifier?: HandoffClassifier;
  /** 情绪 B 读取分类结果中的可选当轮情绪。 */
  emotionAwareEnabled?: boolean;
}

export interface IntentResolution {
  intent: IntentName | 'continue';
  source: 'none' | 'rule' | 'model';
  reason: string;
  /** 仅本次模型分类合法时附带的当轮情绪；规则与直达路径不携带。 */
  emotion?: TurnEmotion;
  /** 分类选中的办理入口：流程本身仍负责参数、归属和确认。 */
  forcedFlow?: BusinessFlow;
  /** 多意图澄清等特殊文案；缺省由流程状态决定。 */
  message?: string;
  /** 分类服务超时或不可用时只提示重试，不臆造澄清结论。 */
  error?: boolean;
}

export interface IntentContext {
  flowState: FlowState;
  hasSession: boolean;
  policyText: string;
  /** 已核实的咨询类型与公开标识；只作提示，不替顾客确认型号。 */
  contextHint?: IntentContextHint;
  /** 语义安全门在同一次分类中已验证 safe 的结果；复用它，不再调用分类器。 */
  preclassified?: {
    safety: 'safe';
    intent: IntentName;
    reason: string;
    emotion?: TurnEmotion;
  };
  /** 门控那一次分类的实测耗时，用于轨迹只记一次分类时间。 */
  preclassifiedDurationMs?: number;
}

/** 旧替身的三分类结果映射到统一意图；未知值按不确定处理。 */
function normalizeIntent(value: unknown): IntentName | undefined {
  if (
    value === 'policy' ||
    value === 'exchange' ||
    value === 'address' ||
    value === 'return_request' ||
    value === 'handoff' ||
    value === 'order_query' ||
    value === 'product_qa' ||
    value === 'product_policy_qa' ||
    value === 'clarify' ||
    value === 'chitchat' ||
    value === 'complaint'
  ) {
    return value;
  }
  if (value === 'continue_route') {
    return 'policy';
  }
  return undefined;
}

/**
 * 统一单轮路由：规则给出明确诉求时零分类，未判定时最多一次模型分流。
 * 明确转人工优先于同句办理请求；分类与生成分开写轨迹，互不冒用。
 */
export async function resolveIntent(
  question: string,
  deps: IntentDeps,
  trace: RequestTrace,
  context: IntentContext
): Promise<IntentResolution> {
  const rule = classifyIntentByRule(question, {
    directAnswerEnabled: Boolean(!deps.policyPreclassificationEnabled && deps.directAnswer?.enabled)
  });
  if (rule.outcome === 'matched' && rule.intent === 'handoff') {
    const started = performance.now();
    trace.startSpan('chat.intent_route', {});
    trace.addSpan(
      'chat.intent_route',
      { decision: 'handoff', intent: 'handoff', routeSource: 'rule', reason: rule.reason },
      performance.now() - started
    );
    return { intent: 'handoff', source: 'rule', reason: rule.reason };
  }
  if (rule.outcome === 'matched') {
    return {
      intent: 'continue',
      source: 'rule',
      reason: rule.reason,
      ...(rule.flow ? { forcedFlow: rule.flow } : {})
    };
  }

  const multiIntent = hasMultipleBusinessIntents(question);
  const started = performance.now();
  trace.startSpan('chat.intent_route', {});
  if (context.preclassified) {
    // 安全判定已在入口完成，这里只消费合法业务标签；多意图与强制流程仍按既有规则处理。
    const { intent, reason, emotion } = context.preclassified;
    trace.addSpan(
      'chat.intent_route',
      {
        decision: intent,
        intent,
        routeSource: 'model',
        reason
      },
      context.preclassifiedDurationMs ?? performance.now() - started
    );
    return {
      intent,
      source: 'model',
      reason,
      ...(emotion !== undefined ? { emotion } : {}),
      ...(multiIntent ? { message: MULTI_INTENT_CLARIFY_MESSAGE } : {}),
      ...(intent === 'exchange' || intent === 'address' || intent === 'return_request'
        ? { forcedFlow: intent }
        : {})
    };
  }
  // 本地预置模式没有分类器：政策问法沿用既有问答，其余只澄清，不伪造模型结论。
  if (deps.mode !== 'deepseek' || !deps.handoffClassifier) {
    if (rule.fallbackIntent === 'policy') {
      return {
        intent: 'continue',
        source: 'rule',
        reason: 'policy_fallback'
      };
    }
    return { intent: 'clarify', source: 'none', reason: 'intent_unavailable' };
  }

  let intent: IntentName = 'clarify';
  let reason = 'intent_unavailable';
  let failed = false;
  let emotion: TurnEmotion | undefined;
  if (deps.mode === 'deepseek' && deps.handoffClassifier) {
    try {
      const input = {
        question: context.policyText,
        flowState: context.flowState,
        hasSession: context.hasSession,
        // 提示走独立字段：分类器输入不掺入历史消息、候选或上一轮答复。
        ...(context.contextHint ? { contextHint: context.contextHint } : {})
      };
      if (deps.emotionAwareEnabled) {
        // 情绪 B 的直达分类仍沿用安全、意图与可选情绪契约；分流只读取业务标签。
        const outcome = await classifySemanticSafety(deps.handoffClassifier, input, {
          emotionEnabled: true
        });
        if (outcome.status === 'safe') {
          intent = outcome.intent;
          reason = 'intent_model';
          emotion = outcome.emotion;
        } else {
          failed = true;
        }
      } else {
        const classification = await deps.handoffClassifier.classify(input);
        const result = normalizeIntent(typeof classification === 'object' && classification
          ? classification.intent : classification);
        if (result) {
          intent = result;
          reason = 'intent_model';
        } else {
          failed = true;
        }
      }
    } catch {
      // 服务超时/异常与普通不确定分开：前者提示重试，后者才问主诉。
      failed = true;
    }
  }
  trace.addSpan(
    'chat.intent_route',
    {
      decision: failed ? 'error' : intent,
      intent,
      routeSource: reason === 'intent_model' ? 'model' : 'none',
      reason
    },
    performance.now() - started
  );
  return {
    intent,
    source: reason === 'intent_model' ? 'model' : 'none',
    reason,
    ...(emotion !== undefined ? { emotion } : {}),
    ...(multiIntent ? { message: MULTI_INTENT_CLARIFY_MESSAGE } : {}),
    ...(failed ? { error: true } : {}),
    ...(intent === 'exchange' || intent === 'address' || intent === 'return_request' ? { forcedFlow: intent } : {})
  };
}
