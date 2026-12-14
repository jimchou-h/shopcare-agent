/**
 * 公开演示的版本化商品目录入口。
 *
 * 目录由 `content/products/` 的三份 CSV 批量导入为 SQLite 文件，运行时只读查询。
 * 商品目录与政策索引相互独立：新资料不重建政策语料，也不改变政策缓存键。
 */
import { openProductCatalog, type ProductCatalog } from './catalog.js';

let cached: ProductCatalog | undefined;

/**
 * 当前商品目录，首次商品请求时才打开。
 *
 * 刻意不在模块加载时读取：目录缺失或损坏只让商品问答显示「资料暂不可用」，
 * 不会阻断应用启动，也不影响政策、查单与办理等既有路径。
 */
export function productCatalog(): ProductCatalog {
  cached ??= openProductCatalog();
  return cached;
}
