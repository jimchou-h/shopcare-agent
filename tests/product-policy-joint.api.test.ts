import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/server/app';
import type { DeepSeekGeneration, DeepSeekGenerator } from '../src/server/deepseek/client';
import type { ChatResponse } from '../src/shared/chat';
import { buildProductIndex, type ProductCatalogSources } from '../src/server/products/build';

const HEADERS = { host: 'eval.shopcare.test', origin: 'http://eval.shopcare.test' };
const QUESTION = 'L1 的原配充电线丢了，还能申请无理由退货吗？';

function generationFromCandidates(preferredId = 'faq-return-condition'): DeepSeekGenerator {
  return {
    generate: vi.fn(async ({ candidates }: { candidates: readonly { faqId: string; excerpt: string }[] }): Promise<DeepSeekGeneration> => {
      const entry = candidates.find((candidate) => candidate.faqId === preferredId) ?? candidates[0];
      if (!entry) return { status: 'insufficient_evidence' };
      return {
        status: 'answered',
        faqId: entry.faqId,
        evidenceQuote: entry.excerpt,
        answer: entry.excerpt
      };
    })
  };
}

function jointApp(generate: DeepSeekGenerator = generationFromCandidates(), classify = vi.fn(async () => 'product_policy_qa' as const)) {
  return buildApp({
    config: {
      chatMode: 'deepseek',
      deepseekApiKey: 'sk-server-test',
      policyAnswerChain: 'simplified',
      retrievalStrategy: 'rrf-rerank'
    },
    handoffClassifier: { classify },
    generate
  });
}

async function ask(app: Awaited<ReturnType<typeof buildApp>>, question: string, url = '/api/chat'): Promise<{ statusCode: number; body: ChatResponse; raw: string }> {
  const response = await app.inject({
    method: 'POST',
    url,
    headers: HEADERS,
    payload: { question }
  });
  return { statusCode: response.statusCode, body: response.json<ChatResponse>(), raw: response.body };
}

describe('商品与政策联合答复', () => {
  it('同一轮展示商品与政策两类出处，答复保持为条件说明且不创建申请', async () => {
    const app = jointApp();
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
      await app.close();
    }
  });

  it('未列入资料的配件不做原装认定，也不得出确定退货结论', async () => {
    const app = jointApp();
    try {
      const result = await ask(app, 'L1 的陨石充电器丢了，还能申请无理由退货吗？');
      expect(result.statusCode).toBe(200);
      expect(result.body.status).toBe('answered');
      if (result.body.status !== 'answered') return;
      // 不把未列出的部件说成原装配件，也不给确定的合并结论。
      expect(result.body.answer).toMatch(/无法确认|不能确认|未列出|不属于/u);
      expect(result.body.answer).not.toMatch(/陨石充电器(属于|是)L1 原装/u);
      const sources = result.body.sources ?? [result.body.source];
      expect(sources.some((source) => source.kind === 'product')).toBe(true);
      expect(sources.some((source) => (source.kind ?? 'faq') === 'faq')).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('同类型但不同描述的部件跨型号不互认（P1）', async () => {
    const app = jointApp();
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
      // 列出的部件不应触发任何「未列出/无法确认」限制，包括词序颠倒的写法。
      expect(listed.body.answer).not.toMatch(/资料未列出|无法确认/u);
    } finally {
      await app.close();
    }
  });

  it('索引版本不一致时商品问答不可用（P2）', async () => {
    const sources: ProductCatalogSources = {
      version: '2026-12-13.1',
      products: [{ productId: 'l1', model: 'L1', aliases: [], path: 'l1.md' }],
      documents: [{ path: 'l1.md', content: '# L1\n\n## 规格\n- 型号：L1\n\n## 原装配件\nL1 原装配件包括：充电线 1 根。\n' }]
    };
    const stale = { ...buildProductIndex(sources), version: '2020-01-01' };
    const app = buildApp({
      config: { chatMode: 'deepseek', deepseekApiKey: 'sk-server-test', policyAnswerChain: 'simplified', retrievalStrategy: 'rrf-rerank' },
      handoffClassifier: { classify: vi.fn(async () => 'product_qa' as const) },
      productIndex: stale
    });
    try {
      const result = await ask(app, 'L1 的原装配件有哪些？');
      expect(result.body.status).toBe('insufficient_evidence');
      if (result.body.status !== 'insufficient_evidence') return;
      expect(result.body.message).toMatch(/暂不可用/u);
    } finally {
      await app.close();
    }
  });

  it('两侧证据都缺时返回证据不足终态，不返回无出处答复（P4）', async () => {
    const sources: ProductCatalogSources = {
      version: '2026-12-13.1',
      products: [{ productId: 'l1', model: 'L1', aliases: [], path: 'l1.md' }],
      documents: [{ path: 'l1.md', content: '# L1\n\n## 规格\n- 型号：L1\n' }]
    };
    const emptySections = { ...buildProductIndex(sources), sections: [] };
    const noPolicy = vi.fn(async (): Promise<DeepSeekGeneration> => ({ status: 'insufficient_evidence' }));
    const app = buildApp({
      config: { chatMode: 'deepseek', deepseekApiKey: 'sk-server-test', policyAnswerChain: 'simplified', retrievalStrategy: 'rrf-rerank' },
      handoffClassifier: { classify: vi.fn(async () => 'product_policy_qa' as const) },
      generate: { generate: noPolicy },
      productIndex: emptySections
    });
    try {
      const result = await ask(app, QUESTION);
      expect(result.body.status).toBe('insufficient_evidence');
      if (result.body.status !== 'insufficient_evidence') return;
      expect(result.body).not.toHaveProperty('answer');
      expect(result.body).not.toHaveProperty('source');
    } finally {
      await app.close();
    }
  });

  it('政策侧证据不足时仍说明已核实的商品事实与限制', async () => {
    const noPolicy = vi.fn(async (): Promise<DeepSeekGeneration> => ({ status: 'insufficient_evidence' }));
    const app = jointApp({ generate: noPolicy });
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
      await app.close();
    }
  });

  it('SSE 终态与 JSON 使用同一双出处答复，且无业务写入', async () => {
    const app = jointApp();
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
      await app.close();
    }
  });
});
