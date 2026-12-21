import { copyFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/server/app';
import type {
  DeepSeekGeneration,
  DeepSeekGenerator,
  MultiGenerationInput,
  MultiGenerationItem
} from '../src/server/deepseek/client';
import { createSqliteDemoRepository } from '../src/server/demo-session/repository';
import { FAQ_CORPUS, FAQ_CORPUS_VERSION } from '../src/server/faq/corpus';
import type { RerankClient } from '../src/server/faq/hybrid';
import type { EmbeddingClient } from '../src/server/faq/vector';
import { openProductCatalog, type ProductCatalog } from '../src/server/products/catalog';
import { createRecordingTracer, type TraceRecord, type TraceSpanRecord } from '../src/server/tracing';
import type { ChatResponse } from '../src/shared/chat';
import {
  tamperCatalog,
  tempCatalog,
  tempDir,
  type CatalogFixture,
  type TempCatalog
} from './helpers/product-catalog';

const HEADERS = { host: 'eval.shopcare.test', origin: 'http://eval.shopcare.test' };
const QUESTION = 'L1 的原配充电线丢了，还能申请无理由退货吗？';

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
      { skuId: 'l1-pro', key: 'model', label: '型号', value: 'L1 Pro', order: 1 }
    ],
    accessories: [
      { skuId: 'l1', key: 'charging-case', name: '充电盒', quantity: 1, unit: '个', order: 1 },
      { skuId: 'l1', key: 'usb-c-cable', name: 'USB-C 充电线', quantity: 1, unit: '根', order: 2 },
      { skuId: 'l1-pro', key: 'magnetic-cable', name: '磁吸充电线', quantity: 1, unit: '根', order: 1 },
      { skuId: 'l1-pro', key: 'memory-foam', name: '记忆海绵耳塞', quantity: 3, unit: '副', order: 2 }
    ]
  };
}

