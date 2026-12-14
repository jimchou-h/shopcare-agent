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
import { FAQ_CORPUS_VERSION } from '../src/server/faq/corpus';
import { openProductCatalog, type ProductCatalog } from '../src/server/products/catalog';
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
        candidates: readonly { faqId: string; excerpt: string }[];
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

  it('未列入资料的配件不做原装认定，也不得出确定退货结论', async () => {
    start();
    try {
      const result = await ask(app, 'L1 的陨石充电器丢了，还能申请无理由退货吗？');
      expect(result.statusCode).toBe(200);
      expect(result.body.status).toBe('answered');
      if (result.body.status !== 'answered') return;
      expect(result.body.answer).toMatch(/无法确认|不能确认|未列出|不属于/u);
      expect(result.body.answer).not.toMatch(/陨石充电器(属于|是)L1 原装/u);
      const sources = result.body.sources ?? [result.body.source];
      expect(sources.some((source) => source.kind === 'product')).toBe(true);
      expect(sources.some((source) => (source.kind ?? 'faq') === 'faq')).toBe(true);
    } finally {
      await stop();
    }
  });

  it('同类型但不同描述的部件跨型号不互认（P1）', async () => {
    start();
    try {
      const cases = [
        'L1 Pro 的 USB-C 充电线丢了，还能申请无理由退货吗？',
        'L1 的磁吸充电线丢了，还能申请无理由退货吗？',
        'L1 的记忆海绵耳塞丢了，还能申请无理由退货吗？'
      ];
      for (const question of cases) {
        const result = await ask(app, question);
        expect(result.body.status).toBe('answered');
        if (result.body.status !== 'answered') continue;
        expect(result.body.answer).toMatch(/无法确认|未列出|不能据此判断/u);
      }
      // 本型号确实列出的部件仍给确定答复，不误伤。
      const listed = await ask(app, 'L1 的 USB-C 充电线丢了，还能申请无理由退货吗？');
      expect(listed.body.status).toBe('answered');
      if (listed.body.status !== 'answered') return;
      expect(listed.body.answer).not.toMatch(/资料未列出|无法确认/u);
    } finally {
      await stop();
    }
  });

  it('目录版本/指纹失配时商品问答不可用（P2）', async () => {
    const temp = tempCatalog(fixture());
    const dir = tempDir('product-tampered-');
    const tamperedPath = join(dir, 'tampered.db');
    copyFileSync(temp.dbPath, tamperedPath);
    tamperCatalog(tamperedPath, ["UPDATE meta SET value = '2020-01-01' WHERE key = 'version'"]);
    const broken = openProductCatalog(tamperedPath);
    const app = jointApp(broken);
    try {
      expect(broken.problems.length).toBeGreaterThan(0);
      const result = await ask(app, 'L1 的原装配件有哪些？');
      expect(result.body.status).toBe('insufficient_evidence');
      if (result.body.status !== 'insufficient_evidence') return;
      expect(result.body.message).toMatch(/暂不可用/u);
    } finally {
      await app.close();
      broken.close();
      temp.cleanup();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('两侧证据都缺时返回证据不足终态，不返回无出处答复（P4）', async () => {
    const empty = tempCatalog({
      version: '2026-12-14.1',
      products: [{ skuId: 'l1', name: 'L1', model: 'L1', category: '耳机' }]
    });
    const noPolicy = vi.fn(async (): Promise<DeepSeekGeneration> => ({ status: 'insufficient_evidence' }));
    const app = jointApp(empty.catalog, { generate: noPolicy });
    try {
      const result = await ask(app, QUESTION);
      expect(result.body.status).toBe('insufficient_evidence');
      if (result.body.status !== 'insufficient_evidence') return;
      expect(result.body).not.toHaveProperty('answer');
      expect(result.body).not.toHaveProperty('source');
    } finally {
      await app.close();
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
  inputs: { faqId: string; excerpt: string }[][];
} {
  const inputs: { faqId: string; excerpt: string }[][] = [];
  const generate: DeepSeekGenerator = {
    generate: vi.fn(
      async ({
        candidates
      }: {
        candidates: readonly { faqId: string; excerpt: string }[];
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
  it('商品规格与配件两片同时入模，政策留三条预算，只生成一次', async () => {
    const temp = tempCatalog(fixture());
    const { generate, inputs } = capturingGeneration();
    const app = jointApp(temp.catalog, generate);
    try {
      const result = await ask(app, QUESTION);
      expect(result.statusCode).toBe(200);
      expect(result.body.status).toBe('answered');
      expect(inputs).toHaveLength(1);

      const ids = inputs[0]!.map((candidate) => candidate.faqId);
      const productIds = ids.filter((id) => id.startsWith('product:'));
      const policyIds = ids.filter((id) => id.startsWith('faq-'));
      expect(productIds).toEqual(['product:l1:spec', 'product:l1:accessories']);
      expect(policyIds.length).toBeGreaterThanOrEqual(1);
      expect(policyIds.length).toBeLessThanOrEqual(3);
      expect(productIds).toHaveLength(2);
      expect(ids.length).toBeLessThanOrEqual(5);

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
        spec.skuId === 'l1' && spec.key === 'battery-life'
          ? { ...spec, value: '7' }
          : spec
      )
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
