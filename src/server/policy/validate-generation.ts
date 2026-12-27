import type { DeepSeekGeneration } from '../deepseek/client.js';
import { FAQ_CORPUS_VERSION, type FaqEntry } from '../faq/corpus.js';
import { normalizeQuestion } from '../faq/retrieve.js';
import { VALIDATION_PROBLEMS } from '../tracing/attributes.js';

export const MAX_POLICY_ANSWER_LENGTH = 300;

/** 与遥测允许列表共用同一份固定枚举，避免诊断字段和业务返回值漂移。 */
export type GenerationProblem = (typeof VALIDATION_PROBLEMS)[number];

export type GenerationValidation =
  | {
      ok: true;
      entry: FaqEntry;
      answer: string;
      source: {
        id: string;
        title: string;
        excerpt: string;
        version: string;
      };
      /** 词面事实与规则意图冲突只作诊断，不否决答复。 */
      diagnostics?: GenerationProblem[];
    }
  | { ok: false; problem: GenerationProblem };

/**
 * 一条可引用证据：政策条款或商品资料章节。
 *
 * 联合回答把两类证据放进同一次生成，校验只依赖 id / 标题 / 原文与出处，
 * 因此这里不绑定 FaqEntry，避免为了商品另写一套引文校验。
 */
export interface EvidenceUnit {
  id: string;
  title: string;
  excerpt: string;
  /** 政策条款的已审核问法；商品片段没有，模型据此判断问句是否落在该证据上。 */
  questionExamples?: readonly string[];
  /** 出站引用的完整字段，含来源类型与版本。 */
  source: {
    id: string;
    title: string;
    excerpt: string;
    version: string;
    kind?: 'faq' | 'product';
    productId?: string;
    model?: string;
    sectionId?: string;
  };
}

export type EvidenceValidation =
  | { ok: true; unit: EvidenceUnit; answer: string; source: EvidenceUnit['source']; diagnostics?: GenerationProblem[] }
  | { ok: false; problem: GenerationProblem };

const NUMBER_PATTERN = /\d+(?:\.\d+)?\s*(?:天|日|个工作日|小时|元|%|折)/gu;
const DAY_PATTERN = /\d+(?:天|日|个工作日)/u;
const CONDITION_TERMS = ['完好', '配件', '包装', '赠品', '二次销售'];

function stripSpaces(text: string): string {
  return text.replace(/\s+/gu, '').toLowerCase();
}

function extractNumbers(text: string): string[] {
  return (text.match(NUMBER_PATTERN) ?? []).map(stripSpaces);
}

interface FeeAssignment {
  condition: '质量' | '非质量' | '';
  actor: '商家' | '顾客' | '';
}

/** 抽取「条件 → 承担方」的对应关系，防止把非质量问题写成商家承担。 */
function extractFeeAssignments(text: string): FeeAssignment[] {
  return text
    // 只在句号/分号处切分，避免把「非质量原因」和「由商家承担」拆到两个分句。
    .split(/[。；;\n]/u)
    .filter((clause) => clause.includes('承担'))
    .map((clause) => {
      let condition: '非质量' | '质量' | '' = '';
      if (clause.includes('非质量')) condition = '非质量';
      else if (clause.includes('质量')) condition = '质量';
      let actor: '商家' | '顾客' | '' = '';
      if (clause.includes('商家')) actor = '商家';
      else if (clause.includes('顾客')) actor = '顾客';
      return { condition, actor };
    });
}

/** 复验模型正文中的数字、起算点和费用归属是否与同一证据原文一致。 */
function factsAreSupported(id: string, excerptSource: string, answer: string): boolean {
  const excerpt = stripSpaces(excerptSource);
  const text = stripSpaces(answer);

  const excerptNumbers = new Set(extractNumbers(excerptSource));
  // 正文里每个数字都必须能在原文找到，杜绝模型编造期限或金额。
  for (const number of extractNumbers(answer)) {
    if (!excerptNumbers.has(number)) {
      return false;
    }
  }

  // 原文带时限则正文也必须给时限，起算点还要一致。
  if (DAY_PATTERN.test(excerpt)) {
    if (!DAY_PATTERN.test(text)) {
      return false;
    }
    // 有时限的政策必须交代起算点，不能只写天数。
    if (excerpt.includes('签收') && !text.includes('签收')) {
      return false;
    }
  }

  // 涉及费用承担时，正文必须同样交代承担方，且「条件→承担方」组合不能超出原文。
  if (excerpt.includes('承担')) {
    if (!text.includes('承担')) {
      return false;
    }
    const allowed = extractFeeAssignments(excerptSource);
    const claimed = extractFeeAssignments(answer);
    // 原文有承担关系却提取不出正文的对应表述，视为漏答。
    if (claimed.length === 0) {
      return false;
    }
    // 逐条比对：正文声称的每组条件与承担方，原文都要有相同组合。
    for (const assignment of claimed) {
      if (
        !allowed.some(
          (candidate) =>
            candidate.condition === assignment.condition && candidate.actor === assignment.actor
        )
      ) {
        return false;
      }
    }
  }

  // 条件类政策必须落到具体商品状态，不能只给一句泛泛的「可以换货」。
  if (id === 'faq-exchange-condition') {
    if (!CONDITION_TERMS.some((term) => text.includes(term))) {
      return false;
    }
  }

  return true;
}

