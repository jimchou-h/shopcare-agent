/**
 * 从 `content/products/` 的三份 CSV 生成版本化 SQLite 商品目录。
 *
 * 用法：pnpm build:products（也可直接 node scripts/build-products.ts）
 * 输出：content/products/product-catalog.db（可随交付重建，指纹由批次内容决定）
 *
 * 这里先注册 tsx 的 ESM 解析钩子再动态载入服务端模块，
 * 让同一脚本既能被 tsx 执行，也能被 Node 直接执行。
 */
import { register } from 'tsx/esm/api';
import { resolve } from 'node:path';

register();

const { importProductCatalog, readCatalogBatch } = await import(
  '../src/server/products/catalog-import.ts'
);

const root = resolve(process.cwd(), 'content/products');
const databasePath = resolve(root, 'product-catalog.db');
const input = readCatalogBatch(root);
const result = importProductCatalog({ root, databasePath, input });

if (!result.ok) {
  console.error(`商品目录导入失败（${result.problems.length} 项）：`);
  for (const problem of result.problems) console.error(`- ${problem}`);
  process.exit(1);
}

console.log(`商品目录版本：${result.version}`);
console.log(`内容指纹：${result.fingerprint}`);
console.log(
  `行数：商品 ${result.counts?.products ?? 0} / 规格 ${result.counts?.specs ?? 0} / 配件 ${
    result.counts?.accessories ?? 0
  }`
);
console.log(`数据库：${result.databasePath}`);
