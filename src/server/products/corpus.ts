/**
 * 公开演示的合成商品资料入口。
 *
 * 目录与正文维护在仓库 `content/products/`，由 `./build.js` 校验并生成索引。
 * 商品索引与政策索引相互独立：新资料不重建政策语料，也不改变政策缓存键。
 */
import { loadProductIndex, type ProductIndex } from './build.js';

/** 进程级单例：资料随版本提升而更新，索引构建问题由问答用例按需报告。 */
export const PRODUCT_INDEX: ProductIndex = loadProductIndex();

/** 当前商品资料版本，出处据此核对依据。 */
export const PRODUCT_CATALOG_VERSION = PRODUCT_INDEX.version;
