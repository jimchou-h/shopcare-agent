import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { importProductCatalog } from '../../src/server/products/catalog-import';
import { openProductCatalog, type ProductCatalog } from '../../src/server/products/catalog';

/** 测试用商品主表行：与 CSV 字段一一对应，必填项在构造器里保持显式。 */
export interface FixtureProduct {
  skuId: string;
  name: string;
  model: string;
  category: string;
  brand?: string;
  series?: string;
  aliases?: readonly string[];
  /** 家族与变体必须成对声明；两列都留空表示该 SKU 未声明家族。 */
  familyId?: string;
  variant?: string;
}

export interface FixtureSpec {
  skuId: string;
  key: string;
  label: string;
  value: string;
  unit?: string;
  order?: number;
}

export interface FixtureAccessory {
  skuId: string;
  key: string;
  name: string;
  quantity: number;
  unit: string;
  details?: string;
  order?: number;
}

export interface CatalogFixture {
  version?: string;
  products: readonly FixtureProduct[];
  specs?: readonly FixtureSpec[];
  accessories?: readonly FixtureAccessory[];
}

/** 写批次的可选项：`legacyProductHeader` 用格式化 2 的七列旧表头。 */
export interface WriteCatalogOptions {
  legacyProductHeader?: boolean;
}

export interface TempCatalog {
  catalog: ProductCatalog;
  dir: string;
  dbPath: string;
  version: string;
  fingerprint: string;
  cleanup: () => void;
}

/** RFC4180 字段转义：含逗号、引号、换行或首尾空白时加引号，内部引号翻倍。 */
export function csvCell(value: string): string {
  return /[",\r\n]/u.test(value) || /^\s|\s$/u.test(value)
    ? `"${value.replace(/"/gu, '""')}"`
    : value;
}

function productsCsv(fixture: CatalogFixture, options: WriteCatalogOptions = {}): string {
  const base = ['sku_id', 'name', 'model', 'category', 'brand', 'series', 'aliases'];
  // 旧表头只写七列，用来核对「未声明家族」的兼容路径。
  const lines = [options.legacyProductHeader ? base.join(',') : [...base, 'family_id', 'variant'].join(',')];
  for (const product of fixture.products) {
    const cells = [
      product.skuId,
      product.name,
      product.model,
      product.category,
      product.brand ?? '',
      product.series ?? '',
      (product.aliases ?? []).join('|')
    ];
    if (!options.legacyProductHeader) cells.push(product.familyId ?? '', product.variant ?? '');
    lines.push(cells.map(csvCell).join(','));
  }
  return `${lines.join('\n')}\n`;
}

function specsCsv(fixture: CatalogFixture): string {
  const lines = ['sku_id,spec_key,label,value,unit,display_order'];
  fixture.specs?.forEach((spec, index) => {
    lines.push(
      [
        spec.skuId,
        spec.key,
        spec.label,
        spec.value,
        spec.unit ?? '',
        String(spec.order ?? index + 1)
      ]
        .map(csvCell)
        .join(',')
    );
  });
  return `${lines.join('\n')}\n`;
}

function accessoriesCsv(fixture: CatalogFixture): string {
  const lines = ['sku_id,accessory_key,name,quantity,unit,details,display_order'];
  fixture.accessories?.forEach((accessory, index) => {
    lines.push(
      [
        accessory.skuId,
        accessory.key,
        accessory.name,
        String(accessory.quantity),
        accessory.unit,
        accessory.details ?? '',
        String(accessory.order ?? index + 1)
      ]
        .map(csvCell)
        .join(',')
    );
  });
  return `${lines.join('\n')}\n`;
}

/** 把一份批次写成 `content/products/` 的同构目录，供导入入口按目录读取。 */
export function writeCatalogBatch(
  dir: string,
  fixture: CatalogFixture,
  options: WriteCatalogOptions = {}
): string {
  const version = fixture.version ?? '2026-12-14.1';
  writeFileSync(join(dir, 'catalog.json'), JSON.stringify({ version }), 'utf8');
  writeFileSync(join(dir, 'products.csv'), productsCsv(fixture, options), 'utf8');
  writeFileSync(join(dir, 'product_specs.csv'), specsCsv(fixture), 'utf8');
  writeFileSync(join(dir, 'product_accessories.csv'), accessoriesCsv(fixture), 'utf8');
  return version;
}

export function tempDir(prefix = 'product-catalog-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

/** 走真实 CSV → SQLite 导入，再只读打开；测试不构造任何 Markdown 或内存索引。 */
export function tempCatalog(fixture: CatalogFixture): TempCatalog {
  const dir = tempDir();
  const version = writeCatalogBatch(dir, fixture);
  const dbPath = join(dir, 'product-catalog.db');
  const result = importProductCatalog({ root: dir, databasePath: dbPath });
  if (!result.ok) {
    rmSync(dir, { recursive: true, force: true });
    throw new Error(`临时商品批次导入失败：${result.problems.join('；')}`);
  }
  const catalog = openProductCatalog(dbPath);
  return {
    catalog,
    dir,
    dbPath,
    version,
    fingerprint: result.fingerprint,
    cleanup: () => {
      catalog.close();
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

/** 目录不存在时运行期目录应降级而不是抛异常。 */
export function missingCatalog(): { catalog: ProductCatalog; cleanup: () => void } {
  const dir = tempDir('product-missing-');
  const catalog = openProductCatalog(join(dir, 'product-catalog.db'));
  return {
    catalog,
    cleanup: () => {
      catalog.close();
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

/** 直接以可写连接改写已发布库，模拟版本/指纹失配或损坏的发布产物。 */
export function tamperCatalog(dbPath: string, statements: readonly string[]): void {
  const db = new DatabaseSync(dbPath);
  try {
    for (const sql of statements) db.exec(sql);
  } finally {
    db.close();
  }
}

/** 读取已发布库的原始字节，供截断/损坏用例复制。 */
export function readCatalogBytes(dbPath: string): Buffer {
  return readFileSync(dbPath);
}
