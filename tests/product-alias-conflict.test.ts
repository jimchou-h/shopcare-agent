import { copyFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/server/app';
import type { DeepSeekGeneration, DeepSeekGenerator } from '../src/server/deepseek/client';
import { importProductCatalog } from '../src/server/products/catalog-import';
import {
  openProductCatalog,
  resolveProductModel,
  type ProductCatalog
} from '../src/server/products/catalog';
import type { ChatResponse } from '../src/shared/chat';
import {
  missingCatalog,
  tamperCatalog,
  tempCatalog,
  tempDir,
  writeCatalogBatch,
  type CatalogFixture,
  type TempCatalog
} from './helpers/product-catalog';

const HEADERS = { host: 'eval.shopcare.test', origin: 'http://eval.shopcare.test' };

// 三款临时语料：L1 与 L1 Pro 共用别名「通勤耳机」，各自型号独占；双肩包独占「通勤双肩包」。
function conflictFixture(overrides: Partial<CatalogFixture> = {}): CatalogFixture {
  return {
    version: '2026-12-14.1',
    products: [
      { skuId: 'l1', name: 'L1 蓝牙耳机', model: 'L1', category: '耳机', series: 'L 系列', aliases: ['通勤耳机'] },
      { skuId: 'l1-pro', name: 'L1 Pro 蓝牙耳机', model: 'L1 Pro', category: '耳机', series: 'L 系列', aliases: ['通勤耳机'] },
      { skuId: 'backpack', name: '轻量通勤双肩包', model: '轻量通勤双肩包', category: '包袋', aliases: ['通勤双肩包'] }
    ],
    specs: [
      { skuId: 'l1', key: 'model', label: '型号', value: 'L1', order: 1 },
      { skuId: 'l1', key: 'battery-life', label: '单次续航', value: '6', unit: '小时', order: 2 },
      { skuId: 'l1-pro', key: 'model', label: '型号', value: 'L1 Pro', order: 1 },
      { skuId: 'l1-pro', key: 'battery-life', label: '单次续航', value: '8', unit: '小时', order: 2 },
      { skuId: 'backpack', key: 'capacity', label: '容量', value: '20', unit: '升', order: 1 }
    ],
    accessories: [
      { skuId: 'l1', key: 'charging-case', name: '充电盒', quantity: 1, unit: '个', order: 1 },
      { skuId: 'l1', key: 'usb-c-cable', name: 'USB-C 充电线', quantity: 1, unit: '根', order: 2 },
      { skuId: 'l1-pro', key: 'charging-case', name: '充电盒', quantity: 1, unit: '个', order: 1 },
      { skuId: 'l1-pro', key: 'magnetic-cable', name: '磁吸充电线', quantity: 1, unit: '根', order: 2 },
      { skuId: 'backpack', key: 'rain-cover', name: '防雨罩', quantity: 1, unit: '个', order: 1 }
    ],
    ...overrides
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

// 联合问答的政策侧生成替身：只从候选里取一条已审核条款，不发真实请求。
function generationFromCandidates(): DeepSeekGenerator {
  return {
    generate: vi.fn(
      async ({
        candidates
      }: {
        candidates: ReadonlyArray<{ faqId: string; excerpt: string }>;
      }): Promise<DeepSeekGeneration> => {
        const entry =
          candidates.find((candidate) => candidate.faqId === 'faq-return-condition') ??
          candidates[0];
        if (!entry) return { status: 'insufficient_evidence' };
        return {
          status: 'answered',
          faqId: entry.faqId,
          evidenceQuote: entry.excerpt,
          answer: entry.excerpt
        };
      }
    )
  };
}

function jointApp(catalog: ProductCatalog, generate: DeepSeekGenerator = generationFromCandidates()) {
  return buildApp({
    config: {
      chatMode: 'deepseek',
      deepseekApiKey: 'sk-server-test',
      policyAnswerChain: 'simplified',
      retrievalStrategy: 'rrf-rerank'
    },
    handoffClassifier: { classify: vi.fn(async () => 'product_policy_qa' as const) },
    generate,
    productCatalog: catalog
  });
}

async function ask(
  app: Awaited<ReturnType<typeof buildApp>>,
  question: string,
  url = '/api/chat'
): Promise<ChatResponse> {
  const response = await app.inject({ method: 'POST', url, headers: HEADERS, payload: { question } });
  expect(response.statusCode).toBe(200);
  return response.json<ChatResponse>();
}

function withCatalog(fixture = conflictFixture()): TempCatalog {
  return tempCatalog(fixture);
}

describe('共用别名的商品目录', () => {
  it('共享别名不进 problems，aliasOwners 保留全部归属', () => {
    const temp = withCatalog();
    try {
      expect(temp.catalog.problems).toEqual([]);
      expect(temp.catalog.aliasOwners.get('通勤耳机')).toEqual(['l1', 'l1-pro']);
      expect(temp.catalog.aliasOwners.get('通勤双肩包')).toEqual(['backpack']);
    } finally {
      temp.cleanup();
    }
  });

  it('同一商品内重复别名只记一个归属', () => {
    const temp = withCatalog(
      conflictFixture({
        products: [
          { skuId: 'l1', name: 'L1', model: 'L1', category: '耳机', aliases: ['通勤耳机', '通勤耳机'] }
        ],
        specs: [{ skuId: 'l1', key: 'model', label: '型号', value: 'L1', order: 1 }],
        accessories: [
          { skuId: 'l1', key: 'usb-c-cable', name: 'USB-C 充电线', quantity: 1, unit: '根', order: 1 }
        ]
      })
    );
    try {
      expect(temp.catalog.aliasOwners.get('通勤耳机')).toEqual(['l1']);
      expect(temp.catalog.product('l1')?.aliases).toEqual(['通勤耳机']);
    } finally {
      temp.cleanup();
    }
  });

  it('重复 SKU 在导入期拒绝；同输入指纹可复现', () => {
    const dir = tempDir();
    try {
      writeCatalogBatch(dir, {
        ...conflictFixture(),
        products: [
          ...conflictFixture().products,
          { skuId: 'l1', name: '重复', model: 'L1 另', category: '耳机' }
        ]
      });
      const duplicate = importProductCatalog({ root: dir, databasePath: join(dir, 'duplicate.db') });
      expect(duplicate.ok).toBe(false);
      expect(duplicate.problems.join('')).toContain('重复');

      const first = tempCatalog(conflictFixture());
      const second = tempCatalog(conflictFixture());
      try {
        expect(first.fingerprint).toBe(second.fingerprint);
        expect(first.catalog.aliasOwners.get('通勤耳机')).toEqual(
          second.catalog.aliasOwners.get('通勤耳机')
        );
        expect(first.catalog.sections('l1')).toEqual(second.catalog.sections('l1'));
      } finally {
        first.cleanup();
        second.cleanup();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('共用别名的型号解析', () => {
  it('共享别名返回 ambiguous(alias)，候选为全部归属型号', () => {
    const temp = withCatalog();
    try {
      const result = resolveProductModel('通勤耳机的原装配件有哪些？', temp.catalog);
      expect(result.status).toBe('ambiguous');
      if (result.status === 'ambiguous') {
        expect(result.reason).toBe('alias');
        expect(result.candidates).toEqual(['L1', 'L1 Pro']);
      }
    } finally {
      temp.cleanup();
    }
  });

  it('唯一型号与独占别名照常解析，L1 Pro 不被截断为 L1', () => {
    const temp = withCatalog();
    try {
      expect(resolveProductModel('L1 的原装配件', temp.catalog)).toMatchObject({
        status: 'resolved',
        productId: 'l1'
      });
      expect(resolveProductModel('L1 Pro 的原装配件', temp.catalog)).toMatchObject({
        status: 'resolved',
        productId: 'l1-pro'
      });
      expect(resolveProductModel('通勤双肩包的原装配件', temp.catalog)).toMatchObject({
        status: 'resolved',
        productId: 'backpack'
      });
    } finally {
      temp.cleanup();
    }
  });

  it('两个型号同时出现返回 ambiguous multiple', () => {
    const temp = withCatalog();
    try {
      const result = resolveProductModel('L1 和 L1 Pro 配件一样吗', temp.catalog);
      expect(result.status).toBe('ambiguous');
      if (result.status === 'ambiguous') expect(result.reason).toBe('multiple');
    } finally {
      temp.cleanup();
    }
  });
});

describe('共用别名的聊天 JSON 答复', () => {
  it('共享别名只澄清，不返回商品结论或引文', async () => {
    const temp = withCatalog();
    const app = productApp(temp.catalog);
    try {
      const body = await ask(app, '通勤耳机的原装配件有哪些？');
      expect(body.status).toBe('insufficient_evidence');
      if (body.status !== 'insufficient_evidence') return;
      expect(body.message).toContain('L1');
      expect(body.message).toContain('L1 Pro');
      expect(body).not.toHaveProperty('answer');
      expect(body).not.toHaveProperty('source');
      expect(body).not.toHaveProperty('sources');
    } finally {
      await app.close();
      temp.cleanup();
    }
  });

  it('L1 Pro 与通勤双肩包照常返回各自商品出处', async () => {
    const temp = withCatalog();
    const app = productApp(temp.catalog);
    try {
      const pro = await ask(app, 'L1 Pro 的原装配件有哪些？');
      expect(pro.status).toBe('answered');
      if (pro.status !== 'answered') return;
      expect(pro.answer).toContain('磁吸充电线');
      expect(pro.answer).not.toContain('USB-C 充电线');
      expect(pro.source).toMatchObject({ kind: 'product', id: 'product:l1-pro:spec' });
      expect(pro.sources?.map((source) => source.id)).toEqual([
        'product:l1-pro:spec',
        'product:l1-pro:accessories'
      ]);

      const backpack = await ask(app, '通勤双肩包的原装配件有哪些？');
      expect(backpack.status).toBe('answered');
      if (backpack.status !== 'answered') return;
      expect(backpack.source).toMatchObject({ kind: 'product', productId: 'backpack' });
      expect(backpack.sources?.every((source) => source.productId === 'backpack')).toBe(true);
    } finally {
      await app.close();
      temp.cleanup();
    }
  });

  it('普通政策问法仍返回 faq 出处', async () => {
    const app = buildApp();
    try {
      const body = await ask(app, '签收后几天内可以退货？');
      expect(body.status).toBe('answered');
      if (body.status !== 'answered') return;
      expect(body.source.id).toMatch(/^faq-/u);
    } finally {
      await app.close();
    }
  });
});

describe('共用别名的 SSE 与真实故障', () => {
  it('共享别名 SSE 终态与 JSON 一致且无出处', async () => {
    const temp = withCatalog();
    const app = productApp(temp.catalog);
    try {
      const json = await ask(app, '通勤耳机的原装配件有哪些？');
      const response = await app.inject({
        method: 'POST',
        url: '/api/chat/stream',
        headers: { ...HEADERS, accept: 'text/event-stream' },
        payload: { question: '通勤耳机的原装配件有哪些？' }
      });
      expect(response.statusCode).toBe(200);
      const events = response.body
        .split('\n')
        .filter((line) => line.startsWith('data: '))
        .map((line) => JSON.parse(line.slice(6)));
      const final = events.find((event) => event.type === 'final');
      expect(final).toBeDefined();
      expect(final.response).toEqual(json);
      expect(final.response.message).toContain('L1');
      expect(final.response.message).toContain('L1 Pro');
      expect(final.response).not.toHaveProperty('answer');
      expect(final.response).not.toHaveProperty('source');
      expect(final.response).not.toHaveProperty('sources');
    } finally {
      await app.close();
      temp.cleanup();
    }
  });

  it('版本/指纹失配与目录缺失下商品问答暂不可用，政策仍可答', async () => {
    const temp = withCatalog();
    const tamperedPath = join(temp.dir, 'tampered.db');
    copyFileSync(temp.dbPath, tamperedPath);
    tamperCatalog(tamperedPath, ["UPDATE meta SET value = '2020-01-01' WHERE key = 'version'"]);
    const stale = openProductCatalog(tamperedPath);
    const broken = missingCatalog();
    try {
      for (const catalog of [stale, broken.catalog]) {
        const app = productApp(catalog);
        try {
          const body = await ask(app, 'L1 的原装配件有哪些？');
          expect(body.status).toBe('insufficient_evidence');
          if (body.status !== 'insufficient_evidence') continue;
          expect(body.message).toMatch(/暂不可用/u);
        } finally {
          await app.close();
        }
      }
      const policyApp = buildApp();
      try {
        const body = await ask(policyApp, '签收后几天内可以退货？');
        expect(body.status).toBe('answered');
        if (body.status !== 'answered') return;
        expect(body.source.id).toMatch(/^faq-/u);
      } finally {
        await policyApp.close();
      }
    } finally {
      stale.close();
      broken.cleanup();
      temp.cleanup();
    }
  });
});

describe('共用别名的商品与政策联合问答', () => {
  it('共享别名只澄清，无商品或政策出处', async () => {
    const temp = withCatalog();
    const app = jointApp(temp.catalog);
    try {
      const body = await ask(app, '通勤耳机的充电线丢了，还能退货吗？');
      expect(body.status).toBe('insufficient_evidence');
      if (body.status !== 'insufficient_evidence') return;
      expect(body.message).toContain('L1');
      expect(body.message).toContain('L1 Pro');
      expect(body).not.toHaveProperty('answer');
      expect(body).not.toHaveProperty('source');
      expect(body).not.toHaveProperty('sources');
    } finally {
      await app.close();
      temp.cleanup();
    }
  });

  it('唯一型号给出商品与政策双出处', async () => {
    const temp = withCatalog();
    const app = jointApp(temp.catalog);
    try {
      const body = await ask(app, 'L1 的充电线丢了，还能申请无理由退货吗？');
      expect(body.status).toBe('answered');
      if (body.status !== 'answered') return;
      const sources = body.sources ?? [body.source];
      expect(sources.some((source) => source.kind === 'product')).toBe(true);
      expect(sources.some((source) => (source.kind ?? 'faq') === 'faq')).toBe(true);
    } finally {
      await app.close();
      temp.cleanup();
    }
  });
});
