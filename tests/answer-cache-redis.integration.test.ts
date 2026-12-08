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
import { createRecordingTracer, type SupportTracer, type TraceRecord } from '../src/server/tracing';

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
  it('真实 Redis 冷/暖对照记录命中率、耗时与模型调用数，断开后恢复仍可命中', async () => {
    const store = createRedisAnswerCacheStore(redisUrl!);
    const gen = generator();
    const namespace = `integration-${Date.now()}`;
    const observed: Array<{ label: string; totalMs: number; modelCalls: number; cacheHit: boolean }> = [];
    const records: TraceRecord[] = [];
    const tracer: SupportTracer = createRecordingTracer({ sink: { record: (row) => records.push(row) } });
    const modelCalls = () => (gen.generate as ReturnType<typeof vi.fn>).mock.calls.length;
    const build = (answerCacheStore: ReturnType<typeof createRedisAnswerCacheStore>) =>
      buildApp({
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
            namespace
          }
        },
        generate: gen,
        embeddingClient,
        rerankClient,
        handoffClassifier: classifier,
        answerCacheStore,
        tracer
      });
    const measure = async (label: string, app: Awaited<ReturnType<typeof build>>, expectedCalls: number) => {
      const before = modelCalls();
      const started = performance.now();
      const response = await ask(app);
      const totalMs = performance.now() - started;
      const calls = modelCalls() - before;
      // 命中与否以实际模型调用数判定，与断言和汇总共用同一份计数。
      observed.push({ label, totalMs, modelCalls: calls, cacheHit: calls === 0 });
      expect(response.status).toBe('answered');
      expect(calls).toBe(expectedCalls);
      return response;
    };

    const app = build(store);
    try {
      expect(await store.ready()).toBe(true);
      const cold = await measure('cold', app, 1);
      const warm = await measure('warm', app, 0);
      expect(warm).toEqual(cold);

      // 断连：读未就绪按未命中走 C，答复仍有效。
      await store.close();
      const before = records.length;
      await measure('disconnected', app, 1);
      const disconnectedReasons = records
        .slice(before)
        .flatMap((row) => row.spans.filter((span) => span.name === 'cache.lookup').map((span) => span.attributes.reason));
      // 断连要记缓存不可用，不能混进普通未命中。
      expect(disconnectedReasons).toContain('cache_unavailable');
      expect(disconnectedReasons).not.toContain('cache_miss');

      // 恢复：新连接连上同一实例与命名空间，已写入的条目重新命中。
      const recovered = createRedisAnswerCacheStore(redisUrl!);
      expect(await recovered.ready()).toBe(true);
      const app2 = build(recovered);
      try {
        const afterRecovery = await measure('recovered', app2, 0);
        expect(afterRecovery).toEqual(cold);
      } finally {
        await app2.close();
        await recovered.close().catch(() => undefined);
      }

      // 命中率由实测调用数计算；受控输出只含汇总，不含问句、答复正文或连接地址。
      const warmRequests = observed.filter((row) => row.label === 'warm' || row.label === 'recovered');
      const hits = warmRequests.filter((row) => row.cacheHit).length;
      console.log(
        JSON.stringify({
          namespace,
          hitRate: `${hits}/${warmRequests.length}`,
          observations: observed.map((row) => ({
            label: row.label,
            totalMs: Number(row.totalMs.toFixed(3)),
            modelCalls: row.modelCalls,
            cacheHit: row.cacheHit
          }))
        })
      );
    } finally {
      await app.close();
      await store.close().catch(() => undefined);
    }
  });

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
