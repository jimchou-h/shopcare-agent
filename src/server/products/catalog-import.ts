import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  catalogFingerprint,
  normalizeCatalogKey,
  PRODUCT_ALIAS_SEPARATOR,
  PRODUCT_CATALOG_FILES,
  PRODUCT_CATALOG_FORMAT_VERSION,
  PRODUCT_CATALOG_SCHEMA,
  type CatalogAccessoryRow,
  type CatalogBatch,
  type CatalogProductRow,
  type CatalogSpecRow
} from './catalog-format.js';

/** 一次导入的原始输入：批次版本与三份 CSV 文本。 */
export interface CatalogBatchInput {
  version: string;
  productsCsv: string;
  specsCsv: string;
  accessoriesCsv: string;
}

export interface CatalogImportResult {
  ok: boolean;
  version: string;
  fingerprint: string;
  problems: string[];
  databasePath?: string;
  counts?: { products: number; specs: number; accessories: number };
}

export interface CsvRecord {
  values: string[];
  /** 记录起始的原始行号（1 起）；带引号换行时仍指向该记录第一行。 */
  line: number;
  lastLine: number;
  start: number;
  end: number;
}

export class CsvParseError extends Error {
  constructor(readonly line: number, message: string) {
    super(message);
  }
}

/** RFC4180 解析：支持 BOM、CRLF、引号、字段内逗号/换行与 `""` 转义。 */
function parseRows(text: string, strict = false): CsvRecord[] {
  const bomWidth = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  const source = text.slice(bomWidth);
  const rows: CsvRecord[] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  let rowStart = 0;
  let justClosedQuote = false;
  let line = 1;
  let rowLine = 1;
  let index = 0;

  const flushField = (): void => {
    row.push(field);
    field = '';
  };
  const flushRow = (): void => {
    rows.push({
      values: row,
      line: rowLine,
      lastLine: line,
      start: rowStart + bomWidth,
      end: index + bomWidth
    });
    row = [];
    rowLine = line;
  };

  while (index < source.length) {
    const char = source[index]!;
    // 引号字段闭合后只能跟分隔符或换行；`"x"y` 这类畸形输入明确拒绝，不能静默拼成 `xy`。
    if (justClosedQuote) {
      if (char === ',' || char === '\r' || char === '\n') {
        justClosedQuote = false;
      } else {
        throw new CsvParseError(line, 'CSV 引号闭合后存在非法字符');
      }
    }
    if (quoted) {
      if (char === '"') {
        if (source[index + 1] === '"') {
          field += '"';
          index += 2;
          continue;
        }
        quoted = false;
        justClosedQuote = true;
        index += 1;
        continue;
      }
      if (char === '\n' || (strict && char === '\r' && source[index + 1] !== '\n')) line += 1;
      field += char;
      index += 1;
      continue;
    }
    if (char === '"') {
      if (field.length === 0) {
        quoted = true;
        index += 1;
        continue;
      }
      if (strict) throw new CsvParseError(line, 'CSV 未加引号字段中存在引号');
    }
    if (char === ',') {
      flushField();
      index += 1;
      continue;
    }
    if (char === '\r' || char === '\n') {
      const width = char === '\r' && source[index + 1] === '\n' ? 2 : 1;
      flushField();
      flushRow();
      line += 1;
      rowLine = line;
      index += width;
      rowStart = index;
      continue;
    }
    field += char;
    index += 1;
  }
  if (quoted) throw new CsvParseError(rowLine, 'CSV 引号未闭合');
  if (field.length > 0 || row.length > 0 || (strict && justClosedQuote)) {
    flushField();
    flushRow();
  }
  // 只忽略行尾空行；数据行里的空字段仍交给校验报错。
  while (rows.length > 1) {
    const last = rows[rows.length - 1]!;
    const blank = strict
      ? last.start === last.end
      : last.values.every((entry) => entry.trim() === '');
    if (!blank) break;
    rows.pop();
  }
  return rows;
}

