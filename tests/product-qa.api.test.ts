import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/server/app';
import type { DeepSeekGenerator } from '../src/server/deepseek/client';
import type { ChatResponse } from '../src/shared/chat';
import { tempCatalog, type CatalogFixture } from './helpers/product-catalog';

const HEADERS = {
  host: 'eval.shopcare.test',
  origin: 'http://eval.shopcare.test'
};

/** 与已发布目录 `2026-12-15.1` 逐字对照的固定模板。 */
const L1_TEMPLATE = `L1 的公开资料（目录版本 2026-12-15.1）

规格
型号：L1
类型：入耳式蓝牙耳机
单次续航：6 小时
充电盒总续航：24 小时
连接：蓝牙 5.3

原装配件：充电盒 1 个、USB-C 充电线 1 根、硅胶耳塞 3 副（S/M/L）、说明书 1 份。`;

const L1_PRO_TEMPLATE = `L1 Pro 的公开资料（目录版本 2026-12-15.1）

规格
型号：L1 Pro
类型：入耳式蓝牙耳机
单次续航：8 小时
充电盒总续航：32 小时
连接：蓝牙 5.4
降噪：主动降噪

原装配件：充电盒 1 个、磁吸充电线 1 根、记忆海绵耳塞 3 副（S/M/L）、便携收纳袋 1 个、说明书 1 份。`;

