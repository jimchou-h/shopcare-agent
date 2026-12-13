import { answerChatQuestion, type AnswerChatDeps } from '../chat/answer-question.js';
import type { ChatResponse } from '../../shared/chat.js';
import type { FaqSource } from '../../shared/faq.js';
import { resolveProductModel, type ProductIndex, type ProductSection } from './build.js';

/** 与单型号问答共享的配件关键词，只用于挑出本轮要展示的已核实片段。 */
const ACCESSORY_HINTS = /配件|原装|充电线|充电盒|耳塞|充电|丢了|缺少/u;

/** 可被点名的部件类型；清单明确列全时可据此对照是否属于该型号。 */
const PART_TOKENS =
  /充电器|充电头|充电线|充电盒|数据线|耳塞|耳帽|收纳袋|收纳包|说明书|保护壳|保护套|贴膜|钢化膜|电池|麦克风|挂绳|支架/u;

/**
 * 找出问句中点名、但本型号资料未列出的部件类型。
 * 只做可核验的清单对照；命中的部件不据此认定原装，也不推断个案资格。
 */
function unlistedPart(question: string, sections: readonly ProductSection[]): string | undefined {
  const material = sections.map((section) => section.excerpt).join('\n');
  return (question.match(PART_TOKENS) ?? []).find((token) => !material.includes(token));
}

function productFacts(question: string, index: ProductIndex, model: string, productId: string): ProductSection[] {
  const own = index.sections.filter((section) => section.productId === productId);
  if (ACCESSORY_HINTS.test(question)) {
    const accessories = own.filter((section) => section.sectionId === 'accessories');
    if (accessories.length > 0) return accessories;
  }
  return own;
}

function toProductSource(section: ProductSection): FaqSource {
  return {
    kind: 'product',
    id: section.id,
    title: `${section.model} · ${section.title}`,
    excerpt: section.excerpt,
    version: section.version,
    productId: section.productId,
    model: section.model,
    sectionId: section.sectionId
  };
}

/**
 * 单型号商品 + 政策的联合答复：一次政策生成，商品事实从版本化资料确定性读取。
 * 两类来源并列返回；缺一侧时只陈述有据部分并说明限制，不确认个案资格、不写业务数据。
 */
export async function answerProductPolicyQuestion(
  question: string,
  index: ProductIndex,
  deps: AnswerChatDeps
): Promise<ChatResponse> {
  if (index.problems.length > 0) {
    return {
      status: 'insufficient_evidence',
      message: '商品资料暂不可用，请稍后重试；其它售后政策问题仍可咨询。'
    };
  }

  const resolution = resolveProductModel(question, index);
  if (resolution.status !== 'resolved') {
    const message =
      resolution.status === 'ambiguous'
        ? `同时出现多个型号（${resolution.candidates.join('、')}），请说明具体型号后重问。`
        : '请提供具体型号后再提问。';
    return { status: 'insufficient_evidence', message };
  }

  // 政策侧复用现有一次分类后的问答用例：检索、生成与引文校验都在其中完成。
  const policy = await answerChatQuestion(question, deps);
  const productSections = productFacts(question, index, resolution.model, resolution.productId);
  const productSources = productSections.map(toProductSource);
  const facts = productSections
    .map((section) => `${resolution.model}的${section.title}：${section.excerpt}`)
    .join('\n');

  if (policy.status !== 'answered') {
    // 政策没有可核验证据时只陈述商品事实，并明确联合结论不可给出。
    return {
      status: 'answered',
      answer: `${facts}\n关于退货条件，现有政策依据不足，无法确认该部件是否影响退货资格。`,
      source: productSources[0]!,
      ...(productSources.length > 1 ? { sources: productSources } : {})
    };
  }

  const policySources: readonly FaqSource[] = policy.sources ?? [policy.source];
  const sources = [...productSources, ...policySources];
  // 点名的部件不在该型号清单里时，不给确定的合并结论：只陈述有据事实并说明限制。
  const missingPart = unlistedPart(question, productSections);
  const limitation = missingPart
    ? `\n资料未列出「${missingPart}」，无法确认它是否为${resolution.model}的原装配件，因此不能据此判断退货资格。`
    : '';
  return {
    status: 'answered',
    answer: `${facts}\n${policy.answer}${limitation}`,
    source: sources[0]!,
    sources
  };
}
