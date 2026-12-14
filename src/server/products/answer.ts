import type { ChatResponse } from '../../shared/chat.js';
import type { FaqSource } from '../../shared/faq.js';
import {
  resolveProductModel,
  type ProductCatalog,
  type ProductSection
} from './catalog.js';

/** 规格章节展开为「标题 + 逐行 label：value unit」；配件摘录已自带「原装配件：」前缀。 */
function renderSection(section: ProductSection): string {
  return section.sectionId === 'spec' ? `${section.title}\n${section.excerpt}` : section.excerpt;
}

/**
 * 单型号固定模板：该 SKU 已收录的全部公开规格与原装配件。
 *
 * 模板与问法无关：无论问续航、充电时间、防水等级还是配件，都返回同一份资料。
 * 未收录字段不补写、不推断，也不出现缺项提示或整章替代文案。
 */
export function renderProductTemplate(
  model: string,
  sections: readonly ProductSection[]
): string {
  const version = sections[0]?.version ?? '';
  return [
    `${model} 的公开资料（目录版本 ${version}）`,
    ...sections.map(renderSection)
  ].join('\n\n');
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
 * 商品资料问答用例：先确定型号，再按 SKU 读取该型号的版本化片段。
 *
 * 唯一解析出型号且目录有效时直接组装固定模板，是纯同步函数：不调用回答生成，
 * 也不产生业务写入。型号歧义、缺型号或资料不可用时返回引导文案，不借用其它型号资料。
 */
export function answerProductQuestion(question: string, catalog: ProductCatalog): ChatResponse {
  if (catalog.problems.length > 0) {
    return {
      status: 'insufficient_evidence',
      message: '商品资料暂不可用，请稍后重试；其它售后政策问题仍可咨询。'
    };
  }
  const resolution = resolveProductModel(question, catalog);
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

  const sections = catalog.sections(resolution.productId);
  if (sections.length === 0) {
    return {
      status: 'insufficient_evidence',
      message: `${resolution.model} 的资料暂不可用，请稍后重试；其它售后政策问题仍可咨询。`
    };
  }

  // 出处以规格片段为主；配件片段随 sources 一并给出，顺序固定为规格、配件。
  const primary = sections.find((section) => section.sectionId === 'spec') ?? sections[0]!;
  return {
    status: 'answered',
    answer: renderProductTemplate(resolution.model, sections),
    source: toSource(primary),
    ...(sections.length > 1 ? { sources: sections.map(toSource) } : {})
  };
}
