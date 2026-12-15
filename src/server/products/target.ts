import { atModelBoundary, resolveProductModel, type ProductCatalog } from './catalog.js';
import { normalizeCatalogKey } from './catalog-format.js';

/**
 * 已核实的咨询焦点（商品模块只依赖这一窄视图）。
 *
 * 与聊天记忆的记录结构同形，但商品模块不需要知道记忆如何存储与过期：
 * 调用方只在「句柄、Cookie、访客绑定全部核对通过」后才会传入它。
 * `joint` 焦点同时带 SKU 与已核验的政策主题，回指时仍按 SKU 取资料。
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
 * `reuse` 是明确回指且旧焦点仍有效，`variant` 是在焦点家族内按变体简称切换到的款式，
 * `clarify` 是本轮无法唯一确定商品。
 * 记忆只能帮助定位商品，不能替代目录证据，也不能替顾客确认旧条件。
 */
export type ProductMemoryDecision = 'none' | 'current' | 'reuse' | 'variant' | 'clarify';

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
 * 顺序按设计固定：目录不可读 → 本轮唯一明确型号 → 多型号/别名冲突 →
 * 焦点家族内的变体简称（如「那 Pro 呢」）→ 明确回指同款 → 其余一律澄清。
 * 解析未命中本身不能当作回指，否则「另一款耳机呢」「X9 配件呢」「那 Max 呢」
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
  // 变体简称只在本轮没有明确型号时解析：完整型号（含「刚才说错了，是 L1」这类纠正）
  // 已在前面直接命中，不会被家族内简称覆盖。
  if (reusable) {
    const variant = matchFamilyVariant(question, catalog, reusable);
    if (variant.status === 'unique') {
      return {
        kind: 'resolved',
        productId: variant.productId,
        model: variant.model,
        decision: 'variant'
      };
    }
    if (variant.status === 'multiple') {
      // 家族内重名变体只让这一族的简称澄清；不跨家族收集候选，也不借记忆硬选。
      return { kind: 'ambiguous', candidates: variant.candidates, decision: 'clarify' };
    }
  }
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

/** 家族内变体命中结果；`none` 表示本轮问句没有出现焦点家族声明过的变体名。 */
type FamilyVariantMatch =
  | { status: 'unique'; productId: string; model: string }
  | { status: 'multiple'; candidates: readonly string[] }
  | { status: 'none' };

/**
 * 在焦点所属家族内按变体全名匹配本轮原问。
 *
 * 为什么只在家族内解析：同一 L 系列可能同时有 L1 和 L2，各自一个「Pro」。
 * 变体名离开家族就没有唯一含义，因此既不写进全局别名表，也不靠型号后缀或
 * 系列名推断归属；跨家族同名不会互相遮盖，冲突只影响该家族的简称。
 *
 * 边界与型号一致（两侧不能紧邻 `[a-z0-9]`），中文变体名（如「标准版」）按整串命中。
 * 零命中返回 `none`，由调用方继续走回指或澄清：未出现变体名的问句照旧要能回指。
 */
function matchFamilyVariant(
  question: string,
  catalog: ProductCatalog,
  focus: { productId: string }
): FamilyVariantMatch {
  const familyId = catalog.product(focus.productId)?.familyId;
  if (!familyId) return { status: 'none' };
  const familyKey = normalizeCatalogKey(familyId);
  const text = normalizeCatalogKey(question);
  // 只在本家族成员里找：家族与变体按目录归一化键比较，展示仍用原文。
  const members = catalog.products.filter(
    (product) =>
      product.familyId !== undefined &&
      product.variant !== undefined &&
      normalizeCatalogKey(product.familyId) === familyKey
  );
  const hits = new Map<string, string>();
  for (const { skuId, variant, model } of members) {
    if (!variant || hits.has(skuId)) continue;
    const variantKey = normalizeCatalogKey(variant);
    if (!variantKey) continue;
    if (occursAtModelBoundary(text, variantKey)) hits.set(skuId, model);
  }
  if (hits.size === 1) {
    const [productId, model] = [...hits.entries()][0]!;
    return { status: 'unique', productId, model };
  }
  if (hits.size > 1) return { status: 'multiple', candidates: [...hits.values()] };
  return { status: 'none' };
}

/** 整串命中且两侧不在型号内部；与型号匹配共用同一套边界规则。 */
function occursAtModelBoundary(text: string, key: string): boolean {
  let from = 0;
  while (from <= text.length - key.length) {
    const at = text.indexOf(key, from);
    if (at < 0) return false;
    if (atModelBoundary(text, at, at + key.length)) return true;
    from = at + 1;
  }
  return false;
}

/**
 * 可沿用的商品焦点：目录指纹必须一致，且该 SKU 在当前目录里仍有资料。
 *
 * 商品单问焦点与联合问答焦点都带有同一份 SKU 与目录指纹，因此都可以被后续
 * 商品单问或联合追问回指；政策焦点只带主题，不能代替型号。
 */
function reusableFocus(
  catalog: ProductCatalog,
  focus: ProductFocus | undefined
): { productId: string } | undefined {
  if (!focus || focus.kind === 'policy') return undefined;
  if (!focus.productId) return undefined;
  // 指纹不同说明目录已换版：旧出处与旧片段一律不复用。
  if (focus.catalogFingerprint !== catalog.fingerprint) return undefined;
  if (!catalog.product(focus.productId)) return undefined;
  if (catalog.sections(focus.productId).length === 0) return undefined;
  return { productId: focus.productId };
}
