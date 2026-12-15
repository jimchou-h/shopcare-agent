import { resolveProductModel, type ProductCatalog } from './catalog.js';

/**
 * 已核实的咨询焦点（商品模块只依赖这一窄视图）。
 *
 * 与聊天记忆的记录结构同形，但商品模块不需要知道记忆如何存储与过期：
 * 调用方只在「句柄、Cookie、访客绑定全部核对通过」后才会传入它。
 */
export interface ProductFocus {
  kind: 'product' | 'joint' | 'policy';
  productId?: string;
  catalogFingerprint?: string;
  policyTopic?: string;
  corpusVersion?: string;
}

/**
 * 本轮商品对象与记忆决策。
 *
 * `none` 表示本轮没有可用记忆（无句柄或没有焦点），`current` 是本轮明确给出的型号，
 * `reuse` 是明确回指且旧焦点仍有效，`clarify` 是本轮无法唯一确定商品。
 * 记忆只能帮助定位商品，不能替代目录证据，也不能替顾客确认旧条件。
 */
export type ProductMemoryDecision = 'none' | 'current' | 'reuse' | 'clarify';

/**
 * 已审核的明确回指锚点。
 *
 * 只收「它的 / 它 / 这款 / 该款 / 这个型号」这几个高频完整指代，用于判断
 * 「本轮没有新对象，顾客在指上一轮的同款」。刻意不枚举否定词、比较句或代词大全：
 * 漏覆盖只是回到原有澄清，误覆盖才会用错商品。`其它` 是「别的」而非指代，单独排除。
 */
const REFERENT_ANCHOR = /这个型号|这款|该款|它的|(?<!其)它/u;

/** 整句出现已审核锚点即视为明确回指；不做句子结构推断。 */
export function hasReferentAnchor(question: string): boolean {
  return REFERENT_ANCHOR.test(question);
}

export type ProductTarget =
  | { kind: 'resolved'; productId: string; model: string; decision: ProductMemoryDecision }
  | { kind: 'ambiguous'; candidates: readonly string[]; decision: ProductMemoryDecision }
  | { kind: 'unresolved'; decision: ProductMemoryDecision }
  | { kind: 'unavailable'; decision: ProductMemoryDecision };

export interface ProductTargetOptions {
  /** 已核实并仍在有效期与当前目录内的焦点；缺省表示没有可用记忆。 */
  focus?: ProductFocus;
}

/**
 * 判定本轮商品对象的唯一入口。
 *
 * 顺序按设计固定：目录不可读 → 本轮唯一明确型号 → 多型号/别名冲突 → 明确回指同款 →
 * 其余一律澄清。解析未命中本身不能当作回指，否则「另一款耳机呢」「X9 配件呢」
 * 会跳回上一轮的旧款。
 */
export function resolveProductTarget(
  question: string,
  catalog: ProductCatalog,
  options: ProductTargetOptions = {}
): ProductTarget {
  const hasFocus = options.focus !== undefined;

  // 旧焦点不能代替目录：没有可核验的版本就不作答，也不保留可沿用的 SKU。
  if (catalog.problems.length > 0) {
    return { kind: 'unavailable', decision: hasFocus ? 'clarify' : 'none' };
  }

  const resolution = resolveProductModel(question, catalog);
  if (resolution.status === 'resolved') {
    // 本轮唯一明确型号优先，即使旧焦点指向别的商品。
    return {
      kind: 'resolved',
      productId: resolution.productId,
      model: resolution.model,
      decision: hasFocus ? 'current' : 'none'
    };
  }
  if (resolution.status === 'ambiguous') {
    // 多型号或共享别名冲突：给出候选，不用记忆硬选。
    return {
      kind: 'ambiguous',
      candidates: resolution.candidates,
      decision: hasFocus ? 'clarify' : 'none'
    };
  }

  const reusable = reusableFocus(catalog, options.focus);
  if (reusable && hasReferentAnchor(question)) {
    return {
      kind: 'resolved',
      productId: reusable.productId,
      model: catalog.product(reusable.productId)?.model ?? reusable.productId,
      decision: 'reuse'
    };
  }

  return { kind: 'unresolved', decision: hasFocus ? 'clarify' : 'none' };
}

/** 可沿用的商品焦点：目录指纹必须一致，且该 SKU 在当前目录里仍有资料。 */
function reusableFocus(
  catalog: ProductCatalog,
  focus: ProductFocus | undefined
): { productId: string } | undefined {
  if (!focus || focus.kind !== 'product') return undefined;
  if (!focus.productId) return undefined;
  // 指纹不同说明目录已换版：旧出处与旧片段一律不复用。
  if (focus.catalogFingerprint !== catalog.fingerprint) return undefined;
  if (!catalog.product(focus.productId)) return undefined;
  if (catalog.sections(focus.productId).length === 0) return undefined;
  return { productId: focus.productId };
}
