import { z } from 'zod';
import {
  conditionSchema,
  sourceSpanSchema,
  verifiedIntentSchema,
  type Condition,
  type SourceSpan,
  type VerifiedIntent
} from './types.js';
import { validSpan } from './shadow.js';

/**
 * 同轮政策计划的服务端契约。
 *
 * 模型只提出计划，所有位置范围都以脱敏后的原问为唯一坐标重新校验。
 * 不能绑定到原文、遗漏有效问句或把局部条件当共享条件时，整轮按无法拆分处理。
 */

const groundedConditionSchema = z
  .object({ value: conditionSchema, source: sourceSpanSchema })
  .strict();

export type GroundedCondition = z.infer<typeof groundedConditionSchema>;

const q1ItemSchema = z
  .object({ id: z.literal('q1'), verified: verifiedIntentSchema })
  .strict();
const q2ItemSchema = z
  .object({ id: z.literal('q2'), verified: verifiedIntentSchema })
  .strict();

export type PlannedItem =
  | z.infer<typeof q1ItemSchema>
  | z.infer<typeof q2ItemSchema>;

const planReasonSchema = z.enum(['ambiguous_split', 'invalid_plan', 'planner_unavailable']);

export const policyQuestionPlanSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('single'), items: z.tuple([q1ItemSchema]) }).strict(),
  z
    .object({
      kind: z.literal('multiple'),
      items: z.tuple([q1ItemSchema, q2ItemSchema]),
      sharedConditions: z.array(groundedConditionSchema)
    })
    .strict(),
  z.object({ kind: z.literal('ambiguous'), reason: planReasonSchema }).strict(),
  z.object({ kind: z.literal('too_many'), reason: z.literal('too_many_items') }).strict()
]);

export type PolicyQuestionPlan = z.infer<typeof policyQuestionPlanSchema>;
export type PlanRejectionReason = 'ambiguous_split' | 'invalid_plan' | 'too_many_items';

export type VerifiedPolicyPlan =
  | { kind: 'single'; items: [PlannedItem] }
  | {
      kind: 'multiple';
      items: [PlannedItem, PlannedItem];
      sharedConditions: GroundedCondition[];
    }
  | { kind: 'rejected'; reason: PlanRejectionReason };

/** 允许留在子项范围外的只有标点和明确的并列、礼貌用语；有效问句不能被丢在缝里。 */
const GAP_PATTERN =
  /^(?:[\s，,。？?！!；;、：:~—-]*|(?:和|与|及|以及|并|并且|同时|另外|还有|请|请问|帮我|我想|问下|一下|呢|吗|的话)*)$/u;

/** 局部否定、例外与条件冲突不能作为请求级共享条件继承。 */
const LOCAL_CONDITION_PATTERN = /(?:不是|不|非|除|除非|例外|只|仅|但是|但|然而|否则)/u;

function allSpans(verified: VerifiedIntent): SourceSpan[] {
  const intent = verified.intent;
  const spans = [intent.question, ...intent.background, ...intent.conditions.map((item) => item.source), ...intent.negatedMatters.map((item) => item.source)];
  if (intent.state === 'resolved') {
    spans.push(intent.topic.source, intent.matter.source, ...intent.objects.map((item) => item.source));
  }
  return spans;
}

function within(inner: SourceSpan, outer: SourceSpan): boolean {
  return inner.start >= outer.start && inner.end <= outer.end;
}

function overlaps(left: SourceSpan, right: SourceSpan): boolean {
  return left.start < right.end && right.start < left.end;
}

function spansAreValid(verified: VerifiedIntent, question: string): boolean {
  return allSpans(verified).every((span) => validSpan(span, question));
}