/**
 * 严格读取 CSV，返回解码字段、物理行号和原字符串的 UTF-16 左闭右开区间。
 * 区间不含记录末尾的换行，包含带引号字段内的换行。
 * 引号格式无效时抛出带行号的 CsvParseError。
 */
export function parseCsvRecords(text: string): CsvRecord[] {
  return parseRows(text, true);
}

/** 公开的 CSV 解析入口：返回不含行号的二维表，便于单独核对解析规则。 */
export function parseCsv(text: string): string[][] {
  return parseRows(text).map((row) => row.values);
}

interface HeaderSpec {
  /** 必填列；列顺序可变，但必须齐全且不重复。 */
  required: readonly string[];
  /** 成对可选列：要么都出现，要么都不出现，只出现一列时整批拒绝。 */
  paired?: readonly string[];
}

const HEADERS: Record<'products' | 'specs' | 'accessories', HeaderSpec> = {
  products: {
    required: ['sku_id', 'name', 'model', 'category', 'brand', 'series', 'aliases'],
    // 格式化 2 的旧七列表头没有这两列，等价于「两列都为空」；只出现一列时
    // 无法区分是漏填还是新表头，按整批拒绝而不是猜。
    paired: ['family_id', 'variant']
  },
  specs: { required: ['sku_id', 'spec_key', 'label', 'value', 'unit', 'display_order'] },
  accessories: {
    required: ['sku_id', 'accessory_key', 'name', 'quantity', 'unit', 'details', 'display_order']
  }
};

type FileKey = keyof typeof HEADERS;

interface Table {
  file: string;
  rows: CsvRecord[];
  columns: Map<string, number>;
}

/**
 * 核对并定位表头。缺列、多列、重复表头都拒绝，
 * 不按位置猜字段，避免列顺序变化后把单位读成值。
 *
 * 成对可选列（商品的 `family_id` 与 `variant`）只允许「都有」或「都没有」：
 * 旧七列表头按两列都为空处理，只出现一列时指出文件、表头行号与成对要求。
 */
function readTable(
  text: string,
  key: FileKey,
  file: string,
  problems: string[]
): Table | undefined {
  let parsed: CsvRecord[];
  try {
    parsed = parseRows(text);
  } catch (error) {
    problems.push(`${file}：${error instanceof Error ? error.message : '无法解析'}`);
    return undefined;
  }
  const header = parsed[0]?.values.map((entry) => entry.trim().toLowerCase());
  if (!header) {
    problems.push(`${file}：缺少表头`);
    return undefined;
  }
  const spec = HEADERS[key];
  const expected = [...spec.required, ...(spec.paired ?? [])];
  const paired = spec.paired ?? [];
  const pairedPresent = paired.filter((name) => header.includes(name));
  if (paired.length > 0 && pairedPresent.length > 0 && pairedPresent.length < paired.length) {
    const pairedMissing = paired.filter((name) => !pairedPresent.includes(name));
    problems.push(
      `${file} 第 ${parsed[0]!.line} 行：表头只出现 ${pairedPresent.join(',')}，缺少成对列 ` +
        `${pairedMissing.join(',')}；${paired.join(' 与 ')} 必须成对出现或都不出现`
    );
    return undefined;
  }
  const duplicated = expected.filter((name) => header.filter((entry) => entry === name).length > 1);
  const missing = spec.required.filter((name) => !header.includes(name));
  const extra = header.filter((name) => !expected.includes(name));
  if (duplicated.length > 0 || missing.length > 0 || extra.length > 0) {
    problems.push(
      `${file} 表头不匹配：期望 ${expected.join(',')}，实际 ${header.join(',')}` +
        `${missing.length > 0 ? `（缺少 ${missing.join(',')}）` : ''}` +
        `${extra.length > 0 ? `（多出 ${extra.join(',')}）` : ''}`
    );
    return undefined;
  }
  const columns = new Map(header.map((name, index) => [name, index]));
  const rows = parsed.slice(1);
  // 表头一致不代表记录对齐：未转义的逗号会把字段挤成多列，按索引取值就整行错位。
  // 这里逐条核对列数并整批拒绝，不做静默截断或补齐。
  let misaligned = false;
  for (const row of rows) {
    if (row.values.length === header.length) continue;
    problems.push(
      `${file} 第 ${row.line} 行：列数为 ${row.values.length}，应为 ${header.length}` +
        '（可能含未转义的逗号或缺失字段）'
    );
    misaligned = true;
  }
  if (misaligned) return undefined;
  return { file, rows, columns };
}

