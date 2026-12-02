import { FAQ_CORPUS, type FaqEntry } from './corpus.js';

export type RetrievalResult =
  | { status: 'matched'; entry: FaqEntry; matchedKeywords: string[]; score: number }
  | { status: 'none' }
  | { status: 'ambiguous' };

/** 去掉大小写、空白和标点差异，让"换货期限是多久？"和"换货期限是多久"等价。 */
export function normalizeQuestion(input: string): string {
  return input.normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
}

/** 按中文/英文标点切分分句，避免把不同分句的主题词和关键词拼成一次命中。 */
const CLAUSE_SEPARATOR = /[，,。.；;！!？?、\r\n]+/u;

/**
 * 把问题切成规范化后的分句。语义候选的主题判断也复用它，
 * 保证"主题词与关键词必须在同一分句命中"和"不得跨分句拼接主题"使用同一口径。
 */
export function splitQuestionClauses(question: string): string[] {
  return question
    .split(CLAUSE_SEPARATOR)
    .map(normalizeQuestion)
    .filter((clause) => clause.length > 0);
}

/**
 * 判断单个条款是否能回答问题的具体诉求。
 *
 * 与 retrieveFaq 同口径：主题词和该条款的关键词必须落在同一分句，
 * 且明确否定该主题的分句不算。生成模式据此筛选候选与复核模型所选条款，
 * 避免"换货"主题下的流程条款被拿来回答期限问题。
 */
export function entryAnswersQuestion(entry: FaqEntry, question: string): boolean {
  for (const clause of splitQuestionClauses(question)) {
    if (!clause.includes(normalizeQuestion(entry.topic))) {
      continue;
    }
    // 否定该主题的分句（如"我不想换货"）不是咨询服务，不能作为诉求命中。
    const beforeTopic = clause.slice(0, clause.indexOf(normalizeQuestion(entry.topic)));
    if (/(?:不想|不打算|不要|不用|不需要|不支持|不能|无法|没打算|并非|不是)(?:再|继续)?$/u.test(beforeTopic)) {
      // 「不能换货吗」这类疑问句仍在咨询资格，保留。
      const asks = /(?:是否|能否|可否|能不能|可不可以|会不会|是不是)/u.test(clause) ||
        /(?:吗|呢|吧|么)$/u.test(clause);
      if (!asks) {
        continue;
      }
    }
    if (entry.keywords.some((keyword) => clause.includes(normalizeQuestion(keyword)))) {
      return true;
    }
  }
  return false;
}

/**
 * 在单个分句内匹配主题词和具体关键词，只有整体能唯一对应一个条目时才回答。
 *
 * 主题词（换货/退货）只决定条目的适用方向，单独命中不足以支持政策结论；
 * 还必须和至少一个具体关键词出现在同一分句，避免"条件""邮费"这类泛词、
 * 以及"我不想换货，……条件"这种跨分句拼接造成误匹配。问题涉及多个条目时
 * 视为无法用单条政策回答，返回 `ambiguous`；没有任何候选时返回 `none`。
 * 检索结果只依赖输入与固定语料，便于重复验收。
 */
export function retrieveFaq(
  question: string,
  corpus: readonly FaqEntry[] = FAQ_CORPUS
): RetrievalResult {
  // splitQuestionClauses 按标点切句并规范化，匹配以单个分句为单位，
  // 这样主题词与关键词必须落在同一分句，防止跨分句拼出误命中。
  const clauses = splitQuestionClauses(question);

  // 问题里没有有效分句（空串或纯标点），没有任何可检索内容。
  if (clauses.length === 0) {
    return { status: 'none' };
  }

  const candidates = new Map<string, { entry: FaqEntry; matchedKeywords: Set<string>; score: number }>();

  for (const clause of clauses) {
    for (const entry of corpus) {
      // 当前分句没提到该条目的主题词（如换货/退货），方向不符，跳过这个条目。
      if (!clause.includes(normalizeQuestion(entry.topic))) {
        continue;
      }

      const matchedKeywords = entry.keywords.filter((keyword) =>
        clause.includes(normalizeQuestion(keyword))
      );
      // 主题词只定方向，没有命中具体关键词不足以支撑政策结论，跳过。
      if (matchedKeywords.length === 0) {
        continue;
      }

      const score = matchedKeywords.reduce((total, keyword) => total + keyword.length, 0);
      const existing = candidates.get(entry.id);
      // 同一条目可能被多个分句命中：首次出现或本分句得分更高时覆盖记录，
      // 否则只把新关键词并入已有记录，保留最高分并汇总命中的关键词。
      if (!existing || score > existing.score) {
        candidates.set(entry.id, {
          entry,
          matchedKeywords: new Set(matchedKeywords),
          score
        });
      } else {
        for (const keyword of matchedKeywords) {
          existing.matchedKeywords.add(keyword);
        }
      }
    }
  }

  // 遍历完所有分句仍无候选，说明没有任何条目同时命中主题词和具体关键词。
  if (candidates.size === 0) {
    return { status: 'none' };
  }

  // 同一问题命中多个政策条目时，任一单条都不足以完整回答。
  if (candidates.size > 1) {
    return { status: 'ambiguous' };
  }

  const only = [...candidates.values()][0];
  // candidates 非空时的防御性判断，避免下面解引用 undefined。
  if (!only) {
    return { status: 'none' };
  }

  return {
    status: 'matched',
    entry: only.entry,
    matchedKeywords: [...only.matchedKeywords],
    score: only.score
  };
}
