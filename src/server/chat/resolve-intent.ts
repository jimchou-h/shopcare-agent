import type { DeploymentMode, DirectAnswerConfig } from '../config.js';
import { verifyModelPolicyPlan, type VerifiedMultiPlan } from '../policy-intent/multi-plan.js';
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
}

export interface IntentResolution {
  intent: IntentName | 'continue';
  source: 'none' | 'rule' | 'model';
  reason: string;
  /** 分类选中的办理入口：流程本身仍负责参数、归属和确认。 */
  forcedFlow?: BusinessFlow;
  /** 多意图澄清等特殊文案；缺省由流程状态决定。 */
  message?: string;
  /** 分类服务超时或不可用时只提示重试，不臆造澄清结论。 */
  error?: boolean;
  /** 已核验的双诉求计划；只有它存在时才进入多诉求编排。 */
  multiPlan?: VerifiedMultiPlan;
}

export interface IntentContext {
  flowState: FlowState;
  hasSession: boolean;
  replayPlan: boolean;
  policyText: string;
  /** 已核实的咨询类型与公开标识；只作提示，不替顾客确认型号。 */
  contextHint?: IntentContextHint;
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
    value === 'clarify'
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

  const started = performance.now();
  trace.startSpan('chat.intent_route', {});
  let intent: IntentName = 'clarify';
  let reason = 'intent_unavailable';
  let failed = false;
  let rawPlan: unknown;
  let rawConfidence: unknown;
  if (deps.mode === 'deepseek' && deps.handoffClassifier) {
    try {
      const classification = await deps.handoffClassifier.classify({
        question: context.policyText,
        flowState: context.flowState,
        hasSession: context.hasSession,
        // 提示走独立字段：分类器输入不掺入历史消息、候选或上一轮答复。
        ...(context.contextHint ? { contextHint: context.contextHint } : {}),
        ...(context.replayPlan ? { policyPlanning: true } : {})
      });
      const result = normalizeIntent(typeof classification === 'object' && classification
        ? classification.intent : classification);
      if (result) {
        intent = result;
        reason = 'intent_model';
        if (context.replayPlan && result === 'policy' && typeof classification === 'object' && classification) {
          rawPlan = classification.policyPlan;
          rawConfidence = classification.splitConfidence;
        }
      } else {
        failed = true;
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
  let multiPlan: IntentResolution['multiPlan'];
  if (intent === 'policy' && context.replayPlan) {
    const planStarted = performance.now();
    trace.startSpan('chat.policy_plan', {});
    const verified = verifyModelPolicyPlan(context.policyText, rawPlan, rawConfidence);
    multiPlan = verified.plan;
    trace.addSpan(
      'chat.policy_plan',
      verified.diagnostic,
      performance.now() - planStarted
    );
  }

  return {
    intent,
    source: reason === 'intent_model' ? 'model' : 'none',
    reason,
    ...(multiIntent ? { message: MULTI_INTENT_CLARIFY_MESSAGE } : {}),
    ...(failed ? { error: true } : {}),
    ...(intent === 'exchange' || intent === 'address' || intent === 'return_request' ? { forcedFlow: intent } : {}),
    ...(multiPlan ? { multiPlan } : {})
  };
}
