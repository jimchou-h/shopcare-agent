import { afterEach, describe, expect, it, vi } from 'vitest';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { buildApp } from '../src/server/app.js';
import type { RetrievalObservation } from '../src/server/chat/retrieval-route.js';
import type { DeepSeekGenerator } from '../src/server/deepseek/client.js';

const question = '换货期限是多久？';

function finalResponse(body: string) {
  return body.split('\n')
    .filter((line) => line.startsWith('data: '))
    .map((line) => JSON.parse(line.slice(6)))
    .find((entry) => entry.type === 'final')?.response;
}

describe('在线检索熔断', () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([false, true])('文档编码 503 时 JSON 与 SSE 共享同一降级槽位（开启 %s）', async (enabled) => {
    let outbound = 0;
    const upstream = createServer((request, response) => {
      outbound += 1;
      request.resume();
      response.writeHead(503).end();
    });
    upstream.listen(0, '127.0.0.1');
    await once(upstream, 'listening');
    const address = upstream.address();
    if (!address || typeof address === 'string') throw new Error('应取得本机 HTTP 地址');
    const fetchUpstream = fetch;
    vi.stubGlobal('fetch', (_url: RequestInfo | URL, request?: RequestInit) =>
      fetchUpstream(`http://127.0.0.1:${address.port}/embeddings`, request));
    const observations: RetrievalObservation[] = [];
    const app = buildApp({
      config: {
        chatMode: 'preset',
        retrievalStrategy: 'rrf',
        databasePath: ':memory:',
        siliconFlowApiKey: 'test-siliconflow-credential'
      },
      serviceCircuit: enabled ? { now: () => 0 } : false,
      observeRoute: (route) => observations.push(route)
    });
    try {
      for (const url of ['/api/chat', '/api/chat/stream', '/api/chat', '/api/chat/stream']) {
        const response = await app.inject({ method: 'POST', url, payload: { question } });
        expect(response.statusCode).toBe(200);
        const body = url.endsWith('/stream') ? finalResponse(response.body) : response.json();
        expect(body).toMatchObject({ status: 'answered', source: { id: 'faq-exchange-window' } });
      }
      expect(outbound).toBe(enabled ? 3 : 4);
      expect(observations).toHaveLength(4);
      expect(observations.every((entry) => entry.route === 'rrf-fallback-bm25' && entry.degraded)).toBe(true);
    } finally {
      await app.close();
      await new Promise<void>((complete, fail) => {
        upstream.close((error) => { if (error) fail(error); else complete(); });
      });
    }
  });

  it.each(['query_embed', 'rerank'] as const)('%s 的 429 只停止本操作，引用仍由当前候选支持', async (failure) => {
    const outbound = { document_embed: 0, query_embed: 0, rerank: 0 };
    const fetchUpstream: typeof fetch = async (url, request) => {
      if (String(url).endsWith('/rerank')) {
        outbound.rerank += 1;
        return new Response(null, { status: 429 });
      }
      const { input } = JSON.parse(String(request?.body)) as { input: string[] };
      const operation = input.length === 1 ? 'query_embed' : 'document_embed';
      outbound[operation] += 1;
      if (failure === operation) return new Response(null, { status: 429 });
      const embedding = Array.from({ length: 1024 }, (_value, index) => (index === 0 ? 1 : 0));
      return Response.json({ data: input.map((_text, index) => ({ index, embedding })) });
    };
    vi.stubGlobal('fetch', fetchUpstream);
    const observations: RetrievalObservation[] = [];
    const app = buildApp({
      config: {
        chatMode: 'preset',
        retrievalStrategy: failure === 'query_embed' ? 'rrf' : 'rrf-rerank',
        rerankEnabled: failure === 'rerank',
        databasePath: ':memory:',
        siliconFlowApiKey: 'test-siliconflow-credential'
      },
      serviceCircuit: { now: () => 0 },
      observeRoute: (route) => observations.push(route)
    });
    try {
      for (let i = 0; i < 4; i += 1) {
        const response = await app.inject({ method: 'POST', url: '/api/chat', payload: { question } });
        expect(response.json()).toMatchObject({ status: 'answered', source: { id: 'faq-exchange-window' } });
      }
      expect(outbound).toEqual(failure === 'query_embed'
        ? { document_embed: 4, query_embed: 3, rerank: 0 }
        : { document_embed: 4, query_embed: 4, rerank: 3 });
      const route = failure === 'query_embed' ? 'rrf-fallback-bm25' : 'rrf-rerank-fallback-rrf';
      expect(observations.map((entry) => entry.route)).toEqual(Array(4).fill(route));
      expect(observations.at(-1)?.candidates).toEqual(observations[0]?.candidates);
    } finally {
      await app.close();
    }
  });

  it('降级入模证据与显式 BM25 一致，短路时仍拒绝名单外引用', async () => {
    const fetchUpstream = vi.fn(async () => new Response(null, { status: 503 }));
    vi.stubGlobal('fetch', fetchUpstream);
    const modelInputs: string[][] = [];
    let invalidCitation = false;
    const generate: DeepSeekGenerator = {
      async generate({ candidates }) {
        modelInputs.push(candidates.map((entry) => entry.faqId));
        const target = candidates.find((entry) => entry.faqId === 'faq-exchange-window');
        if (!target) return { status: 'insufficient_evidence' };
        return {
          status: 'answered',
          faqId: invalidCitation ? 'faq-restricted-unknown' : target.faqId,
          evidenceQuote: target.excerpt,
          answer: '请在符合政策条件时按换货期限办理。'
        };
      }
    };
    const setup = (strategy: 'bm25' | 'rrf') => buildApp({
      config: {
        chatMode: 'deepseek',
        policyAnswerChain: 'simplified',
        retrievalStrategy: strategy,
        deepseekApiKey: 'test-model-credential',
        siliconFlowApiKey: 'test-retrieval-credential',
        databasePath: ':memory:'
      },
      handoffClassifier: { classify: async () => 'policy' },
      generate,
      serviceCircuit: { now: () => 0 }
    });
    const baseline = setup('bm25');
    const protectedApp = setup('rrf');
    const ask = (app: ReturnType<typeof setup>) => app.inject({ method: 'POST', url: '/api/chat', payload: { question } });
    try {
      expect((await ask(baseline)).json()).toMatchObject({ status: 'answered', source: { id: 'faq-exchange-window' } });
      for (let i = 0; i < 3; i += 1) {
        expect((await ask(protectedApp)).json()).toMatchObject({ status: 'answered', source: { id: 'faq-exchange-window' } });
      }
      invalidCitation = true;
      expect((await ask(protectedApp)).json()).toMatchObject({ status: 'insufficient_evidence' });
      expect(fetchUpstream).toHaveBeenCalledTimes(3);
      expect(modelInputs).toEqual(Array(5).fill(modelInputs[0]));
    } finally {
      await protectedApp.close();
      await baseline.close();
    }
  });
});