function verifyMultiple(
  items: [PlannedItem, PlannedItem],
  sharedConditions: GroundedCondition[],
  question: string
): boolean {
  const [first, second] = items;
  if (!spansAreValid(first.verified, question) || !spansAreValid(second.verified, question)) {
    return false;
  }
  if (first.verified.intent.question.quote !== question.slice(first.verified.intent.question.start, first.verified.intent.question.end)) {
    return false;
  }
  if (second.verified.intent.question.quote !== question.slice(second.verified.intent.question.start, second.verified.intent.question.end)) {
    return false;
  }
  // 两项必须按原文顺序排列且不重叠，避免模型交换顺序或重复认领同一句。
  if (first.verified.intent.question.start >= second.verified.intent.question.start) {
    return false;
  }
  if (overlaps(first.verified.intent.question, second.verified.intent.question)) {
    return false;
  }
  const ranges = items.map((item) => item.verified.intent.question);
  for (const item of items) {
    const range = item.verified.intent.question;
    const allowed = [range, ...item.verified.intent.background];
    if (!allowed.every((span) => validSpan(span, question))) {
      return false;
    }
    // topic/matter/objects/conditions/negated 都必须属于本项，不能跨项借证据。
    for (const span of allSpans(item.verified)) {
      if (!allowed.some((outer) => within(span, outer))) {
        return false;
      }
    }
  }
  for (const condition of sharedConditions) {
    if (!validSpan(condition.source, question) || LOCAL_CONDITION_PATTERN.test(condition.source.quote)) {
      return false;
    }
    if (ranges.some((range) => overlaps(range, condition.source))) {
      return false;
    }
    if (sharedConditions.some((other) => other !== condition && overlaps(other.source, condition.source))) {
      return false;
    }
  }
  // 所有已核验范围按位置铺开后，缝隙只能是标点或并列词，不能藏未认领的政策诉求。
  const covered: SourceSpan[] = [
    ...items.flatMap((item) => allSpans(item.verified)),
    ...sharedConditions.map((condition) => condition.source)
  ].sort((left, right) => left.start - right.start);
  let cursor = 0;
  for (const span of covered) {
    if (span.start < cursor) {
      continue;
    }
    if (!GAP_PATTERN.test(question.slice(cursor, span.start))) {
      return false;
    }
    cursor = Math.max(cursor, span.end);
  }
  return GAP_PATTERN.test(question.slice(cursor));
}

/**
 * 把模型输出收敛成可执行计划；任何结构或范围问题都只返回固定原因码。
 */
export function verifyPolicyPlan(raw: unknown, question: string): VerifiedPolicyPlan {
  const parsed = policyQuestionPlanSchema.safeParse(raw);
  if (!parsed.success) {
    return { kind: 'rejected', reason: 'invalid_plan' };
  }
  const plan = parsed.data;
  if (plan.kind === 'too_many') {
    return { kind: 'rejected', reason: 'too_many_items' };
  }
  if (plan.kind === 'ambiguous') {
    return { kind: 'rejected', reason: plan.reason === 'invalid_plan' ? 'invalid_plan' : 'ambiguous_split' };
  }
  if (plan.kind === 'single') {
    const item = plan.items[0]!;
    if (!spansAreValid(item.verified, question) || item.verified.intent.question.quote !== question) {
      return { kind: 'rejected', reason: 'invalid_plan' };
    }
    return { kind: 'single', items: [item] };
  }
  if (!verifyMultiple(plan.items, plan.sharedConditions, question)) {
    return { kind: 'rejected', reason: 'invalid_plan' };
  }
  return { kind: 'multiple', items: plan.items, sharedConditions: plan.sharedConditions };
}

/** 标签由服务端从已核验范围生成；模型不提供页面文案。 */
export function labelForItem(item: PlannedItem): string {
  const quote = item.verified.intent.question.quote.trim();
  return quote.length > 24 ? `${quote.slice(0, 23)}…` : quote;
}

/** 共享条件放到每个子项的检索问句尾部，逐项继承同一条件。 */
export function itemQuestionText(
  item: PlannedItem,
  sharedConditions: readonly GroundedCondition[]
): string {
  const conditions = [
    ...item.verified.intent.conditions.map((entry) => entry.value),
    ...sharedConditions.map((entry) => entry.value)
  ];
  const render = (condition: Condition): string =>
    condition.key === 'inspection'
      ? condition.value === 'passed'
        ? '验收无误'
        : '验收待完成'
      : condition.key === 'return_extent'
        ? condition.value === 'partial'
          ? '部分退货'
          : '整件退货'
        : condition.value === 'cross_border'
          ? '跨境支付'
          : '境内支付';
  const suffix = [...new Set(conditions.map(render))];
  const base = item.verified.intent.question.quote.trim();
  return suffix.length > 0 ? `${base}，${suffix.join('，')}` : base;
}
