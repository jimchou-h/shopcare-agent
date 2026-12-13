import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/server/app';
import type { DeepSeekGeneration, DeepSeekGenerator } from '../src/server/deepseek/client';
import type { ChatResponse } from '../src/shared/chat';
import {
  buildProductIndex,
  resolveProductModel,
  verifyProductIndex,
  type ProductCatalogSources
} from '../src/server/products/build';

const HEADERS = { host: 'eval.shopcare.test', origin: 'http://eval.shopcare.test' };

// 三款临时语料：L1 与 L1 Pro 共用别名「通勤耳机」，各自型号独占；双肩包独占「通勤双肩包」。
const L1_DOC = `# L1 蓝牙耳机

## 规格
- 型号：L1
- 续航：单次 6 小时

## 原装配件
L1 原装配件包括：充电盒 1 个、USB-C 充电线 1 根。
`;

const L1_PRO_DOC = `# L1 Pro 蓝牙耳机

## 规格
- 型号：L1 Pro
- 续航：单次 8 小时

## 原装配件
L1 Pro 原装配件包括：充电盒 1 个、磁吸充电线 1 根。
`;

const BACKPACK_DOC = `# 轻量通勤双肩包

## 规格
- 型号：轻量通勤双肩包
- 容量：20L

## 原装配件
轻量通勤双肩包包含：防雨罩 1 个。
`;

function conflictSources(overrides: Partial<ProductCatalogSources> = {}): ProductCatalogSources {
  return {
    version: '2026-12-13.1',
    products: [
      { productId: 'l1', model: 'L1', aliases: ['通勤耳机'], series: 'L 系列', path: 'l1.md' },
      { productId: 'l1-pro', model: 'L1 Pro', aliases: ['通勤耳机'], series: 'L 系列', path: 'l1-pro.md' },
      { productId: 'backpack', model: '轻量通勤双肩包', aliases: ['通勤双肩包'], path: 'backpack.md' }
    ],
    documents: [
      { path: 'l1.md', content: L1_DOC },
      { path: 'l1-pro.md', content: L1_PRO_DOC },
      { path: 'backpack.md', content: BACKPACK_DOC }
    ],
    ...overrides
  };
}

function conflictIndex() {
  return buildProductIndex(conflictSources());
}

