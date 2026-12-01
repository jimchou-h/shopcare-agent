import type { FaqEntry } from './corpus/build.js';

/**
 * 统一的可追溯排序候选。BM25、向量和融合层都输出这个结构，
 * 便于问答和评测按同一口径核对条款、版本与出处。
 */
export interface RankedCandidate {
  id: string;
  title: string;
  topic: string;
  excerpt: string;
  version: string;
  score: number;
  /** 产生该候选的策略，降级与实验报告据此区分实际执行路线。 */
  strategy: 'rule' | 'bm25' | 'vector' | 'rrf';
}

/**
 * 通用疑问/语气词。这些词在政策问法里高频出现却不携带政策含义，
 * 若不过滤会让"今天天气怎么样"靠"怎么/样"命中换货问法，产生错误候选。
 * 只收确认为查询噪音的少量词，不收"退货""运费"等业务词。
 */
const STOP_WORDS = new Set([
  '怎', '怎么', '怎样', '么', '样', '吗', '呢', '吧', '啊', '呀', '的', '了', '是', '有',
  '和', '与', '及', '或', '在', '我', '你', '您', '他', '这', '那', '个', '什', '什么',
  '为', '为了', '请', '问', '一下', '帮我', '谢谢', '你好', '您好',
  // 与售后无关的生活词，仅用于挡住"天气"类跑题输入，不影响政策问法。
  '今天', '明天', '昨天', '天气', '现在', '今年', '明年'
]);

/**
 * 确定性中文切词：CJK 单字、相邻双字，加上连续的 ASCII 单词。
 *
 * 不引入分词依赖，保证同一输入永远得到同一词项序列，测试可用固定样本复现；
 * 双字组合覆盖"换货""期限"等政策关键词，单字用于容忍问法的轻微改写。
 */
export function tokenizeChinese(input: string): string[] {
  const normalized = input.normalize('NFKC').toLowerCase();
  const tokens: string[] = [];
  // ASCII 连续段作为整体词（单号、英文缩写），CJK 逐字处理。
  const segments = normalized.match(/[a-z0-9]+|[\p{Script=Han}]+/gu) ?? [];
  for (const segment of segments) {
    if (/^[a-z0-9]+$/u.test(segment)) {
      if (segment.length > 1 || /\d/u.test(segment)) {
        tokens.push(segment);
      }
      continue;
    }
    const chars = [...segment];
    // 只保留相邻双字：单字（如"天""费"）在政策语料里泛滥，会制造大量伪命中；
    // 双字足以覆盖"换货""期限""邮费"等政策词，也容忍轻微改写。
    for (let i = 0; i + 1 < chars.length; i += 1) {
      tokens.push(chars[i]! + chars[i + 1]!);
    }
  }
  // 查询与文档使用同一词表，避免停用词只在单侧生效造成打分偏差。
  return tokens.filter((token) => !STOP_WORDS.has(token));
}

function documentTokens(entry: FaqEntry): string[] {
  // 政策正文是事实来源，问法和关键词是检索入口；两者合并成一个条款的检索文档。
  return tokenizeChinese(
    [entry.title, entry.topic, entry.excerpt, entry.answer, ...entry.questions, ...entry.keywords].join(' ')
  );
}

const K1 = 1.5;
const B = 0.75;

/**
 * 在小语料上做确定性 BM25 检索，返回按条款去重的排序候选。
 *
 * 每个条款的 FAQ 问法与政策正文合并为同一篇文档，因此同条款只占一个名次；
 * 分数只依赖语料、版本和输入，便于对照实验复跑。
 */
export function bm25Retrieve(
  question: string,
  corpus: readonly FaqEntry[],
  version: string,
  budget = 10
): RankedCandidate[] {
  const queryTokens = tokenizeChinese(question);
  if (queryTokens.length === 0 || corpus.length === 0) {
    return [];
  }
  const queryCounts = new Map<string, number>();
  for (const token of queryTokens) {
    queryCounts.set(token, (queryCounts.get(token) ?? 0) + 1);
  }

  const documents = corpus.map((entry) => {
    const tokens = documentTokens(entry);
    const counts = new Map<string, number>();
    for (const token of tokens) {
      counts.set(token, (counts.get(token) ?? 0) + 1);
    }
    return { entry, counts, length: tokens.length };
  });

  const averageLength =
    documents.reduce((total, document) => total + document.length, 0) / documents.length;

  const candidates: RankedCandidate[] = [];
  for (const document of documents) {
    let score = 0;
    for (const [token, queryFrequency] of queryCounts) {
      const frequency = document.counts.get(token) ?? 0;
      if (frequency === 0) {
        continue;
      }
      // 包含词项的文档数用于 IDF；+0.5 平滑避免小语料出现负 IDF。
      const documentFrequency = documents.filter((item) => item.counts.has(token)).length;
      const idf = Math.log(1 + (corpus.length - documentFrequency + 0.5) / (documentFrequency + 0.5));
      const denominator = frequency + K1 * (1 - B + (B * document.length) / averageLength);
      score += idf * ((frequency * (K1 + 1)) / denominator) * queryFrequency;
    }
    if (score <= 0) {
      continue;
    }
    candidates.push({
      id: document.entry.id,
      title: document.entry.title,
      topic: document.entry.topic,
      excerpt: document.entry.excerpt,
      version,
      score: Number(score.toFixed(6)),
      strategy: 'bm25'
    });
  }

  // 同条款已在语料构建期去重；这里再排序并截断，保证名次稳定、预算可复现。
  candidates.sort((left, right) => {
    if (right.score !== left.score) {
      return right.score - left.score;
    }
    return left.id.localeCompare(right.id);
  });
  return candidates.slice(0, Math.max(0, budget));
}
