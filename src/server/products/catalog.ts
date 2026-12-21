import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import {
  catalogFingerprint,
  normalizeCatalogKey,
  PRODUCT_CATALOG_FORMAT_VERSION,
  type CatalogAccessoryRow,
  type CatalogProductRow,
  type CatalogSpecRow
} from './catalog-format.js';

/** 一款商品的公开主数据；型号是身份，别名只做精确匹配。 */
export interface ProductRecord {
  skuId: string;
  name: string;
  model: string;
  category: string;
  brand?: string;
  series?: string;
  aliases: readonly string[];
  /**
   * 家族与变体成对出现；未声明家族时为 undefined。
   *
   * 只用于在家族内解析顾客的变体简称，不进全局别名表：
   * 「Pro」在不同家族可以各指一款，也不代表任何业务权限。
   */
  familyId?: string;
  variant?: string;
}

export interface ProductSpec {
  skuId: string;
  key: string;
  label: string;
  value: string;
  unit?: string;
  order: number;
}

export interface ProductAccessory {
  skuId: string;
  key: string;
  name: string;
  quantity: number;
  unit: string;
  details?: string;
  order: number;
}

/** 一个可引用片段；出处 ID 为 `product:<sku>:<sectionId>`，来源是 CSV 记录键。 */
export interface ProductSection {
  id: string;
  productId: string;
  model: string;
  sectionId: 'spec' | 'accessories';
  title: string;
  excerpt: string;
  version: string;
  path: string;
  recordKeys: readonly string[];
}

/** 按 SKU 只读查询的版本化商品目录；故障以 problems 表达，不抛给上层。 */
export interface ProductCatalog {
  version: string;
  fingerprint: string;
  problems: readonly string[];
  products: readonly ProductRecord[];
  aliasOwners: ReadonlyMap<string, readonly string[]>;
  product: (skuId: string) => ProductRecord | undefined;
  specs: (skuId: string) => readonly ProductSpec[];
  accessories: (skuId: string) => readonly ProductAccessory[];
  sections: (skuId: string) => readonly ProductSection[];
  close: () => void;
}

export type ProductResolution =
  | { status: 'resolved'; productId: string; model: string }
  | { status: 'ambiguous'; candidates: string[]; reason: 'series' | 'multiple' | 'alias' }
  | { status: 'unresolved' };

const DEFAULT_PRODUCT_DATABASE = resolve(process.cwd(), 'content/products/product-catalog.db');

function unavailableCatalog(problem: string): ProductCatalog {
  return {
    version: 'unavailable',
    fingerprint: 'unavailable',
    problems: [problem],
    products: [],
    aliasOwners: new Map(),
    product: () => undefined,
    specs: () => [],
    accessories: () => [],
    sections: () => [],
    close: () => undefined
  };
}

