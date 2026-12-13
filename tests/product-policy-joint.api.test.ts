import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/server/app';
import type { DeepSeekGeneration, DeepSeekGenerator } from '../src/server/deepseek/client';
import type { ChatResponse } from '../src/shared/chat';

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
