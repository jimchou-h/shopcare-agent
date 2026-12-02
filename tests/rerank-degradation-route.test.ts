import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/server/app';
import type { EmbeddingClient } from '../src/server/faq/vector';
import type { RerankClient } from '../src/server/faq/hybrid';
import type { RetrievalObservation } from '../src/server/chat/retrieval-route';
import type { ChatResponse } from '../src/shared/chat';

const embedding: EmbeddingClient = {
  model: 'fake',
  dimensions: 4,
  embed: async (inputs) =>
    inputs.map((text) =>
      text.includes('换货') && text.includes('期限') ? [1, 0, 0, 0] : [0, 1, 0, 0]
    )
};

const failingRerank: RerankClient = {
  model: 'failing',
  rank: async () => {
    throw new Error('rerank service down');
  }
};

describe('重排失败的路线判定', () => {
  it('向量成功但重排抛错时，route 标记降级为 rrf-rerank-fallback-rrf', async () => {
    const observations: RetrievalObservation[] = [];
    const app = buildApp({
      config: {
        chatMode: 'preset',
        retrievalStrategy: 'rrf-rerank',
        databasePath: ':memory:'
      },
      embeddingClient: embedding,
      rerankClient: failingRerank,
      observeRoute: (observation) => observations.push(observation)
    });
    const response = await app.inject({
      method: 'POST',
      url: '/api/chat',
      payload: { question: '换货期限是多久？' }
    });
    expect(response.statusCode).toBe(200);
    const body = response.json<ChatResponse>();
    // 先收窄到 answered 分支再读 source，避免 TS2339。
    expect(body.status).toBe('answered');
    if (body.status !== 'answered') {
      await app.close();
      return;
    }
    expect(body.source.id).toBe('faq-exchange-window');
    expect(observations).toHaveLength(1);
    expect(observations[0]!.route).toBe('rrf-rerank-fallback-rrf');
    expect(observations[0]!.degraded).toBe(true);
    expect(observations[0]!.reason).toContain('rerank service down');
    await app.close();
  });

  it('重排成功但候选截断（顺序未变）仍记为完整 rrf-rerank', async () => {
    const observations: RetrievalObservation[] = [];
    const identityRerank: RerankClient = {
      model: 'identity',
      rank: async (_query, documents) =>
        documents.map((_doc, index) => ({ index, relevance: documents.length - index }))
    };
    const app = buildApp({
      config: { chatMode: 'preset', retrievalStrategy: 'rrf-rerank', databasePath: ':memory:' },
      embeddingClient: embedding,
      rerankClient: identityRerank,
      observeRoute: (observation) => observations.push(observation)
    });
    await app.inject({
      method: 'POST',
      url: '/api/chat',
      payload: { question: '换货期限是多久？' }
    });
    expect(observations[0]!.route).toBe('rrf-rerank');
    expect(observations[0]!.degraded).toBe(false);
    await app.close();
  });
});