function cell(table: Table, row: CsvRecord, column: string): string {
  return row.values[table.columns.get(column)!]?.trim() ?? '';
}

function isPositiveInteger(text: string): boolean {
  return /^\d+$/u.test(text) && Number(text) > 0;
}

interface CatalogParse {
  batch: CatalogBatch;
  problems: string[];
}

function parseBatch(input: CatalogBatchInput, version: string): CatalogParse {
  const problems: string[] = [];
  const productsTable = readTable(
    input.productsCsv,
    'products',
    PRODUCT_CATALOG_FILES.products,
    problems
  );
  const specsTable = readTable(input.specsCsv, 'specs', PRODUCT_CATALOG_FILES.specs, problems);
  const accessoriesTable = readTable(
    input.accessoriesCsv,
    'accessories',
    PRODUCT_CATALOG_FILES.accessories,
    problems
  );

  const products: CatalogProductRow[] = [];
  const seenSkus = new Map<string, number>();
  // SKU 身份按归一化键唯一：大小写或空白不同的两行不能成为两个可查询商品。
  const seenNormalizedSkus = new Map<string, number>();
  if (productsTable) {
    for (const row of productsTable.rows) {
      const line = `${productsTable.file} 第 ${row.line} 行`;
      const skuId = cell(productsTable, row, 'sku_id');
      const required: Array<[string, string]> = [
        ['sku_id', skuId],
        ['name', cell(productsTable, row, 'name')],
        ['model', cell(productsTable, row, 'model')],
        ['category', cell(productsTable, row, 'category')]
      ];
      let valid = true;
      for (const [column, value] of required) {
        if (!value) {
          problems.push(`${line}：${column} 不能为空`);
          valid = false;
        }
      }
      // 家族与变体必须成对：只填一列说明漏了另一半，按「未声明家族」静默放过
      // 会让这一行永远无法用变体简称命中，问题被推迟到线上才暴露。
      const familyId = cell(productsTable, row, 'family_id');
      const variant = cell(productsTable, row, 'variant');
      if (Boolean(familyId) !== Boolean(variant)) {
        problems.push(
          `${line}：family_id 与 variant 必须成对填写（当前 family_id「${familyId}」、variant「${variant}」）`
        );
        valid = false;
      }
      if (seenSkus.has(skuId)) {
        problems.push(`${line}：sku_id「${skuId}」重复（首次出现在第 ${seenSkus.get(skuId)} 行）`);
        valid = false;
      } else if (skuId && seenNormalizedSkus.has(normalizeCatalogKey(skuId))) {
        const first = seenNormalizedSkus.get(normalizeCatalogKey(skuId))!;
        problems.push(`${line}：sku_id「${skuId}」与第 ${first} 行的 SKU 归一化后重复`);
        valid = false;
      } else if (skuId) {
        seenSkus.set(skuId, row.line);
        seenNormalizedSkus.set(normalizeCatalogKey(skuId), row.line);
      }
      if (!valid) continue;
      const aliases = cell(productsTable, row, 'aliases')
        .split(PRODUCT_ALIAS_SEPARATOR)
        .map((alias) => alias.trim())
        .filter(Boolean);
      const brand = cell(productsTable, row, 'brand');
      const series = cell(productsTable, row, 'series');
      products.push({
        skuId,
        name: cell(productsTable, row, 'name'),
        model: cell(productsTable, row, 'model'),
        category: cell(productsTable, row, 'category'),
        ...(brand ? { brand } : {}),
        ...(series ? { series } : {}),
        aliases,
        // 展示用原文入库，归一化只用于运行期比较家族与变体。
        ...(familyId && variant ? { familyId, variant } : {})
      });
    }
  }

  const specs: CatalogSpecRow[] = [];
  const seenSpecKeys = new Set<string>();
  if (specsTable) {
    for (const row of specsTable.rows) {
      const line = `${specsTable.file} 第 ${row.line} 行`;
      const skuId = cell(specsTable, row, 'sku_id');
      const key = cell(specsTable, row, 'spec_key');
      const label = cell(specsTable, row, 'label');
      const value = cell(specsTable, row, 'value');
      const order = cell(specsTable, row, 'display_order');
      const unit = cell(specsTable, row, 'unit');
      let valid = true;
      for (const [column, field] of [
        ['sku_id', skuId],
        ['spec_key', key],
        ['label', label],
        ['value', value]
      ] as const) {
        if (!field) {
          problems.push(`${line}：${column} 不能为空`);
          valid = false;
        }
      }
      if (!isPositiveInteger(order)) {
        problems.push(`${line}：display_order「${order}」不是正整数`);
        valid = false;
      }
      if (skuId && !seenSkus.has(skuId)) {
        problems.push(`${line}：sku_id「${skuId}」在商品主表中不存在`);
        valid = false;
      }
      if (skuId && key && seenSpecKeys.has(`${skuId}\u0000${key}`)) {
        problems.push(`${line}：sku_id「${skuId}」的 spec_key「${key}」重复`);
        valid = false;
      } else if (skuId && key) {
        seenSpecKeys.add(`${skuId}\u0000${key}`);
      }
      if (!valid) continue;
      specs.push({
        skuId,
        key,
        label,
        value,
        ...(unit ? { unit } : {}),
        order: Number(order)
      });
    }
  }

  const accessories: CatalogAccessoryRow[] = [];
  const seenAccessoryKeys = new Set<string>();
  if (accessoriesTable) {
    for (const row of accessoriesTable.rows) {
      const line = `${accessoriesTable.file} 第 ${row.line} 行`;
      const skuId = cell(accessoriesTable, row, 'sku_id');
      const key = cell(accessoriesTable, row, 'accessory_key');
      const name = cell(accessoriesTable, row, 'name');
      const quantity = cell(accessoriesTable, row, 'quantity');
      const unit = cell(accessoriesTable, row, 'unit');
      const details = cell(accessoriesTable, row, 'details');
      const order = cell(accessoriesTable, row, 'display_order');
      let valid = true;
      for (const [column, field] of [
        ['sku_id', skuId],
        ['accessory_key', key],
        ['name', name],
        ['unit', unit]
      ] as const) {
        if (!field) {
          problems.push(`${line}：${column} 不能为空`);
          valid = false;
        }
      }
      if (!isPositiveInteger(quantity)) {
        problems.push(`${line}：quantity「${quantity}」不是正整数`);
        valid = false;
      }
      if (!isPositiveInteger(order)) {
        problems.push(`${line}：display_order「${order}」不是正整数`);
        valid = false;
      }
      if (skuId && !seenSkus.has(skuId)) {
        problems.push(`${line}：sku_id「${skuId}」在商品主表中不存在`);
        valid = false;
      }
      if (skuId && key && seenAccessoryKeys.has(`${skuId}\u0000${key}`)) {
        problems.push(`${line}：sku_id「${skuId}」的 accessory_key「${key}」重复`);
        valid = false;
      } else if (skuId && key) {
        seenAccessoryKeys.add(`${skuId}\u0000${key}`);
      }
      if (!valid) continue;
      accessories.push({
        skuId,
        key,
        name,
        quantity: Number(quantity),
        unit,
        ...(details ? { details } : {}),
        order: Number(order)
      });
    }
  }

  // 别名按归一化键去重（含型号本身），保留首次出现的原文。
  // 指纹与入库必须使用同一份规范化别名，否则 `L1`/`l1` 这类重复会让发布指纹与运行期重算不一致。
  const canonicalProducts = products.map((product) => {
    const seen = new Set<string>();
    const aliases: string[] = [];
    for (const alias of [product.model, ...product.aliases]) {
      const key = normalizeCatalogKey(alias);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      aliases.push(alias);
    }
    return { ...product, aliases };
  });

  if (productsTable && canonicalProducts.length === 0) {
    problems.push(`${PRODUCT_CATALOG_FILES.products}：批次至少需要一个有效商品`);
  }

  return { batch: { version, products: canonicalProducts, specs, accessories }, problems };
}

