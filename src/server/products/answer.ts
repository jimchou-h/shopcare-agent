import type { ChatResponse } from '../../shared/chat.js';
import type { FaqSource } from '../../shared/faq.js';
import { resolveProductModel, type ProductIndex, type ProductSection } from './build.js';

/**
 * 问句里的疑问短语与虚词，只用于取出「所问属性」的短语。
 *
 * 刻意不枚举属性名称（防水、尺寸、价格…）：属性清单不可能穷举，逐项补正则会
 * 让缺项判断永远慢资料一步。这里只剥掉不承载事实的疑问与连接成分，
 * 并且按整词优先剥除（「多久」先于单字），避免把「续航多久」拆出无意义的残字。
 */
const QUESTION_PHRASES =
  /请问|帮我|查一下|想了解|想知道|现在|目前|当前|最近|平时|通常|一般|多久|多长时间|多少|哪些|什么|怎么样|怎么|如何|是否|有没有|能不能|可不可以|可以|支持|具备|带有/gu;
const QUESTION_NOISE =
  /[的了呢吗嘛呀吧是有无几个这那个们我你他她它？?！!。，,、；;：:（）()【】「」\s]/gu;

/** 按型号与别名剥掉身份后，问句里承载属性的短语。 */
function askedAttributes(question: string, aliases: readonly string[]): string[] {
  let text = question;
  for (const alias of [...aliases].filter(Boolean).sort((a, b) => b.length - a.length)) {
    text = text.split(alias).join(' ');
  }
  return text
    .replace(QUESTION_PHRASES, ' ')
    .replace(QUESTION_NOISE, ' ')
    .split(/\s+/u)
    .map((part) => part.replace(/^[-·+]+|[-·+]+$/gu, ''))
    .filter((part) => part.length > 0 && !/^\d+$/u.test(part));
}

/**
 * 所问属性是否在本轮选中的原文里有依据。
 *
 * 命中规则是词面覆盖：整段命中，或长短语里任意相邻两字命中。允许两字命中是为了
 * 放过「续航时间」这类同义描述，同时不把整章原文当成答案给出。
 */
function uncoveredAttribute(
  question: string,
  aliases: readonly string[],
  sections: readonly ProductSection[]
): string | undefined {
  // 章节标题也是资料的组成部分：「原装配件」问法由章节本身作答，
  // 因此覆盖范围包含标题与原文，避免因清单句式不同而误判缺项。
  const material = sections
    .map((section) => `${section.title}\n${section.excerpt}`)
    .join('\n')
    .replace(/\s+/gu, '')
    .toLocaleLowerCase();
  for (const part of askedAttributes(question, aliases)) {
    const term = part.replace(/\s+/gu, '').toLocaleLowerCase();
    if (material.includes(term)) continue;
    const grams = term.length > 2
      ? Array.from({ length: term.length - 1 }, (_, index) => term.slice(index, index + 2))
      : [term];
    if (grams.some((gram) => material.includes(gram))) continue;
    return part;
  }
  return undefined;
}

const ACCESSORY_HINTS = /配件|原装|充电线|充电盒|耳塞|清单|包含|附带/u;
const SPEC_HINTS = /规格|参数|续航|型号|蓝牙|尺寸|重量|容量|面料|降噪|多久|多长时间/u;

/**
 * 商品资料问答用例：先确定型号，再只取该型号的可引用片段。
 * 型号歧义、缺项或资料不可用时返回引导文案，不借用其它型号资料，也不产生业务写入。
 */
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
  // 索引声明版本与各片段版本不一致时按资料不可用处理，不混用旧版本出处。
  const versionMismatch = index.sections.some((section) => section.version !== index.version);
  if (index.problems.length > 0 || versionMismatch) {
    return {
      status: 'insufficient_evidence',
      message: '商品资料暂不可用，请稍后重试；其它售后政策问题仍可咨询。'
    };
  }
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
  if (own.length === 0) {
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

  // 问句点名的事实必须在选中原文中确有依据，否则只说明当前公开资料未覆盖。
  const product = index.products.find((entry) => entry.productId === resolution.productId);
  const identities = [resolution.model, ...(product?.aliases ?? [])];
  const uncovered = uncoveredAttribute(question, identities, selected);
  if (uncovered) {
    return {
      status: 'insufficient_evidence',
      message: uncovered.length > 1
        ? `${resolution.model} 的公开资料未列出所问的「${uncovered}」，请核对型号或咨询人工。`
        : `${resolution.model} 的公开资料未覆盖所问信息，请核对型号或咨询人工。`
    };
  }

  return {
    status: 'answered',
    answer: composeAnswer(resolution.model, selected),
    source: toSource(selected[0]!),
    ...(selected.length > 1 ? { sources: selected.map(toSource) } : {})
  };
}
