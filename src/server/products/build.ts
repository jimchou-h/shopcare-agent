import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/** 目录中的一款商品：型号是身份，别名只做精确匹配，系列名用于歧义时给候选。 */
export interface ProductCatalogEntry {
  productId: string;
  model: string;
  aliases: string[];
  series?: string;
  path: string;
}

/** 一份型号资料文档，path 与目录声明对应。 */
export interface ProductDocument {
  path: string;
  content: string;
}

/** 建索引所需的全部输入，测试可传临时资料。 */
export interface ProductCatalogSources {
  version: string;
  products: readonly ProductCatalogEntry[];
  documents: readonly ProductDocument[];
}

/** 一个可引用章节片段；出处 ID 为 `product:<productId>:<sectionId>`。 */
export interface ProductSection {
  id: string;
  productId: string;
  model: string;
  sectionId: string;
  title: string;
  excerpt: string;
  version: string;
  path: string;
  /** 原文位置（1 起、闭区间），便于核对出处范围。 */
  lineStart: number;
  lineEnd: number;
}

export interface ProductIndex {
  version: string;
  fingerprint: string;
  products: readonly ProductCatalogEntry[];
  sections: readonly ProductSection[];
  problems: string[];
  /** 归一化别名 → 归属 productId 列表；共享别名保留全部归属，供查询时消歧。 */
  aliasOwners: ReadonlyMap<string, readonly string[]>;
}

/** 章节标题到稳定 ID 的映射；未登记的标题按序降级为 section-N，不进全局榜单。 */
const SECTION_IDS: Readonly<Record<string, string>> = {
  规格: 'spec',
  原装配件: 'accessories',
  型号: 'identity'
};

interface ParsedSection {
  sectionId: string;
  title: string;
  excerpt: string;
  lineStart: number;
  lineEnd: number;
}

/**
 * 按 `## 标题` 切分资料；一个标题整段保留，短配件清单不拆行，
 * 保证「完整清单可从同一片段回读」。记录行范围供出处核对。
 */
function parseSections(document: ProductDocument): ParsedSection[] {
  const lines = document.content.split(/\r?\n/u);
  const sections: ParsedSection[] = [];
  let current: { title: string; start: number; body: string[] } | undefined;
  const flush = (end: number) => {
    if (!current) return;
    const seen = sections.length;
    sections.push({
      sectionId: SECTION_IDS[current.title] ?? `section-${seen + 1}`,
      title: current.title,
      excerpt: current.body.filter((line) => line.trim()).join('\n'),
      lineStart: current.start,
      lineEnd: end
    });
  };
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const heading = /^##\s+(.+?)\s*$/u.exec(line);
    if (heading) {
      flush(index);
      current = { title: heading[1]!, start: index + 1, body: [] };
      continue;
    }
    if (current) {
      current.body.push(line);
    }
  }
  flush(lines.length);
  return sections;
}

function fingerprintOf(
  version: string,
  products: readonly ProductCatalogEntry[],
  sections: readonly ProductSection[]
): string {
  // 指纹只覆盖影响出处与身份的字段；同一资料的排版空行变化不应造成误判。
  const normalizedProducts = [...products]
    .sort((a, b) => a.productId.localeCompare(b.productId))
    .map((product) => ({
      productId: product.productId,
      model: product.model,
      aliases: [...product.aliases].sort(),
      ...(product.series ? { series: product.series } : {}),
      path: product.path
    }));
  const normalizedSections = sections.map((section) => ({
    id: section.id,
    productId: section.productId,
    sectionId: section.sectionId,
    excerpt: section.excerpt
  }));
  return createHash('sha256')
    .update(JSON.stringify({ version, products: normalizedProducts, sections: normalizedSections }))
    .digest('hex')
    .slice(0, 16);
}

/** 从给定目录与资料构建索引；关联问题写入 `problems` 而不抛异常。 */
export function buildProductIndex(sources: ProductCatalogSources): ProductIndex {
  const problems: string[] = [];
  const byPath = new Map(sources.documents.map((document) => [document.path, document]));
  const seenProductIds = new Set<string>();
  // 归一化别名 → 归属 ID 列表：与查询共用 normalizeModel；共享别名只保留归属，不算故障。
  const aliasOwners = new Map<string, string[]>();
  const sections: ProductSection[] = [];

  for (const product of sources.products) {
    if (seenProductIds.has(product.productId)) {
      problems.push(`${product.productId}: 商品 ID 重复`);
      continue;
    }
    seenProductIds.add(product.productId);
    // 同一商品内重复别名按一个归属处理；不同商品共用别名则累加全部归属。
    for (const alias of new Set([product.model, ...product.aliases])) {
      const key = normalizeModel(alias);
      if (!key) continue;
      const owners = aliasOwners.get(key);
      if (owners) {
        if (!owners.includes(product.productId)) owners.push(product.productId);
      } else {
        aliasOwners.set(key, [product.productId]);
      }
    }
    const document = byPath.get(product.path);
    if (!document) {
      problems.push(`${product.productId}: 资料文件断链（${product.path}）`);
      continue;
    }
    const parsed = parseSections(document);
    if (parsed.length === 0) {
      problems.push(`${product.productId}: 资料缺少可引用章节`);
      continue;
    }
    const seenSectionIds = new Set<string>();
    for (const section of parsed) {
      if (seenSectionIds.has(section.sectionId)) {
        problems.push(`${product.productId}: 章节 ID 重复（${section.sectionId}）`);
        continue;
      }
      seenSectionIds.add(section.sectionId);
      if (!section.excerpt) {
        problems.push(`${product.productId}: 章节缺少原文（${section.sectionId}）`);
        continue;
      }
      sections.push({
        id: `product:${product.productId}:${section.sectionId}`,
        productId: product.productId,
        model: product.model,
        sectionId: section.sectionId,
        title: section.title,
        excerpt: section.excerpt,
        version: sources.version,
        path: product.path,
        lineStart: section.lineStart,
        lineEnd: section.lineEnd
      });
    }
  }

  return {
    version: sources.version,
    fingerprint: fingerprintOf(sources.version, sources.products, sections),
    products: [...sources.products],
    sections,
    problems,
    aliasOwners
  };
}

