/**
 * 关键事实判分器。
 *
 * 主评测与策略对照必须共用同一份口径，否则同一回答在两个报告里会得到不同分数。
 * 这里只登记已确认的等价表述，不把相近但不同的政策事实混为一谈。
 */

/**
 * 同一事实的等价写法。判分时只扩展期望事实，不改写回答正文，
 * 避免把「可以保修」这类相反表述误当成「不走保修」。
 */
const EQUIVALENT_TERMS: readonly (readonly string[])[] = [
  ['附件', '配件'],
  ['不适用保修', '不走保修']
];

/** 允许在事实字符之间插入的短修饰字数，例如「实际退回商品的价值」。 */
const MAX_INSERTED_CHARS = 3;

const DIGIT = /[0-9]/u;
// 「72小时未更新」里的「未」否定的是后续动作，不是时长本身；只识别直接作用于事实的否定。
const NEGATION_AFTER = /^(?:时间|日期|时点|日起|起算点|当天|当日)?(?:不作为|不是|不算|不适用|不成立|不以|不为|无效|不)/u;
const NEGATION_BEFORE = /(?:不以|不是|并非|不算|未以|没有|无非|非|无|没)$/u;
const NEGATION_INSERTED = /不|未|非|无|没/u;

/** 去掉大小写、全半角、连接符和空白差异；「7天」与「7 天」因此等价。 */
function normalizeFactText(text: string): string {
  return text.normalize('NFKC').replace(/[–—−~～]/gu, '-').replace(/\s+/gu, '');
}

/** 返回期望事实的可接受写法；未登记等同项时只有原说法。 */
function acceptableVariants(fact: string): readonly string[] {
  const normalized = normalizeFactText(fact);
  const group = EQUIVALENT_TERMS.find((terms) =>
    terms.some((term) => normalizeFactText(term) === normalized)
  );
  return group ? group.map(normalizeFactText) : [normalized];
}

/** 数字必须整段对齐：17天、1.7天不能命中7天。 */
function hasDigitBoundary(
  answer: string,
  positions: readonly number[],
  variant: string
): boolean {
  if (![...variant].some((character) => DIGIT.test(character))) {
    return true;
  }
  for (let index = 0; index < variant.length; index += 1) {
    const character = variant[index]!;
    if (!DIGIT.test(character)) {
      continue;
    }
    const position = positions[index]!;
    const previous = variant[index - 1];
    const next = variant[index + 1];
    if (!previous || !DIGIT.test(previous)) {
      const before = answer[position - 1];
      if (before !== undefined && /[0-9.．]/u.test(before)) {
        return false;
      }
    }
    if (!next || !DIGIT.test(next)) {
      const after = answer[position + 1];
      if (after !== undefined && DIGIT.test(after)) {
        return false;
      }
    }
  }
  return true;
}

/** 「签收时间不作为依据」「不以签收为准」都不能算覆盖签收。 */
function isNegated(answer: string, start: number, end: number): boolean {
  if (NEGATION_AFTER.test(answer.slice(end))) {
    return true;
  }
  return NEGATION_BEFORE.test(answer.slice(Math.max(0, start - 4), start));
}

/** 在答案里找一处未被否定的期望事实；允许短修饰插入，但数字事实必须逐字相邻。 */
function matchesVariant(answer: string, variant: string): boolean {
  if (variant.length === 0) {
    return true;
  }
  const maxGap = [...variant].some((character) => DIGIT.test(character))
    ? 0
    : MAX_INSERTED_CHARS;

  for (let start = 0; start < answer.length; start += 1) {
    if (answer[start] !== variant[0]) {
      continue;
    }
    const positions: number[] = [];
    let cursor = start;
    let matched = true;
    for (let index = 0; index < variant.length; index += 1) {
      while (cursor < answer.length && answer[cursor] !== variant[index]) {
        cursor += 1;
      }
      if (cursor >= answer.length) {
        matched = false;
        break;
      }
      const previous = positions[index - 1];
      if (previous !== undefined) {
        const gap = cursor - previous - 1;
        if (gap > maxGap) {
          matched = false;
          break;
        }
        if (gap > 0 && NEGATION_INSERTED.test(answer.slice(previous + 1, cursor))) {
          matched = false;
          break;
        }
      }
      positions.push(cursor);
      cursor += 1;
    }
    if (!matched || !hasDigitBoundary(answer, positions, variant)) {
      continue;
    }
    if (isNegated(answer, start, positions[positions.length - 1]! + 1)) {
      continue;
    }
    return true;
  }
  return false;
}

/**
 * 判断回答正文是否覆盖全部期望关键事实。
 *
 * 空白差异与已登记的同义表述算命中；数字、起算点、承担方和「可以 / 不适用」
 * 这类会改变政策结论的措辞仍按字面区分，防止把不同政策判成同一条。
 */
export function keyFactsMatched(
  expectedFacts: readonly string[],
  answerText: string
): boolean {
  const answer = normalizeFactText(answerText);
  return expectedFacts.every((fact) =>
    acceptableVariants(fact).some((variant) => matchesVariant(answer, variant))
  );
}