function optional(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

interface ProductRowShape {
  sku_id: string;
  name: string;
  model: string;
  category: string;
  brand: string | null;
  series: string | null;
  family_id: string | null;
  variant: string | null;
}

interface SpecRowShape {
  sku_id: string;
  spec_key: string;
  label: string;
  value: string;
  unit: string | null;
  display_order: number;
}

interface AccessoryRowShape {
  sku_id: string;
  accessory_key: string;
  name: string;
  quantity: number;
  unit: string;
  details: string | null;
  display_order: number;
}

class SqliteProductCatalog implements ProductCatalog {
  readonly version: string;
  readonly fingerprint: string;
  readonly problems: readonly string[] = [];
  readonly products: readonly ProductRecord[];
  readonly aliasOwners: ReadonlyMap<string, readonly string[]>;

  private db: DatabaseSync | undefined;
  private readonly statements = new Map<string, StatementSync>();
  private readonly bySkuId: Map<string, ProductRecord>;

  constructor(
    db: DatabaseSync,
    version: string,
    fingerprint: string,
    products: readonly ProductRecord[],
    aliases: ReadonlyArray<{ skuId: string; alias: string; normalized: string }>
  ) {
    this.db = db;
    this.version = version;
    this.fingerprint = fingerprint;
    this.products = products;
    this.bySkuId = new Map(products.map((product) => [product.skuId, product]));
    const owners = new Map<string, string[]>();
    for (const alias of aliases) {
      const current = owners.get(alias.normalized);
      if (current) {
        if (!current.includes(alias.skuId)) current.push(alias.skuId);
      } else {
        owners.set(alias.normalized, [alias.skuId]);
      }
    }
    this.aliasOwners = owners;
  }

  private statement(key: string, sql: string): StatementSync {
    const existing = this.statements.get(key);
    if (existing) return existing;
    if (!this.db) throw new Error('商品目录已关闭');
    const prepared = this.db.prepare(sql);
    this.statements.set(key, prepared);
    return prepared;
  }

  product(skuId: string): ProductRecord | undefined {
    return this.bySkuId.get(skuId);
  }

  specs(skuId: string): readonly ProductSpec[] {
    if (!this.db) return [];
    const rows = this.statement(
      'specs',
      'SELECT sku_id, spec_key, label, value, unit, display_order FROM product_specs WHERE sku_id = ? ORDER BY display_order, spec_key'
    ).all(skuId) as unknown as SpecRowShape[];
    return rows.map((row) => ({
      skuId: row.sku_id,
      key: row.spec_key,
      label: row.label,
      value: row.value,
      ...(optional(row.unit) ? { unit: row.unit! } : {}),
      order: row.display_order
    }));
  }

  accessories(skuId: string): readonly ProductAccessory[] {
    if (!this.db) return [];
    const rows = this.statement(
      'accessories',
      'SELECT sku_id, accessory_key, name, quantity, unit, details, display_order FROM product_accessories WHERE sku_id = ? ORDER BY display_order, accessory_key'
    ).all(skuId) as unknown as AccessoryRowShape[];
    return rows.map((row) => ({
      skuId: row.sku_id,
      key: row.accessory_key,
      name: row.name,
      quantity: row.quantity,
      unit: row.unit,
      ...(optional(row.details) ? { details: row.details! } : {}),
      order: row.display_order
    }));
  }

  /** 由当前 SKU 的规格与配件生成两个稳定片段；按 SKU 查询，不预加载其它商品正文。 */
  sections(skuId: string): readonly ProductSection[] {
    const product = this.bySkuId.get(skuId);
    if (!product) return [];
    const sections: ProductSection[] = [];
    const specs = this.specs(skuId);
    if (specs.length > 0) {
      sections.push({
        id: `product:${skuId}:spec`,
        productId: skuId,
        model: product.model,
        sectionId: 'spec',
        title: '规格',
        excerpt: specs
          .map((spec) => `${spec.label}：${spec.value}${spec.unit ? ` ${spec.unit}` : ''}`)
          .join('\n'),
        version: this.version,
        path: 'product_specs.csv',
        recordKeys: specs.map((spec) => spec.key)
      });
    }
    const accessories = this.accessories(skuId);
    if (accessories.length > 0) {
      sections.push({
        id: `product:${skuId}:accessories`,
        productId: skuId,
        model: product.model,
        sectionId: 'accessories',
        title: '原装配件',
        excerpt: `原装配件：${accessories
          .map(
            (item) =>
              `${item.name} ${item.quantity} ${item.unit}${item.details ? `（${item.details}）` : ''}`
          )
          .join('、')}。`,
        version: this.version,
        path: 'product_accessories.csv',
        recordKeys: accessories.map((item) => item.key)
      });
    }
    return sections;
  }

  close(): void {
    this.statements.clear();
    this.db?.close();
    this.db = undefined;
  }
}

/**
 * 只读打开已发布目录：缺失、损坏、格式或指纹失配都降级为 problems，
 * 不抛异常，也不影响政策、查单与办理路径。
 */
export function openProductCatalog(
  databasePath: string = DEFAULT_PRODUCT_DATABASE
): ProductCatalog {
  if (!existsSync(databasePath)) {
    return unavailableCatalog('商品目录不可用（数据库文件不存在）');
  }
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(databasePath, { readOnly: true });
    const integrity = db.prepare('PRAGMA integrity_check').all() as unknown as Array<{
      integrity_check: string;
    }>;
    if (integrity[0]?.integrity_check !== 'ok') {
      db.close();
      return unavailableCatalog('商品目录不可用（完整性检查未通过）');
    }

    const metaRows = db.prepare('SELECT key, value FROM meta').all() as unknown as Array<{
      key: string;
      value: string;
    }>;
    const meta = new Map(metaRows.map((row) => [row.key, row.value]));
    const version = meta.get('version');
    const fingerprint = meta.get('fingerprint');
    const formatVersion = meta.get('format_version');
    if (!version || !fingerprint || !formatVersion) {
      db.close();
      return unavailableCatalog('商品目录不可用（缺少版本或指纹元数据）');
    }
    if (formatVersion !== PRODUCT_CATALOG_FORMAT_VERSION) {
      db.close();
      return unavailableCatalog(
        `商品目录不可用（格式版本 ${formatVersion} 与运行时 ${PRODUCT_CATALOG_FORMAT_VERSION} 不一致）`
      );
    }

    const productRows = db
      .prepare(
        'SELECT sku_id, name, model, category, brand, series, family_id, variant FROM products ORDER BY rowid'
      )
      .all() as unknown as ProductRowShape[];
    const aliasRows = db
      .prepare('SELECT sku_id, alias, normalized FROM product_aliases ORDER BY rowid')
      .all() as unknown as Array<{ sku_id: string; alias: string; normalized: string }>;

    const aliasesBySku = new Map<string, string[]>();
    for (const row of aliasRows) {
      const list = aliasesBySku.get(row.sku_id);
      if (list) list.push(row.alias);
      else aliasesBySku.set(row.sku_id, [row.alias]);
    }
    const products: ProductRecord[] = productRows.map((row) => {
      const modelKey = normalizeCatalogKey(row.model);
      const aliases = (aliasesBySku.get(row.sku_id) ?? []).filter(
        (alias) => normalizeCatalogKey(alias) !== modelKey
      );
      return {
        skuId: row.sku_id,
        name: row.name,
        model: row.model,
        category: row.category,
        ...(optional(row.brand) ? { brand: row.brand! } : {}),
        ...(optional(row.series) ? { series: row.series! } : {}),
        aliases,
        // 家族与变体成对回读：两列都为空时不写字段，指纹重算因此与导入侧一致。
        ...(optional(row.family_id) && optional(row.variant)
          ? { familyId: row.family_id!, variant: row.variant! }
          : {})
      };
    });

    // 重算内容指纹：同版本改内容、手工改库或迁移残留都会在这里被识别。
    const specRows = db
      .prepare('SELECT sku_id, spec_key, label, value, unit, display_order FROM product_specs ORDER BY rowid')
      .all() as unknown as SpecRowShape[];
    const accessoryRows = db
      .prepare(
        'SELECT sku_id, accessory_key, name, quantity, unit, details, display_order FROM product_accessories ORDER BY rowid'
      )
      .all() as unknown as AccessoryRowShape[];
    const batchProducts: CatalogProductRow[] = productRows.map((row) => ({
      skuId: row.sku_id,
      name: row.name,
      model: row.model,
      category: row.category,
      ...(optional(row.brand) ? { brand: row.brand! } : {}),
      ...(optional(row.series) ? { series: row.series! } : {}),
      aliases: aliasesBySku.get(row.sku_id) ?? [],
      ...(optional(row.family_id) && optional(row.variant)
        ? { familyId: row.family_id!, variant: row.variant! }
        : {})
    }));
    const batchSpecs: CatalogSpecRow[] = specRows.map((row) => ({
      skuId: row.sku_id,
      key: row.spec_key,
      label: row.label,
      value: row.value,
      ...(optional(row.unit) ? { unit: row.unit! } : {}),
      order: row.display_order
    }));
    const batchAccessories: CatalogAccessoryRow[] = accessoryRows.map((row) => ({
      skuId: row.sku_id,
      key: row.accessory_key,
      name: row.name,
      quantity: row.quantity,
      unit: row.unit,
      ...(optional(row.details) ? { details: row.details! } : {}),
      order: row.display_order
    }));
    const recomputed = catalogFingerprint({
      version,
      products: batchProducts,
      specs: batchSpecs,
      accessories: batchAccessories
    });
    if (recomputed !== fingerprint) {
      db.close();
      return unavailableCatalog(
        `商品目录不可用（内容指纹 ${recomputed} 与发布指纹 ${fingerprint} 不一致）`
      );
    }

    return new SqliteProductCatalog(db, version, fingerprint, products, aliasRows.map((row) => ({
      skuId: row.sku_id,
      alias: row.alias,
      normalized: row.normalized
    })));
  } catch (error) {
    db?.close();
    return unavailableCatalog(
      `商品目录不可用（读取失败：${error instanceof Error ? error.message : '未知错误'}）`
    );
  }
}

