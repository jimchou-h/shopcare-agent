import type { ChatFocus } from '../chat/context-store.js';
import { FAQ_CORPUS_VERSION } from '../faq/corpus.js';
import {
  currentPolicyAspects,
  type PolicyAspect,
  type PolicyAspectTopic,
  type PolicyAspectsMap
} from './policy-aspects.js';
import { rewritePolicyQuery } from './query-rewrite.js';

/**
 * 上下文省略追问的枚举槽位与固定模板改写。
 *
 * 只服务「上一轮已核验单一政策维度 + 本轮明确跨主题短问」这一可核验场景。
 * 来源来自页级焦点与版本化映射，目标来自本轮脱敏原问；不抽取顾客事实、
 * 不调用改写模型、不把映射目标条款 ID 直接塞进候选。
 */

/** 查询策略分组：A 仅原问（回退与评测基线），B 仅改写（生产默认），C 双查询（保留对照能力，暂不默认启用）。 */
export type ContextualQueryGroup = 'A' | 'B' | 'C';

/** 生产默认采用 B：仅在有效唯一锚点与明确跨主题短问同时成立时改写；未触发或失效回退 A。 */
export const DEFAULT_CONTEXTUAL_QUERY_GROUP: ContextualQueryGroup = 'B';

export const CONTEXTUAL_QUERY_GROUPS: readonly ContextualQueryGroup[] = ['A', 'B', 'C'];

export interface ContextualQueryContext {
  readonly previousTopic: PolicyAspectTopic;
  readonly previousAspect: PolicyAspect;
  readonly targetTopic: PolicyAspectTopic;
}

/** 固定跳过原因；只用于追踪与评测报告，不进入顾客响应。 */
export type ContextualQuerySkipReason =
  | 'group_a'
  | 'ineligible_strategy'
  | 'no_focus'
  | 'invalid_anchor'
  | 'invalid_aspects'
  | 'unsupported_pattern'
  | 'same_topic'
  | 'no_target_mapping'
  | 'same_query'
  | 'rewrite_side_failed';

/** 固定降级原因；只描述执行路径，不承载自由文本或上游错误原文。 */
export type ContextualQueryDegradationReason =
  | 'vector_unavailable'
  | 'rewrite_side_failed';

/** 三个检索维度对应的固定短语；精排提示只使用这些标签，不拼接历史原文。 */
export const ASPECT_LABELS: Record<PolicyAspect, string> = {
  shipping_fee: '运费承担',
  application_window: '申请期限',
  item_condition: '商品条件'
};

const TOPIC_WORDS: Record<PolicyAspectTopic, string> = {
  return: '退货',
  exchange: '换货'
};

const ASPECT_TEMPLATES: Record<PolicyAspect, (topicWord: string) => string> = {
  shipping_fee: (word) => `${word}运费由谁承担？`,
  application_window: (word) => `${word}申请期限是多久？`,
  item_condition: (word) => `${word}商品需要满足什么条件？`
};

/** 仅为识别去首尾空白与至多一个末尾问号；原问 O 始终保留脱敏输入原样。 */
export function normalizeShortQuestion(question: string): string {
  return question.trim().replace(/[？?]$/u, '').trim();
}

/** 首版审核过的有限句式；主题词本身、额外事实、明确维度、否定与办理都不在其中。 */
function shortPatternsFor(word: string): readonly string[] {
  return [
    `${word}呢`,
    `那${word}呢`,
    `那如果是${word}呢`,
    `如果${word}的话呢`,
    `那${word}的话呢`
  ];
}

function targetTopicOf(question: string): PolicyAspectTopic | undefined {
  const normalized = normalizeShortQuestion(question);
  const matched: PolicyAspectTopic[] = [];
  for (const topic of ['return', 'exchange'] as const) {
    if (shortPatternsFor(TOPIC_WORDS[topic]).includes(normalized)) {
      matched.push(topic);
    }
  }
  return matched.length === 1 ? matched[0] : undefined;
}

export interface ContextualQueryPlan {
  /** 由服务端评测装配注入的预分组；缺省按生产默认 B，不接受客户端指定。 */
  readonly assignedGroup: ContextualQueryGroup;
  /** 实际执行策略；无有效改写或降级时为 A。 */
  readonly actualGroup: ContextualQueryGroup;
  /** 本轮脱敏输入原样保留。 */
  readonly originalQuestion: string;
  /** 固定模板构造的独立改写问；仅在 B/C 有效改写时填写。 */
  readonly rewrittenQuestion?: string;
  /** 三个枚举槽位；B/C 的精排与生成提示共用，降级撤下历史提示时移除。 */
  readonly context?: ContextualQueryContext;
  /** 目标映射条款 ID，仅用于校验与评测标注，不得直接塞入候选。 */
  readonly targetClauseId?: string;
  readonly skipReason?: ContextualQuerySkipReason;
  readonly degradationReason?: ContextualQueryDegradationReason;
}

