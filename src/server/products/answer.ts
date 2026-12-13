import type { ChatResponse } from '../../shared/chat.js';
import type { FaqSource } from '../../shared/faq.js';
import { resolveProductModel, type ProductIndex, type ProductSection } from './build.js';

/** 章节选择的确定性信号：只用于挑选本轮要展示的已核实片段，不决定是否可办理。 */
const ACCESSORY_HINTS = /配件|原装|充电线|充电盒|耳塞|清单|包含|附带/u;
const SPEC_HINTS = /规格|参数|续航|型号|蓝牙|尺寸|重量|容量|面料|降噪|多久|多长时间/u;

/** 把已核实的商品片段组装成一条答复；正文只来自本型号的原文，不引入跨型号事实。 */
function composeAnswer(model: string, sections: readonly ProductSection[]): string {
  if (sections.length === 1) {
    const section = sections[0]!;
    return `${model}的${section.title}：${section.excerpt}`;
  }
  return sections.map((section) => `${model}的${section.title}：${section.excerpt}`).join('\n');
}

function toSource(section: ProductSection): FaqSource {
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
 * 商品资料问答用例：先确定型号，再只取该型号的可引用片段。
 * 型号歧义、缺项或资料不可用时返回引导文案，不借用其它型号资料，也不产生业务写入。
 */
export function answerProductQuestion(question: string, index: ProductIndex): ChatResponse {
  const resolution = resolveProductModel(question, index);
  if (resolution.status === 'unresolved') {
    return {
      status: 'insufficient_evidence',
      message: '请提供具体型号后再提问，例如「L1 的原装配件有哪些？」。'
    };
  }
  if (resolution.status === 'ambiguous') {
    return {
      status: 'insufficient_evidence',
      message: `同时出现多个型号（${resolution.candidates.join('、')}），请说明具体型号后重问。`
    };
  }

  const own = index.sections.filter((section) => section.productId === resolution.productId);
  if (own.length === 0 || index.problems.length > 0) {
    return {
      status: 'insufficient_evidence',
      message: `${resolution.model} 的资料暂不可用，请稍后重试；其它售后政策问题仍可咨询。`
    };
  }

  const accessory = ACCESSORY_HINTS.test(question);
  const spec = SPEC_HINTS.test(question);
  let selected = own;
  if (accessory && !spec) {
    selected = own.filter((section) => section.sectionId === 'accessories');
  } else if (spec && !accessory) {
    selected = own.filter((section) => section.sectionId === 'spec');
  }
  if (selected.length === 0) {
    selected = own;
  }

  return {
    status: 'answered',
    answer: composeAnswer(resolution.model, selected),
    source: toSource(selected[0]!),
    ...(selected.length > 1 ? { sources: selected.map(toSource) } : {})
  };
}
