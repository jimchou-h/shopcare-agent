import { copyFileSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/server/app';
import {
  importProductCatalog,
  parseCsv,
  readCatalogBatch
} from '../src/server/products/catalog-import';
import {
  openProductCatalog,
  resolveProductModel,
  type ProductCatalog
} from '../src/server/products/catalog';
import {
  catalogFingerprint,
  compareCatalogText,
  normalizeCatalogKey
} from '../src/server/products/catalog-format';
import { resolveProductTarget } from '../src/server/products/target';
import type { ChatResponse } from '../src/shared/chat';
import {
  missingCatalog,
  readCatalogBytes,
  tamperCatalog,
  tempCatalog,
  tempDir,
  writeCatalogBatch,
  type CatalogFixture
} from './helpers/product-catalog';

const HEADERS = { host: 'eval.shopcare.test', origin: 'http://eval.shopcare.test' };

function l1Fixture(version = '2026-12-14.1'): CatalogFixture {
  return {
    version,
    products: [
      { skuId: 'l1', name: 'L1 蓝牙耳机', model: 'L1', category: '耳机', series: 'L 系列', aliases: ['L1 蓝牙耳机'] }
    ],
    specs: [
      { skuId: 'l1', key: 'model', label: '型号', value: 'L1', order: 1 },
      { skuId: 'l1', key: 'battery-life', label: '单次续航', value: '6', unit: '小时', order: 2 }
    ],
    accessories: [
      { skuId: 'l1', key: 'charging-case', name: '充电盒', quantity: 1, unit: '个', order: 1 }
    ]
  };
}

async function ask(app: Awaited<ReturnType<typeof buildApp>>, question: string): Promise<ChatResponse> {
  const response = await app.inject({ method: 'POST', url: '/api/chat', headers: HEADERS, payload: { question } });
  expect(response.statusCode).toBe(200);
  return response.json<ChatResponse>();
}

function productApp(catalog: ProductCatalog) {
  return buildApp({
    config: {
      chatMode: 'deepseek',
      deepseekApiKey: 'sk-server-test',
      policyAnswerChain: 'simplified',
      retrievalStrategy: 'rrf-rerank'
    },
    handoffClassifier: { classify: vi.fn(async () => 'product_qa' as const) },
    productCatalog: catalog
  });
}

describe('迁移对账：真实 CSV 批次生成 SQLite 目录', () => {
  it('仓库目录无问题，三款 SKU 的型号、别名与系列与迁移前一致', () => {
    const catalog = openProductCatalog();
    try {
      expect(catalog.problems).toEqual([]);
      expect(catalog.version).toBe('2026-12-15.1');
      expect(catalog.fingerprint).toMatch(/^[a-f0-9]{16}$/u);
      expect(catalog.products.map((product) => product.skuId).sort()).toEqual([
        'commuter-backpack',
        'l1',
        'l1-pro'
      ]);

      expect(catalog.product('l1')).toMatchObject({
        skuId: 'l1',
        name: 'L1 蓝牙耳机',
        model: 'L1',
        category: '耳机',
        series: 'L 系列',
        // 家族与变体来自 products.csv 的成对两列，展示仍用原文。
        familyId: 'l1',
        variant: '标准版'
      });
      expect(catalog.product('l1')?.aliases).toContain('L1 蓝牙耳机');
      expect(catalog.product('l1-pro')).toMatchObject({
        model: 'L1 Pro',
        series: 'L 系列',
        familyId: 'l1',
        variant: 'Pro'
      });
      expect(catalog.product('l1-pro')?.aliases).toContain('L1 Pro 蓝牙耳机');
      expect(catalog.product('commuter-backpack')).toMatchObject({
        model: '轻量通勤双肩包',
        category: '包袋'
      });
      expect(catalog.product('commuter-backpack')?.aliases).toEqual(['通勤双肩包', '双肩包']);
      expect(catalog.product('commuter-backpack')?.series).toBeUndefined();
      // 背包两列留空：不推断家族，也不留半个空串。
      expect(catalog.product('commuter-backpack')?.familyId).toBeUndefined();
      expect(catalog.product('commuter-backpack')?.variant).toBeUndefined();
      expect(catalog.product('l1')?.brand).toBeUndefined();
    } finally {
      catalog.close();
    }
  });

  it('按 SKU 对账全部规格值与单位', () => {
    const catalog = openProductCatalog();
    try {
      const l1 = catalog.specs('l1');
      expect(l1.map((spec) => [spec.label, spec.value, spec.unit])).toEqual([
        ['型号', 'L1', undefined],
        ['类型', '入耳式蓝牙耳机', undefined],
        ['单次续航', '6', '小时'],
        ['充电盒总续航', '24', '小时'],
        ['连接', '蓝牙 5.3', undefined]
      ]);
      expect(l1.every((spec, index) => spec.order === index + 1)).toBe(true);

      const pro = catalog.specs('l1-pro');
      expect(pro.map((spec) => [spec.label, spec.value, spec.unit])).toEqual([
        ['型号', 'L1 Pro', undefined],
        ['类型', '入耳式蓝牙耳机', undefined],
        ['单次续航', '8', '小时'],
        ['充电盒总续航', '32', '小时'],
        ['连接', '蓝牙 5.4', undefined],
        ['降噪', '主动降噪', undefined]
      ]);

      const backpack = catalog.specs('commuter-backpack');
      expect(backpack.map((spec) => [spec.label, spec.value, spec.unit])).toEqual([
        ['型号', '轻量通勤双肩包', undefined],
        ['容量', '18', '升'],
        ['面料', '防泼水尼龙', undefined],
        ['适用场景', '日常通勤与短途出行', undefined]
      ]);
      expect(catalog.specs('no-such-sku')).toEqual([]);
    } finally {
      catalog.close();
    }
  });

  it('按 SKU 对账配件名、数量、单位与细节', () => {
    const catalog = openProductCatalog();
    try {
      expect(
        catalog.accessories('l1').map((item) => [item.name, item.quantity, item.unit, item.details])
      ).toEqual([
        ['充电盒', 1, '个', undefined],
        ['USB-C 充电线', 1, '根', undefined],
        ['硅胶耳塞', 3, '副', 'S/M/L'],
        ['说明书', 1, '份', undefined]
      ]);
      expect(
        catalog.accessories('l1-pro').map((item) => [item.name, item.quantity, item.unit])
      ).toEqual([
        ['充电盒', 1, '个'],
        ['磁吸充电线', 1, '根'],
        ['记忆海绵耳塞', 3, '副'],
        ['便携收纳袋', 1, '个'],
        ['说明书', 1, '份']
      ]);
      expect(
        catalog.accessories('commuter-backpack').map((item) => [item.name, item.quantity, item.unit])
      ).toEqual([
        ['肩带', 2, '根'],
        ['防雨罩', 1, '个'],
        ['吊牌', 1, '个']
      ]);
    } finally {
      catalog.close();
    }
  });

  it('章节 ID、CSV 来源路径、记录键与摘录稳定', () => {
    const catalog = openProductCatalog();
    try {
      const l1 = catalog.sections('l1');
      expect(l1.map((section) => section.id)).toEqual([
        'product:l1:spec',
        'product:l1:accessories'
      ]);
      expect(l1.map((section) => section.sectionId)).toEqual(['spec', 'accessories']);
      expect(l1.map((section) => section.path)).toEqual([
        'product_specs.csv',
        'product_accessories.csv'
      ]);
      expect(l1[0]?.version).toBe('2026-12-15.1');
      expect(l1[0]?.excerpt).toContain('单次续航：6 小时');
      expect(l1[0]?.recordKeys).toEqual([
        'model',
        'type',
        'battery-life',
        'case-battery-life',
        'connectivity'
      ]);
      expect(l1[1]?.excerpt).toBe(
        '原装配件：充电盒 1 个、USB-C 充电线 1 根、硅胶耳塞 3 副（S/M/L）、说明书 1 份。'
      );
      expect(l1[1]?.recordKeys).toEqual([
        'charging-case',
        'usb-c-cable',
        'silicone-ear-tips',
        'manual'
      ]);
      expect(catalog.sections('no-such-sku')).toEqual([]);
    } finally {
      catalog.close();
    }
  });
});

describe('同批次重跑可复现', () => {
  it('相同输入两次导入指纹相同、记录相同，重建库后查询一致', () => {
    const first = tempCatalog(l1Fixture());
    try {
      const secondPath = join(first.dir, 'rebuild.db');
      const again = importProductCatalog({ root: first.dir, databasePath: secondPath });
      expect(again.ok).toBe(true);
      expect(again.fingerprint).toBe(first.fingerprint);
      const rebuilt = openProductCatalog(secondPath);
      try {
        expect(rebuilt.version).toBe(first.version);
        expect(rebuilt.fingerprint).toBe(first.fingerprint);
        expect(rebuilt.products).toEqual(first.catalog.products);
        expect(rebuilt.specs('l1')).toEqual(first.catalog.specs('l1'));
        expect(rebuilt.accessories('l1')).toEqual(first.catalog.accessories('l1'));
        expect(rebuilt.sections('l1')).toEqual(first.catalog.sections('l1'));
      } finally {
        rebuilt.close();
      }

      // 同版本同内容重复导入是幂等成功，不改写已发布文件。
      const repeat = importProductCatalog({ root: first.dir, databasePath: first.dbPath });
      expect(repeat.ok).toBe(true);
      expect(repeat.fingerprint).toBe(first.fingerprint);
      expect(repeat.databasePath).toBe(first.dbPath);
    } finally {
      first.cleanup();
    }
  });
});

describe('失败批次不破坏已发布目录', () => {
  it('重复 SKU、孤儿规格、非法数量、同版改内容均拒绝，旧库保持可查询', () => {
    const old = tempCatalog(l1Fixture());
    try {
      const before = old.fingerprint;
      const failures: Array<[string, CatalogFixture]> = [
        [
          '重复 SKU',
          {
            ...l1Fixture(),
            products: [
              ...l1Fixture().products,
              { skuId: 'l1', name: '重复', model: 'L1 另', category: '耳机' }
            ]
          }
        ],
        [
          '孤儿规格',
          { ...l1Fixture(), specs: [{ skuId: 'ghost', key: 'model', label: '型号', value: 'X' }] }
        ],
        [
          '非法数量',
          {
            ...l1Fixture(),
            accessories: [{ skuId: 'l1', key: 'case', name: '充电盒', quantity: 0, unit: '个' }]
          }
        ],
        [
          '同版改内容',
          {
            ...l1Fixture(),
            specs: [{ skuId: 'l1', key: 'model', label: '型号', value: 'L1 改', order: 1 }]
          }
        ]
      ];

      for (const [label, fixture] of failures) {
        writeCatalogBatch(old.dir, fixture);
        const result = importProductCatalog({ root: old.dir, databasePath: old.dbPath });
        expect(result.ok, label).toBe(false);
        expect(result.problems.length, label).toBeGreaterThan(0);
        expect(result.problems.join(''), label).toMatch(/[\u4e00-\u9fa5]/u);

        expect(old.catalog.problems).toEqual([]);
        expect(old.catalog.fingerprint).toBe(before);
        expect(old.catalog.specs('l1').find((spec) => spec.key === 'battery-life')?.value).toBe('6');
        expect(old.catalog.product('l1')?.model).toBe('L1');
      }
    } finally {
      old.cleanup();
    }
  });

  it('修正后的下一版本可发布并读到新值', () => {
    const old = tempCatalog(l1Fixture());
    try {
      old.catalog.close();
      writeCatalogBatch(old.dir, {
        ...l1Fixture('2026-12-15.1'),
        specs: [
          { skuId: 'l1', key: 'model', label: '型号', value: 'L1', order: 1 },
          { skuId: 'l1', key: 'battery-life', label: '单次续航', value: '7', unit: '小时', order: 2 }
        ]
      });
      const result = importProductCatalog({ root: old.dir, databasePath: old.dbPath });
      expect(result.ok).toBe(true);
      expect(result.version).toBe('2026-12-15.1');
      expect(result.fingerprint).not.toBe(old.fingerprint);

      const next = openProductCatalog(old.dbPath);
      try {
        expect(next.version).toBe('2026-12-15.1');
        expect(next.specs('l1').find((spec) => spec.key === 'battery-life')).toMatchObject({
          value: '7',
          unit: '小时'
        });
        expect(next.sections('l1')[0]?.excerpt).toContain('单次续航：7 小时');
      } finally {
        next.close();
      }
    } finally {
      rmSync(old.dir, { recursive: true, force: true });
    }
  });

  it('表头缺列或版本为空整批拒绝', () => {
    const dir = tempDir();
    try {
      writeCatalogBatch(dir, l1Fixture());
      writeFileSync(join(dir, 'products.csv'), 'sku_id,name,model\nl1,L1,L1\n', 'utf8');
      const missing = importProductCatalog({ root: dir, databasePath: join(dir, 'x.db') });
      expect(missing.ok).toBe(false);
      expect(missing.problems.join('')).toContain('表头');

      writeCatalogBatch(dir, { ...l1Fixture(), version: ' ' });
      const blank = importProductCatalog({ root: dir, databasePath: join(dir, 'y.db') });
      expect(blank.ok).toBe(false);
      expect(blank.problems.join('')).toMatch(/version|版本/u);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('归一化重复与畸形输入', () => {
  it('指纹排序与归一化不依赖平台 ICU，中文别名顺序不改变指纹', () => {
    // localeCompare 在 Windows 与 Linux 对中文别名的顺序不同；码元比较必须稳定。
    expect(['L1 蓝牙耳机', 'L1 Pro 蓝牙耳机'].sort(compareCatalogText)).toEqual([
      'L1 Pro 蓝牙耳机',
      'L1 蓝牙耳机'
    ]);
    expect(normalizeCatalogKey('  L1  Pro ')).toBe('l1pro');

    const fingerprint = (aliases: readonly string[]): string =>
      catalogFingerprint({
        version: '2026-12-15.1',
        products: [
          { skuId: 'l1', name: 'L1', model: 'L1', category: '耳机', aliases }
        ],
        specs: [],
        accessories: []
      });
    expect(fingerprint(['通勤双肩包', '双肩包'])).toBe(fingerprint(['双肩包', '通勤双肩包']));
  });

  it('别名仅大小写或空白不同时合并，导入后运行期仍能打开且指纹一致', () => {
    const dir = tempDir();
    try {
      const fixture = l1Fixture('2026-12-15.1');
      writeCatalogBatch(dir, {
        ...fixture,
        products: [
          {
            ...fixture.products[0]!,
            aliases: ['L1 蓝牙耳机', 'l1 蓝牙耳机', 'L1蓝牙耳机']
          }
        ]
      });
      const result = importProductCatalog({ root: dir, databasePath: join(dir, 'alias.db') });
      expect(result.ok).toBe(true);

      const catalog = openProductCatalog(join(dir, 'alias.db'));
      try {
        // 根因回归：入库按归一化键合并别名，运行期重算指纹必须仍与发布指纹一致。
        expect(catalog.problems).toEqual([]);
        expect(catalog.version).toBe('2026-12-15.1');
        expect(catalog.fingerprint).toBe(result.fingerprint);
        expect(catalog.products[0]?.aliases).toEqual(['L1 蓝牙耳机']);
        expect(resolveProductModel('l1 的配件', catalog)).toMatchObject({
          status: 'resolved',
          productId: 'l1'
        });
      } finally {
        catalog.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('SKU 仅大小写或空白不同时按重复拒绝整批', () => {
    const dir = tempDir();
    try {
      const fixture = l1Fixture();
      writeCatalogBatch(dir, {
        ...fixture,
        products: [
          ...fixture.products,
          { skuId: 'L1', name: 'L1 另一条', model: 'L1 另一条', category: '耳机' }
        ]
      });
      const result = importProductCatalog({ root: dir, databasePath: join(dir, 'sku.db') });
      expect(result.ok).toBe(false);
      expect(result.problems.join('')).toMatch(/归一化|重复/u);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('引号闭合后出现非分隔字符时明确拒绝', () => {
    expect(() => parseCsv('a,b\n"x"y,z\n')).toThrow(/引号/u);
  });

  it('空批次不发布，避免把现有目录替换成空目录', () => {
    const dir = tempDir();
    try {
      writeCatalogBatch(dir, { version: '2026-12-15.1', products: [] });
      const result = importProductCatalog({ root: dir, databasePath: join(dir, 'empty.db') });
      expect(result.ok).toBe(false);
      expect(result.problems.join('')).toMatch(/至少|为空/u);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('CSV 边界', () => {
  it('BOM、CRLF、引号、字段内逗号、字段内换行与 "" 转义', () => {
    const text = '\uFEFFa,b,c\r\n1,"x,y","he said ""hi"""\r\n2,"line1\nline2",plain\r\n';
    expect(parseCsv(text)).toEqual([
      ['a', 'b', 'c'],
      ['1', 'x,y', 'he said "hi"'],
      ['2', 'line1\nline2', 'plain']
    ]);
    // 行尾空行忽略。
    expect(parseCsv('a,b\n1,2\n\n')).toEqual([
      ['a', 'b'],
      ['1', '2']
    ]);
  });

  it('带引号与内嵌逗号的字段可完整导入并按原值回读', () => {
    const dir = tempDir();
    try {
      writeCatalogBatch(dir, {
        version: '2026-12-14.9',
        products: [
          {
            skuId: 'l1',
            name: 'L1, 蓝牙耳机',
            model: 'L1',
            category: '耳机',
            aliases: ['通勤,耳机']
          }
        ],
        specs: [{ skuId: 'l1', key: 'desc', label: '描述', value: '两行\n说明', order: 1 }]
      });
      const result = importProductCatalog({ root: dir, databasePath: join(dir, 'q.db') });
      expect(result.ok).toBe(true);
      const catalog = openProductCatalog(join(dir, 'q.db'));
      try {
        expect(catalog.product('l1')).toMatchObject({ name: 'L1, 蓝牙耳机' });
        expect(catalog.product('l1')?.aliases).toEqual(['通勤,耳机']);
        expect(catalog.specs('l1')[0]?.value).toBe('两行\n说明');
      } finally {
        catalog.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('readCatalogBatch 从目录读出批次版本与三份 CSV', () => {
    const dir = tempDir();
    try {
      writeCatalogBatch(dir, l1Fixture('2026-12-14.3'));
      const input = readCatalogBatch(dir);
      expect(input.version).toBe('2026-12-14.3');
      expect(input.productsCsv).toContain('sku_id,name,model,category,brand,series,aliases');
      expect(input.specsCsv).toContain('battery-life');
      expect(input.accessoriesCsv).toContain('charging-case');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('1000 SKU 批量导入与按 SKU 查询', () => {
  it('整批导入成功，按 SKU 查询正确且耗时有上界', () => {
    const products = Array.from({ length: 1000 }, (_, index) => ({
      skuId: `sku-${String(index).padStart(4, '0')}`,
      name: `合成商品 ${index}`,
      model: `M${index}`,
      category: '测试',
      aliases: [`别名${index}`]
    }));
    const specs = products.map((product, index) => ({
      skuId: product.skuId,
      key: 'capacity',
      label: '容量',
      value: String(index + 1),
      unit: '升'
    }));
    const accessories = products.map((product) => ({
      skuId: product.skuId,
      key: 'cover',
      name: '防雨罩',
      quantity: 1,
      unit: '个'
    }));
    const dir = tempDir('product-1000-');
    try {
      writeCatalogBatch(dir, { version: '2026-12-14.5', products, specs, accessories });
      const started = performance.now();
      const result = importProductCatalog({ root: dir, databasePath: join(dir, 'bulk.db') });
      const importMs = performance.now() - started;
      expect(result.ok).toBe(true);
      expect(result.counts).toEqual({ products: 1000, specs: 1000, accessories: 1000 });
      expect(importMs).toBeLessThan(10_000);

      const catalog = openProductCatalog(join(dir, 'bulk.db'));
      try {
        expect(catalog.products).toHaveLength(1000);
        const queryStarted = performance.now();
        expect(catalog.product('sku-0500')?.model).toBe('M500');
        expect(catalog.specs('sku-0500')[0]).toMatchObject({ value: '501', unit: '升' });
        expect(catalog.accessories('sku-0999')[0]).toMatchObject({ name: '防雨罩', quantity: 1 });
        expect(catalog.sections('sku-0500')).toHaveLength(2);
        expect(performance.now() - queryStarted).toBeLessThan(50);
      } finally {
        catalog.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('运行期目录不可读不抛异常', () => {
  it('缺失、截断、版本或指纹失配都返回 problems 与空商品', () => {
    const missing = missingCatalog();
    try {
      expect(missing.catalog.problems.length).toBeGreaterThan(0);
      expect(missing.catalog.products).toEqual([]);
      expect(missing.catalog.sections('l1')).toEqual([]);
      expect(missing.catalog.specs('l1')).toEqual([]);
    } finally {
      missing.cleanup();
    }

    const temp = tempCatalog(l1Fixture());
    const copyDir = tempDir('product-corrupt-');
    try {
      const truncatedPath = join(copyDir, 'truncated.db');
      writeFileSync(truncatedPath, readCatalogBytes(temp.dbPath).subarray(0, 120));
      const truncated = openProductCatalog(truncatedPath);
      expect(truncated.problems.length).toBeGreaterThan(0);
      expect(truncated.products).toEqual([]);
      truncated.close();

      const tamperedPath = join(copyDir, 'tampered.db');
      copyFileSync(temp.dbPath, tamperedPath);
      tamperCatalog(tamperedPath, ["UPDATE meta SET value = '2020-01-01' WHERE key = 'version'"]);
      const tampered = openProductCatalog(tamperedPath);
      expect(tampered.problems.join('')).toMatch(/版本|指纹|不一致/u);
      expect(tampered.products).toEqual([]);
      tampered.close();

      const fingerprintPath = join(copyDir, 'fingerprint.db');
      copyFileSync(temp.dbPath, fingerprintPath);
      tamperCatalog(fingerprintPath, ["UPDATE meta SET value = '0000000000000000' WHERE key = 'fingerprint'"]);
      const fingerprint = openProductCatalog(fingerprintPath);
      expect(fingerprint.problems.join('')).toMatch(/指纹|不一致/u);
      fingerprint.close();

      const brokenSchemaPath = join(copyDir, 'noschema.db');
      tamperCatalog(brokenSchemaPath, ['CREATE TABLE other(x)']);
      const brokenSchema = openProductCatalog(brokenSchemaPath);
      expect(brokenSchema.problems.length).toBeGreaterThan(0);
      brokenSchema.close();
    } finally {
      temp.cleanup();
      rmSync(copyDir, { recursive: true, force: true });
    }
  });

  it('真实应用以不可读目录启动：商品问答提示暂不可用，政策问答仍 answered', async () => {
    const broken = missingCatalog();
    const product = productApp(broken.catalog);
    const policy = buildApp();
    try {
      const productBody = await ask(product, 'L1 的原装配件有哪些？');
      expect(productBody.status).toBe('insufficient_evidence');
      if (productBody.status !== 'insufficient_evidence') return;
      expect(productBody.message).toMatch(/资料暂不可用/u);

      const policyBody = await ask(policy, '签收后几天内可以退货？');
      expect(policyBody.status).toBe('answered');
      if (policyBody.status !== 'answered') return;
      expect(policyBody.source.id).toMatch(/^faq-/u);
    } finally {
      await product.close();
      await policy.close();
      broken.cleanup();
    }
  });
});

describe('型号解析', () => {
  it('完整边界、系列与多型号：L10 / L1 Pro Max 不串，L1 Pro 不截断', () => {
    const temp = tempCatalog({
      products: [
        { skuId: 'l1', name: 'L1', model: 'L1', category: '耳机', series: 'L 系列' },
        { skuId: 'l1-pro', name: 'L1 Pro', model: 'L1 Pro', category: '耳机', series: 'L 系列' },
        {
          skuId: 'backpack',
          name: '轻量通勤双肩包',
          model: '轻量通勤双肩包',
          category: '包袋',
          aliases: ['通勤双肩包']
        }
      ]
    });
    try {
      const { catalog } = temp;
      expect(resolveProductModel('L1 的原装配件有哪些？', catalog)).toMatchObject({
        status: 'resolved',
        productId: 'l1'
      });
      expect(resolveProductModel('L1 Pro 的原装配件有哪些？', catalog)).toMatchObject({
        status: 'resolved',
        productId: 'l1-pro'
      });
      expect(resolveProductModel('通勤双肩包的原装配件', catalog)).toMatchObject({
        status: 'resolved',
        productId: 'backpack'
      });
      expect(resolveProductModel('L10 的原装配件有哪些？', catalog).status).toBe('unresolved');
      expect(resolveProductModel('L1 Pro Max 的原装配件有哪些？', catalog).status).toBe('unresolved');
      const series = resolveProductModel('L 系列耳机原装有什么', catalog);
      expect(series.status).toBe('ambiguous');
      if (series.status === 'ambiguous') {
        expect(series.reason).toBe('series');
        expect(series.candidates).toEqual(['L1', 'L1 Pro']);
      }
      const multi = resolveProductModel('L1 和 L1 Pro 配件一样吗', catalog);
      expect(multi.status).toBe('ambiguous');
      if (multi.status === 'ambiguous') expect(multi.reason).toBe('multiple');
    } finally {
      temp.cleanup();
    }
  });

  it('共享别名保留全部归属，独占命中优先', () => {
    const temp = tempCatalog({
      products: [
        { skuId: 'l1', name: 'L1', model: 'L1', category: '耳机', series: 'L 系列', aliases: ['通勤耳机'] },
        { skuId: 'l1-pro', name: 'L1 Pro', model: 'L1 Pro', category: '耳机', series: 'L 系列', aliases: ['通勤耳机'] }
      ]
    });
    try {
      expect(temp.catalog.aliasOwners.get('通勤耳机')).toEqual(['l1', 'l1-pro']);
      const shared = resolveProductModel('通勤耳机的原装配件有哪些？', temp.catalog);
      expect(shared.status).toBe('ambiguous');
      if (shared.status === 'ambiguous') {
        expect(shared.reason).toBe('alias');
        expect(shared.candidates).toEqual(['L1', 'L1 Pro']);
      }
      // 共享别名还有未被独占命中覆盖的归属时，仍列出全部涉及型号，不擅自收窄。
      const mixed = resolveProductModel('L1 和通勤耳机配件', temp.catalog);
      expect(mixed.status).toBe('ambiguous');
      if (mixed.status === 'ambiguous') {
        expect(mixed.reason).toBe('alias');
        expect(mixed.candidates).toEqual(['L1', 'L1 Pro']);
      }
    } finally {
      temp.cleanup();
    }
  });

  it('不可用目录一律 unresolved', () => {
    const missing = missingCatalog();
    try {
      expect(resolveProductModel('L1 的原装配件有哪些？', missing.catalog).status).toBe('unresolved');
    } finally {
      missing.cleanup();
    }
  });
});

function catalogVersionRows(dbPath: string): Array<{ version: string; fingerprint: string }> {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db
      .prepare('SELECT version, fingerprint FROM catalog_versions ORDER BY version')
      .all() as unknown as Array<{ version: string; fingerprint: string }>;
  } finally {
    db.close();
  }
}

function batteryFixture(version: string, hours: string): CatalogFixture {
  return {
    ...l1Fixture(version),
    specs: [
      { skuId: 'l1', key: 'model', label: '型号', value: 'L1', order: 1 },
      { skuId: 'l1', key: 'battery-life', label: '单次续航', value: hours, unit: '小时', order: 2 }
    ]
  };
}

describe('历史版本与列数约束', () => {
  it('历史版本号不可复用改写，当前版本保持不变', () => {
    const old = tempCatalog(l1Fixture('V1'));
    old.catalog.close();
    try {
      // V1（续航 6）→ V2（续航 7）：版本正常推进。
      writeCatalogBatch(old.dir, batteryFixture('V2', '7'));
      const second = importProductCatalog({ root: old.dir, databasePath: old.dbPath });
      expect(second.ok).toBe(true);
      expect(second.version).toBe('V2');

      // 再用旧版本号 V1 发布不同内容：整批拒绝，历史里的 V1 不被改写。
      writeCatalogBatch(old.dir, batteryFixture('V1', '8'));
      const reused = importProductCatalog({ root: old.dir, databasePath: old.dbPath });
      expect(reused.ok).toBe(false);
      const problems = reused.problems.join('');
      expect(problems).toMatch(/历史|已发布/u);
      expect(problems).toContain('V1');
      expect(problems).toContain(old.fingerprint);
      expect(problems).toContain(reused.fingerprint);

      const catalog = openProductCatalog(old.dbPath);
      try {
        expect(catalog.problems).toEqual([]);
        expect(catalog.version).toBe('V2');
        expect(catalog.fingerprint).toBe(second.fingerprint);
        expect(catalog.specs('l1').find((spec) => spec.key === 'battery-life')?.value).toBe('7');
      } finally {
        catalog.close();
      }

      const history = catalogVersionRows(old.dbPath);
      expect(history.map((row) => row.version)).toEqual(['V1', 'V2']);
      expect(history.find((row) => row.version === 'V1')?.fingerprint).toBe(old.fingerprint);
      expect(history.find((row) => row.version === 'V2')?.fingerprint).toBe(second.fingerprint);

      // 同版本同内容重跑仍是幂等成功，不改写已发布文件。
      writeCatalogBatch(old.dir, batteryFixture('V2', '7'));
      const repeat = importProductCatalog({ root: old.dir, databasePath: old.dbPath });
      expect(repeat.ok).toBe(true);
      expect(repeat.fingerprint).toBe(second.fingerprint);
      expect(catalogVersionRows(old.dbPath)).toEqual(history);
    } finally {
      old.cleanup();
    }
  });

  it('旧格式库（无历史表）同版同内容导入会重建为当前格式并保留历史', () => {
    const old = tempCatalog(l1Fixture('2026-12-14.7'));
    old.catalog.close();
    try {
      tamperCatalog(old.dbPath, [
        'DROP TABLE catalog_versions',
        "UPDATE meta SET value = '1' WHERE key = 'format_version'"
      ]);
      const legacy = openProductCatalog(old.dbPath);
      expect(legacy.problems.join('')).toMatch(/格式/u);
      legacy.close();

      const result = importProductCatalog({ root: old.dir, databasePath: old.dbPath });
      expect(result.ok).toBe(true);
      expect(result.fingerprint).toBe(old.fingerprint);

      const rebuilt = openProductCatalog(old.dbPath);
      try {
        expect(rebuilt.problems).toEqual([]);
        expect(rebuilt.version).toBe('2026-12-14.7');
        expect(rebuilt.fingerprint).toBe(old.fingerprint);
        expect(rebuilt.product('l1')?.name).toBe('L1 蓝牙耳机');
      } finally {
        rebuilt.close();
      }
      expect(catalogVersionRows(old.dbPath)).toEqual([
        { version: '2026-12-14.7', fingerprint: old.fingerprint }
      ]);
    } finally {
      old.cleanup();
    }
  });

  it('未转义的逗号导致列数不符时整批拒绝并指出文件与记录起始行', () => {
    const old = tempCatalog(l1Fixture());
    try {
      const before = old.fingerprint;
      writeCatalogBatch(old.dir, { ...l1Fixture('2026-12-14.2') });
      const productsPath = join(old.dir, 'products.csv');
      // 只替换商品名列（首个出现处），别名列保持原样 → 该记录变成 8 列。
      writeFileSync(
        productsPath,
        readFileSync(productsPath, 'utf8').replace('L1 蓝牙耳机', 'L1,蓝牙耳机'),
        'utf8'
      );

      const result = importProductCatalog({ root: old.dir, databasePath: old.dbPath });
      expect(result.ok).toBe(false);
      const problems = result.problems.join('');
      expect(problems).toContain('products.csv');
      expect(problems).toContain('第 2 行');
      expect(problems).toContain('列数');
      expect(problems).toContain('10');
      expect(problems).toContain('9');

      // 失败批次不触碰已发布库。
      expect(old.catalog.problems).toEqual([]);
      expect(old.catalog.fingerprint).toBe(before);
      expect(old.catalog.product('l1')?.model).toBe('L1');
      expect(old.catalog.specs('l1').find((spec) => spec.key === 'battery-life')?.value).toBe('6');
    } finally {
      old.cleanup();
    }
  });

  it('同名商品用引号包住内嵌逗号时可正常发布并原样回读', () => {
    const dir = tempDir();
    try {
      writeCatalogBatch(dir, {
        version: '2026-12-14.4',
        products: [
          {
            skuId: 'l1',
            name: 'L1,蓝牙耳机',
            model: 'L1',
            category: '耳机',
            aliases: ['L1 蓝牙耳机']
          }
        ],
        specs: [{ skuId: 'l1', key: 'model', label: '型号', value: 'L1', order: 1 }]
      });
      expect(readFileSync(join(dir, 'products.csv'), 'utf8')).toContain('"L1,蓝牙耳机"');

      const result = importProductCatalog({ root: dir, databasePath: join(dir, 'quoted.db') });
      expect(result.ok).toBe(true);

      const catalog = openProductCatalog(join(dir, 'quoted.db'));
      try {
        expect(catalog.problems).toEqual([]);
        expect(catalog.product('l1')).toMatchObject({ name: 'L1,蓝牙耳机', model: 'L1', category: '耳机' });
      } finally {
        catalog.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/**
 * 家族夹具：L1、L2 同属 L 系列但分属两个家族，各有一个同名 Pro 变体。
 *
 * 刻意让两个家族共用变体名，用来核对「按家族而不是按系列」解析：
 * 系列相同不能把两个家族的 Pro 混成一个候选。
 */
function familyFixture(overrides: Partial<CatalogFixture> = {}): CatalogFixture {
  return {
    version: '2026-12-15.1',
    products: [
      { skuId: 'l1', name: 'L1 蓝牙耳机', model: 'L1', category: '耳机', series: 'L 系列', familyId: 'l1', variant: '标准版' },
      { skuId: 'l1-pro', name: 'L1 Pro 蓝牙耳机', model: 'L1 Pro', category: '耳机', series: 'L 系列', familyId: 'l1', variant: 'Pro' },
      { skuId: 'l2', name: 'L2 蓝牙耳机', model: 'L2', category: '耳机', series: 'L 系列', familyId: 'l2', variant: '标准版' },
      { skuId: 'l2-pro', name: 'L2 Pro 蓝牙耳机', model: 'L2 Pro', category: '耳机', series: 'L 系列', familyId: 'l2', variant: 'Pro' },
      { skuId: 'backpack', name: '轻量通勤双肩包', model: '轻量通勤双肩包', category: '包袋' }
    ],
    specs: [
      { skuId: 'l1', key: 'model', label: '型号', value: 'L1', order: 1 },
      { skuId: 'l1', key: 'battery-life', label: '单次续航', value: '6', unit: '小时', order: 2 },
      { skuId: 'l1-pro', key: 'model', label: '型号', value: 'L1 Pro', order: 1 },
      { skuId: 'l1-pro', key: 'battery-life', label: '单次续航', value: '8', unit: '小时', order: 2 },
      { skuId: 'l2', key: 'model', label: '型号', value: 'L2', order: 1 },
      { skuId: 'l2', key: 'battery-life', label: '单次续航', value: '5', unit: '小时', order: 2 },
      { skuId: 'l2-pro', key: 'model', label: '型号', value: 'L2 Pro', order: 1 },
      { skuId: 'l2-pro', key: 'battery-life', label: '单次续航', value: '7', unit: '小时', order: 2 },
      { skuId: 'backpack', key: 'capacity', label: '容量', value: '18', unit: '升', order: 1 }
    ],
    accessories: [
      { skuId: 'l1', key: 'usb-c-cable', name: 'USB-C 充电线', quantity: 1, unit: '根', order: 1 },
      { skuId: 'l1-pro', key: 'magnetic-cable', name: '磁吸充电线', quantity: 1, unit: '根', order: 1 },
      { skuId: 'l2', key: 'usb-c-cable', name: 'USB-C 充电线', quantity: 1, unit: '根', order: 1 },
      { skuId: 'l2-pro', key: 'magnetic-cable', name: '磁吸充电线', quantity: 1, unit: '根', order: 1 },
      { skuId: 'backpack', key: 'rain-cover', name: '防雨罩', quantity: 1, unit: '个', order: 1 }
    ],
    ...overrides
  };
}

describe('格式 3：商品家族与变体随批次发布', () => {
  it('旧七列表头可用，两列都为空时不改变内容指纹', () => {
    const dir = tempDir();
    try {
      const fixture = l1Fixture('2026-12-15.2');
      writeCatalogBatch(dir, fixture, { legacyProductHeader: true });
      const legacy = importProductCatalog({ root: dir, databasePath: join(dir, 'legacy.db') });
      expect(legacy.ok).toBe(true);
      expect(legacy.problems).toEqual([]);

      const legacyCatalog = openProductCatalog(join(dir, 'legacy.db'));
      try {
        expect(legacyCatalog.problems).toEqual([]);
        expect(legacyCatalog.product('l1')?.familyId).toBeUndefined();
        expect(legacyCatalog.product('l1')?.variant).toBeUndefined();
        // 未声明家族时完整型号与同款回指照常可用。
        expect(resolveProductModel('L1 的原装配件', legacyCatalog)).toMatchObject({
          status: 'resolved',
          productId: 'l1'
        });
      } finally {
        legacyCatalog.close();
      }

      // 新表头把两列留空：同一批内容必须得到同一指纹，说明空值不追加指纹片段。
      writeCatalogBatch(dir, fixture);
      const current = importProductCatalog({ root: dir, databasePath: join(dir, 'current.db') });
      expect(current.ok).toBe(true);
      expect(current.fingerprint).toBe(legacy.fingerprint);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('只填一列时整批拒绝：行级与表头级都指出文件、行号与成对要求', () => {
    const dir = tempDir();
    try {
      // 行级：表头齐全，某行只填 family_id。
      writeCatalogBatch(dir, {
        ...l1Fixture('2026-12-15.3'),
        products: [{ skuId: 'l1', name: 'L1 蓝牙耳机', model: 'L1', category: '耳机', familyId: 'l1' }]
      });
      const rowLevel = importProductCatalog({ root: dir, databasePath: join(dir, 'row.db') });
      expect(rowLevel.ok).toBe(false);
      const rowProblems = rowLevel.problems.join('');
      expect(rowProblems).toContain('products.csv');
      expect(rowProblems).toContain('第 2 行');
      expect(rowProblems).toContain('family_id');
      expect(rowProblems).toContain('variant');
      expect(rowProblems).toMatch(/成对|同时/u);

      // 表头级：只出现 family_id 列，缺 variant 列。
      writeFileSync(
        join(dir, 'products.csv'),
        'sku_id,name,model,category,brand,series,aliases,family_id\n' +
          'l1,L1 蓝牙耳机,L1,耳机,,L 系列,L1 蓝牙耳机,l1\n',
        'utf8'
      );
      const headerLevel = importProductCatalog({ root: dir, databasePath: join(dir, 'header.db') });
      expect(headerLevel.ok).toBe(false);
      const headerProblems = headerLevel.problems.join('');
      expect(headerProblems).toContain('products.csv');
      expect(headerProblems).toContain('第 1 行');
      expect(headerProblems).toContain('variant');
      expect(headerProblems).toMatch(/成对|同时/u);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('变体归属变更由指纹检出，同版本号改写被拒且已发布库保持可用', () => {
    const dir = tempDir();
    try {
      const base = familyFixture();
      writeCatalogBatch(dir, base);
      const first = importProductCatalog({ root: dir, databasePath: join(dir, 'p.db') });
      expect(first.ok).toBe(true);

      // 只改一行变体归属，版本号照旧：内容指纹必须变化，并按已发布版本改写拒绝。
      writeCatalogBatch(dir, {
        ...base,
        products: base.products.map((product) =>
          (product.skuId === 'l1-pro' ? { ...product, variant: 'Ultra' } : product))
      });
      const rewrite = importProductCatalog({ root: dir, databasePath: join(dir, 'p.db') });
      expect(rewrite.ok).toBe(false);
      expect(rewrite.fingerprint).not.toBe(first.fingerprint);
      const problems = rewrite.problems.join('');
      expect(problems).toMatch(/历史|已发布/u);
      expect(problems).toContain('2026-12-15.1');

      const catalog = openProductCatalog(join(dir, 'p.db'));
      try {
        expect(catalog.problems).toEqual([]);
        expect(catalog.fingerprint).toBe(first.fingerprint);
        expect(catalog.product('l1-pro')?.variant).toBe('Pro');
      } finally {
        catalog.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('合法新版本可读回新变体，历史版本保留，重复导入幂等', () => {
    const dir = tempDir();
    try {
      const base = familyFixture();
      writeCatalogBatch(dir, base);
      const first = importProductCatalog({ root: dir, databasePath: join(dir, 'v.db') });
      expect(first.ok).toBe(true);

      writeCatalogBatch(dir, {
        ...base,
        version: '2026-12-15.2',
        products: base.products.map((product) =>
          (product.skuId === 'l1-pro' ? { ...product, variant: 'Ultra' } : product))
      });
      const second = importProductCatalog({ root: dir, databasePath: join(dir, 'v.db') });
      expect(second.ok).toBe(true);
      expect(second.fingerprint).not.toBe(first.fingerprint);

      const catalog = openProductCatalog(join(dir, 'v.db'));
      try {
        expect(catalog.problems).toEqual([]);
        expect(catalog.version).toBe('2026-12-15.2');
        expect(catalog.product('l1-pro')?.variant).toBe('Ultra');
        expect(catalog.product('l1')?.variant).toBe('标准版');
      } finally {
        catalog.close();
      }
      expect(catalogVersionRows(join(dir, 'v.db')).map((row) => row.version)).toEqual([
        '2026-12-15.1',
        '2026-12-15.2'
      ]);

      // 同版本同内容重复导入仍是幂等成功，不改写历史与已发布库。
      const repeat = importProductCatalog({ root: dir, databasePath: join(dir, 'v.db') });
      expect(repeat.ok).toBe(true);
      expect(repeat.fingerprint).toBe(second.fingerprint);
      expect(catalogVersionRows(join(dir, 'v.db')).map((row) => row.version)).toEqual([
        '2026-12-15.1',
        '2026-12-15.2'
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('格式 2 库按目录不可用降级，可被新导入重建为格式 3', () => {
    const temp = tempCatalog(familyFixture());
    temp.catalog.close();
    try {
      tamperCatalog(temp.dbPath, ["UPDATE meta SET value = '2' WHERE key = 'format_version'"]);
      const legacy = openProductCatalog(temp.dbPath);
      expect(legacy.problems.join('')).toMatch(/格式/u);
      expect(legacy.products).toEqual([]);
      legacy.close();

      const rebuilt = importProductCatalog({ root: temp.dir, databasePath: temp.dbPath });
      expect(rebuilt.ok).toBe(true);
      const catalog = openProductCatalog(temp.dbPath);
      try {
        expect(catalog.problems).toEqual([]);
        expect(catalog.product('l1-pro')?.variant).toBe('Pro');
        expect(catalog.product('l1')?.familyId).toBe('l1');
      } finally {
        catalog.close();
      }
    } finally {
      temp.cleanup();
    }
  });
});

describe('家族内变体解析', () => {
  const focusOn = (fingerprint: string, productId: string) => ({
    kind: 'product' as const,
    productId,
    catalogFingerprint: fingerprint
  });

  it('同系列不同家族的同名变体各自命中本家族', () => {
    const temp = tempCatalog(familyFixture());
    try {
      const { catalog, fingerprint } = temp;
      expect(resolveProductTarget('那 Pro 呢', catalog, { focus: focusOn(fingerprint, 'l1') })).toMatchObject({
        kind: 'resolved',
        productId: 'l1-pro',
        model: 'L1 Pro',
        decision: 'variant'
      });
      expect(resolveProductTarget('那 Pro 呢', catalog, { focus: focusOn(fingerprint, 'l2') })).toMatchObject({
        kind: 'resolved',
        productId: 'l2-pro',
        model: 'L2 Pro',
        decision: 'variant'
      });
      // 中文变体名按全名命中：从 Pro 切回标准版。
      expect(resolveProductTarget('那标准版呢', catalog, { focus: focusOn(fingerprint, 'l1-pro') })).toMatchObject({
        kind: 'resolved',
        productId: 'l1',
        model: 'L1',
        decision: 'variant'
      });
      // 完整型号优先于简称：L1 Pro 直接按型号解析，不进入变体分支。
      expect(resolveProductTarget('L1 Pro 的配件呢', catalog, { focus: focusOn(fingerprint, 'l2') })).toMatchObject({
        kind: 'resolved',
        productId: 'l1-pro',
        decision: 'current'
      });
      // 变体不进全局别名表：别名仍只来自 model 与 aliases 列。
      expect(catalog.aliasOwners.has('pro')).toBe(false);
      expect(catalog.aliasOwners.has('标准版')).toBe(false);
    } finally {
      temp.cleanup();
    }
  });

  it('家族内重名变体只让该家族的简称澄清，另一家族与完整型号仍可查', () => {
    const base = familyFixture();
    const temp = tempCatalog({
      ...base,
      products: [
        ...base.products,
        {
          skuId: 'l1-max',
          name: 'L1 Max 蓝牙耳机',
          model: 'L1 Max',
          category: '耳机',
          series: 'L 系列',
          familyId: 'l1',
          variant: 'Pro'
        }
      ],
      specs: [
        ...(base.specs ?? []),
        { skuId: 'l1-max', key: 'model', label: '型号', value: 'L1 Max', order: 1 }
      ],
      accessories: [
        ...(base.accessories ?? []),
        { skuId: 'l1-max', key: 'usb-c-cable', name: 'USB-C 充电线', quantity: 1, unit: '根', order: 1 }
      ]
    });
    try {
      const { catalog, fingerprint } = temp;
      const duplicated = resolveProductTarget('那 Pro 呢', catalog, {
        focus: focusOn(fingerprint, 'l1')
      });
      expect(duplicated.kind).toBe('ambiguous');
      if (duplicated.kind === 'ambiguous') {
        expect(duplicated.decision).toBe('clarify');
        expect([...duplicated.candidates].sort()).toEqual(['L1 Max', 'L1 Pro']);
      }
      // 冲突只局限在该家族：另一家族的同名简称仍唯一。
      expect(resolveProductTarget('那 Pro 呢', catalog, { focus: focusOn(fingerprint, 'l2') })).toMatchObject({
        kind: 'resolved',
        productId: 'l2-pro',
        decision: 'variant'
      });
      // 完整型号不受简称冲突影响。
      expect(resolveProductTarget('L1 Pro 的配件', catalog)).toMatchObject({
        kind: 'resolved',
        productId: 'l1-pro'
      });
      expect(resolveProductTarget('L1 Max 的配件', catalog)).toMatchObject({
        kind: 'resolved',
        productId: 'l1-max'
      });
    } finally {
      temp.cleanup();
    }
  });

  it('无焦点、未知变体与换版后都不切换，也不回退旧款', () => {
    const temp = tempCatalog(familyFixture());
    try {
      const { catalog, fingerprint } = temp;
      // 没有焦点时 Pro 不是全局别名，只要求补充型号。
      expect(resolveProductTarget('那 Pro 呢', catalog)).toEqual({
        kind: 'unresolved',
        decision: 'none'
      });
      // 家族内没有 Max：澄清，不回退旧款。
      expect(
        resolveProductTarget('那 Max 呢', catalog, { focus: focusOn(fingerprint, 'l1-pro') })
      ).toEqual({ kind: 'unresolved', decision: 'clarify' });
      // 换版后旧指纹的焦点不参与变体分支，也不参与回指。
      expect(
        resolveProductTarget('那 Pro 呢', catalog, { focus: focusOn('stale-fingerprint', 'l1') })
      ).toEqual({ kind: 'unresolved', decision: 'clarify' });
      // 明确回指仍复用同款，不因家族有变体而改判。
      expect(
        resolveProductTarget('它的配件呢', catalog, { focus: focusOn(fingerprint, 'l1-pro') })
      ).toMatchObject({ kind: 'resolved', productId: 'l1-pro', decision: 'reuse' });
      // 未声明家族的背包没有变体分支。
      expect(
        resolveProductTarget('那 Pro 呢', catalog, { focus: focusOn(fingerprint, 'backpack') })
      ).toEqual({ kind: 'unresolved', decision: 'clarify' });
    } finally {
      temp.cleanup();
    }
  });
});
