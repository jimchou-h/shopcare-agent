import { fileURLToPath } from 'node:url';
import { openProductCatalog, type ProductCatalog } from '../../src/server/products/catalog.js';
import { CsvParseError, parseCsvRecords, type CsvRecord } from '../../src/server/products/catalog-import.js';
import type { Block, SourceRecord } from './contract.js';

const CATALOG_PATH = fileURLToPath(new URL('../../content/products/product-catalog.db', import.meta.url));
const SPEC_COLUMNS = ['sku_id', 'model', 'spec_key', 'label', 'value', 'unit', 'notes'] as const;
const ACCESSORY_COLUMNS = ['sku_id', 'model', 'accessory_key', 'name', 'quantity', 'unit', 'notes'] as const;
const COMPARED_SKUS = ['l1', 'l1-pro'] as const;
const BATTERY_KEYS = ['battery-life', 'case-battery-life'] as const;

export class ProductMaterialError extends Error {
  constructor(readonly reason: string, readonly line: number) {
    super(reason);
  }
}

function readRecords(text: string): CsvRecord[] {
  try {
    return parseCsvRecords(text);
  } catch (error) {
    if (error instanceof CsvParseError) throw new ProductMaterialError('invalid_csv', error.line);
    throw error;
  }
}

/** 在固定的只读目录上核对登记，不使用输入文件提供的目录路径。 */
function withCatalog(record: SourceRecord, validate: (catalog: ProductCatalog) => void): void {
  const catalog = openProductCatalog(CATALOG_PATH);
  try {
    if (catalog.problems.length) throw new ProductMaterialError('product_catalog_unavailable', 1);
    if (record.catalogVersion === undefined && (record.kind === 'table' || record.kind === 'manual')) {
      throw new ProductMaterialError('missing_product_catalog_version', 1);
    }
    if (record.catalogVersion !== undefined && record.catalogVersion !== catalog.version) {
      throw new ProductMaterialError('product_catalog_version_mismatch', 1);
    }
    if (record.skuId !== undefined && !catalog.product(record.skuId)) {
      throw new ProductMaterialError('unknown_sku', 1);
    }
    validate(catalog);
  } finally {
    catalog.close();
  }
}

/** 校验说明书必需的 SKU 及其他文档声明的商品引用。失败位置为登记字段所在行。 */
export function validateProductReference(record: SourceRecord): void {
  if (record.kind === 'manual' && record.skuId === undefined) {
    throw new ProductMaterialError('missing_product_sku', 1);
  }
  if (record.skuId === undefined && record.catalogVersion === undefined && record.kind !== 'table') {
    return;
  }
  withCatalog(record, () => undefined);
}

function sameColumns(actual: readonly string[], expected: readonly string[]): boolean {
  return actual.length === expected.length
    && actual.every((column, index) => column === expected[index]);
}

function verifyFact(catalog: ProductCatalog, row: CsvRecord, specification: boolean): string {
  const [sku, model, key, label, value, unit] = row.values;
  if (row.values.length !== SPEC_COLUMNS.length || !sku || !model || !key) {
    throw new ProductMaterialError('invalid_table_row', row.line);
  }

  const product = catalog.product(sku);
  if (!product) throw new ProductMaterialError('unknown_sku', row.line);
  if (product.model !== model) throw new ProductMaterialError('product_model_mismatch', row.line);
  const valid = specification
    ? catalog.specs(sku).some((spec) =>
      spec.key === key && spec.label === label && spec.value === value && (spec.unit ?? '') === unit)
    : catalog.accessories(sku).some((accessory) =>
      accessory.key === key && accessory.name === label
      && String(accessory.quantity) === value && accessory.unit === unit);
  if (!valid) throw new ProductMaterialError('product_fact_mismatch', row.line);
  return sku;
}

function verifyTable(record: SourceRecord, rows: CsvRecord[], columns: string[]): void {
  const specification = sameColumns(columns, SPEC_COLUMNS);
  if (!specification && !sameColumns(columns, ACCESSORY_COLUMNS)) {
    throw new ProductMaterialError('invalid_table_header', 1);
  }

  withCatalog(record, (catalog) => {
    // 每款保留自己的完整续航口径。重复行不能补足缺失的型号或口径。
    const observed = new Map<string, Set<string>>();
    for (const row of rows.slice(1)) {
      const sku = verifyFact(catalog, row, specification);
      const key = row.values[2]!;
      const keys = observed.get(sku) ?? new Set<string>();
      if (keys.has(key)) throw new ProductMaterialError('duplicate_product_fact', row.line);
      keys.add(key);
      observed.set(sku, keys);
    }
    for (const sku of COMPARED_SKUS) {
      const keys = observed.get(sku);
      if (!keys || (specification && !BATTERY_KEYS.every((key) => keys.has(key)))) {
        throw new ProductMaterialError('incomplete_product_table', 1);
      }
    }
  });
}

/**
 * 校验参数/配件表与权威商品目录一致，将规范 CSV 的表头与记录映射为原文范围。
 * 表头是每行的父块，可单独回读。格式、目录引用和事实冲突抛出固定错误及行号。
 */
export function buildProductBlocks(record: SourceRecord, text: string): Block[] {
  const rows = readRecords(text);
  const columns = rows[0]?.values ?? [];
  verifyTable(record, rows, columns);

  let previousEnd = 0;
  let previousEndPoint = 0;
  return rows.map((row, index) => {
    const start = previousEndPoint + [...text.slice(previousEnd, row.start)].length;
    const end = start + [...text.slice(row.start, row.end)].length;
    previousEnd = row.end;
    previousEndPoint = end;
    const block: Block = {
      blockId: `b${index + 1}`,
      type: index === 0 ? 'table_header' : 'table_row',
      headingPath: [],
      parentId: index === 0 ? null : 'b1',
      start,
      end,
      firstLine: row.line,
      lastLine: row.lastLine,
      columns
    };
    if (index !== 0) block.values = row.values;
    return block;
  });
}