/** 共享别名只用于澄清用例：两款耳机共用「通勤耳机」。 */
function sharedAliasFixture(): CatalogFixture {
  return {
    version: '2026-12-14.1',
    products: [
      { skuId: 'l1', name: 'L1 蓝牙耳机', model: 'L1', category: '耳机', series: 'L 系列', aliases: ['通勤耳机'] },
      {
        skuId: 'l1-pro',
        name: 'L1 Pro 蓝牙耳机',
        model: 'L1 Pro',
        category: '耳机',
        series: 'L 系列',
        aliases: ['通勤耳机']
      }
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

/** 商品单问不应触发生成的替身：HTTP 与 SSE 共用同一组调用计数。 */
function zeroGenerate(): {
  generator: DeepSeekGenerator;
  generate: ReturnType<typeof vi.fn>;
  streamPolicy: ReturnType<typeof vi.fn>;
} {
  const generate = vi.fn(async () => ({ status: 'insufficient_evidence' as const }));
  const streamPolicy = vi.fn(async () => undefined);
  return { generator: { generate, streamPolicy }, generate, streamPolicy };
}

function productApp(generate?: DeepSeekGenerator) {
  const app = buildApp({
    config: {
      chatMode: 'deepseek',
      deepseekApiKey: 'sk-server-test',
      policyAnswerChain: 'simplified',
      retrievalStrategy: 'rrf-rerank'
    },
    handoffClassifier: { classify: vi.fn(async () => 'product_qa' as const) },
    ...(generate ? { generate } : {})
  });
  return app;
}

async function ask(app: Awaited<ReturnType<typeof buildApp>>, question: string): Promise<ChatResponse> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/chat',
    headers: HEADERS,
    payload: { question }
  });
  expect(response.statusCode).toBe(200);
  return response.json<ChatResponse>();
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

describe('POST /api/chat 商品单问使用固定资料模板', () => {
  it('续航、充电时间与防水等级三轮返回逐字相同的完整模板，且不产生生成调用', async () => {
    const { generator, generate, streamPolicy } = zeroGenerate();
    const app = productApp(generator);
    try {
      const answers: Array<Extract<ChatResponse, { status: 'answered' }>> = [];
      for (const question of ['L1 的续航多久？', 'L1 充满电能听几小时？', 'L1 的防水等级是多少？']) {
        const body = await ask(app, question);
        expect(body.status).toBe('answered');
        if (body.status !== 'answered') return;
        expect(body.answer).toBe(L1_TEMPLATE);
        answers.push(body);
      }

      // 三条提问的结论逐字一致：模板与问法无关。
      expect(new Set(answers.map((body) => body.answer)).size).toBe(1);
      const [first] = answers;
      expect(first?.answer).toContain('单次续航：6 小时');
      expect(first?.answer).toContain(
        '原装配件：充电盒 1 个、USB-C 充电线 1 根、硅胶耳塞 3 副（S/M/L）、说明书 1 份。'
      );
      // 未收录的防水等级不补写、不推断，模板本身也不含该词。
      expect(first?.answer).not.toContain('防水');

      // 出处：source 为规格片段，sources 同时含规格与配件（顺序固定）。
      expect(first?.source).toMatchObject({
        kind: 'product',
        id: 'product:l1:spec',
        productId: 'l1',
        model: 'L1',
        sectionId: 'spec',
        version: '2026-12-15.1'
      });
      expect(first?.sources?.map((source) => source.id)).toEqual([
        'product:l1:spec',
        'product:l1:accessories'
      ]);
      for (const source of first?.sources ?? []) {
        expect(source).toMatchObject({
          kind: 'product',
          id: source.id,
          productId: 'l1',
          model: 'L1',
          version: '2026-12-15.1'
        });
        expect(source.sectionId).toMatch(/^(spec|accessories)$/u);
        expect(source.id).toBe(`product:l1:${source.sectionId}`);
      }

      expect(generate).not.toHaveBeenCalled();
      expect(streamPolicy).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('L1 Pro 使用本款模板：含磁吸充电线、无 USB-C 充电线', async () => {
    const { generator, generate } = zeroGenerate();
    const app = productApp(generator);
    try {
      const l1 = await ask(app, 'L1 的原装配件有哪些？');
      expect(l1.status).toBe('answered');
      if (l1.status !== 'answered') return;
      expect(l1.answer).toBe(L1_TEMPLATE);

      const pro = await ask(app, 'L1 Pro 的续航多久？');
      expect(pro.status).toBe('answered');
      if (pro.status !== 'answered') return;
      expect(pro.answer).toBe(L1_PRO_TEMPLATE);
      expect(pro.answer).toContain('磁吸充电线 1 根');
      expect(pro.answer).not.toContain('USB-C 充电线');
      expect(pro.answer).not.toContain('硅胶耳塞');
      expect(l1.answer).not.toContain('磁吸充电线');

      expect(pro.source).toMatchObject({ kind: 'product', id: 'product:l1-pro:spec' });
      expect(pro.sources?.map((source) => source.id)).toEqual([
        'product:l1-pro:spec',
        'product:l1-pro:accessories'
      ]);

      expect(generate).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('未知型号与共享别名只提示补充型号，不返回模板或出处', async () => {
    const { generator, generate } = zeroGenerate();
    const app = productApp(generator);
    const shared = tempCatalog(sharedAliasFixture());
    const aliasApp = buildApp({
      config: {
        chatMode: 'deepseek',
        deepseekApiKey: 'sk-server-test',
        policyAnswerChain: 'simplified',
        retrievalStrategy: 'rrf-rerank'
      },
      handoffClassifier: { classify: vi.fn(async () => 'product_qa' as const) },
      generate: generator,
      productCatalog: shared.catalog
    });
    try {
      const unknown = await ask(app, 'X900 的续航多久？');
      expect(unknown.status).toBe('insufficient_evidence');
      if (unknown.status !== 'insufficient_evidence') return;
      expect(unknown.message).toMatch(/具体型号/u);
      expect(unknown).not.toHaveProperty('answer');
      expect(unknown).not.toHaveProperty('source');
      expect(unknown).not.toHaveProperty('sources');

      const alias = await ask(aliasApp, '通勤耳机的原装配件有哪些？');
      expect(alias.status).toBe('insufficient_evidence');
      if (alias.status !== 'insufficient_evidence') return;
      expect(alias.message).toContain('L1');
      expect(alias.message).toContain('L1 Pro');
      expect(alias.message).toMatch(/具体型号/u);
      expect(alias).not.toHaveProperty('answer');
      expect(alias).not.toHaveProperty('source');
      expect(alias).not.toHaveProperty('sources');

      expect(generate).not.toHaveBeenCalled();
    } finally {
      await app.close();
      await aliasApp.close();
      shared.cleanup();
    }
  });

  it('SSE 终态与 JSON 逐字一致：固定模板直达，无正文增量与生成调用', async () => {
    const { generator, generate, streamPolicy } = zeroGenerate();
    const app = productApp(generator);
    try {
      const question = 'L1 充满电能听几小时？';
      const json = await ask(app, question);
      const response = await app.inject({
        method: 'POST',
        url: '/api/chat/stream',
        headers: { ...HEADERS, accept: 'text/event-stream', 'x-shopcare-answer-stream': '1' },
        payload: { question }
      });
      expect(response.statusCode).toBe(200);
      const events = eventsOf(response.body);
      expect(events.filter((event) => event.type === 'answer_delta')).toEqual([]);
      const final = events.find((event) => event.type === 'final');
      expect(final).toBeDefined();
      expect(final?.response).toEqual(json);
      expect(final?.response?.status).toBe('answered');
      if (final?.response?.status !== 'answered') return;
      expect(final.response.answer).toBe(L1_TEMPLATE);
      expect(final.response.source).toMatchObject({ kind: 'product', id: 'product:l1:spec' });
      expect(final.response.sources?.map((source) => source.id)).toEqual([
        'product:l1:spec',
        'product:l1:accessories'
      ]);

      expect(generate).not.toHaveBeenCalled();
      expect(streamPolicy).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('普通政策问法仍返回政策出处，不因商品资料改变响应字段', async () => {
    const app = buildApp();
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/api/chat',
        headers: HEADERS,
        payload: { question: '签收后几天内可以退货？' }
      });
      expect(response.statusCode).toBe(200);
      const body = response.json<ChatResponse>();
      expect(body.status).toBe('answered');
      if (body.status !== 'answered') return;
      expect(body.source.id).toMatch(/^faq-/u);
      expect(body.source.kind ?? 'faq').toBe('faq');
    } finally {
      await app.close();
    }
  });
});
