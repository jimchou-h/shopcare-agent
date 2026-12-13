import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/server/app';
import { buildProductIndex, type ProductCatalogSources } from '../src/server/products/build';
import type { ChatResponse } from '../src/shared/chat';

const HEADERS = { host: 'eval.shopcare.test', origin: 'http://eval.shopcare.test' };
const L1 = `# L1\n\n## 规格\n- 型号：L1\n- 续航：单次 6 小时\n\n## 原装配件\nL1 原装配件包括：充电盒 1 个、USB-C 充电线 1 根。\n`;
const L1_PRO = `# L1 Pro\n\n## 规格\n- 型号：L1 Pro\n- 续航：单次 8 小时\n\n## 原装配件\nL1 Pro 原装配件包括：磁吸充电线 1 根。\n`;

function goodSources(overrides: Partial<ProductCatalogSources> = {}): ProductCatalogSources {
  return {
    version: '2026-12-13.1',
    products: [
      { productId: 'l1', model: 'L1', aliases: [], series: 'L 系列', path: 'l1.md' },
      { productId: 'l1-pro', model: 'L1 Pro', aliases: [], series: 'L 系列', path: 'l1-pro.md' }
    ],
    documents: [
      { path: 'l1.md', content: L1 },
      { path: 'l1-pro.md', content: L1_PRO }
    ],
    ...overrides
  };
}

function productApp(index = buildProductIndex(goodSources())) {
  return buildApp({
    config: {
      chatMode: 'deepseek',
      deepseekApiKey: 'sk-server-test',
      policyAnswerChain: 'simplified',
      retrievalStrategy: 'rrf-rerank'
    },
    handoffClassifier: { classify: vi.fn(async () => 'product_qa' as const) },
    productIndex: index
  });
}

async function ask(app: Awaited<ReturnType<typeof buildApp>>, question: string): Promise<ChatResponse> {
  const response = await app.inject({ method: 'POST', url: '/api/chat', headers: HEADERS, payload: { question } });
  expect(response.statusCode).toBe(200);
  return response.json<ChatResponse>();
}

describe('型号歧义与资料缺项', () => {
  it('系列名给出候选型号，顾客带明确型号重问可得到各自资料', async () => {
    const app = productApp();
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
    }
  });

  it('型号明确但所问事实未列出时说明资料不足，不编造也不借其它型号出处', async () => {
    const app = productApp();
    try {
      const missing = await ask(app, 'L1 的尺寸是多少？');
      expect(missing.status).toBe('insufficient_evidence');
      if (missing.status !== 'insufficient_evidence') return;
      expect(missing.message).toMatch(/资料|范围|未覆盖|不足/u);
      expect(missing).not.toHaveProperty('answer');
      expect(missing).not.toHaveProperty('source');

      const stock = await ask(app, 'L1 现在有货吗？');
      expect(stock.status).toBe('insufficient_evidence');
    } finally {
      await app.close();
    }
  });

  it('不存在的型号不借用近似型号资料', async () => {
    const app = productApp();
    try {
      const unknown = await ask(app, 'X900 的原装配件有哪些？');
      expect(unknown.status).toBe('insufficient_evidence');
      if (unknown.status !== 'insufficient_evidence') return;
      expect(unknown.message).toMatch(/具体型号/u);
      expect(unknown).not.toHaveProperty('source');
    } finally {
      await app.close();
    }
  });
});

describe('商品资料索引异常', () => {
  it('断链索引下商品问答显示资料暂不可用，政策问题仍可答', async () => {
    const broken = buildProductIndex(
      goodSources({ products: [{ productId: 'l1', model: 'L1', aliases: [], path: 'missing.md' }] })
    );
    expect(broken.problems.length).toBeGreaterThan(0);
    const app = productApp(broken);
    const policyApp = buildApp({ productIndex: broken });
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
    }
  });
});
