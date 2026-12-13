/**
 * 公开演示的合成商品资料入口。
 *
 * 目录与正文维护在仓库 `content/products/`，由 `./build.js` 校验并生成索引。
 * 商品索引与政策索引相互独立：新资料不重建政策语料，也不改变政策缓存键。
 */
import { loadProductIndex, type ProductIndex } from './build.js';

let cached: ProductIndex | undefined;

/**
 * 当前商品资料索引，首次使用时才读取。
 *
 * 刻意不在模块加载时读取：资料缺失或目录损坏只让商品问答显示「资料暂不可用」，
 * 不会阻断应用启动，也不影响政策、查单与办理等既有路径。
 */
export function productIndex(): ProductIndex {
  cached ??= loadProductIndex();
  return cached;
}
