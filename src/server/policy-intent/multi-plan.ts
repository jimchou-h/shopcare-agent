import { z } from 'zod';
import type { SourceSpan } from './types.js';

/**
 * 同轮政策计划的服务端契约。
 *
 * 模型只给原文片段与条件归属；q1/q2 的分配、片段定位、顺序和范围都由服务端
 * 按脱敏后的原问重新计算。模型不输出位置数字，避免真实模型算错偏移直接拖垮
 * 合法拆分。
 *
 * 计划只保留原文和归属：条件不翻译成枚举，`topic`、`matter`、`objects` 等
 * 归类标签即使由旧提示词或真实模型附带，也按 passthrough 忽略，不能影响
 * 检索、生成或引用校验。片段找不到、在句中不唯一或归属越界的条件不再拒绝
 * 整轮，但也不能冒充用户事实：定位失败的条件直接丢弃，只有原问中实际未被
 * 认领的余文随子项保留，由共享生成判断是否影响回答。只有子项片段本身无法
 * 定位或两段重叠时才请用户分问。
 */

const fragmentConditionSchema = z
  .object({ fragment: z.string().min(1) })
  // 旧提示词或真实模型可能仍附带 value；执行契约只读 fragment，其余字段忽略。
  .passthrough();

const planItemSchema = z
  .object({
    fragment: z.string().min(1),
    conditions: z.array(fragmentConditionSchema).optional()
  })
  // 归类标签与旧字段不参与执行，忽略而不是让整轮计划因标签格式失败。
  .passthrough();

/** 已定位的条件只保留原文范围；取值方向由模型判断，服务端不再翻译。 */
export type GroundedCondition = { source: SourceSpan };

export type PlannedItem = {
  id: 'q1' | 'q2';
  /** 服务端定位后的子项原文范围。 */
  question: SourceSpan;
  /** 只约束本项的条件，按原文顺序保留。 */
  conditions: GroundedCondition[];
  /**
   * 子项片段外、用户实际说过的未归属原文，随子项检索与生成保留。
   *
   * 只收录从脱敏原问切出的文字，例如片段外的语气词或背景。模型给出但原问
   * 定位失败的条件不能放进来：那只代表模型的额外提案，不是用户提供的事实。
   * 服务端不凭词面特征否决整轮，余文是否有政策含义由共享生成判断。
   */
  residual: string[];
};

const planReasonSchema = z.enum(['ambiguous_split', 'invalid_plan', 'planner_unavailable']);

export const policyQuestionPlanSchema = z.discriminatedUnion('kind', [
  // 单问只需要一个可校验标记：沿用本轮分类结果，直接用原问走既有 C。
  // 容忍附带的旧字段，单问分支不读取任何计划内容。
  z.object({ kind: z.literal('single') }).passthrough(),
  z
    .object({
      kind: z.literal('multiple'),
      items: z.tuple([planItemSchema, planItemSchema]),
      sharedConditions: z.array(fragmentConditionSchema).optional()
    })
    .strict(),
  z.object({ kind: z.literal('ambiguous'), reason: planReasonSchema.optional() }).strict(),
  z.object({ kind: z.literal('too_many'), reason: z.literal('too_many_items').optional() }).strict()
]);

export type PolicyQuestionPlan = z.infer<typeof policyQuestionPlanSchema>;
export type PlanRejectionReason = 'ambiguous_split' | 'invalid_plan' | 'too_many_items';

/**
 * 拒绝分支的细分原因：对外仍只给 `PlanRejectionReason`，这里只用于定位
 * 具体是哪一步校验失败。只描述结构校验步骤，不含问句、引文或位置。
 */
export type PlanRejectionDetail =
  | 'schema'
  | 'model_declared'
  | 'fragment_missing'
  | 'fragment_ambiguous'
  | 'overlap';

export type VerifiedPolicyPlan =
  | { kind: 'single' }
  | {
      kind: 'multiple';
      items: [PlannedItem, PlannedItem];
      sharedConditions: GroundedCondition[];
    }
  | { kind: 'rejected'; reason: PlanRejectionReason; detail: PlanRejectionDetail };

