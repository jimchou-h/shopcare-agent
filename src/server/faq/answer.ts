import type { ChatResponse } from '../../shared/chat.js';
import { FAQ_CORPUS, FAQ_CORPUS_VERSION, type FaqEntry } from './corpus.js';
import { retrieveFaq } from './retrieve.js';

/** FAQ 只产生政策回答或补充引导，不涉及本地查单结果。 */
export type FaqAnswer = Extract<
  ChatResponse,
  { status: 'answered' | 'insufficient_evidence' }
>;

/** 用固定文案表达本轮可查政策缺少所问细节。 */
export function policyDetailNotSpecified(): FaqAnswer {
  return {
    status: 'insufficient_evidence',
    message: '当前可查到的政策没有说明你问的这个细节。'
  };
}

/**
 * 把一轮顾客问题转换为带出处的回答。
 *
 * 只有检索结果唯一命中时才返回政策结论；结论、标题和摘录都取自同一 FAQ 条目，
 * 保证页面上看到的引用能直接核对。无匹配或最高分并列时不下政策结论、不附引用，
 * 只返回引导顾客补充信息的文案。
 */
export function answerQuestion(
  question: string,
  corpus: readonly FaqEntry[] = FAQ_CORPUS
): FaqAnswer {
  // retrieveFaq 只依据输入与固定语料判断能否唯一对应一个政策条目，
  // 结果分为唯一命中、无匹配、多条歧义三种，后续分支据此决定给结论还是引导澄清。
  const result = retrieveFaq(question, corpus);

  // 没有任何条目命中：不下政策结论、不附引用，引导顾客补充具体诉求。
  if (result.status === 'none') {
    return {
      status: 'insufficient_evidence',
      message:
        '没有找到与这个问题对应的政策说明。请补充涉及的商品、时间或具体诉求，例如「换货期限是多久？」。'
    };
  }

  // 命中多条政策时任一单条都不足以完整回答，同样只引导顾客缩小范围，不猜结论。
  if (result.status === 'ambiguous') {
    return {
      status: 'insufficient_evidence',
      message:
        '现有资料对应了多条可能的政策，无法确定哪一条适用。请补充涉及的商品、时间或具体诉求，以便缩小范围。'
    };
  }

  // 唯一命中：结论、标题与摘录都取自同一条目，页面上的引用可直接核对。
  return {
    status: 'answered',
    answer: result.entry.answer,
    source: {
      id: result.entry.id,
      title: result.entry.title,
      excerpt: result.entry.excerpt,
      version: FAQ_CORPUS_VERSION
    }
  };
}