const DEFAULT_PRODUCTS_ROOT = resolve(process.cwd(), 'content/products');

function readText(path: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    throw new Error(`无法读取 ${path}`);
  }
}

/** 读取仓库 `content/products/` 的批次版本与三份 CSV，不做业务校验。 */
export function readCatalogBatch(root: string = DEFAULT_PRODUCTS_ROOT): CatalogBatchInput {
  let manifest: unknown;
  try {
    manifest = JSON.parse(readText(join(root, PRODUCT_CATALOG_FILES.manifest)));
  } catch (error) {
    throw new Error(
      `${PRODUCT_CATALOG_FILES.manifest} 无法读取或解析：${error instanceof Error ? error.message : '未知错误'}`
    );
  }
  const version =
    typeof manifest === 'object' && manifest !== null && 'version' in manifest
      ? (manifest as { version?: unknown }).version
      : undefined;
  if (typeof version !== 'string') {
    throw new Error(`${PRODUCT_CATALOG_FILES.manifest} 缺少字符串 version`);
  }
  return {
    version,
    productsCsv: readText(join(root, PRODUCT_CATALOG_FILES.products)),
    specsCsv: readText(join(root, PRODUCT_CATALOG_FILES.specs)),
    accessoriesCsv: readText(join(root, PRODUCT_CATALOG_FILES.accessories))
  };
}

