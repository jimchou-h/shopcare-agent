import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/server/app';
import type {
  DeepSeekGeneration,
  DeepSeekGenerator,
  MultiGenerationInput,
  MultiGenerationItem
} from '../src/server/deepseek/client';
import { resolveProductModel } from '../src/server/products/catalog';
import type { ChatResponse } from '../src/shared/chat';
import {
  missingCatalog,
  tempCatalog,
  type CatalogFixture,
  type TempCatalog
} from './helpers/product-catalog';

const HEADERS = { host: 'eval.shopcare.test', origin: 'http://eval.shopcare.test' };
const JOINT_QUESTION = 'L1 的原配充电线丢了，还能申请无理由退货吗？';

function fixture(): CatalogFixture {
  return {
    version: '2026-12-14.1',
    products: [
      { skuId: 'l1', name: 'L1 蓝牙耳机', model: 'L1', category: '耳机', series: 'L 系列', aliases: ['L1 蓝牙耳机', '通勤耳机'] },
      { skuId: 'l1-pro', name: 'L1 Pro 蓝牙耳机', model: 'L1 Pro', category: '耳机', series: 'L 系列', aliases: ['L1 Pro 蓝牙耳机', '通勤耳机'] },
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
    ]
  };
}

function productApp(catalog: TempCatalog['catalog']) {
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

function jointApp(generate: DeepSeekGenerator | undefined, catalog: TempCatalog['catalog']) {
  return buildApp({
    config: {
      chatMode: 'deepseek',
      deepseekApiKey: 'sk-server-test',
      policyAnswerChain: 'simplified',
      retrievalStrategy: 'rrf-rerank'
    },
    handoffClassifier: { classify: vi.fn(async () => 'product_policy_qa' as const) },
    ...(generate ? { generate } : {}),
    productCatalog: catalog
  });
}

function answeringGenerate(preferredId = 'faq-return-condition'): DeepSeekGenerator {
  return {
    generate: vi.fn(
      async ({
        candidates
      }: {
        candidates: ReadonlyArray<{ faqId: string; excerpt: string }>;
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
        candidates: ReadonlyArray<{ faqId: string; excerpt: string }>;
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

describe('阻塞 1 商品目录不可读只影响商品问答', () => {
  it('目录缺失时打开不抛异常，problems 非空且商品为空', () => {
    const broken = missingCatalog();
    try {
      expect(broken.catalog.problems.length).toBeGreaterThan(0);
      expect(broken.catalog.products).toEqual([]);
      expect(broken.catalog.sections('l1')).toEqual([]);
    } finally {
      broken.cleanup();
    }
  });

  it('目录缺失下应用启动成功：商品问答暂不可用，政策问答正常', async () => {
    const broken = missingCatalog();
    const policyApp = buildApp();
    const app = productApp(broken.catalog);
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
      broken.cleanup();
    }
  });
});

describe('阻塞 2 未知型号不串到已有型号', () => {
  it('L10 与 L1 Pro Max 都不解析为已有型号', () => {
    const temp = tempCatalog(fixture());
    try {
      expect(resolveProductModel('L10 的原装配件有哪些？', temp.catalog).status).toBe('unresolved');
      expect(resolveProductModel('L1 Pro Max 的原装配件有哪些？', temp.catalog).status).toBe(
        'unresolved'
      );
      // 有效型号仍按完整边界解析，邻近型号不互借。
      expect(resolveProductModel('L1 的原装配件有哪些？', temp.catalog)).toMatchObject({
        status: 'resolved',
        productId: 'l1'
      });
      expect(resolveProductModel('L1 Pro 的原装配件有哪些？', temp.catalog)).toMatchObject({
        status: 'resolved',
        productId: 'l1-pro'
      });
    } finally {
      temp.cleanup();
    }
  });

  it('聊天入口对相近型号只提示补充型号，无结论与出处', async () => {
    const temp = tempCatalog(fixture());
    const app = productApp(temp.catalog);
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
      temp.cleanup();
    }
  });
});

describe('阻塞 3 联合回答不自相矛盾', () => {
  it('规格原题只说资料已列的原装部件，空格写法同样不追加判词', async () => {
    const temp = tempCatalog(fixture());
    const app = jointApp(answeringGenerate(), temp.catalog);
    try {
      for (const question of [JOINT_QUESTION, 'L1的原配充电线丢了，还能申请无理由退货吗？']) {
        const body = await ask(app, question);
        expect(body.status).toBe('answered');
        if (body.status !== 'answered') continue;
        expect(body.answer).toContain('USB-C 充电线');
        expect(body.answer).not.toContain('资料未列出');
        expect(body.answer).not.toContain('的原配充电线');
      }
    } finally {
      await app.close();
      temp.cleanup();
    }
  });
});

describe('阻塞 4 联合问答的入模与流式', () => {
  it('商品与政策证据在同一次生成调用里交给模型', async () => {
    const calls: string[][] = [];
    const temp = tempCatalog(fixture());
    const app = jointApp(recordingGenerate(calls), temp.catalog);
    try {
      const body = await ask(app, JOINT_QUESTION);
      expect(body.status).toBe('answered');
      expect(calls).toHaveLength(1);
      const input = calls[0]!;
      expect(input.some((id) => id.startsWith('product:'))).toBe(true);
      expect(input.some((id) => id.startsWith('faq-'))).toBe(true);
      // 这里没有注入精排器，商品两片加上原始召回最多五片。
      expect(input.length).toBeLessThanOrEqual(7);
      expect(input.filter((id) => id.startsWith('product:')).length).toBeLessThanOrEqual(2);
      expect(input.filter((id) => id.startsWith('faq-')).length).toBeLessThanOrEqual(5);
    } finally {
      await app.close();
      temp.cleanup();
    }
  });

  it('SSE 逐段推送已核验正文，增量拼接后与终态答复一致', async () => {
    const generate: DeepSeekGenerator = {
      ...answeringGenerate(),
      streamPolicy: vi.fn(
        async (input: MultiGenerationInput, onItem: (item: MultiGenerationItem) => void) => {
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
    const temp = tempCatalog(fixture());
    const app = jointApp(generate, temp.catalog);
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
      temp.cleanup();
    }
  });

  it('生成替身不支持流式时，已核验正文仍以增量先于终态发布', async () => {
    const temp = tempCatalog(fixture());
    const app = jointApp(answeringGenerate(), temp.catalog);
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
      temp.cleanup();
    }
  });
});

describe('P3 遗漏项', () => {
  it('共享别名与另一款商品同问时，不丢掉需要澄清的商品', async () => {
    const temp = tempCatalog(fixture());
    const app = productApp(temp.catalog);
    try {
      const body = await ask(app, '通勤耳机和轻量通勤双肩包都有哪些原装配件？');
      expect(body.status).toBe('insufficient_evidence');
      if (body.status !== 'insufficient_evidence') return;
      expect(body.message).toContain('L1');
      expect(body.message).toContain('L1 Pro');
      expect(body).not.toHaveProperty('source');
    } finally {
      await app.close();
      temp.cleanup();
    }
  });

  it('资料未记录的属性不推断，仍返回本款完整模板', async () => {
    const temp = tempCatalog(fixture());
    const app = productApp(temp.catalog);
    try {
      const missing = await ask(app, 'L1 的防水等级是多少？');
      expect(missing.status).toBe('answered');
      if (missing.status !== 'answered') return;
      expect(missing.answer).toContain('单次续航：6 小时');
      expect(missing.answer).toContain('USB-C 充电线 1 根');
      // 未收录字段不补写：模板本身不含「防水」，也不出现缺项提示。
      expect(missing.answer).not.toContain('防水');
      expect(missing.answer).not.toContain('未列出');
      expect(missing.source).toMatchObject({ kind: 'product', id: 'product:l1:spec' });

      // 已记录的事实与未收录属性返回同一份模板，不做整章替代。
      const answered = await ask(app, 'L1 的续航多久？');
      expect(answered.status).toBe('answered');
      if (answered.status !== 'answered') return;
      expect(answered.answer).toBe(missing.answer);
    } finally {
      await app.close();
      temp.cleanup();
    }
  });
});
