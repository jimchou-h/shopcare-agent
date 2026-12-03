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

/** 去掉大小写、全半角和空白差异；「7天」与「7 天」因此等价。 */
function normalizeFactText(text: string): string {
  return text.normalize('NFKC').replace(/\s+/gu, '');
}

/** 返回期望事实的可接受写法；未登记等同项时只有原说法。 */
function acceptableVariants(fact: string): readonly string[] {
  const normalized = normalizeFactText(fact);
  return EQUIVALENT_TERMS.find((group) => group.includes(normalized)) ?? [normalized];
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
    acceptableVariants(fact).some((variant) => answer.includes(variant))
  );
}
