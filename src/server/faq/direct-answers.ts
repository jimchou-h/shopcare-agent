import { readFileSync } from 'node:fs';
import { z } from 'zod';
import type { FaqEntry } from './corpus.js';

/**
 * 已审核直答集：只收录完整问法、绑定条款与冻结文案。
 *
 * 它与检索分数无关，匹配发生在检索之前；问法归一化只允许首尾空白、
 * 大小写和句末标点差异，数字、否定、条件与附加诉求一律保留。
 */
const directAnswerEntrySchema = z.object({
  question: z.string().trim().min(1),
  sourceId: z.string().regex(/^faq-[a-z0-9-]+$/),
  answer: z.string().trim().min(1)
});

export const directAnswerSetSchema = z.object({
  version: z.string().trim().min(1),
  corpusVersion: z.string().trim().min(1),
  entries: z.array(directAnswerEntrySchema).min(1)
});

export type DirectAnswerSet = z.infer<typeof directAnswerSetSchema>;
export type DirectAnswerEntry = DirectAnswerSet['entries'][number];

export type DirectAnswerMatch =
  | { matched: false; reason: 'direct_not_matched' | 'direct_clause_unavailable' }
  | { matched: true; entry: DirectAnswerEntry; clause: FaqEntry };

const DEFAULT_DIRECT_ANSWERS_PATH = new URL('../../../content/direct-answers.json', import.meta.url);

/** 加载冻结文件；格式或语料版本不匹配时直接报错，不让未审核文案进入正式答复。 */
export function loadDirectAnswerSet(path: URL = DEFAULT_DIRECT_ANSWERS_PATH): DirectAnswerSet {
  const parsed = directAnswerSetSchema.safeParse(JSON.parse(readFileSync(path, 'utf8')));
  if (!parsed.success) {
    throw new Error('已审核直答集格式不正确，请检查 content/direct-answers.json。');
  }
  return parsed.data;
}

export const DIRECT_ANSWER_SET = loadDirectAnswerSet();

/** 只消除书写差异，不改写问法语义。 */
export function normalizeDirectQuestion(question: string): string {
  return question.trim().toLowerCase().replace(/[。！？!?.]+$/u, '');
}

/** 条款必须属于当前语料版本，且答复确实来自该条款，避免绑定串线。 */
export function isDirectAnswerClauseAvailable(
  entry: DirectAnswerEntry,
  clause: FaqEntry | undefined,
  corpusVersion: string,
  context: {
    corpusVersion: string;
    now?: Date;
    questionDate?: string;
    accessGrantedIds?: ReadonlySet<string>;
  }
): clause is FaqEntry {
  if (!clause || clause.id !== entry.sourceId || clause.answer !== entry.answer) {
    return false;
  }
  if (context.corpusVersion !== corpusVersion) {
    return false;
  }
  if (clause.access === 'restricted' && !context.accessGrantedIds?.has(clause.id)) {
    return false;
  }
  const knownDate = context.questionDate ?? context.now?.toISOString().slice(0, 10);
  if (
    knownDate &&
    ((clause.effectiveFrom && knownDate < clause.effectiveFrom) ||
      (clause.effectiveTo && knownDate > clause.effectiveTo))
  ) {
    return false;
  }
  return true;
}

/** 完整问法优先匹配；命中后仍要复核绑定条款，不能只凭问法直接返回文案。 */
export function matchDirectAnswer(
  question: string,
  corpus: readonly FaqEntry[],
  set: DirectAnswerSet,
  context: {
    corpusVersion: string;
    now?: Date;
    questionDate?: string;
    accessGrantedIds?: ReadonlySet<string>;
  }
): DirectAnswerMatch {
  const normalized = normalizeDirectQuestion(question);
  const entry = set.entries.find(
    (candidate) => normalizeDirectQuestion(candidate.question) === normalized
  );
  if (!entry) {
    return { matched: false, reason: 'direct_not_matched' };
  }
  const clause = corpus.find((candidate) => candidate.id === entry.sourceId);
  if (!isDirectAnswerClauseAvailable(entry, clause, set.corpusVersion, context)) {
    return { matched: false, reason: 'direct_clause_unavailable' };
  }
  return { matched: true, entry, clause };
}
