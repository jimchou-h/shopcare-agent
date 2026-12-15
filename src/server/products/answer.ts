import type { ChatResponse } from '../../shared/chat.js';
import type { FaqSource } from '../../shared/faq.js';
import type { ProductCatalog, ProductSection } from './catalog.js';
import {
  resolveProductTarget,
  type ProductFocus,
  type ProductMemoryDecision
} from './target.js';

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
 * 商品单问的结果。
 *
 * `productId` 只在 answered 且唯一 SKU 时给出，供路由把本轮结果写回咨询焦点
 * （目录指纹由路由从同一个目录实例取得）；其它结果都不得写入新焦点。
 */
export interface ProductAnswer {
  response: ChatResponse;
  decision: ProductMemoryDecision;
  productId?: string;
}

export interface ProductAnswerOptions {
  /** 已核实的同款焦点；只在明确回指且目录仍一致时才会被沿用。 */
  focus?: ProductFocus;
}

/**
 * 商品资料问答用例：先结合本轮文本与已核实焦点确定商品，再按 SKU 读取版本化片段。
 *
 * 唯一解析出型号且目录有效时直接组装固定模板，是纯同步函数：不调用回答生成，
 * 也不产生业务写入。每轮只解析一次：回指判定与模板渲染共用同一个目标。
 */
export function answerProductQuestion(
  question: string,
  catalog: ProductCatalog,
  options: ProductAnswerOptions = {}
): ProductAnswer {
  const target = resolveProductTarget(question, catalog, options);
  if (target.kind === 'unavailable') {
    return {
      response: {
        status: 'insufficient_evidence',
        message: '商品资料暂不可用，请稍后重试；其它售后政策问题仍可咨询。'
      },
      decision: target.decision
    };
  }
  if (target.kind === 'ambiguous') {
    return {
      response: {
        status: 'insufficient_evidence',
        message: `同时出现多个型号（${target.candidates.join('、')}），请说明具体型号后重问。`
      },
      decision: target.decision
    };
  }
  if (target.kind === 'unresolved') {
    return {
      response: {
        status: 'insufficient_evidence',
        message: '请提供具体型号后再提问，例如「L1 的原装配件有哪些？」。'
      },
      decision: target.decision
    };
  }

  const sections = catalog.sections(target.productId);
  if (sections.length === 0) {
    return {
      response: {
        status: 'insufficient_evidence',
        message: `${target.model} 的资料暂不可用，请稍后重试；其它售后政策问题仍可咨询。`
      },
      decision: target.decision
    };
  }

  // 出处以规格片段为主；配件片段随 sources 一并给出，顺序固定为规格、配件。
  const primary = sections.find((section) => section.sectionId === 'spec') ?? sections[0]!;
  return {
    response: {
      status: 'answered',
      answer: renderProductTemplate(target.model, sections),
      source: toSource(primary),
      ...(sections.length > 1 ? { sources: sections.map(toSource) } : {})
    },
    decision: target.decision,
    productId: target.productId
  };
}
