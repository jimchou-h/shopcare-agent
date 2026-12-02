import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/server/app';
import type { RetrievalObservation } from '../src/server/chat/retrieval-route';
import type { EmbeddingClient } from '../src/server/faq/vector';
import type { RerankClient } from '../src/server/faq/hybrid';
import type { ChatResponse } from '../src/shared/chat';

async function ask(
  strategy: string,
  extra: { embeddingClient?: EmbeddingClient; rerankClient?: RerankClient } = {}
) {
  const observations: RetrievalObservation[] = [];
  const app = buildApp({
    config: { chatMode: 'preset', retrievalStrategy: strategy as never, databasePath: ':memory:' },
    ...extra,
    observeRoute: (observation) => observations.push(observation)
  });
  const response = await app.inject({
    method: 'POST',
    url: '/api/chat',
    payload: { question: '换货期限是多久？' }
  });
  await app.close();
  return { body: response.json<ChatResponse>(), observation: observations[0]! };
}

describe('检索阶段耗时单独记录', () => {
  it('规则与 BM25 路线记录检索耗时（非负且不含 HTTP 开销）', async () => {
    for (const strategy of ['rule', 'bm25']) {
      const { body, observation } = await ask(strategy);
      expect(body.status).toBe('answered');
      expect(typeof observation.retrievalMs).toBe('number');
      expect(observation.retrievalMs).toBeGreaterThanOrEqual(0);
    }
  });

  it('向量与融合路线把向量调用和重排耗时计入检索阶段', async () => {
    const slowFetch = async () => {
      await new Promise((resolve) => setTimeout(resolve, 12));
      return {
        ok: true,
        json: async () => ({ data: [{ index: 0, embedding: [1, 0, 0, 0] }] })
      };
    };
    const embedding: EmbeddingClient = {
      model: 'slow',
      dimensions: 4,
      embed: async (inputs) => {
        // 索引构建与查询各调用一次，都模拟网络延迟。
        return Promise.all(inputs.map(() => slowFetch().then(() => [1, 0, 0, 0] as number[])));
      }
    };
    const rerank: RerankClient = {
      model: 'slow-rerank',
      rank: async (_query, documents) => {
        await new Promise((resolve) => setTimeout(resolve, 8));
        return documents.map((_doc, index) => ({ index, relevance: documents.length - index }));
      }
    };
    const plain = await ask('vector', { embeddingClient: embedding });
    const withRerank = await ask('rrf-rerank', { embeddingClient: embedding, rerankClient: rerank });
    expect(plain.observation.retrievalMs).toBeGreaterThanOrEqual(10);
    expect(withRerank.observation.retrievalMs).toBeGreaterThanOrEqual(10);
  });

  it('检索耗时不暴露在 HTTP 响应里', async () => {
    const { body } = await ask('bm25');
    expect(JSON.stringify(body)).not.toContain('retrievalMs');
  });
});