/** 已认领片段之外的余文只裁掉首尾标点；是否有政策含义交给模型判断。 */
function residualText(raw: string): string | undefined {
  const trimmed = raw
    .trim()
    .replace(/^[\s\p{P}\p{S}]+/u, '')
    .replace(/[\s\p{P}\p{S}]+$/u, '');
  return trimmed.length > 0 ? trimmed : undefined;
}

function overlaps(left: SourceSpan, right: SourceSpan): boolean {
  return left.start < right.end && right.start < left.end;
}

type LocatedFragment = { span: SourceSpan } | { problem: 'missing' | 'ambiguous' };

/** 片段必须逐字出现在原问中且只出现一次；出现多次时无法判断归属，交回澄清。 */
function locateFragment(question: string, fragment: string): LocatedFragment {
  const start = question.indexOf(fragment);
  if (start < 0) {
    return { problem: 'missing' };
  }
  if (question.indexOf(fragment, start + 1) >= 0) {
    return { problem: 'ambiguous' };
  }
  return { span: { start, end: start + fragment.length, quote: fragment } };
}

interface BuiltItem {
  item: PlannedItem;
}

type BuildResult = { built: BuiltItem } | { detail: PlanRejectionDetail };

/** 把模型给的片段收敛成一个可执行子项；位置只在服务端生成。 */
function buildItem(raw: z.infer<typeof planItemSchema>, question: string): BuildResult {
  const located = locateFragment(question, raw.fragment);
  if ('problem' in located) {
    return { detail: located.problem === 'missing' ? 'fragment_missing' : 'fragment_ambiguous' };
  }
  const questionSpan = located.span;
  const conditions: GroundedCondition[] = [];
  const residual: string[] = [];
  for (const condition of raw.conditions ?? []) {
    const found = locateFragment(question, condition.fragment);
    // 定位失败说明这是模型的额外提案，不是用户说过的事实：直接丢弃，
    // 不能把它拼进检索或生成。原问里真正的余文由后面的缝隙扫描保留。
    if ('problem' in found) {
      continue;
    }
    conditions.push({ source: found.span });
  }
  return {
    built: {
      item: { id: 'q1', question: questionSpan, conditions, residual }
    }
  };
}

/** 校验双问计划；顺序由服务端按原文位置重排，模型列出的先后不影响结果。 */
function buildMultiple(
  rawItems: [z.infer<typeof planItemSchema>, z.infer<typeof planItemSchema>],
  rawShared: readonly z.infer<typeof fragmentConditionSchema>[],
  question: string
):
  | {
      items: [PlannedItem, PlannedItem];
      sharedConditions: GroundedCondition[];
    }
  | { detail: PlanRejectionDetail } {
  const first = buildItem(rawItems[0], question);
  if ('detail' in first) {
    return first;
  }
  const second = buildItem(rawItems[1], question);
  if ('detail' in second) {
    return second;
  }
  const ordered = [first.built, second.built].sort(
    (left, right) => left.item.question.start - right.item.question.start
  ) as [BuiltItem, BuiltItem];
  const itemSpans = ordered.map((entry) => entry.item.question);
  if (overlaps(itemSpans[0]!, itemSpans[1]!)) {
    return { detail: 'overlap' };
  }

  // 局部条件压到另一项范围时归属不确定：暂缓这条条件，但保留两项的其余内容。
  for (const entry of ordered) {
    const own = entry.item.question;
    const other = itemSpans[0] === own ? itemSpans[1]! : itemSpans[0]!;
    entry.item.conditions = entry.item.conditions.filter(
      (condition) => !overlaps(condition.source, other)
    );
  }

  const sharedConditions: GroundedCondition[] = [];
  for (const condition of rawShared) {
    const found = locateFragment(question, condition.fragment);
    // 与局部条件同一来源约束：共享条件也必须在原问中定位成功。定位失败
    // 说明是模型附加的前提，不能因此影响两项；原问余文另行保留。
    if ('problem' in found) {
      continue;
    }
    const grounded: GroundedCondition = { source: found.span };
    if (
      itemSpans.some((span) => overlaps(span, grounded.source)) ||
      sharedConditions.some((other) => overlaps(other.source, grounded.source))
    ) {
      continue;
    }
    sharedConditions.push(grounded);
  }

  // 已认领片段之外的余文不再用词面规则拒绝整轮：标点裁剪后随两项保留，
  // 由共享生成判断它是否影响回答，必要时只让受影响的子项澄清。
  const covered = [
    ...ordered.flatMap((entry) => [
      entry.item.question,
      ...entry.item.conditions.map((condition) => condition.source)
    ]),
    ...sharedConditions.map((condition) => condition.source)
  ].sort((left, right) => left.start - right.start);
  const gaps: string[] = [];
  let cursor = 0;
  for (const span of covered) {
    if (span.start < cursor) {
      continue;
    }
    const note = residualText(question.slice(cursor, span.start));
    if (note) {
      gaps.push(note);
    }
    cursor = Math.max(cursor, span.end);
  }
  const tail = residualText(question.slice(cursor));
  if (tail) {
    gaps.push(tail);
  }
  for (const note of gaps) {
    ordered[0]!.item.residual.push(note);
    ordered[1]!.item.residual.push(note);
  }

  return {
    items: [
      {
        id: 'q1',
        question: ordered[0]!.item.question,
        conditions: ordered[0]!.item.conditions,
        residual: ordered[0]!.item.residual
      },
      {
        id: 'q2',
        question: ordered[1]!.item.question,
        conditions: ordered[1]!.item.conditions,
        residual: ordered[1]!.item.residual
      }
    ],
    sharedConditions
  };
}