function productApp(index = conflictIndex()) {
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

// 联合问答的政策侧生成替身：只从候选里取一条已审核条款，不发真实请求。
function generationFromCandidates(): DeepSeekGenerator {
  return {
    generate: vi.fn(
      async ({
        candidates
      }: {
        candidates: readonly { faqId: string; excerpt: string }[];
      }): Promise<DeepSeekGeneration> => {
        const entry =
          candidates.find((candidate) => candidate.faqId === 'faq-return-condition') ?? candidates[0];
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

function jointApp(index = conflictIndex(), generate: DeepSeekGenerator = generationFromCandidates()) {
  return buildApp({
    config: {
      chatMode: 'deepseek',
      deepseekApiKey: 'sk-server-test',
      policyAnswerChain: 'simplified',
      retrievalStrategy: 'rrf-rerank'
    },
    handoffClassifier: { classify: vi.fn(async () => 'product_policy_qa' as const) },
    generate,
    productIndex: index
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

describe('共用别名的商品索引', () => {
  it('共享别名不进 problems，aliasOwners 保留全部归属', () => {
    const index = conflictIndex();
    expect(index.problems).toEqual([]);
    expect(index.aliasOwners.get('通勤耳机')).toEqual(['l1', 'l1-pro']);
    expect(index.aliasOwners.get('通勤双肩包')).toEqual(['backpack']);
  });

  it('同一商品内重复别名只记一个归属', () => {
    const index = buildProductIndex(
      conflictSources({
        products: [{ productId: 'l1', model: 'L1', aliases: ['通勤耳机', '通勤耳机'], path: 'l1.md' }],
        documents: [{ path: 'l1.md', content: L1_DOC }]
      })
    );
    expect(index.aliasOwners.get('通勤耳机')).toEqual(['l1']);
  });

  it('重复 ID、断链仍进 problems，且同输入指纹可复现', () => {
    const duplicate = buildProductIndex(
      conflictSources({
        products: [
          { productId: 'l1', model: 'L1', aliases: [], path: 'l1.md' },
          { productId: 'l1', model: 'L1 另', aliases: [], path: 'l1-pro.md' }
        ]
      })
    );
    expect(duplicate.problems.some((problem) => problem.includes('重复'))).toBe(true);

    const broken = buildProductIndex(
      conflictSources({ products: [{ productId: 'l1', model: 'L1', aliases: [], path: 'missing.md' }] })
    );
    expect(broken.problems.some((problem) => problem.includes('断链'))).toBe(true);

    expect(conflictIndex().fingerprint).toBe(conflictIndex().fingerprint);
    expect(verifyProductIndex(conflictIndex(), conflictSources())).toEqual([]);
  });
});

describe('共用别名的型号解析', () => {
  it('共享别名返回 ambiguous(alias)，候选为全部归属型号', () => {
    const result = resolveProductModel('通勤耳机的原装配件有哪些？', conflictIndex());
    expect(result.status).toBe('ambiguous');
    if (result.status === 'ambiguous') {
      expect(result.reason).toBe('alias');
      expect(result.candidates).toEqual(['L1', 'L1 Pro']);
    }
  });

  it('唯一型号与独占别名照常解析，L1 Pro 不被截断为 L1', () => {
    const index = conflictIndex();
    expect(resolveProductModel('L1 的原装配件', index)).toMatchObject({
      status: 'resolved',
      productId: 'l1'
    });
    expect(resolveProductModel('L1 Pro 的原装配件', index)).toMatchObject({
      status: 'resolved',
      productId: 'l1-pro'
    });
    expect(resolveProductModel('通勤双肩包的原装配件', index)).toMatchObject({
      status: 'resolved',
      productId: 'backpack'
    });
  });

  it('两个型号同时出现返回 ambiguous multiple', () => {
    const result = resolveProductModel('L1 和 L1 Pro 配件一样吗', conflictIndex());
    expect(result.status).toBe('ambiguous');
    if (result.status === 'ambiguous') expect(result.reason).toBe('multiple');
  });
});

describe('共用别名的聊天 JSON 答复', () => {
  it('共享别名只澄清，不返回商品结论或引文', async () => {
    const app = productApp();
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
    }
  });

  it('L1 Pro 与通勤双肩包照常返回各自商品出处', async () => {
    const app = productApp();
    try {
      const pro = await ask(app, 'L1 Pro 的原装配件有哪些？');
      expect(pro.status).toBe('answered');
      if (pro.status !== 'answered') return;
      expect(pro.answer).toContain('磁吸充电线');
      expect(pro.source).toMatchObject({ kind: 'product', id: 'product:l1-pro:accessories' });

      const backpack = await ask(app, '通勤双肩包的原装配件有哪些？');
      expect(backpack.status).toBe('answered');
      if (backpack.status !== 'answered') return;
      expect(backpack.source).toMatchObject({ kind: 'product', productId: 'backpack' });
    } finally {
      await app.close();
    }
  });

  it('普通政策问法仍返回 faq 出处', async () => {
    const app = buildApp({ productIndex: conflictIndex() });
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
    const app = productApp();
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
    }
  });

  it('版本失配、断链、重复 ID 下商品问答暂不可用，政策仍可答', async () => {
    const stale = { ...conflictIndex(), version: '2020-01-01' };
    const broken = buildProductIndex(
      conflictSources({
        products: [{ productId: 'l1', model: 'L1', aliases: ['通勤耳机'], path: 'missing.md' }]
      })
    );
    const duplicate = buildProductIndex(
      conflictSources({
        products: [
          { productId: 'l1', model: 'L1', aliases: [], path: 'l1.md' },
          { productId: 'l1', model: 'L1 另', aliases: [], path: 'l1-pro.md' }
        ]
      })
    );
    for (const index of [stale, broken, duplicate]) {
      const app = productApp(index);
      try {
        const body = await ask(app, 'L1 的原装配件有哪些？');
        expect(body.status).toBe('insufficient_evidence');
        if (body.status !== 'insufficient_evidence') continue;
        expect(body.message).toMatch(/暂不可用/u);
      } finally {
        await app.close();
      }
    }
    const policyApp = buildApp({ productIndex: broken });
    try {
      const body = await ask(policyApp, '签收后几天内可以退货？');
      expect(body.status).toBe('answered');
      if (body.status !== 'answered') return;
      expect(body.source.id).toMatch(/^faq-/u);
    } finally {
      await policyApp.close();
    }
  });
});

describe('共用别名的商品与政策联合问答', () => {
  it('共享别名只澄清，无商品或政策出处', async () => {
    const app = jointApp();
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
    }
  });

  it('唯一型号给出商品与政策双出处', async () => {
    const app = jointApp();
    try {
      const body = await ask(app, 'L1 的充电线丢了，还能申请无理由退货吗？');
      expect(body.status).toBe('answered');
      if (body.status !== 'answered') return;
      const sources = body.sources ?? [body.source];
      expect(sources.some((source) => source.kind === 'product')).toBe(true);
      expect(sources.some((source) => (source.kind ?? 'faq') === 'faq')).toBe(true);
    } finally {
      await app.close();
    }
  });
});