/** 型号内部字符：命中后若紧邻字母或数字，说明仍在同一型号里（如 L10、L1 Pro Max）。 */
const MODEL_CHAR = /[a-z0-9]/u;

const normalizeModel = normalizeCatalogKey;

/** 完整边界：命中两侧都不能紧接型号内部字符，避免短型号吃掉更长型号的前缀。 */
export function atModelBoundary(text: string, start: number, end: number): boolean {
  const before = start > 0 ? text[start - 1]! : '';
  const after = end < text.length ? text[end]! : '';
  return !(before && MODEL_CHAR.test(before)) && !(after && MODEL_CHAR.test(after));
}

interface AliasHit {
  owners: readonly string[];
  start: number;
  end: number;
}

/**
 * 按完整型号边界匹配，长型号优先：`L1 Pro` 命中时不再把 `L1` 当独立命中。
 *
 * 独占别名命中优先于共享别名；只有命中共享别名时才把它归属的全部商品列为候选。
 * 只做身份匹配，不做订单推断，也不给自由文本任何业务写权限。
 */
export function resolveProductModel(question: string, catalog: ProductCatalog): ProductResolution {
  if (catalog.problems.length > 0) {
    return { status: 'unresolved' };
  }
  const text = normalizeModel(question);
  const entries = [...catalog.aliasOwners.entries()]
    .filter(([key]) => key.length > 0)
    .sort((a, b) => b[0].length - a[0].length);

  const hits: AliasHit[] = [];
  for (const [key, owners] of entries) {
    let from = 0;
    while (from <= text.length - key.length) {
      const at = text.indexOf(key, from);
      if (at < 0) break;
      const end = at + key.length;
      if (
        atModelBoundary(text, at, end) &&
        !hits.some((hit) => hit.start <= at && hit.end >= end)
      ) {
        hits.push({ owners, start: at, end });
      }
      from = at + 1;
    }
  }

  const modelOf = (skuId: string): string =>
    catalog.products.find((product) => product.skuId === skuId)?.model ?? skuId;

  const unique = new Map<string, string>();
  const sharedIds = new Set<string>();
  for (const hit of hits) {
    if (hit.owners.length === 1) {
      unique.set(hit.owners[0]!, modelOf(hit.owners[0]!));
    } else {
      for (const skuId of hit.owners) sharedIds.add(skuId);
    }
  }

  const sharedUncovered = [...sharedIds].filter((skuId) => !unique.has(skuId));
  if (sharedUncovered.length > 0) {
    const candidates = new Map<string, string>();
    for (const skuId of unique.keys()) candidates.set(skuId, modelOf(skuId));
    for (const skuId of sharedIds) candidates.set(skuId, modelOf(skuId));
    if (candidates.size === 1) {
      const [productId, model] = [...candidates.entries()][0]!;
      return { status: 'resolved', productId, model };
    }
    return { status: 'ambiguous', candidates: [...candidates.values()], reason: 'alias' };
  }
  if (unique.size === 1) {
    const [productId, model] = [...unique.entries()][0]!;
    return { status: 'resolved', productId, model };
  }
  if (unique.size > 1) {
    return { status: 'ambiguous', candidates: [...unique.values()], reason: 'multiple' };
  }

  // 没有明确型号时，只有唯一系列名可给出候选；跨系列不混用。同样要求完整边界。
  const seriesMatches = catalog.products.filter((product) => {
    if (!product.series) return false;
    const key = normalizeModel(product.series);
    let from = 0;
    while (from <= text.length - key.length) {
      const at = text.indexOf(key, from);
      if (at < 0) return false;
      if (atModelBoundary(text, at, at + key.length)) return true;
      from = at + 1;
    }
    return false;
  });
  if (seriesMatches.length > 0) {
    const candidates = [...new Set(seriesMatches.map((product) => product.model))];
    return candidates.length === 1
      ? { status: 'resolved', productId: seriesMatches[0]!.skuId, model: candidates[0]! }
      : { status: 'ambiguous', candidates, reason: 'series' };
  }
  return { status: 'unresolved' };
}