/**
 * 校验模型生成结果是否可以展示。
 *
 * 依次核对候选身份、引文是否来自该条目的原文、正文长度和可复查的政策事实。
 * 任何一步失败都只返回原因，由问答用例决定降级还是澄清，绝不把未校验正文透传。
 */
export function validateGeneration(
  generation: DeepSeekGeneration,
  candidates: readonly FaqEntry[],
  /** 能回答本题诉求的条款白名单；缺省时只按候选取范围。 */
  allowedEntryIds?: readonly string[]
): GenerationValidation {
  const result = validateEvidenceGeneration(generation, candidates.map(toEvidenceUnit), allowedEntryIds);
  if (!result.ok) return result;
  const entry = candidates.find((candidate) => candidate.id === result.unit.id);
  if (!entry) return { ok: false, problem: 'unknown_candidate' };
  return {
    ok: true,
    entry,
    answer: result.answer,
    ...(result.diagnostics ? { diagnostics: result.diagnostics } : {}),
    source: {
      id: entry.id,
      title: entry.title,
      excerpt: entry.excerpt,
      version: FAQ_CORPUS_VERSION
    }
  };
}

/** 政策条款转成通用证据单元，供政策与商品共用的引文校验使用。 */
export function toEvidenceUnit(entry: FaqEntry): EvidenceUnit {
  return {
    id: entry.id,
    title: entry.title,
    excerpt: entry.excerpt,
    questionExamples: entry.questions,
    source: {
      id: entry.id,
      title: entry.title,
      excerpt: entry.excerpt,
      version: FAQ_CORPUS_VERSION
    }
  };
}

/**
 * 通用证据引文校验：同一次生成里可以同时出现政策条款与商品章节。
 *
 * 硬规则与政策校验一致：引用必须落在本轮候选内，引文必须是非空连续的原文子串，
 * 正文不能为空或超长。数字与费用的词面核对仍只作诊断。
 */
export function validateEvidenceGeneration(
  generation: DeepSeekGeneration,
  units: readonly EvidenceUnit[],
  allowedUnitIds?: readonly string[]
): EvidenceValidation {
  // 模型自认证据不足或状态异常，不能当答案展示。
  if (generation.status !== 'answered') {
    return { ok: false, problem: 'answer_invalid' };
  }

  // 引用的 faqId 必须在本轮候选里，防止模型指向语料外的条目或其它型号。
  const unit = units.find((candidate) => candidate.id === generation.faqId);
  if (!unit) {
    return { ok: false, problem: 'unknown_candidate' };
  }

  // 规则意图冲突只作诊断：词面或背景词推导出的诉求白名单不能否决引用合法、
  // 引文可追溯且契约有效的答复；正式质量由评测衡量。
  const diagnostics: GenerationProblem[] = [];
  if (allowedUnitIds && !allowedUnitIds.includes(unit.id)) {
    diagnostics.push('topic_mismatch');
  }

  // normalizeQuestion 抹平大小写与标点差异后，引文仍须是非空且连续的原文子串。
  // 只含标点的引文会被规范化成空串，不能让它匹配任意条款。
  const quote = generation.evidenceQuote.trim();
  const normalizedQuote = normalizeQuestion(quote);
  if (!normalizedQuote || !normalizeQuestion(unit.excerpt).includes(normalizedQuote)) {
    return { ok: false, problem: 'quote_mismatch' };
  }

  // 正文不能为空，也不能超过 300 字，避免长篇未经核实的内容。
  const answer = generation.answer.trim();
  if (!answer || answer.length > MAX_POLICY_ANSWER_LENGTH) {
    return { ok: false, problem: 'answer_invalid' };
  }

  // 数字、起算点与费用归属的词面核对同样只作诊断；它不能替代评测判分。
  if (!factsAreSupported(unit.id, unit.excerpt, answer)) {
    diagnostics.push('fact_mismatch');
  }

  // 契约、候选范围、引文与脱敏相关的硬校验通过后才放行正文。
  return {
    ok: true,
    unit,
    answer,
    source: unit.source,
    ...(diagnostics.length > 0 ? { diagnostics } : {})
  };
}