function generationFromCandidates(preferredId = 'faq-return-condition'): DeepSeekGenerator {
  return {
    generate: vi.fn(
      async ({
        candidates
      }: {
        candidates: ReadonlyArray<{ faqId: string; excerpt: string }>;
      }): Promise<DeepSeekGeneration> => {
        const entry = candidates.find((candidate) => candidate.faqId === preferredId) ?? candidates[0];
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

function jointApp(
  catalog: ProductCatalog,
  generate: DeepSeekGenerator = generationFromCandidates(),
  options: {
    repository?: ReturnType<typeof createSqliteDemoRepository>;
    intent?: 'product_policy_qa' | 'product_qa';
    rerankClient?: RerankClient;
  } = {}
) {
  return buildApp({
    config: {
      chatMode: 'deepseek',
      deepseekApiKey: 'sk-server-test',
      policyAnswerChain: 'simplified',
      retrievalStrategy: 'rrf-rerank',
      ...(options.repository ? { databasePath: ':memory:' } : {})
    },
    handoffClassifier: {
      classify: vi.fn(async () => options.intent ?? 'product_policy_qa')
    },
    generate,
    ...(options.rerankClient ? { rerankClient: options.rerankClient } : {}),
    ...(options.repository ? { repository: options.repository } : {}),
    productCatalog: catalog
  });
}

async function ask(
  app: Awaited<ReturnType<typeof buildApp>>,
  question: string,
  url = '/api/chat'
): Promise<{ statusCode: number; body: ChatResponse; raw: string }> {
  const response = await app.inject({ method: 'POST', url, headers: HEADERS, payload: { question } });
  return { statusCode: response.statusCode, body: response.json<ChatResponse>(), raw: response.body };
}

describe('商品与政策联合答复', () => {
  let temp: TempCatalog;
  let app: ReturnType<typeof buildApp>;

  function start(generate?: DeepSeekGenerator): void {
    temp = tempCatalog(fixture());
    app = jointApp(temp.catalog, generate);
  }

  async function stop(): Promise<void> {
    await app.close();
    temp.cleanup();
  }

  it('同一轮展示商品与政策两类出处，答复保持为条件说明且不创建申请', async () => {
    start();
    try {
      const result = await ask(app, QUESTION);
      expect(result.statusCode).toBe(200);
      expect(result.body.status).toBe('answered');
      if (result.body.status !== 'answered') return;
      expect(result.body.answer).toContain('USB-C 充电线');
      const sources = result.body.sources ?? [result.body.source];
      expect(sources.some((source) => source.kind === 'product')).toBe(true);
      expect(sources.some((source) => (source.kind ?? 'faq') === 'faq')).toBe(true);
      expect(result.body.answer).not.toMatch(/已经|为你申请|申请已提交/u);
    } finally {
      await stop();
    }
  });

  it('未列入资料的配件不由服务端追加判词，正文只来自商品与政策原文', async () => {
    start();
    try {
      const result = await ask(app, 'L1 的陨石充电器丢了，还能申请无理由退货吗？');
      expect(result.statusCode).toBe(200);
      expect(result.body.status).toBe('answered');
      if (result.body.status !== 'answered') return;
      // 默认替身把政策原文作为正文；服务端不再按问句文本推断部件归属或资格。
      expect(result.body.answer).toContain('退货商品应保持完好，配件、赠品及原包装齐全');
      expect(result.body.answer).not.toMatch(/资料未列出|无法确认它是否为/u);
      expect(result.body.answer).not.toMatch(/陨石充电器(属于|是)L1 ?原装/u);
      const sources = result.body.sources ?? [result.body.source];
      expect(sources.some((source) => source.kind === 'product')).toBe(true);
      expect(sources.some((source) => (source.kind ?? 'faq') === 'faq')).toBe(true);
    } finally {
      await stop();
    }
  });

  it('商品事实只来自本型号，跨型号部件不互认（P1）', async () => {
    start();
    try {
      const pro = await ask(app, 'L1 Pro 的 USB-C 充电线丢了，还能申请无理由退货吗？');
      expect(pro.body.status).toBe('answered');
      if (pro.body.status !== 'answered') return;
      expect(pro.body.answer).toContain('磁吸充电线');
      expect(pro.body.answer).not.toMatch(/资料未列出|无法确认它是否为/u);

      const l1 = await ask(app, 'L1 的磁吸充电线丢了，还能申请无理由退货吗？');
      expect(l1.body.status).toBe('answered');
      if (l1.body.status !== 'answered') return;
      expect(l1.body.answer).toContain('USB-C 充电线');
      expect(l1.body.answer).not.toMatch(/资料未列出|无法确认它是否为/u);

      // 本型号确实列出的部件仍给答复，且不因问句写法被追加判词。
      const listed = await ask(app, 'L1 的 USB-C 充电线丢了，还能申请无理由退货吗？');
      expect(listed.body.status).toBe('answered');
      if (listed.body.status !== 'answered') return;
      expect(listed.body.answer).not.toMatch(/资料未列出|无法确认/u);
    } finally {
      await stop();
    }
  });

  it('「原配充电线」有空格与无空格两种写法逐字同答复，不出现服务端判词', async () => {
    start();
    try {
      const spaced = await ask(app, 'L1 的原配充电线丢了，还能申请无理由退货吗？');
      const tight = await ask(app, 'L1的原配充电线丢了，还能申请无理由退货吗？');
      expect(spaced.body.status).toBe('answered');
      expect(tight.body.status).toBe('answered');
      if (spaced.body.status !== 'answered' || tight.body.status !== 'answered') return;

      // 服务端只拼接商品事实与同一次生成的政策正文，问句空格不再影响答复。
      expect(tight.body.answer).toBe(spaced.body.answer);
      for (const body of [spaced.body, tight.body]) {
        expect(body.answer).toContain('USB-C 充电线');
        expect(body.answer).toContain('退货商品应保持完好，配件、赠品及原包装齐全');
        expect(body.answer).not.toMatch(/资料未列出|的原配充电线/u);
        const sources = body.sources ?? [body.source];
        expect(sources.some((source) => source.kind === 'product')).toBe(true);
        expect(sources.some((source) => (source.kind ?? 'faq') === 'faq')).toBe(true);
      }
    } finally {
      await stop();
    }
  });

  it('短问未精排时保留召回原序，第五名的退货条件仍可被引用', async () => {
    const { generate, inputs } = capturingGeneration();
    start(generate);
    try {
      const result = await ask(app, 'L1 原配充电线丢了能退吗？');
      expect(result.body.status).toBe('answered');
      if (result.body.status !== 'answered') return;
      const policyIds = inputs[0]!.map((item) => item.faqId).filter((id) => id.startsWith('faq-'));
      expect(policyIds).toHaveLength(5);
      expect(policyIds[4]).toBe('faq-return-condition');
      expect(result.body.answer).toContain('退货商品应保持完好');
      const sources = result.body.sources ?? [result.body.source];
      expect(sources.some((source) => (source.kind ?? 'faq') === 'faq')).toBe(true);
    } finally {
      await stop();
    }
  });

  it('JSON 与 SSE 共用流式生成通道，同一题不因入口不同得到不同口径', async () => {
    const generate = vi.fn(async (): Promise<DeepSeekGeneration> => ({ status: 'insufficient_evidence' }));
    const generateStub: DeepSeekGenerator = {
      generate,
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
    start(generateStub);
    try {
      const result = await ask(app, QUESTION);
      expect(result.body.status).toBe('answered');
      if (result.body.status !== 'answered') return;
      expect(result.body.answer).toContain('商品保持完好且配件齐全时');
      // 客户端支持流式时，JSON 不应退回整段生成，否则同题可能得到不同结论。
      expect(generateStub.streamPolicy).toHaveBeenCalledTimes(1);
      expect(generate).not.toHaveBeenCalled();
    } finally {
      await stop();
    }
  });

  it('引用商品片段的已核验正文照常发布，不因来源类型丢弃判词', async () => {
    const generate: DeepSeekGenerator = {
      generate: vi.fn(
        async ({
          candidates
        }: {
          candidates: ReadonlyArray<{ faqId: string; excerpt: string }>;
        }): Promise<DeepSeekGeneration> => {
          const unit = candidates.find((candidate) => candidate.faqId === 'product:l1:accessories');
          if (!unit) return { status: 'insufficient_evidence' };
          return {
            status: 'answered',
            faqId: unit.faqId,
            evidenceQuote: unit.excerpt,
            answer: '资料未列出陨石充电器，无法确认它是否为 L1 的原装配件。'
          };
        }
      )
    };
    start(generate);
    try {
      const result = await ask(app, 'L1 的陨石充电器丢了，还能申请无理由退货吗？');
      expect(result.body.status).toBe('answered');
      if (result.body.status !== 'answered') return;
      // 模型基于商品原文给出的限制说明属于已核验正文，服务端不得按来源类型吞掉。
      expect(result.body.answer).toContain('资料未列出陨石充电器');
      expect(result.body.answer.match(/资料未列出/gu)).toHaveLength(1);
    } finally {
      await stop();
    }
  });

  it('已核验的商品结论照常发布，被拒答事项的限制说明不丢失（P1）', async () => {
    const question = 'L1 单次续航几小时，退货手续费是多少？';
    const streamPolicy = vi.fn(
      async (input: MultiGenerationInput, onItem: (item: MultiGenerationItem) => void) => {
        const spec = input.items[0]?.candidates.find(
          (candidate) => candidate.faqId === 'product:l1:spec'
        );
        if (spec) {
          onItem({
            id: 'q1',
            status: 'answered',
            faqId: spec.faqId,
            evidenceQuote: '单次续航：6 小时',
            answer: 'L1 单次续航为 6 小时。'
          });
        }
        // 同一轮里模型对费用事项拒答：有据部分优先输出，缺据事项单独给一条记录。
        onItem({
          id: 'q1',
          status: 'insufficient_evidence',
          reason: 'policy_detail_not_specified',
          questionQuote: '退货手续费'
        });
        return undefined;
      }
    );
    const generate = vi.fn(async (): Promise<DeepSeekGeneration> => ({ status: 'insufficient_evidence' }));
    const localTemp = tempCatalog(fixture());
    const localApp = jointApp(localTemp.catalog, { generate, streamPolicy });
    try {
      const result = await ask(localApp, question);
      expect(result.body.status).toBe('answered');
      if (result.body.status !== 'answered') return;
      // 有据的商品事实与已核验正文都保留。
      expect(result.body.answer).toContain('L1的规格：');
      expect(result.body.answer).toContain('L1 单次续航为 6 小时。');
      // 拒答事项必须以限制说明出现在正文里，而不是被有据正文掩盖。
      expect(result.body.answer).toMatch(/另有事项本轮未给出可核验的结论/u);
      expect(result.body.answer.match(/另有事项本轮未给出可核验的结论/gu)).toHaveLength(1);
      // 限制说明不指名道姓、也不替代政策给出费用结论。
      expect(result.body.answer).not.toContain('手续费');
      expect(result.body.answer).not.toMatch(/免收|不收取|免费|无需支付/u);
    } finally {
      await localApp.close();
      localTemp.cleanup();
    }
  });

  it('整题都被拒答时不使用部件措辞的限制句（P1）', async () => {
    const question = 'L1 单次续航几小时，退货手续费是多少？';
    const generate = vi.fn(async (): Promise<DeepSeekGeneration> => ({ status: 'insufficient_evidence' }));
    const localTemp = tempCatalog(fixture());
    const localApp = jointApp(localTemp.catalog, { generate });
    try {
      const result = await ask(localApp, question);
      expect(result.body.status).toBe('answered');
      if (result.body.status !== 'answered') return;
      expect(result.body.answer).toContain('L1的规格：');
      expect(result.body.answer).toMatch(/未给出可核验的政策结论/u);
      // 与部件无关的联合问不该出现「该部件」这类具体指代。
      expect(result.body.answer).not.toContain('该部件');
    } finally {
      await localApp.close();
      localTemp.cleanup();
    }
  });

  it('政策事项确有答复时不追加限制说明（P1）', async () => {
    const streamPolicy = vi.fn(
      async (input: MultiGenerationInput, onItem: (item: MultiGenerationItem) => void) => {
        const unit = input.items[0]?.candidates.find(
          (candidate) => candidate.faqId === 'faq-return-condition'
        );
        if (!unit) return undefined;
        onItem({
          id: 'q1',
          status: 'answered',
          faqId: unit.faqId,
          evidenceQuote: unit.excerpt,
          answer: '商品保持完好且配件齐全时，可按政策申请无理由退货。'
        });
        // 政策条件已答后模型又对个案资格拒答：属于同一事项的资格确认，不再追加「另有事项」。
        onItem({
          id: 'q1',
          status: 'insufficient_evidence',
          reason: 'policy_detail_not_specified'
        });
        return undefined;
      }
    );
    const generate = vi.fn(async (): Promise<DeepSeekGeneration> => ({ status: 'insufficient_evidence' }));
    const localTemp = tempCatalog(fixture());
    const localApp = jointApp(localTemp.catalog, { generate, streamPolicy });
    try {
      const result = await ask(localApp, 'L1 的原配充电线丢了，还能申请无理由退货吗？');
      expect(result.body.status).toBe('answered');
      if (result.body.status !== 'answered') return;
      expect(result.body.answer).toContain('商品保持完好且配件齐全时');
      expect(result.body.answer).not.toMatch(/未给出可核验|另有事项/u);
    } finally {
      await localApp.close();
      localTemp.cleanup();
    }
  });

  it('政策引文核验失败时补限制说明，不静默丢句（P1）', async () => {
    const streamPolicy = vi.fn(
      async (input: MultiGenerationInput, onItem: (item: MultiGenerationItem) => void) => {
        const spec = input.items[0]?.candidates.find(
          (candidate) => candidate.faqId === 'product:l1:spec'
        );
        if (spec) {
          onItem({
            id: 'q1',
            status: 'answered',
            faqId: spec.faqId,
            evidenceQuote: '单次续航：6 小时',
            answer: 'L1 单次续航为 6 小时。'
          });
        }
        const policy = input.items[0]?.candidates.find((candidate) =>
          candidate.faqId.startsWith('faq-'));
        if (policy) {
          onItem({
            id: 'q1',
            status: 'answered',
            faqId: policy.faqId,
            evidenceQuote: '这段原文不在该候选里',
            answer: '充电器丢失按配件缺失处理，退款时扣除相应金额。'
          });
        }
        return undefined;
      }
    );
    const generate = vi.fn(async (): Promise<DeepSeekGeneration> => ({ status: 'insufficient_evidence' }));
    const localTemp = tempCatalog(fixture());
    const localApp = jointApp(localTemp.catalog, { generate, streamPolicy });
    try {
      const result = await ask(localApp, 'L1 单次续航几小时，退货手续费是多少？');
      expect(result.body.status).toBe('answered');
      if (result.body.status !== 'answered') return;
      // 无效引文不发布，但被丢弃的事项必须留下限制说明。
      expect(result.body.answer).not.toContain('配件缺失');
      expect(result.body.answer).not.toContain('扣除相应金额');
      expect(result.body.answer).toMatch(/另有事项本轮未给出可核验的结论/u);
      expect(result.body.answer.match(/另有事项本轮未给出可核验的结论/gu)).toHaveLength(1);
    } finally {
      await localApp.close();
      localTemp.cleanup();
    }
  });

  it('只有商品句被引文核验拒绝时不追加政策缺口说明（P1）', async () => {
    const streamPolicy = vi.fn(
      async (input: MultiGenerationInput, onItem: (item: MultiGenerationItem) => void) => {
        const policy = input.items[0]?.candidates.find((candidate) =>
          candidate.faqId.startsWith('faq-'));
        if (policy) {
          onItem({
            id: 'q1',
            status: 'answered',
            faqId: policy.faqId,
            evidenceQuote: policy.excerpt,
            answer: '退货商品应保持完好，配件、赠品及原包装齐全。'
          });
        }
        const spec = input.items[0]?.candidates.find(
          (candidate) => candidate.faqId === 'product:l1:spec'
        );
        if (spec) {
          onItem({
            id: 'q1',
            status: 'answered',
            faqId: spec.faqId,
            evidenceQuote: '充电盒 1 个',
            answer: 'L1 的防水等级为 IPX4。'
          });
        }
        return undefined;
      }
    );
    const generate = vi.fn(async (): Promise<DeepSeekGeneration> => ({ status: 'insufficient_evidence' }));
    const localTemp = tempCatalog(fixture());
    const localApp = jointApp(localTemp.catalog, { generate, streamPolicy });
    try {
      const result = await ask(localApp, 'L1 单次续航几小时，退货手续费是多少？');
      expect(result.body.status).toBe('answered');
      if (result.body.status !== 'answered') return;
      // 政策已核验、商品事实由模板逐字给出，被拒的商品句不属于政策缺口。
      expect(result.body.answer).toContain('退货商品应保持完好');
      expect(result.body.answer).not.toContain('IPX4');
      expect(result.body.answer).not.toMatch(/关于政策条件|另有事项|未给出可核验/u);
    } finally {
      await localApp.close();
      localTemp.cleanup();
    }
  });

  it('目录版本/指纹失配时商品问答不可用（P2）', async () => {
    const localTemp = tempCatalog(fixture());
    const dir = tempDir('product-tampered-');
    const tamperedPath = join(dir, 'tampered.db');
    copyFileSync(localTemp.dbPath, tamperedPath);
    tamperCatalog(tamperedPath, ["UPDATE meta SET value = '2020-01-01' WHERE key = 'version'"]);
    const broken = openProductCatalog(tamperedPath);
    const localApp = jointApp(broken);
    try {
      expect(broken.problems.length).toBeGreaterThan(0);
      const result = await ask(localApp, 'L1 的原装配件有哪些？');
      expect(result.body.status).toBe('insufficient_evidence');
      if (result.body.status !== 'insufficient_evidence') return;
      expect(result.body.message).toMatch(/暂不可用/u);
    } finally {
      await localApp.close();
      broken.close();
      localTemp.cleanup();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('两侧证据都缺时返回证据不足终态，不返回无出处答复（P4）', async () => {
    const empty = tempCatalog({
      version: '2026-12-14.1',
      products: [{ skuId: 'l1', name: 'L1', model: 'L1', category: '耳机' }]
    });
    const noPolicy = vi.fn(async (): Promise<DeepSeekGeneration> => ({ status: 'insufficient_evidence' }));
    const localApp = jointApp(empty.catalog, { generate: noPolicy });
    try {
      const result = await ask(localApp, QUESTION);
      expect(result.body.status).toBe('insufficient_evidence');
      if (result.body.status !== 'insufficient_evidence') return;
      expect(result.body).not.toHaveProperty('answer');
      expect(result.body).not.toHaveProperty('source');
    } finally {
      await localApp.close();
      empty.cleanup();
    }
  });

  it('政策侧证据不足时仍说明已核实的商品事实与限制', async () => {
    const noPolicy = vi.fn(async (): Promise<DeepSeekGeneration> => ({ status: 'insufficient_evidence' }));
    start({ generate: noPolicy });
    try {
      const result = await ask(app, QUESTION);
      expect(result.statusCode).toBe(200);
      expect(result.body.status).toBe('answered');
      if (result.body.status !== 'answered') return;
      expect(result.body.answer).toContain('USB-C 充电线');
      expect(result.body.answer).toMatch(/政策|退货|限制|不足/u);
      const sources = result.body.sources ?? [result.body.source];
      expect(sources.every((source) => source.kind === 'product')).toBe(true);
    } finally {
      await stop();
    }
  });

  it('SSE 终态与 JSON 使用同一双出处答复，且无业务写入', async () => {
    start();
    try {
      const json = await ask(app, QUESTION);
      const sseResponse = await app.inject({
        method: 'POST',
        url: '/api/chat/stream',
        headers: { ...HEADERS, accept: 'text/event-stream' },
        payload: { question: QUESTION }
      });
      expect(sseResponse.statusCode).toBe(200);
      const events = sseResponse.body
        .split('\n')
        .filter((line) => line.startsWith('data: '))
        .map((line) => JSON.parse(line.slice(6)));
      const final = events.find((event) => event.type === 'final');
      expect(final).toBeDefined();
      expect(final.response).toEqual(json.body);
      expect(sseResponse.body).not.toMatch(/business\.exchange_confirm|business\.return_submit/u);
    } finally {
      await stop();
    }
  });
});

const STREAM_HEADERS = {
  ...HEADERS,
  accept: 'text/event-stream',
  'x-shopcare-answer-stream': '1'
};

interface ParsedStreamEvent {
  type: string;
  text?: string;
  response?: ChatResponse;
}

function parsedEvents(body: string): ParsedStreamEvent[] {
  return body
    .split('\n')
    .filter((line) => line.startsWith('data: '))
    .map((line) => JSON.parse(line.slice(6)) as ParsedStreamEvent);
}

/** 捕获实际入模名单的生成替身：只按政策候选作答，保证商品事实由用例先行陈述。 */
function capturingGeneration(): {
  generate: DeepSeekGenerator;
  inputs: Array<Array<{ faqId: string; excerpt: string }>>;
} {
  const inputs: Array<Array<{ faqId: string; excerpt: string }>> = [];
  const generate: DeepSeekGenerator = {
    generate: vi.fn(
      async ({
        candidates
      }: {
        candidates: ReadonlyArray<{ faqId: string; excerpt: string }>;
      }): Promise<DeepSeekGeneration> => {
        inputs.push(candidates.map((candidate) => ({ ...candidate })));
        const entry =
          candidates.find((candidate) => candidate.faqId === 'faq-return-condition') ??
          candidates.find((candidate) => candidate.faqId.startsWith('faq-'));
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
  return { generate, inputs };
}

describe('4.3 同一轮的商品证据与政策证据', () => {
  it.each([
    ['policy', undefined, 10],
    ['product_policy_qa', undefined, 5],
    ['policy', 5, 5],
    ['product_policy_qa', 10, 10]
  ] as const)('%s 对照参数 %s 时精排 %i 条，末位候选可升至第一且生成预算不变', async (intent, override, size) => {
    const temp = tempCatalog(fixture());
    const { generate, inputs } = capturingGeneration();
    const pool: string[] = [];
    const app = buildApp({
      config: {
        chatMode: 'deepseek',
deepseekApiKey: 'sk-server-test',
databasePath: ':memory:',
        policyAnswerChain: 'simplified',
retrievalStrategy: 'rrf-rerank'
      },
      handoffClassifier: { classify: async () => intent },
      productCatalog: temp.catalog,
      generate,
      ...(override === undefined ? {} : { rerankCandidatePool: override }),
      embeddingClient: {
        model: 'pool-size-fixture',
dimensions: 2,
        embed: async (texts) => texts.map(() => [1, 0])
      },
      rerankClient: {
        model: 'last-to-first',
        rank: async (_query, documents) => {
          pool.push(...documents.map((text) => FAQ_CORPUS.find((entry) => entry.excerpt === text)!.id));
          return documents.map((_text, index) => ({ index, relevance: (index + 1) / 10 }));
        }
      }
    });
    try {
      const response = await ask(app, intent === 'policy' ? '退货商品的包装要求和退款到账时间分别是什么？' : QUESTION);
      expect(response.statusCode).toBe(200);
      expect(pool).toHaveLength(size);
      expect(inputs).toHaveLength(1);
      const policyIds = inputs[0]!.map((entry) => entry.faqId).filter((id) => id.startsWith('faq-'));
      expect(policyIds).toEqual(pool.reverse().slice(0, intent === 'policy' ? 5 : 3));
    } finally {
      await app.close();
      temp.cleanup();
    }
  });

  it.each([3, 4])('退货条件排第 %i 时，联合答复只使用精排原序前三条和两片商品证据', async (position) => {
    const temp = tempCatalog(fixture());
    const { generate, inputs } = capturingGeneration();
    const expected: string[] = [];
    const app = jointApp(temp.catalog, generate, {
      rerankClient: {
        model: 'joint-order',
        rank: async (_query, documents) => {
          // 固定退货条件在截断点两侧，验证业务关键词不会把第三名挤掉或把第四名提上来。
          const ids = documents.map((text) => FAQ_CORPUS.find((entry) => entry.excerpt === text)!.id);
          expected.push(...ids.filter((id) => id !== 'faq-return-condition').reverse());
          expected.splice(position - 1, 0, 'faq-return-condition');
          return ids.map((id, index) => ({ index, relevance: 1 - expected.indexOf(id) / 10 }));
        }
      }
    });
    try {
      const result = await ask(app, QUESTION);
      expect(result.statusCode).toBe(200);
      expect(result.body.status).toBe('answered');
      expect(inputs).toHaveLength(1);

      const ids = inputs[0]!.map((candidate) => candidate.faqId);
      const productIds = ids.filter((id) => id.startsWith('product:'));
      const policyIds = ids.filter((id) => id.startsWith('faq-'));
      expect(productIds).toEqual(['product:l1:spec', 'product:l1:accessories']);
      expect(expected).toHaveLength(5);
      expect(policyIds).toEqual(expected.slice(0, 3));
      expect(ids).toHaveLength(5);

      if (result.body.status !== 'answered') return;
      // 正文稳定陈述两类商品事实，规格换行改为分号，配件不再重复「原装配件：」。
      expect(result.body.answer).toContain('L1的规格：型号：L1；单次续航：6 小时');
      expect(result.body.answer).toContain('L1的原装配件：充电盒 1 个、USB-C 充电线 1 根。');
      expect(result.body.answer).not.toContain('原装配件：原装配件：');

      const sources = result.body.sources ?? [result.body.source];
      const productSources = sources.filter((source) => source.kind === 'product');
      const policySources = sources.filter((source) => (source.kind ?? 'faq') === 'faq');
      expect(productSources.map((source) => source.version)).toEqual([
        temp.version,
        temp.version
      ]);
      expect(policySources.length).toBeGreaterThanOrEqual(1);
      expect(policySources.some((source) => source.id === 'faq-return-condition')).toBe(position === 3);
      expect(policySources.every((source) => source.version === FAQ_CORPUS_VERSION)).toBe(true);
    } finally {
      await app.close();
      temp.cleanup();
    }
  });

  it('切换目录版本后，单问模板与联合答复商品出处都只来自新版本', async () => {
    const vA = tempCatalog(fixture());
    const vB = tempCatalog({
      ...fixture(),
      version: '2026-12-15.1',
      specs: fixture().specs?.map((spec) =>
        (spec.skuId === 'l1' && spec.key === 'battery-life'
          ? { ...spec, value: '7' }
          : spec))
    });
    const appA = jointApp(vA.catalog, generationFromCandidates(), { intent: 'product_qa' });
    const appB = jointApp(vB.catalog, generationFromCandidates(), { intent: 'product_qa' });
    const jointB = jointApp(vB.catalog, generationFromCandidates());
    const jointA = jointApp(vA.catalog, generationFromCandidates());
    try {
      const singleB = await ask(appB, 'L1 的续航多久？');
      expect(singleB.body.status).toBe('answered');
      if (singleB.body.status !== 'answered') return;
      expect(singleB.body.answer).toContain('目录版本 2026-12-15.1');
      expect(singleB.body.answer).toContain('单次续航：7 小时');
      expect(singleB.body.answer).not.toContain('2026-12-14.1');

      const singleA = await ask(appA, 'L1 的续航多久？');
      expect(singleA.body.status).toBe('answered');
      if (singleA.body.status !== 'answered') return;
      expect(singleA.body.answer).toContain('目录版本 2026-12-14.1');
      expect(singleA.body.answer).toContain('单次续航：6 小时');

      const jointResult = await ask(jointB, QUESTION);
      expect(jointResult.body.status).toBe('answered');
      if (jointResult.body.status !== 'answered') return;
      const sources = jointResult.body.sources ?? [jointResult.body.source];
      const productSources = sources.filter((source) => source.kind === 'product');
      expect(productSources.map((source) => source.version)).toEqual(['2026-12-15.1', '2026-12-15.1']);
      expect(jointResult.body.answer).toContain('单次续航：7 小时');
      expect(jointResult.body.answer).not.toContain('2026-12-14.1');

      const jointOld = await ask(jointA, QUESTION);
      expect(jointOld.body.status).toBe('answered');
      if (jointOld.body.status !== 'answered') return;
      const oldSources = jointOld.body.sources ?? [jointOld.body.source];
      expect(
        oldSources
          .filter((source) => source.kind === 'product')
          .every((source) => source.version === '2026-12-14.1')
      ).toBe(true);
    } finally {
      await appA.close();
      await appB.close();
      await jointA.close();
      await jointB.close();
      vA.cleanup();
      vB.cleanup();
    }
  });

  it('带流式头时已核验正文逐段先于终态，增量拼接与终态逐字一致', async () => {
    const temp = tempCatalog(fixture());
    const streamPolicy = vi.fn(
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
    );
    const generate = vi.fn(async (): Promise<DeepSeekGeneration> => ({ status: 'insufficient_evidence' }));
    const app = jointApp(temp.catalog, { generate, streamPolicy });
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/api/chat/stream',
        headers: STREAM_HEADERS,
        payload: { question: QUESTION }
      });
      expect(response.statusCode).toBe(200);
      expect(streamPolicy).toHaveBeenCalledTimes(1);
      expect(generate).not.toHaveBeenCalled();

      const events = parsedEvents(response.body);
      const deltas = events.filter((event) => event.type === 'answer_delta');
      const finalIndex = events.findIndex((event) => event.type === 'final');
      expect(deltas.length).toBeGreaterThan(0);
      expect(events.map((event) => event.type).lastIndexOf('answer_delta')).toBeLessThan(finalIndex);
      const final = events[finalIndex]!;
      expect(final.response?.status).toBe('answered');
      if (final.response?.status !== 'answered') return;
      expect(deltas.map((event) => event.text ?? '').join('')).toEqual(final.response.answer);
      expect(final.response.answer).toContain('L1的规格：');
      expect(final.response.answer).toContain('L1的原装配件：');
      expect(final.response.answer).toContain('商品保持完好且配件齐全时');
    } finally {
      await app.close();
      temp.cleanup();
    }
  });

  it('跨型号或不在本轮候选的引文不发布，只保留有据的商品事实与限制', async () => {
    for (const fake of [
      { faqId: 'product:l1-pro:accessories', quote: '磁吸充电线 1 根。' },
      { faqId: 'faq-return-condition', quote: '磁吸充电线 1 根。' }
    ]) {
      const temp = tempCatalog(fixture());
      const generate: DeepSeekGenerator = {
        generate: vi.fn(
          async (): Promise<DeepSeekGeneration> => ({
            status: 'answered',
            faqId: fake.faqId,
            evidenceQuote: fake.quote,
            answer: 'L1 的原装配件包括磁吸充电线，可正常退货。'
          })
        )
      };
      const app = jointApp(temp.catalog, generate);
      try {
        const result = await ask(app, QUESTION);
        expect(result.body.status).toBe('answered');
        if (result.body.status !== 'answered') continue;
        expect(result.body.answer).not.toContain('磁吸充电线');
        expect(result.body.answer).toContain('L1的原装配件：');
        expect(result.body.answer).toMatch(/无法确认|政策依据不足|未给出可核验/u);
        const sources = result.body.sources ?? [result.body.source];
        expect(sources.every((source) => source.kind === 'product')).toBe(true);
      } finally {
        await app.close();
        temp.cleanup();
      }
    }
  });

  it('问候与联合答复期间订单状态与退货提交数不变', async () => {
    const temp = tempCatalog(fixture());
    const repository = createSqliteDemoRepository({ databasePath: ':memory:' });
    const db = repository.database as DatabaseSync;
    const snapshot = () => ({
      orders: db
        .prepare('SELECT status, COUNT(*) AS count FROM demo_orders GROUP BY status ORDER BY status')
        .all(),
      returns: Number(
        (db.prepare('SELECT COUNT(*) AS count FROM return_applications').get() as { count: number })
          .count
      )
    });
    const app = jointApp(temp.catalog, generationFromCandidates(), { repository });
    try {
      const before = snapshot();
      await ask(app, '你好');
      await ask(app, QUESTION);
      await ask(app, '签收后几天内可以退货？');
      expect(snapshot()).toEqual(before);
    } finally {
      await app.close();
      repository.close();
      temp.cleanup();
    }
  });
});

/** 联合问答精排轨迹（#135 / task 2.1）：成功与沿用融合顺序都必须能解释。 */
describe('商品与政策联合问答的精排轨迹', () => {
  function spansOf(records: readonly TraceRecord[], name: string): TraceSpanRecord[] {
    return records.flatMap((record) => record.spans ?? []).filter((span) => span.name === name);
  }

  /** 双路召回的向量替身：没有它时路线先因"向量适配器未配置"降级，掩盖精排原因。 */
  const embedding: EmbeddingClient = {
    model: 'joint-trace-stub',
    dimensions: 4,
    embed: async (inputs) => inputs.map((text) => (text.includes('退货') ? [0, 0, 1, 0] : [1, 0, 0, 0]))
  };

  function jointTracedApp(
    catalog: ProductCatalog,
    generate: DeepSeekGenerator,
    records: TraceRecord[],
    rerankClient?: RerankClient,
    strategy = 'rrf-rerank'
  ) {
    return buildApp({
      config: {
        chatMode: 'deepseek',
deepseekApiKey: 'sk-server-test',
databasePath: ':memory:',
        policyAnswerChain: 'simplified',
retrievalStrategy: strategy as never,
traceMode: 'local'
      },
      handoffClassifier: { classify: vi.fn(async () => 'product_policy_qa' as const) },
      productCatalog: catalog,
      generate,
      embeddingClient: embedding,
      ...(rerankClient ? { rerankClient } : {}),
      tracer: createRecordingTracer({ sink: { record: (record) => records.push(record) } })
    });
  }

  it('精排成功：记录用时、前后名次与真实入模名单', async () => {
    const temp = tempCatalog(fixture());
    const { generate, inputs } = capturingGeneration();
    const records: TraceRecord[] = [];
    const app = jointTracedApp(temp.catalog, generate, records, {
      model: 'reverse-order',
      rank: async (_query, documents) => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return documents.map((_text, index) => ({ index, relevance: (index + 1) / 10 }));
      }
    });
    try {
      const result = await ask(app, QUESTION);
      expect(result.body.status).toBe('answered');

      const reranks = spansOf(records, 'retrieval.rerank');
      expect(reranks).toHaveLength(1);
      const rerank = reranks[0]!;
      expect(rerank.attributes.applied).toBe(true);
      expect(rerank.attributes.reason).toBeUndefined();
      const before = rerank.attributes.beforeIds as string[];
      const after = rerank.attributes.afterIds as string[];
      expect(before.length).toBeGreaterThan(0);
      // 精排只处理融合后的预算池；成功时这一池的名次被反转，未入池的候选不在 afterIds。
      expect(after).toEqual([...before.slice(0, after.length)].reverse());
      expect(after).not.toEqual(before.slice(0, after.length));
      expect(rerank.durationMs).toBeGreaterThan(0);
      expect(rerank.attributes.scoresById).toBeUndefined();

      // 入模名单按实际送入生成器的内容记录。导出白名单只对政策 ID 放行，
      // 因此轨迹里看到的是实际入模的政策条款，商品 ID 由商品出处单独给出。
      const selection = spansOf(records, 'evidence.selection')[0]!;
      expect(selection.attributes.modelInputCandidateIds).toEqual(
        inputs[0]!.map((candidate) => candidate.faqId).filter((id) => id.startsWith('faq-'))
      );
      expect(selection.attributes.modelInputCandidateIds).toHaveLength(3);
    } finally {
      await app.close();
      temp.cleanup();
    }
  });

  it('精排超时：沿用融合顺序，记录用时、降级原因与未变的名次', async () => {
    const temp = tempCatalog(fixture());
    const { generate, inputs } = capturingGeneration();
    const records: TraceRecord[] = [];
    const app = jointTracedApp(temp.catalog, generate, records, {
      model: 'timeout-stub',
      rank: async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        throw new Error('timeout');
      }
    });
    try {
      const result = await ask(app, QUESTION);
      expect(result.body.status).toBe('answered');

      const reranks = spansOf(records, 'retrieval.rerank');
      expect(reranks).toHaveLength(1);
      const rerank = reranks[0]!;
      expect(rerank.attributes.applied).toBe(false);
      expect(rerank.attributes.reason).toBe('timeout');
      const before = rerank.attributes.beforeIds as string[];
      const after = rerank.attributes.afterIds as string[];
      expect(before.length).toBeGreaterThan(0);
      // 超时沿用融合顺序：精排池内名次不变，仍是 before 的前若干条。
      expect(after).toEqual(before.slice(0, after.length));
      expect(rerank.durationMs).toBeGreaterThan(0);

      // 降级原因也出现在检索段；入模名单就是实际送给生成器的内容。
      expect(spansOf(records, 'retrieval.candidates')[0]!.attributes.reason).toBe('timeout');
      const selection = spansOf(records, 'evidence.selection')[0]!;
      expect(selection.attributes.modelInputCandidateIds).toEqual(
        inputs[0]!.map((candidate) => candidate.faqId).filter((id) => id.startsWith('faq-'))
      );
    } finally {
      await app.close();
      temp.cleanup();
    }
  });

  it('未进入精排时不补造 retrieval.rerank', async () => {
    const temp = tempCatalog(fixture());
    const records: TraceRecord[] = [];
    const app = jointTracedApp(
      temp.catalog,
      generationFromCandidates(),
      records,
      undefined,
      'vector'
    );
    try {
      const result = await ask(app, QUESTION);
      expect(result.body.status).toBe('answered');
      expect(spansOf(records, 'retrieval.rerank')).toHaveLength(0);
    } finally {
      await app.close();
      temp.cleanup();
    }
  });
});
