/**
 * 检索用的轻量同义扩展。
 *
 * 只把已批准的同义说法追加到检索串末尾，原问句保持原样；改写串不进入
 * 证据判定、模型提问或响应。这样既补上「瑕疵 → 质量问题」这类词面差异，
 * 又不会删掉否定、时限、业务动作或顾客已给条件。
 */

interface RewriteRule {
  match: RegExp;
  add: string;
  /** 只有原问已出现该语境时才扩展，避免把相近业务动作混在一起。 */
  requires?: RegExp;
  /** 明确的反向表达不能补正向词，例如「没有质量问题」不能扩展成质量问题。 */
  skipIf?: RegExp;
}

const MAX_ADDITIONS = 4;

const REWRITE_RULES: readonly RewriteRule[] = [
  {
    match: /瑕疵|有瑕疵|质量有问题|东西坏了|坏掉/u,
    add: '质量问题',
    skipIf: /没有质量问题|没有瑕疵|没瑕疵|无瑕疵|没坏掉|没坏|未损坏|非质量|不是质量|无质量/u
  },
  { match: /不想要了|不想要/u, add: '无理由退货', requires: /退货/u },
  { match: /换过两回|换了两回|换过几次|再换第三|多次换/u, add: '换货次数' },
  { match: /仓库验收|验收没问题|验收通过/u, add: '验收' },
  { match: /只退了?其中一部分|只退一部分|退了一部分/u, add: '部分退货' },
  { match: /配件少|少了配件|配件缺失/u, add: '配件缺失' },
  { match: /出库|已经发出|包裹发出|发出去/u, add: '发货' },
  { match: /路上|途中|在路上/u, add: '配送' },
  { match: /物流.{0,8}(?:没变化|不动|不更新)|轨迹.{0,8}没变化/u, add: '物流不更新' },
  { match: /丢了|包裹丢失|真丢了/u, add: '丢失' },
  { match: /填错.{0,6}地址|收件地址换|想改地址/u, add: '修改地址' },
  { match: /香港|海外|跨境/u, add: '跨境', requires: /地址/u },
  { match: /机器出故障|出故障|故障了/u, add: '故障描述', requires: /保修/u },
  { match: /提供哪些资料|需要什么资料|提交什么资料/u, add: '申请保修', requires: /保修/u }
];

/**
 * 生成只用于召回的检索串。
 *
 * 扩展项按语料里的稳定说法固定，不做自由生成；最多追加四项，
 * 防止长问句被同义词淹没。原句没有匹配规则时逐字返回。
 */
export function rewritePolicyQuery(question: string): string {
  const additions: string[] = [];
  for (const rule of REWRITE_RULES) {
    if (additions.length >= MAX_ADDITIONS) {
      break;
    }
    if (!rule.match.test(question) || question.includes(rule.add)) {
      continue;
    }
    if (rule.requires && !rule.requires.test(question)) {
      continue;
    }
    if (rule.skipIf?.test(question)) {
      continue;
    }
    additions.push(rule.add);
  }
  return additions.length > 0 ? `${question} ${additions.join(' ')}` : question;
}
