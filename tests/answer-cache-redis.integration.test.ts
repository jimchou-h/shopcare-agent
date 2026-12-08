import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/server/app';
import { createRedisAnswerCacheStore } from '../src/server/chat/redis-answer-cache';
import type {
  DeepSeekGeneration,
  DeepSeekGenerator,
  EvidenceCandidate
} from '../src/server/deepseek/client';
import type { IntentClassifier } from '../src/server/chat/handoff';
import { FAQ_CORPUS } from '../src/server/faq/corpus';
import type { EmbeddingClient } from '../src/server/faq/vector';
import type { RerankClient, RerankResult } from '../src/server/faq/hybrid';
import type { ChatResponse } from '../src/shared/chat';

/**
 * 真实 Redis 对照：只在显式提供 `ANSWER_CACHE_TEST_URL` 时运行。
 *
 * 日常测试用内存替身；这里的冷、暖与断连恢复对照由部署者在受控环境执行，
 * 与固定样例的回归结果分开呈现。
 */
const redisUrl = process.env.ANSWER_CACHE_TEST_URL;
const describeRedis = redisUrl ? describe : describe.skip;

const returnWindow = FAQ_CORPUS.find((entry) => entry.id === 'faq-return-window')!;
const generation: DeepSeekGeneration = {
  status: 'answered',
  faqId: returnWindow.id,
  evidenceQuote: returnWindow.excerpt,
  answer: returnWindow.answer
};
const question = '退货期限是多久？';

function generator(): DeepSeekGenerator {
  return {
    generate: vi.fn(async (_input: { question: string; candidates: readonly EvidenceCandidate[] }) => generation)
  };
}

const embeddingClient: EmbeddingClient = {
  model: 'test-embedding',
  dimensions: 4,
  embed: vi.fn(async (inputs) => inputs.map(() => [1, 0, 0, 0]))
};

const rerankClient: RerankClient = {
  model: 'test-reranker',
  rank: vi.fn(async (_q: string, docs: readonly string[]) =>
    docs.map((_d: string, index: number): RerankResult => ({ index, relevance: 0.9 }))
  )
};

const classifier: IntentClassifier = {
  classify: vi.fn(async () => 'policy' as const)
};

async function ask(app: Awaited<ReturnType<typeof buildApp>>, q = question) {
  const response = await app.inject({ method: 'POST', url: '/api/chat', payload: { question: q } });
  return response.json() as ChatResponse;
}

describeRedis('真实 Redis 缓存对照', () => {
  it('冷请求生成、暖请求命中，断开与恢复都不影响正常答复', async () => {
    const store = createRedisAnswerCacheStore(redisUrl!);
    const gen = generator();
    const app = buildApp({
      config: {
        chatMode: 'deepseek',
        deepseekApiKey: 'sk-test',
        retrievalStrategy: 'rrf-rerank',
        policyAnswerChain: 'simplified',
        rerankEnabled: true,
        databasePath: ':memory:',
        answerCache: {
          enabled: true,
          url: redisUrl!,
          ttlMs: 600_000,
          timeoutMs: 100,
          namespace: `test-${Date.now()}`
        }
      },
      generate: gen,
      embeddingClient,
      rerankClient,
      handoffClassifier: classifier,
      answerCacheStore: store
    });
    try {
      expect(await store.ready()).toBe(true);
      const cold = await ask(app);
      expect(cold.status).toBe('answered');
      expect(gen.generate).toHaveBeenCalledTimes(1);
      const warm = await ask(app);
      expect(warm).toEqual(cold);
      expect(gen.generate).toHaveBeenCalledTimes(1);

      // 断连期间走原 C 链路，仍能拿到有效答复。
      await store.close();
      const afterClose = await ask(app);
      expect(afterClose.status).toBe('answered');
      expect(gen.generate).toHaveBeenCalledTimes(2);
    } finally {
      await app.close();
      await store.close().catch(() => undefined);
    }
  });
});
