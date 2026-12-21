import { z } from 'zod';
import type { SourceSpan } from './types.js';

export interface PlannedItem { id: 'q1' | 'q2'; question: SourceSpan }

export interface VerifiedMultiPlan { items: [PlannedItem, PlannedItem]; sharedContext?: SourceSpan }

const planKindSchema = z.enum(['single', 'multiple', 'too_many', 'uncertain']);
const proposedKindSchema = z.object({ kind: planKindSchema });
const quoteSchema = z.string().trim().min(1);
const multiPlanSchema = z.object({
  kind: z.literal('multiple'),
  items: z.tuple([quoteSchema, quoteSchema]),
  sharedContext: z.object({
    quote: quoteSchema,
    appliesTo: z.tuple([z.literal('q1'), z.literal('q2')])
  }).strict().optional(),
  discourse: z.object({
    beforeShared: quoteSchema.optional(),
    beforeQ1: quoteSchema.optional(),
    betweenItems: quoteSchema.optional(),
    afterQ2: quoteSchema.optional()
  }).strict().optional()
}).strict();
const confidenceSchema = z.number().finite().min(0).max(1);
const edgeSeparators = /^[\s，,；;。？?！!、：:]+|[\s，,；;。？?！!、：:]+$/gu;

function locate(question: string, quote: string): SourceSpan | 'fragment_missing' | 'fragment_ambiguous' {
  const start = question.indexOf(quote);
  if (start < 0) return 'fragment_missing';
  if (question.indexOf(quote, start + 1) >= 0) return 'fragment_ambiguous';
  return { start, end: start + quote.length, quote };
}

function keepSentenceParticle(question: string, span: SourceSpan): SourceSpan {
  if (question[span.end] !== '呢') return span;
  const end = span.end + 1;
  return { ...span, end, quote: question.slice(span.start, end) };
}

/** 模型判断余文的作用，服务端只核对对应位置的完整原文，不能靠部分命中跳过条件。 */
function matchesDiscourse(gap: string, declared: string | undefined): boolean {
  const text = gap.replace(edgeSeparators, '');
  // 纯分隔标点归一后等同省略，实际空隙里有文字时仍须完整匹配。
  return text === (declared ?? '').replace(edgeSeparators, '');
}

/** 核对问段和共同前提的来源、顺序及余文归属。只有已定位的问段和前提进入检索。 */
export function verifyModelPolicyPlan(question: string, raw: unknown, rawConfidence: unknown) {
  const kind = proposedKindSchema.safeParse(raw);
  const confidence = confidenceSchema.safeParse(rawConfidence);
  const diagnostic = {
    ...(kind.success ? { modelPlanKind: kind.data.kind } : {}),
    ...(confidence.success ? { splitConfidence: confidence.data } : {})
  };
  if (!kind.success) {
    return { diagnostic: { ...diagnostic, planKind: 'fallback', planReason: 'invalid_plan', planDetail: 'schema' } };
  }
  if (kind.data.kind === 'single') return { diagnostic: { ...diagnostic, planKind: 'single' } };
  if (kind.data.kind !== 'multiple') {
    return { diagnostic: { ...diagnostic, planKind: 'fallback', planReason: kind.data.kind === 'too_many' ? 'too_many_items' : 'ambiguous_split' } };
  }
  const reject = (planDetail: 'schema' | 'fragment_missing' | 'fragment_ambiguous' | 'overlap' | 'uncovered_text') => ({
    diagnostic: { ...diagnostic, planKind: 'fallback', planReason: 'invalid_plan', planDetail }
  });
  const parsed = multiPlanSchema.safeParse(raw);
  if (!parsed.success) return reject('schema');
  const [firstQuote, secondQuote] = parsed.data.items;
  const firstSpan = locate(question, firstQuote);
  const secondSpan = locate(question, secondQuote);
  const shared = parsed.data.sharedContext && locate(question, parsed.data.sharedContext.quote);
  if (typeof firstSpan === 'string') return reject(firstSpan);
  if (typeof secondSpan === 'string') return reject(secondSpan);
  if (typeof shared === 'string') return reject(shared);
  const first = keepSentenceParticle(question, firstSpan);
  const second = keepSentenceParticle(question, secondSpan);
  if (first.end > second.start || (shared && shared.end > first.start)) return reject('overlap');
  const { discourse } = parsed.data;
  const gaps = [
    [shared ? question.slice(0, shared.start) : '', discourse?.beforeShared],
    [question.slice(shared?.end ?? 0, first.start), discourse?.beforeQ1],
    [question.slice(first.end, second.start), discourse?.betweenItems],
    [question.slice(second.end), discourse?.afterQ2]
  ] as const;
  for (const [gap, declared] of gaps) {
    if (!matchesDiscourse(gap, declared)) return reject('uncovered_text');
  }

  const plan: VerifiedMultiPlan = {
    items: [{ id: 'q1', question: first }, { id: 'q2', question: second }],
    ...(shared ? { sharedContext: shared } : {})
  };
  return { plan, diagnostic: { ...diagnostic, planKind: 'multiple', itemCount: 2, sharedConditionCount: shared ? 1 : 0 } };
}

const TWO_QUESTION_SEGMENTS = /^\s*([^?？]+[?？])\s*([^?？]+[?？])\s*$/u;
const UNSUPPORTED_BOUNDARY = /[“”"‘’「」『』]|[?？]{2}|还是|或者|二选一/u;
const COMMON_QUESTION_FORM =
  /多少|多久|几天|几日|何时|什么时候|什么|哪|如何|怎么|是否|能否|可否|是不是|会不会|有没有|[吗么][?？]$/u;

export function labelForItem(item: PlannedItem): string {
  const quote = item.question.quote.trim();
  return quote.length > 24 ? `${quote.slice(0, 23)}…` : quote;
}

/** 历史规则基线，仅用于离线对照。 */
export function splitPolicyQuestions(
  question: string
): { items: [PlannedItem, PlannedItem] } | undefined {
  if (UNSUPPORTED_BOUNDARY.test(question)) {
    return undefined;
  }
  const match = TWO_QUESTION_SEGMENTS.exec(question);
  const first = match?.[1]?.trim();
  const second = match?.[2]?.trim();
  if (
    !first ||
    !second ||
    first === second ||
    !COMMON_QUESTION_FORM.test(first) ||
    !COMMON_QUESTION_FORM.test(second)
  ) {
    return undefined;
  }

  const firstStart = question.indexOf(first);
  const secondStart = question.indexOf(second, firstStart + first.length);
  return {
    items: [
      { id: 'q1', question: { start: firstStart, end: firstStart + first.length, quote: first } },
      { id: 'q2', question: { start: secondStart, end: secondStart + second.length, quote: second } }
    ]
  };
}
