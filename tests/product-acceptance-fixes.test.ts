import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/server/app';
import type {
  DeepSeekGeneration,
  DeepSeekGenerator,
  MultiGenerationInput,
  MultiGenerationItem
} from '../src/server/deepseek/client';
import type { ChatResponse } from '../src/shared/chat';
import {
  buildProductIndex,
  loadProductIndex,
  resolveProductModel,
  type ProductCatalogSources
} from '../src/server/products/build';

const HEADERS = { host: 'eval.shopcare.test', origin: 'http://eval.shopcare.test' };
const JOINT_QUESTION = 'L1 的原配充电线丢了，还能申请无理由退货吗？';

function productApp(index = loadProductIndex()) {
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

function jointApp(generate: DeepSeekGenerator | undefined, index = loadProductIndex()) {
  return buildApp({
    config: {
      chatMode: 'deepseek',
      deepseekApiKey: 'sk-server-test',
      policyAnswerChain: 'simplified',
      retrievalStrategy: 'rrf-rerank'
    },
    handoffClassifier: { classify: vi.fn(async () => 'product_policy_qa' as const) },
    ...(generate ? { generate } : {}),
    productIndex: index
  });
}

function answeringGenerate(preferredId = 'faq-return-condition'): DeepSeekGenerator {
  return {
    generate: vi.fn(
      async ({
        candidates
      }: {
        candidates: readonly { faqId: string; excerpt: string }[];
      }): Promise<DeepSeekGeneration> => {
        const entry =
          candidates.find((candidate) => candidate.faqId === preferredId) ?? candidates[0];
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

/** 记录实际入模名单的生成替身，用于核对两类证据是否一起交给模型。 */
function recordingGenerate(calls: string[][]): DeepSeekGenerator {
  return {
    generate: vi.fn(
      async ({
        candidates
      }: {
        candidates: readonly { faqId: string; excerpt: string }[];
      }): Promise<DeepSeekGeneration> => {
        calls.push(candidates.map((candidate) => candidate.faqId));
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

async function ask(
  app: Awaited<ReturnType<typeof buildApp>>,
  question: string
): Promise<ChatResponse> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/chat',
    headers: HEADERS,
    payload: { question }
  });
  expect(response.statusCode).toBe(200);
  return response.json<ChatResponse>();
}

function stream(app: Awaited<ReturnType<typeof buildApp>>, question: string) {
  return app.inject({
    method: 'POST',
    url: '/api/chat/stream',
    headers: { ...HEADERS, accept: 'text/event-stream', 'x-shopcare-answer-stream': '1' },
    payload: { question }
  });
}

interface StreamEvent {
  type: string;
  text?: string;
  response?: ChatResponse;
}

function eventsOf(body: string): StreamEvent[] {
  return body
    .split('\n')
    .filter((line) => line.startsWith('data: '))
    .map((line) => JSON.parse(line.slice(6)) as StreamEvent);
}

const L1_DOC = `# L1 蓝牙耳机

## 规格
型号：L1
续航：单次 6 小时

## 原装配件
L1 原装配件包括：充电盒 1 个、USB-C 充电线 1 根。
`;

const L1_PRO_DOC = `# L1 Pro 蓝牙耳机

## 规格
型号：L1 Pro
续航：单次 8 小时

## 原装配件
L1 Pro 原装配件包括：充电盒 1 个、磁吸充电线 1 根。
`;

const BACKPACK_DOC = `# 轻量通勤双肩包

## 规格
- 容量：20L

## 原装配件
轻量通勤双肩包原装配件包括：防雨罩 1 个。
`;

function conflictSources(): ProductCatalogSources {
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
    ]
  };
}

describe('阻塞 1 商品资料断链只影响商品问答', () => {
  // 验收复现：真实语料里一款商品指向不存在的文件，原实现在加载阶段直接抛 ENOENT。
  function brokenCorpusDir(): { dir: string; restore: () => void } {
    const dir = mkdtempSync(join(tmpdir(), 'product-corpus-'));
    cpSync('content/products', dir, { recursive: true });
    const catalogPath = join(dir, 'catalog.json');
    const catalog = JSON.parse(readFileSync(catalogPath, 'utf8')) as {
      products: { productId: string; path: string }[];
    };
    const l1 = catalog.products.find((product) => product.productId === 'l1');
    if (!l1) throw new Error('测试语料缺少 l1');
    l1.path = 'missing-l1.md';
    writeFileSync(catalogPath, JSON.stringify(catalog));
    return { dir, restore: () => rmSync(dir, { recursive: true, force: true }) };
  }

  it('真实文件断链时加载不抛异常，索引记录断链', () => {
    const { dir, restore } = brokenCorpusDir();
    try {
      const index = loadProductIndex(dir);
      expect(index.problems.some((problem) => problem.includes('断链'))).toBe(true);
      // 其余商品与章节仍可读，不因一个文件不可读整体失败。
      expect(index.products).toHaveLength(3);
      expect(index.sections.some((section) => section.productId === 'l1-pro')).toBe(true);
    } finally {
      restore();
    }
  });

  it('目录本身不可读时同样降级为商品资料不可用，不阻断启动', () => {
    const missing = join(tmpdir(), 'no-such-products-dir');
    const index = loadProductIndex(missing);
    expect(index.problems.length).toBeGreaterThan(0);
    expect(index.sections).toEqual([]);
  });

  it('断链索引下应用启动成功：商品问答暂不可用，政策问答正常', async () => {
    const { dir, restore } = brokenCorpusDir();
    const index = loadProductIndex(dir);
    restore();
    // 政策问答沿用默认路由；商品问答需要分类到商品类别，因此分两个应用入口验证。
    const policyApp = buildApp({ productIndex: index });
    const app = productApp(index);
    try {
      const policy = await ask(policyApp, '签收后几天内可以退货？');
      expect(policy.status).toBe('answered');
      if (policy.status !== 'answered') return;
      expect(policy.source.id).toMatch(/^faq-/u);

      const product = await ask(app, 'L1 的原装配件有哪些？');
      expect(product.status).toBe('insufficient_evidence');
      if (product.status !== 'insufficient_evidence') return;
      expect(product.message).toMatch(/暂不可用/u);
    } finally {
      await app.close();
      await policyApp.close();
    }
  });
});

describe('阻塞 2 未知型号不串到已有型号', () => {
  it('L10 与 L1 Pro Max 都不解析为已有型号', () => {
    const index = buildProductIndex(conflictSources());
    expect(resolveProductModel('L10 的原装配件有哪些？', index).status).toBe('unresolved');
    expect(resolveProductModel('L1 Pro Max 的原装配件有哪些？', index).status).toBe('unresolved');
    // 有效型号仍按完整边界解析，邻近型号不互借。
    expect(resolveProductModel('L1 的原装配件有哪些？', index)).toMatchObject({
      status: 'resolved',
      productId: 'l1'
    });
    expect(resolveProductModel('L1 Pro 的原装配件有哪些？', index)).toMatchObject({
      status: 'resolved',
      productId: 'l1-pro'
    });
  });

  it('聊天入口对相近型号只提示补充型号，无结论与出处', async () => {
    const app = productApp();
    try {
      for (const question of ['L10 的原装配件有哪些？', 'L1 Pro Max 的原装配件有哪些？']) {
        const body = await ask(app, question);
        expect(body.status).toBe('insufficient_evidence');
        if (body.status !== 'insufficient_evidence') continue;
        expect(body.message).toMatch(/具体型号/u);
        expect(body).not.toHaveProperty('answer');
        expect(body).not.toHaveProperty('source');
      }
    } finally {
      await app.close();
    }
  });
});

describe('阻塞 3 联合回答不自相矛盾', () => {
  it('规格原题只说资料已列的原装部件，不再出现截断的部件名', async () => {
    const app = jointApp(answeringGenerate());
    try {
      const body = await ask(app, JOINT_QUESTION);
      expect(body.status).toBe('answered');
      if (body.status !== 'answered') return;
      expect(body.answer).toContain('USB-C 充电线');
      expect(body.answer).not.toContain('资料未列出');
      expect(body.answer).not.toContain('的原配充电线');
    } finally {
      await app.close();
    }
  });
});

describe('阻塞 4 联合问答的入模与流式', () => {
  it('商品与政策证据在同一次生成调用里交给模型', async () => {
    const calls: string[][] = [];
    const app = jointApp(recordingGenerate(calls));
    try {
      const body = await ask(app, JOINT_QUESTION);
      expect(body.status).toBe('answered');
      expect(calls).toHaveLength(1);
      const input = calls[0]!;
      expect(input.some((id) => id.startsWith('product:'))).toBe(true);
      expect(input.some((id) => id.startsWith('faq-'))).toBe(true);
      // 两类证据各留预算，总量不超过 5。
      expect(input.length).toBeLessThanOrEqual(5);
      expect(input.filter((id) => id.startsWith('product:')).length).toBeLessThanOrEqual(2);
      expect(input.filter((id) => id.startsWith('faq-')).length).toBeLessThanOrEqual(3);
    } finally {
      await app.close();
    }
  });

  it('SSE 逐段推送已核验正文，增量拼接后与终态答复一致', async () => {
    const generate: DeepSeekGenerator = {
      ...answeringGenerate(),
      streamPolicy: vi.fn(
        async (
          input: MultiGenerationInput,
          onItem: (item: MultiGenerationItem) => void
        ) => {
          const unit = input.items[0]?.candidates.find(
            (candidate) => candidate.faqId === 'faq-return-condition'
          );
          if (unit) {
            onItem({
              id: 'q1',
              status: 'answered',
              faqId: unit.faqId,
              evidenceQuote: unit.excerpt,
              answer: '商品保持完好且配件齐全时，可按政策申请无理由退货。'
            });
          }
          return undefined;
        }
      )
    };
    const app = jointApp(generate);
    try {
      const response = await stream(app, JOINT_QUESTION);
      expect(response.statusCode).toBe(200);
      const events = eventsOf(response.body);
      const deltas = events.filter((event) => event.type === 'answer_delta');
      expect(deltas.length).toBeGreaterThan(0);
      const streamed = deltas.map((event) => event.text ?? '').join('');
      expect(streamed).toContain('USB-C 充电线');
      expect(streamed).toContain('商品保持完好且配件齐全时');
      const final = events.find((event) => event.type === 'final');
      expect(final?.response?.status).toBe('answered');
      if (final?.response?.status !== 'answered') return;
      expect(final.response.answer).toBe(streamed);
      const sources = final.response.sources ?? [final.response.source];
      expect(sources.some((source) => source.kind === 'product')).toBe(true);
      expect(sources.some((source) => (source.kind ?? 'faq') === 'faq')).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('生成替身不支持流式时，已核验正文仍以增量先于终态发布', async () => {
    const app = jointApp(answeringGenerate());
    try {
      const response = await stream(app, JOINT_QUESTION);
      const events = eventsOf(response.body);
      const deltas = events.filter((event) => event.type === 'answer_delta');
      expect(deltas.length).toBeGreaterThan(0);
      const finalIndex = events.findIndex((event) => event.type === 'final');
      const lastDelta = events.map((event) => event.type).lastIndexOf('answer_delta');
      expect(lastDelta).toBeLessThan(finalIndex);
    } finally {
      await app.close();
    }
  });
});

describe('P3 遗漏项', () => {
  it('共享别名与另一款商品同问时，不丢掉需要澄清的商品', async () => {
    const index = buildProductIndex(conflictSources());
    const app = productApp(index);
    try {
      const body = await ask(app, '通勤耳机和轻量通勤双肩包都有哪些原装配件？');
      expect(body.status).toBe('insufficient_evidence');
      if (body.status !== 'insufficient_evidence') return;
      expect(body.message).toContain('L1');
      expect(body.message).toContain('L1 Pro');
      expect(body).not.toHaveProperty('source');
    } finally {
      await app.close();
    }
  });

  it('资料未记录的属性说明缺项，不回退整章原文', async () => {
    const app = productApp();
    try {
      const missing = await ask(app, 'L1 的防水等级是多少？');
      expect(missing.status).toBe('insufficient_evidence');
      if (missing.status !== 'insufficient_evidence') return;
      expect(missing.message).toMatch(/未列|未覆盖|资料/u);
      expect(missing).not.toHaveProperty('answer');

      // 近邻正例仍按资料回答，缺项判断不误伤已记录的事实。
      const answered = await ask(app, 'L1 的续航多久？');
      expect(answered.status).toBe('answered');
      if (answered.status !== 'answered') return;
      expect(answered.answer).toContain('6 小时');
    } finally {
      await app.close();
    }
  });
});