/** 已发布库的元数据：当前版本/指纹、发布格式，以及所有已发布过的版本号与指纹。 */
interface PublishedMeta {
  version: string;
  fingerprint: string;
  formatVersion?: string;
  history: Map<string, string>;
}

/**
 * 读取已发布库的版本、指纹、格式与历史；读不到时返回 undefined，由导入按新批次覆盖。
 *
 * 历史表可能不存在（格式 1 的旧库），此时视为空历史而不是解析失败；
 * 当前 `version → fingerprint` 始终补进历史，保证旧库迁移后也记得当前这一版。
 */
function readPublishedMeta(databasePath: string): PublishedMeta | undefined {
  if (!existsSync(databasePath)) return undefined;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(databasePath, { readOnly: true });
    const rows = db
      .prepare("SELECT key, value FROM meta WHERE key IN ('version','fingerprint','format_version')")
      .all() as Array<{ key: string; value: string }>;
    const values = new Map(rows.map((row) => [row.key, row.value]));
    const version = values.get('version');
    const fingerprint = values.get('fingerprint');
    if (!version || !fingerprint) return undefined;
    const history = new Map<string, string>();
    try {
      const published = db.prepare('SELECT version, fingerprint FROM catalog_versions').all() as Array<{
        version: string;
        fingerprint: string;
      }>;
      for (const row of published) history.set(row.version, row.fingerprint);
    } catch {
      // 旧格式库没有历史表：按空历史处理，本次发布会把当前版本写入新表。
    }
    history.set(version, fingerprint);
    return { version, fingerprint, formatVersion: values.get('format_version'), history };
  } catch {
    return undefined;
  } finally {
    db?.close();
  }
}

function countRows(db: DatabaseSync, table: string): number {
  const row = db.prepare(`SELECT COUNT(*) AS total FROM ${table}`).get() as { total: number };
  return row.total;
}

