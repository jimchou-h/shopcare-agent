import { createHash } from 'node:crypto';

/**
 * 商品目录的发布格式：CSV 表头、SQLite 表结构与内容指纹。
 *
 * 导入与运行期共用同一份定义：导入按它建库，运行期按它回读并重算指纹，
 * 因此同版本号对应不同内容时能在读侧被发现，而不是悄悄混用。
 */
export const PRODUCT_CATALOG_FORMAT_VERSION = '3';

export const PRODUCT_CATALOG_FILES = {
  manifest: 'catalog.json',
  products: 'products.csv',
  specs: 'product_specs.csv',
  accessories: 'product_accessories.csv'
} as const;

export const PRODUCT_ALIAS_SEPARATOR = '|';

/**
 * 一行商品主表；`sku_id` 是唯一身份，别名只做精确匹配。
 *
 * `familyId` 与 `variant` 成对声明：前者把同款的多个变体归到一个家族，后者是
 * 家族内可被顾客用简称指定的款式名（如「Pro」「标准版」）。两列都不填表示
 * 该 SKU 未声明家族，仍可按完整型号与同款回指查询。
 */
export interface CatalogProductRow {
  skuId: string;
  name: string;
  model: string;
  category: string;
  brand?: string;
  series?: string;
  aliases: readonly string[];
  familyId?: string;
  variant?: string;
}

export interface CatalogSpecRow {
  skuId: string;
  key: string;
  label: string;
  value: string;
  unit?: string;
  order: number;
}

export interface CatalogAccessoryRow {
  skuId: string;
  key: string;
  name: string;
  quantity: number;
  unit: string;
  details?: string;
  order: number;
}

/** 一整个已校验批次；指纹只由它决定，不含时间、路径或原始行序。 */
export interface CatalogBatch {
  version: string;
  products: readonly CatalogProductRow[];
  specs: readonly CatalogSpecRow[];
  accessories: readonly CatalogAccessoryRow[];
}

/** 归一化身份键：去空白、统一小写，不改变用于展示的原文。 */
export function normalizeCatalogKey(text: string): string {
  // 不用 toLocaleLowerCase：土耳其语等区域会把 I 映射成 ı，导入与运行期必须同一结果。
  return text.replace(/\s+/gu, '').toLowerCase();
}

/**
 * 指纹排序用的稳定比较：按 UTF-16 码元，不用 localeCompare。
 *
 * ICU 排序依赖平台与 locale（Windows 与 Linux 对中文别名的顺序不同），
 * 会让同一份库在导入端与运行端算出不同指纹，整库被误判为不可用。
 */
export function compareCatalogText(a: string, b: string): number {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

/**
 * 内容指纹：version + 按 SKU/资料键排序后的规范化行，取 sha256 前 16 位。
 *
 * 同一批次输入必得同一指纹；排序去掉 CSV 行序与对象字段顺序的影响。
 */
export function catalogFingerprint(batch: CatalogBatch): string {
  const products = [...batch.products]
    .sort((a, b) => compareCatalogText(a.skuId, b.skuId))
    .map((product) => {
      const base = [
        product.skuId,
        product.name,
        product.model,
        product.category,
        product.brand ?? '',
        product.series ?? '',
        [...new Set([product.model, ...product.aliases])].sort(compareCatalogText)
      ];
      // 两列都为空的记录不追加空字段片段：格式化 2 已发布的批次升级到格式 3 后
      // 仍算出同一个指纹，历史版本记录与已发布版本号因此继续可对账。
      // 只声明一列的记录在导入侧已被拒绝，这里按原样（缺的一侧记空串）参与指纹。
      if (product.familyId === undefined && product.variant === undefined) return base;
      return [...base, product.familyId ?? '', product.variant ?? ''];
    });
  const bySkuAndKey = <T extends { skuId: string; order: number }>(
    rows: readonly T[],
    keyOf: (row: T) => string
  ): T[] =>
    [...rows].sort(
      (a, b) =>
        compareCatalogText(a.skuId, b.skuId) ||
        a.order - b.order ||
        compareCatalogText(keyOf(a), keyOf(b))
    );
  const specs = bySkuAndKey(batch.specs, (row) => row.key).map((spec) => [
    spec.skuId,
    spec.key,
    spec.label,
    spec.value,
    spec.unit ?? '',
    spec.order
  ]);
  const accessories = bySkuAndKey(batch.accessories, (row) => row.key).map((item) => [
    item.skuId,
    item.key,
    item.name,
    item.quantity,
    item.unit,
    item.details ?? '',
    item.order
  ]);
  return createHash('sha256')
    .update(JSON.stringify({ version: batch.version, products, specs, accessories }))
    .digest('hex')
    .slice(0, 16);
}

/** 只读运行期依赖的稳定表结构；导入在临时库上执行同一段 SQL。 */
export const PRODUCT_CATALOG_SCHEMA = `
CREATE TABLE meta(
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;
-- 已发布过的版本号与内容指纹：同版本号改写会在导入侧被拒，而不是悄悄换掉历史。
CREATE TABLE catalog_versions(
  version TEXT PRIMARY KEY,
  fingerprint TEXT NOT NULL
) STRICT;
CREATE TABLE products(
  sku_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  model TEXT NOT NULL,
  category TEXT NOT NULL,
  brand TEXT,
  series TEXT,
  -- 家族与变体成对落库：导入侧保证要么都有值、要么都为空，运行期按组合键回读。
  family_id TEXT,
  variant TEXT
) STRICT;
CREATE TABLE product_aliases(
  sku_id TEXT NOT NULL REFERENCES products(sku_id),
  alias TEXT NOT NULL,
  normalized TEXT NOT NULL
) STRICT;
CREATE INDEX product_aliases_normalized ON product_aliases(normalized);
CREATE INDEX product_aliases_sku ON product_aliases(sku_id);
CREATE TABLE product_specs(
  sku_id TEXT NOT NULL REFERENCES products(sku_id),
  spec_key TEXT NOT NULL,
  label TEXT NOT NULL,
  value TEXT NOT NULL,
  unit TEXT,
  display_order INTEGER NOT NULL,
  PRIMARY KEY(sku_id, spec_key)
) STRICT;
CREATE TABLE product_accessories(
  sku_id TEXT NOT NULL REFERENCES products(sku_id),
  accessory_key TEXT NOT NULL,
  name TEXT NOT NULL,
  quantity INTEGER NOT NULL,
  unit TEXT NOT NULL,
  details TEXT,
  display_order INTEGER NOT NULL,
  PRIMARY KEY(sku_id, accessory_key)
) STRICT;
`;