/** 只进追踪与评测观测的固定摘要，不含问句、历史、身份或凭证。 */
export interface ContextualTraceSummary {
  readonly assignedGroup: ContextualQueryGroup;
  readonly actualGroup: ContextualQueryGroup;
  readonly skipReason?: ContextualQuerySkipReason;
  readonly degradationReason?: ContextualQueryDegradationReason;
  readonly targetClauseId?: string;
  readonly listCount: number;
  readonly queryEncodeCount: number;
  readonly durationMs: number;
}

export interface PlanContextualQueryInput {
  question: string;
  focus?: ChatFocus;
  assignedGroup?: ContextualQueryGroup;
  /** 显式传 null 表示运行期映射不可用；省略时按当前映射加载。 */
  aspects?: PolicyAspectsMap | null;
  /** 调用方按链与策略判定本轮是否具备改写资格。 */
  eligible?: boolean;
}

function skip(
  assignedGroup: ContextualQueryGroup,
  originalQuestion: string,
  reason: ContextualQuerySkipReason
): ContextualQueryPlan {
  return { assignedGroup, actualGroup: 'A', originalQuestion, skipReason: reason };
}

/**
 * 由有效焦点、当前映射与本轮短问生成至多一条独立改写问。
 *
 * 失败与不确定时一律返回 A 计划并附固定跳过原因，不改变原问与业务路径。
 */
export function planContextualQuery(input: PlanContextualQueryInput): ContextualQueryPlan {
  const assignedGroup = input.assignedGroup ?? DEFAULT_CONTEXTUAL_QUERY_GROUP;
  const originalQuestion = input.question;
  const aspects = input.aspects === undefined ? currentPolicyAspects() : input.aspects;
  if (assignedGroup === 'A') {
    return skip('A', originalQuestion, 'group_a');
  }
  if (input.eligible === false) {
    return skip(assignedGroup, originalQuestion, 'ineligible_strategy');
  }
  const focus = input.focus;
  if (!focus) {
    return skip(assignedGroup, originalQuestion, 'no_focus');
  }
  if (
    (focus.kind !== 'policy' && focus.kind !== 'joint') ||
    !focus.verifiedPolicyId ||
    !focus.policyAspectVersion ||
    focus.corpusVersion !== FAQ_CORPUS_VERSION
  ) {
    return skip(assignedGroup, originalQuestion, 'invalid_anchor');
  }
  if (!aspects || aspects.corpusVersion !== FAQ_CORPUS_VERSION || aspects.identity !== focus.policyAspectVersion) {
    return skip(assignedGroup, originalQuestion, 'invalid_aspects');
  }
  const source = aspects.lookupByClause(focus.verifiedPolicyId);
  if (!source) {
    return skip(assignedGroup, originalQuestion, 'invalid_anchor');
  }
  const targetTopic = targetTopicOf(originalQuestion);
  if (!targetTopic) {
    return skip(assignedGroup, originalQuestion, 'unsupported_pattern');
  }
  if (targetTopic === source.topic) {
    return skip(assignedGroup, originalQuestion, 'same_topic');
  }
  const targets = aspects.entries.filter(
    (entry) => entry.topic === targetTopic && entry.aspect === source.aspect
  );
  if (targets.length !== 1) {
    return skip(assignedGroup, originalQuestion, 'no_target_mapping');
  }
  const rewrittenQuestion = ASPECT_TEMPLATES[source.aspect](TOPIC_WORDS[targetTopic]);
  // O/R 规范化后相同，或既有同义扩展后实际查询相同，三组都只走一次 A。
  if (
    normalizeShortQuestion(originalQuestion) === normalizeShortQuestion(rewrittenQuestion) ||
    rewritePolicyQuery(originalQuestion) === rewritePolicyQuery(rewrittenQuestion)
  ) {
    return skip(assignedGroup, originalQuestion, 'same_query');
  }
  const context: ContextualQueryContext = {
    previousTopic: source.topic,
    previousAspect: source.aspect,
    targetTopic
  };
  return {
    assignedGroup,
    actualGroup: assignedGroup,
    originalQuestion,
    rewrittenQuestion,
    context,
    targetClauseId: targets[0]!.clauseId
  };
}

/** B/C 共用的精排提示：当前原问优先，历史只用固定维度短语。 */
export function contextualRerankQuery(question: string, context: ContextualQueryContext): string {
  return `当前问题：${question}／上一轮咨询维度：${ASPECT_LABELS[context.previousAspect]}`;
}

/** 改写侧执行异常时撤下历史提示，仅保留原问侧已经取得的结果。 */
export function degradeRewritePlan(plan: ContextualQueryPlan): ContextualQueryPlan {
  return {
    assignedGroup: plan.assignedGroup,
    actualGroup: 'A',
    originalQuestion: plan.originalQuestion,
    skipReason: 'rewrite_side_failed',
    degradationReason: 'rewrite_side_failed'
  };
}