/**
 * 在目标目录写临时库，校验通过后整体替换已发布库。
 *
 * 任一阶段失败都不触碰已发布文件：临时库先自检，替换时旧库先改名备份，
 * 新库发布失败则恢复备份。同版本同内容重复导入幂等成功。
 */
export function importProductCatalog(options: {
  root?: string;
  databasePath: string;
  input?: CatalogBatchInput;
}): CatalogImportResult {
  const { databasePath } = options;
  let input: CatalogBatchInput;
  try {
    input = options.input ?? readCatalogBatch(options.root);
  } catch (error) {
    return {
      ok: false,
      version: '',
      fingerprint: '',
      problems: [error instanceof Error ? error.message : '商品批次读取失败']
    };
  }

  const version = input.version.trim();
  const parsed = parseBatch(input, version);
  const problems = [...parsed.problems];
  if (!version) problems.unshift(`${PRODUCT_CATALOG_FILES.manifest}：version 为空`);
  if (problems.length > 0) {
    return { ok: false, version, fingerprint: '', problems };
  }

  const { batch } = parsed;
  const fingerprint = catalogFingerprint(batch);
  const published = readPublishedMeta(databasePath);
  // 指纹包含版本号，因此「同版本号」只能由历史映射判定；同内容换新版本号属正常发布。
  if (published) {
    const known = published.history.get(version);
    if (known !== undefined && known !== fingerprint) {
      return {
        ok: false,
        version,
        fingerprint,
        problems: [
          `版本 ${version} 已在历史发布中登记，内容指纹为 ${known}，本次为 ${fingerprint}；` +
            '同一版本号不得改写历史内容，请提升版本号后重新导入。'
        ]
      };
    }
  }
  // 幂等只对当前格式成立：旧格式库必须继续走重建发布，否则永远停在旧 format_version。
  if (
    published?.version === version &&
    published.fingerprint === fingerprint &&
    published.formatVersion === PRODUCT_CATALOG_FORMAT_VERSION
  ) {
    const db = new DatabaseSync(databasePath, { readOnly: true });
    try {
      return {
        ok: true,
        version,
        fingerprint,
        problems: [],
        databasePath,
        counts: {
          products: countRows(db, 'products'),
          specs: countRows(db, 'product_specs'),
          accessories: countRows(db, 'product_accessories')
        }
      };
    } finally {
      db.close();
    }
  }

  const directory = dirname(databasePath);
  const tempPath = join(directory, `.tmp-${process.pid}-${randomUUID()}.db`);
  let db: DatabaseSync | undefined;
  const fail = (messages: string[]): CatalogImportResult => {
    db?.close();
    db = undefined;
    rmSync(tempPath, { force: true });
    return { ok: false, version, fingerprint, problems: messages };
  };

  try {
    db = new DatabaseSync(tempPath);
    db.exec('PRAGMA foreign_keys = ON');
    db.exec(PRODUCT_CATALOG_SCHEMA);
    db.exec('BEGIN IMMEDIATE');

    const insertProduct = db.prepare(
      'INSERT INTO products (sku_id, name, model, category, brand, series, family_id, variant) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    );
    const insertAlias = db.prepare(
      'INSERT INTO product_aliases (sku_id, alias, normalized) VALUES (?, ?, ?)'
    );
    const insertSpec = db.prepare(
      'INSERT INTO product_specs (sku_id, spec_key, label, value, unit, display_order) VALUES (?, ?, ?, ?, ?, ?)'
    );
    const insertAccessory = db.prepare(
      'INSERT INTO product_accessories (sku_id, accessory_key, name, quantity, unit, details, display_order) VALUES (?, ?, ?, ?, ?, ?, ?)'
    );
    const insertMeta = db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)');
    const insertHistory = db.prepare(
      'INSERT INTO catalog_versions (version, fingerprint) VALUES (?, ?)'
    );

    for (const product of batch.products) {
      insertProduct.run(
        product.skuId,
        product.name,
        product.model,
        product.category,
        product.brand ?? null,
        product.series ?? null,
        product.familyId ?? null,
        product.variant ?? null
      );
      // 型号本身也作为身份别名入库；同款内重复别名按归一化键合并。
      const seen = new Set<string>();
      for (const alias of [product.model, ...product.aliases]) {
        const normalized = normalizeCatalogKey(alias);
        if (!normalized || seen.has(normalized)) continue;
        seen.add(normalized);
        insertAlias.run(product.skuId, alias, normalized);
      }
    }
    for (const spec of batch.specs) {
      insertSpec.run(
        spec.skuId,
        spec.key,
        spec.label,
        spec.value,
        spec.unit ?? null,
        spec.order
      );
    }
    for (const accessory of batch.accessories) {
      insertAccessory.run(
        accessory.skuId,
        accessory.key,
        accessory.name,
        accessory.quantity,
        accessory.unit,
        accessory.details ?? null,
        accessory.order
      );
    }
    insertMeta.run('version', version);
    insertMeta.run('fingerprint', fingerprint);
    insertMeta.run('format_version', PRODUCT_CATALOG_FORMAT_VERSION);
    // 历史先落旧版本，再落本次版本（同版本号已被前面的判定排除），与 meta 同一事务。
    for (const [historyVersion, historyFingerprint] of published?.history ?? []) {
      if (historyVersion === version) continue;
      insertHistory.run(historyVersion, historyFingerprint);
    }
    insertHistory.run(version, fingerprint);
    db.exec('COMMIT');

    const integrity = db.prepare('PRAGMA integrity_check').all() as Array<{ integrity_check: string }>;
    if (integrity[0]?.integrity_check !== 'ok') {
      return fail([`商品目录完整性检查失败：${integrity.map((row) => row.integrity_check).join('; ')}`]);
    }
    const orphans = db.prepare('PRAGMA foreign_key_check').all();
    if (orphans.length > 0) {
      return fail([`商品目录外键检查失败：${orphans.length} 条子表记录无归属`]);
    }
    const counts = {
      products: countRows(db, 'products'),
      specs: countRows(db, 'product_specs'),
      accessories: countRows(db, 'product_accessories')
    };
    if (
      counts.products !== batch.products.length ||
      counts.specs !== batch.specs.length ||
      counts.accessories !== batch.accessories.length
    ) {
      return fail([
        `商品目录行数对账失败：期望 ${batch.products.length}/${batch.specs.length}/${batch.accessories.length}，` +
          `实际 ${counts.products}/${counts.specs}/${counts.accessories}`
      ]);
    }
    db.close();
    db = undefined;

    let backup: string | undefined;
    if (existsSync(databasePath)) {
      backup = `${databasePath}.bak-${randomUUID()}`;
      renameSync(databasePath, backup);
    }
    try {
      renameSync(tempPath, databasePath);
    } catch (error) {
      if (backup) {
        try {
          renameSync(backup, databasePath);
        } catch {
          // 恢复失败时保留备份文件，人工可从 .bak-* 找回上一版。
        }
      }
      rmSync(tempPath, { force: true });
      return {
        ok: false,
        version,
        fingerprint,
        problems: [
          `发布商品目录失败：${error instanceof Error ? error.message : '无法替换已发布文件'}；已发布目录保持可用。`
        ]
      };
    }
    if (backup) {
      try {
        rmSync(backup, { force: true });
      } catch {
        // 备份清理失败不影响新版本已发布；残留 .bak-* 可供人工清理。
      }
    }

    return { ok: true, version, fingerprint, problems: [], databasePath, counts };
  } catch (error) {
    return fail([
      `商品目录导入失败：${error instanceof Error ? error.message : '未知错误'}；已发布目录未改动。`
    ]);
  }
}

/** 供脚本核对用的默认发布路径。 */
export function defaultCatalogDatabasePath(root: string = DEFAULT_PRODUCTS_ROOT): string {
  return join(root, 'product-catalog.db');
}
