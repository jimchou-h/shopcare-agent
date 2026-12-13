import { describe, expect, it } from 'vitest';
import {
  buildProductIndex,
  loadProductIndex,
  resolveProductModel,
  verifyProductIndex,
  type ProductCatalogSources
} from '../src/server/products/build';

const L1_DOC = `# L1 蓝牙耳机

## 规格
- 型号：L1
- 佩戴方式：入耳式
- 续航：单次 6 小时，含充电盒 24 小时

## 原装配件
L1 原装配件包括：充电盒 1 个、USB-C 充电线 1 根、硅胶耳塞 3 副（S/M/L）、说明书 1 份。
`;

const L1_PRO_DOC = `# L1 Pro 蓝牙耳机

## 规格
- 型号：L1 Pro
- 佩戴方式：入耳式
- 续航：单次 8 小时，含充电盒 32 小时
- 降噪：主动降噪

## 原装配件
L1 Pro 原装配件包括：充电盒 1 个、磁吸充电线 1 根、记忆海绵耳塞 3 副、便携收纳袋 1 个。
`;

function sources(overrides: Partial<ProductCatalogSources> = {}): ProductCatalogSources {
  return {
    version: '2026-12-13.1',
    products: [
      { productId: 'l1', model: 'L1', aliases: ['L1 蓝牙耳机'], series: 'L 系列', path: 'l1.md' },
      { productId: 'l1-pro', model: 'L1 Pro', aliases: ['L1 Pro 蓝牙耳机'], series: 'L 系列', path: 'l1-pro.md' }
    ],
    documents: [
      { path: 'l1.md', content: L1_DOC },
      { path: 'l1-pro.md', content: L1_PRO_DOC }
    ],
    ...overrides
  };
}

describe('商品资料索引构建', () => {
  it('同款规格与配件切成不同片段，完整配件清单可从同一片段回读', () => {
    const index = buildProductIndex(sources());
    expect(index.problems).toEqual([]);
    const l1 = index.sections.filter((section) => section.productId === 'l1');
    expect(l1.map((section) => section.sectionId)).toEqual(['spec', 'accessories']);
    const accessory = l1.find((section) => section.sectionId === 'accessories');
    expect(accessory?.excerpt).toContain('USB-C 充电线 1 根');
    expect(accessory?.excerpt).toContain('硅胶耳塞 3 副');
    expect(accessory?.excerpt).toContain('说明书 1 份');
    expect(accessory?.id).toBe('product:l1:accessories');
    expect(accessory?.version).toBe('2026-12-13.1');
    expect(accessory?.path).toBe('l1.md');
  });

  it('两个近似型号的片段各自归属正确且不互串', () => {
    const index = buildProductIndex(sources());
    const l1Accessory = index.sections.find((section) => section.id === 'product:l1:accessories');
    const proAccessory = index.sections.find((section) => section.id === 'product:l1-pro:accessories');
    expect(l1Accessory?.excerpt).toContain('硅胶耳塞');
    expect(l1Accessory?.excerpt).not.toContain('记忆海绵');
    expect(proAccessory?.excerpt).toContain('记忆海绵耳塞');
    expect(proAccessory?.excerpt).not.toContain('USB-C');
  });

  it('同一输入两次构建得到稳定 ID、出处位置和指纹', () => {
    const first = buildProductIndex(sources());
    const second = buildProductIndex(sources());
    expect(first.fingerprint).toBe(second.fingerprint);
    expect(first.fingerprint).toMatch(/^[a-f0-9]{16}$/);
    expect(first.sections.map((section) => section.id)).toEqual(
      second.sections.map((section) => section.id)
    );
    expect(first.sections.map((section) => [section.path, section.lineStart, section.lineEnd])).toEqual(
      second.sections.map((section) => [section.path, section.lineStart, section.lineEnd])
    );
  });

  it('重复 ID、断链或版本失配时报告问题，验证拒绝旧版本', () => {
    const duplicate = buildProductIndex(
      sources({
        products: [
          { productId: 'l1', model: 'L1', aliases: [], path: 'l1.md' },
          { productId: 'l1', model: 'L1 另', aliases: [], path: 'l1-pro.md' }
        ]
      })
    );
    expect(duplicate.problems.some((problem) => problem.includes('重复'))).toBe(true);

    const broken = buildProductIndex(
      sources({
        products: [{ productId: 'l1', model: 'L1', aliases: [], path: 'missing.md' }]
      })
    );
    expect(broken.problems.some((problem) => problem.includes('断链'))).toBe(true);

    const index = buildProductIndex(sources());
    expect(verifyProductIndex(index, sources())).toEqual([]);
    expect(
      verifyProductIndex(index, sources({ version: '2026-12-14.1' })).some((problem) => problem.includes('版本'))
    ).toBe(true);
    expect(
      verifyProductIndex(index, sources({ documents: [{ path: 'l1.md', content: L1_DOC + '\n- 新配件。\n' }] })).some(
        (problem) => problem.includes('指纹')
      )
    ).toBe(true);
  });
});

describe('型号识别', () => {
  it('明确型号解析到唯一商品，L1 Pro 不被截断为 L1', () => {
    const index = buildProductIndex(sources());
    expect(resolveProductModel('L1 的原装配件有哪些？', index)).toMatchObject({
      status: 'resolved',
      productId: 'l1'
    });
    expect(resolveProductModel('L1 Pro 的原装配件有哪些？', index)).toMatchObject({
      status: 'resolved',
      productId: 'l1-pro'
    });
  });

  it('系列名、多个型号或未知型号分别给出候选或不识别', () => {
    const index = buildProductIndex(sources());
    const series = resolveProductModel('L 系列耳机原装有什么', index);
    expect(series.status).toBe('ambiguous');
    if (series.status === 'ambiguous') {
      expect(series.candidates).toContain('L1 Pro');
    }
    const multi = resolveProductModel('L1 和 L1 Pro 配件一样吗', index);
    expect(multi.status).toBe('ambiguous');
    expect(resolveProductModel('X900 配件', index).status).toBe('unresolved');
  });
});

describe('仓库商品语料', () => {
  it('三款合成商品均可加载且无构建问题', () => {
    const index = loadProductIndex();
    expect(index.problems).toEqual([]);
    expect(index.products).toHaveLength(3);
    for (const model of ['轻量通勤双肩包', 'L1', 'L1 Pro']) {
      expect(index.products.some((product) => product.model === model)).toBe(true);
    }
    expect(index.sections.some((section) => section.sectionId === 'accessories')).toBe(true);
  });
});