/** 核对既有索引与当前目录是否一致；版本或指纹漂移都返回可读原因。 */
export function verifyProductIndex(index: ProductIndex, sources: ProductCatalogSources): string[] {
  const problems: string[] = [];
  if (index.version !== sources.version) {
    problems.push(`商品语料版本不匹配：索引 ${index.version}，当前 ${sources.version}`);
  }
  const current = buildProductIndex(sources);
  if (current.fingerprint !== index.fingerprint) {
    problems.push(`商品语料指纹不匹配：索引 ${index.fingerprint}，当前 ${current.fingerprint}`);
  }
  return problems;
}

export type ProductResolution =
  | { status: 'resolved'; productId: string; model: string }
  | { status: 'ambiguous'; candidates: string[]; reason: 'series' | 'multiple' | 'alias' }
  | { status: 'unresolved' };

/** 规范化只用于身份匹配：去空白、统一大小写，不改变原文用于出处的字段。 */
function normalizeModel(text: string): string {
  return text.replace(/\s+/gu, '').toLocaleLowerCase();
}

interface AliasHit {
  owners: readonly string[];
  start: number;
  end: number;
}

/**
 * 按完整型号边界匹配，长型号优先：`L1 Pro` 命中时不再把 `L1` 当独立命中。
 * 独占别名命中优先于共享别名；只有命中共享别名时才把它归属的全部商品列为候选。
 * 只做身份匹配，不推断订单里买了哪款，也不给自由文本任何业务写权限。
 */
export function resolveProductModel(question: string, index: ProductIndex): ProductResolution {
  if (index.problems.length > 0) {
    return { status: 'unresolved' };
  }
  const text = normalizeModel(question);
  // 建索引与查询共用归一化；长别名先匹配，保证 L1 Pro 不被截断为 L1。
  const entries = [...index.aliasOwners.entries()]
    .filter(([key]) => key.length > 0)
    .sort((a, b) => b[0].length - a[0].length);

  const hits: AliasHit[] = [];
  for (const [key, owners] of entries) {
    let from = 0;
    while (from <= text.length - key.length) {
      const at = text.indexOf(key, from);
      if (at < 0) break;
      const end = at + key.length;
      // 长命中覆盖的区间不再重复计短型号，避免 L1 Pro 同时命中 L1。
      if (!hits.some((hit) => hit.start <= at && hit.end >= end)) {
        hits.push({ owners, start: at, end });
      }
      from = at + key.length;
    }
  }

  const modelOf = (productId: string): string =>
    index.products.find((product) => product.productId === productId)?.model ?? productId;

  // 独占型号/别名命中优先：只按这些命中判定 resolved 或 ambiguous multiple。
  const unique = new Map<string, string>();
  for (const hit of hits) {
    if (hit.owners.length === 1) {
      const productId = hit.owners[0]!;
      unique.set(productId, modelOf(productId));
    }
  }
  if (unique.size === 1) {
    const [productId, model] = [...unique.entries()][0]!;
    return { status: 'resolved', productId, model };
  }
  if (unique.size > 1) {
    return { status: 'ambiguous', candidates: [...unique.values()], reason: 'multiple' };
  }

  // 没有独占命中，才看共享别名：把全部归属作为候选，请顾客补充具体型号。
  const shared = new Map<string, string>();
  for (const hit of hits) {
    if (hit.owners.length > 1) {
      for (const productId of hit.owners) {
        shared.set(productId, modelOf(productId));
      }
    }
  }
  if (shared.size === 1) {
    const [productId, model] = [...shared.entries()][0]!;
    return { status: 'resolved', productId, model };
  }
  if (shared.size > 1) {
    return { status: 'ambiguous', candidates: [...shared.values()], reason: 'alias' };
  }

  // 没有明确型号时，只有唯一系列名可给出候选；跨系列不混用。
  const seriesMatches = index.products.filter(
    (product) => product.series && text.includes(normalizeModel(product.series))
  );
  if (seriesMatches.length > 0) {
    const candidates = [...new Set(seriesMatches.map((product) => product.model))];
    return candidates.length === 1
      ? { status: 'resolved', productId: seriesMatches[0]!.productId, model: candidates[0]! }
      : { status: 'ambiguous', candidates, reason: 'series' };
  }
  return { status: 'unresolved' };
}

const DEFAULT_CONTENT_ROOT = resolve(process.cwd(), 'content/products');

/** 读取仓库 `content/products/` 下的目录 JSON 与各型号 Markdown。 */
export function loadProductSources(root: string = DEFAULT_CONTENT_ROOT): ProductCatalogSources {
  const catalog = JSON.parse(readFileSync(resolve(root, 'catalog.json'), 'utf8')) as {
    version: string;
    products: ProductCatalogEntry[];
  };
  const documents = catalog.products.map((product) => ({
    path: product.path,
    content: readFileSync(resolve(root, product.path), 'utf8')
  }));
  return { version: catalog.version, products: catalog.products, documents };
}

/** 从仓库资料加载索引；一致性检查留给调用方（构建期或启动期）。 */
export function loadProductIndex(root?: string): ProductIndex {
  return buildProductIndex(loadProductSources(root));
}
