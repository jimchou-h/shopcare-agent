import { describe, expect, it } from 'vitest';
import { buildApp, type BuildAppOptions } from '../src/server/app';
import type { ServerConfig } from '../src/server/config';
import type { EmbeddingClient } from '../src/server/faq/vector';
import type { RerankClient } from '../src/server/faq/hybrid';
import type { ChatResponse } from '../src/shared/chat';
import { FAQ_CORPUS } from '../src/server/faq/corpus';
import type { RetrievalObservation } from '../src/server/chat/retrieval-route';

async function ask(
  question: string,
  config: Record<string, unknown>,
  clients: { embeddingClient?: EmbeddingClient; rerankClient?: RerankClient } = {}
) {
  const appConfig: ServerConfig = { chatMode: 'preset', retrievalStrategy: 'rrf', ...config };
  const options: BuildAppOptions = { config: appConfig, ...clients };
  const app = buildApp(options);
  const response = await app.inject({
    method: 'POST',
    url: '/api/chat',
    payload: { question }
  });
  expect(response.statusCode).toBe(200);
  return response.json<ChatResponse>();
}

const embedding: EmbeddingClient = {
  model: 'fake',
  dimensions: 4,
  embed: async (inputs) =>
    inputs.map((text) => {
      if (!text.includes('换货')) return [0, 0, 1, 0];
      return text.includes('期限') || text.includes('几天') ? [1, 0, 0, 0] : [0, 1, 0, 0];
    })
};

const rerank: RerankClient = {
  model: 'fake-rerank',
  rank: async (_query, documents) =>
    documents.map((_document, index) => ({ index, relevance: documents.length - index }))
};

describe('混合策略问答入口', () => {
  it('退款条款被重排到第一时，退货期限问题仍引用期限条款', async () => {
    const refund = FAQ_CORPUS.find((entry) => entry.id === 'faq-return-refund')!;
    const deadline = FAQ_CORPUS.find((entry) => entry.id === 'faq-return-window')!;
    const observations: RetrievalObservation[] = [];
    const app = buildApp({
      config: { chatMode: 'preset', retrievalStrategy: 'rrf-rerank', databasePath: ':memory:' },
      embeddingClient: {
        model: 'return-policy-fixture',
        dimensions: 4,
        embed: async (inputs) => inputs.map((text) => {
          if (text.includes('退货') && text.includes('期限')) return [1, 0, 0, 0];
          if (text.includes('退货') && text.includes('退款')) return [0.9, 0.1, 0, 0];
          return [0, 0, 1, 0];
        })
      },
      rerankClient: {
        model: 'return-policy-fixture',
        rank: async (_query, documents) => documents.map((document, index) => {
          if (document === refund.excerpt) return { index, relevance: 1 };
          return { index, relevance: document === deadline.excerpt ? 0.9 : 0.1 };
        })
      },
      observeRoute: (observation) => observations.push(observation)
    });
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/api/chat',
        payload: { question: '退货期限是多久？' }
      });

      expect(response.statusCode).toBe(200);
      expect(observations[0]).toMatchObject({ route: 'rrf-rerank', degraded: false });
      expect(observations[0]?.candidates.slice(0, 2)).toEqual([refund.id, deadline.id]);
      expect(response.json<ChatResponse>()).toMatchObject({
        status: 'answered',
        answer: deadline.answer,
        source: { id: deadline.id }
      });
    } finally {
      await app.close();
    }
  });

  it('RRF 从双路召回得到带原文出处的答复', async () => {
    let embedCalls = 0;
    const client: EmbeddingClient = {
      ...embedding,
      embed: async (inputs) => {
        embedCalls += 1;
        return embedding.embed(inputs);
      }
    };
    const response = await ask('换货期限是多久？', {}, { embeddingClient: client });
    expect(embedCalls).toBeGreaterThan(0);
    expect(response.status).toBe('answered');
    if (response.status !== 'answered') return;
    expect(response.source?.id).toBe('faq-exchange-window');
    expect(response.source?.excerpt).toContain('7 天内');
  });

  it('重排开关可关闭；开启时调用重排适配器', async () => {
    let rankCalls = 0;
    const spy: RerankClient = {
      ...rerank,
      rank: async (query, documents) => {
        rankCalls += 1;
        return rerank.rank(query, documents);
      }
    };
    await ask('换货期限是多久？', { rerankEnabled: true }, { embeddingClient: embedding, rerankClient: spy });
    expect(rankCalls).toBeGreaterThan(0);

    let offCalls = 0;
    const off: RerankClient = {
      ...rerank,
      rank: async (query, documents) => {
        offCalls += 1;
        return rerank.rank(query, documents);
      }
    };
    await ask('换货期限是多久？', { rerankEnabled: false }, { embeddingClient: embedding, rerankClient: off });
    expect(offCalls).toBe(0);
  });

  it('向量或重排失败时仍由 BM25 路线给出带出处答复', async () => {
    const failing: EmbeddingClient = {
      ...embedding,
      embed: async () => {
        throw new Error('down');
      }
    };
    const response = await ask('收到货几天内可以换货', {}, { embeddingClient: failing });
    expect(response.status).toBe('answered');
    if (response.status !== 'answered') return;
    expect(response.source?.id).toBe('faq-exchange-window');
  });

  it('无凭证部署时 RRF 退化为规则路线，仍可启动并回答', async () => {
    const response = await ask('换货期限是多久？', {});
    expect(response.status).toBe('answered');
    if (response.status !== 'answered') return;
    expect(response.source?.id).toBe('faq-exchange-window');
  });
});
