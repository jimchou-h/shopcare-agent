import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/server/app';
import type { ProductCatalog } from '../src/server/products/catalog';
import type { ChatResponse } from '../src/shared/chat';
import {
  missingCatalog,
  tempCatalog,
  type CatalogFixture,
  type TempCatalog
} from './helpers/product-catalog';

const HEADERS = { host: 'eval.shopcare.test', origin: 'http://eval.shopcare.test' };

function fixture(): CatalogFixture {
  return {
    version: '2026-12-14.1',
    products: [
      { skuId: 'l1', name: 'L1', model: 'L1', category: '耳机', series: 'L 系列' },
      { skuId: 'l1-pro', name: 'L1 Pro', model: 'L1 Pro', category: '耳机', series: 'L 系列' }
    ],
    specs: [
      { skuId: 'l1', key: 'model', label: '型号', value: 'L1', order: 1 },
      { skuId: 'l1', key: 'battery-life', label: '单次续航', value: '6', unit: '小时', order: 2 },
      { skuId: 'l1-pro', key: 'model', label: '型号', value: 'L1 Pro', order: 1 },
      { skuId: 'l1-pro', key: 'battery-life', label: '单次续航', value: '8', unit: '小时', order: 2 }
    ],
    accessories: [
      { skuId: 'l1', key: 'usb-c-cable', name: 'USB-C 充电线', quantity: 1, unit: '根', order: 1 },
      { skuId: 'l1-pro', key: 'magnetic-cable', name: '磁吸充电线', quantity: 1, unit: '根', order: 1 }
    ]
  };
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

async function ask(app: Awaited<ReturnType<typeof buildApp>>, question: string): Promise<ChatResponse> {
  const response = await app.inject({ method: 'POST', url: '/api/chat', headers: HEADERS, payload: { question } });
  expect(response.statusCode).toBe(200);
  return response.json<ChatResponse>();
}

describe('型号歧义与资料缺项', () => {
  let catalogTemp: TempCatalog;
  let app: ReturnType<typeof buildApp>;

  function withCatalog(): TempCatalog {
    catalogTemp = tempCatalog(fixture());
    app = productApp(catalogTemp.catalog);
    return catalogTemp;
  }

  it('系列名给出候选型号，顾客带明确型号重问可得到各自资料', async () => {
    const temp = withCatalog();
    try {
      const series = await ask(app, 'L 系列耳机原装有什么');
      expect(series.status).toBe('insufficient_evidence');
      if (series.status !== 'insufficient_evidence') return;
      expect(series.message).toContain('L1');
      expect(series.message).toContain('L1 Pro');

      const answered = await ask(app, 'L1 的原装配件有哪些？');
      expect(answered.status).toBe('answered');
      if (answered.status !== 'answered') return;
      expect(answered.answer).toContain('USB-C 充电线');
      expect(answered.answer).not.toContain('磁吸充电线');
    } finally {
      await app.close();
      temp.cleanup();
    }
  });

  it('型号明确时统一返回本款固定模板，未收录字段不补写也不推断', async () => {
    const temp = withCatalog();
    try {
      // 尺寸未收录：仍给完整模板，但不补写或推断尺寸。
      const size = await ask(app, 'L1 的尺寸是多少？');
      expect(size.status).toBe('answered');
      if (size.status !== 'answered') return;
      expect(size.answer).toContain('单次续航：6 小时');
      expect(size.answer).toContain('原装配件：USB-C 充电线 1 根。');
      expect(size.answer).not.toContain('尺寸');
      expect(size.source).toMatchObject({ kind: 'product', id: 'product:l1:spec' });
      expect((size.sources ?? []).map((source) => source.id)).toEqual([
        'product:l1:spec',
        'product:l1:accessories'
      ]);

      // 同一型号的其它问法返回逐字相同的模板，且不借 L1 Pro 的资料。
      const battery = await ask(app, 'L1 的续航多久？');
      expect(battery.status).toBe('answered');
      if (battery.status !== 'answered') return;
      expect(battery.answer).toBe(size.answer);
      expect(battery.answer).not.toContain('磁吸充电线');

      // 库存等实时信息不属于公开资料，同样只回模板、不给结论。
      const stock = await ask(app, 'L1 现在有货吗？');
      expect(stock.status).toBe('answered');
      if (stock.status !== 'answered') return;
      expect(stock.answer).toBe(size.answer);
      expect(stock.answer).not.toMatch(/有货|库存/u);
    } finally {
      await app.close();
      temp.cleanup();
    }
  });

  it('不存在的型号不借用近似型号资料', async () => {
    const temp = withCatalog();
    try {
      const unknown = await ask(app, 'X900 的原装配件有哪些？');
      expect(unknown.status).toBe('insufficient_evidence');
      if (unknown.status !== 'insufficient_evidence') return;
      expect(unknown.message).toMatch(/具体型号/u);
      expect(unknown).not.toHaveProperty('source');
    } finally {
      await app.close();
      temp.cleanup();
    }
  });
});

describe('商品目录不可读', () => {
  it('目录缺失时商品问答显示资料暂不可用，政策问题仍可答', async () => {
    const broken = missingCatalog();
    expect(broken.catalog.problems.length).toBeGreaterThan(0);
    const app = productApp(broken.catalog);
    const policyApp = buildApp();
    try {
      const product = await ask(app, 'L1 的原装配件有哪些？');
      expect(product.status).toBe('insufficient_evidence');
      if (product.status !== 'insufficient_evidence') return;
      expect(product.message).toMatch(/暂不可用/u);

      const policy = await policyApp.inject({
        method: 'POST',
        url: '/api/chat',
        headers: HEADERS,
        payload: { question: '签收后几天内可以退货？' }
      });
      expect(policy.statusCode).toBe(200);
      const body = policy.json<ChatResponse>();
      expect(body.status).toBe('answered');
      if (body.status !== 'answered') return;
      expect(body.source.id).toMatch(/^faq-/u);
    } finally {
      await app.close();
      await policyApp.close();
      broken.cleanup();
    }
  });
});