/**
 * 把模型输出收敛成可执行计划；对外只返回固定原因码，另附细分分支供诊断。
 */
export function verifyPolicyPlan(raw: unknown, question: string): VerifiedPolicyPlan {
  const parsed = policyQuestionPlanSchema.safeParse(raw);
  if (!parsed.success) {
    return { kind: 'rejected', reason: 'invalid_plan', detail: 'schema' };
  }
  const plan = parsed.data;
  if (plan.kind === 'too_many') {
    return { kind: 'rejected', reason: 'too_many_items', detail: 'model_declared' };
  }
  if (plan.kind === 'ambiguous') {
    return { kind: 'rejected', reason: 'ambiguous_split', detail: 'model_declared' };
  }
  if (plan.kind === 'single') {
    // 单问不读取计划内容：由路由用原问走既有 C，不再做第二次分类。
    return { kind: 'single' };
  }
  const built = buildMultiple(plan.items, plan.sharedConditions ?? [], question);
  if ('detail' in built) {
    return { kind: 'rejected', reason: 'invalid_plan', detail: built.detail };
  }
  return { kind: 'multiple', items: built.items, sharedConditions: built.sharedConditions };
}

/** 标签由服务端从已定位片段生成；模型不提供页面文案。 */
export function labelForItem(item: PlannedItem): string {
  const quote = item.question.quote.trim();
  return quote.length > 24 ? `${quote.slice(0, 23)}…` : quote;
}

/**
 * 合并局部与共享条件：同一原文只保留一次，共享条件不重复渲染子项已含的表述。
 *
 * 语义是否同义交给模型判断；服务端只做逐字去重，避免把不同措辞写成同一个枚举。
 */
export function mergeItemConditions(
  item: PlannedItem,
  sharedConditions: readonly GroundedCondition[]
): GroundedCondition[] {
  const base = item.question.quote;
  const seen = new Set(item.conditions.map((condition) => condition.source.quote.trim()));
  const merged = [...item.conditions];
  for (const condition of sharedConditions) {
    const quote = condition.source.quote.trim();
    if (!quote || seen.has(quote) || base.includes(quote)) {
      continue;
    }
    seen.add(quote);
    merged.push(condition);
  }
  return merged;
}

/** 把已合并条件与未归属余文按原文拼到子项检索问句尾部，逐项继承同一份上下文。 */
export function itemQuestionText(
  item: PlannedItem,
  conditions: readonly GroundedCondition[]
): string {
  const base = item.question.quote.trim();
  const seen = new Set<string>();
  const suffixes: string[] = [];
  const append = (raw: string): void => {
    const quote = raw.trim();
    if (!quote || seen.has(quote) || base.includes(quote)) {
      return;
    }
    seen.add(quote);
    suffixes.push(quote);
  };
  for (const condition of conditions) {
    append(condition.source.quote);
  }
  // 条件之后拼接原问中未归属的余文；模型定位失败的条件不会进入这里。
  for (const note of item.residual) {
    append(note);
  }
  return suffixes.length > 0 ? `${base}，${suffixes.join('，')}` : base;
}
