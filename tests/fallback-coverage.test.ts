import { describe, expect, it, vi } from 'vitest';
import { answerChatQuestion } from '../src/server/chat/answer-question';
import { buildApp } from '../src/server/app';
import { DeepSeekError } from '../src/server/deepseek/client';
import { FAQ_CORPUS, type FaqEntry } from '../src/server/faq/corpus';

const HOST = 'fallback.shopcare.test';
const QUESTION = '退货时原包装和赠品需要保持什么状态？';

function corpusWith(answer: string, excerpt: string): readonly FaqEntry[] {
  return FAQ_CORPUS.map((entry) =>
    entry.id === 'faq-return-condition' ? { ...entry, answer, excerpt } : entry
  );
}

function refusingGenerator() {
  return {
    generate: vi.fn(async (): Promise<{ status: 'insufficient_evidence' }> => ({
      status: 'insufficient_evidence'
    }))
  };
}

describe('#43 完整回退文案', () => {
  it('结论漏掉所问对象时，用覆盖全部对象的已核验原文摘录作答', async () => {
    const generate = refusingGenerator();
    const answer = await answerChatQuestion(QUESTION, {
      mode: 'deepseek',
      strategy: 'rule',
      answerChain: 'candidate',
      corpus: corpusWith(
        '商品应保持完好，配件齐全。',
        '退货商品需保持完好，配件、赠品及原包装齐全。'
      ),
      generate,
      shadowIntent: { enabled: true, profile: 'simplified' }
    });

    expect(generate.generate).toHaveBeenCalledTimes(1);
    expect(answer).toMatchObject({
      status: 'answered',
      mode: 'fallback',
      source: { id: 'faq-return-condition' }
    });
    if (answer.status === 'answered') {
      expect(answer.answer).toContain('原包装');
      expect(answer.answer).toContain('赠品');
    }
  });

  it('已核验原文也缺对象时保持证据不足，不臆造政策', async () => {
    const answer = await answerChatQuestion(QUESTION, {
      mode: 'deepseek',
      strategy: 'rule',
      answerChain: 'candidate',
      corpus: corpusWith(
        '商品应保持完好，配件齐全。',
        '退货商品需保持完好，原包装齐全。'
      ),
      generate: refusingGenerator(),
      shadowIntent: { enabled: true, profile: 'simplified' }
    });

    expect(answer.status).toBe('insufficient_evidence');
  });

  it('上游超时成功回退时，HTTP 仍拿到完整文案且轨迹保留上游故障', async () => {
    const spans: Array<{ name: string; attributes: Record<string, unknown> }> = [];
    const app = buildApp({
      config: {
        chatMode: 'deepseek',
        retrievalStrategy: 'rule',
        policyAnswerChain: 'candidate',
        databasePath: ':memory:'
      },
      generate: {
        generate: async () => {
          throw new DeepSeekError('timeout');
        }
      },
      shadowIntent: { enabled: true, profile: 'simplified' },
      tracer: {
        mode: 'local',
        start: () => ({
          enabled: true,
          traceId: 'fallback-trace',
          setAttribute: () => undefined,
          addSpan: (name: string, attributes: Record<string, unknown>) => {
            spans.push({ name, attributes });
          },
          end: () => undefined
        }),
        shutdown: async () => undefined
      },
      rateLimit: { limit: 100_000, windowMs: 60_000 }
    });
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/api/chat',
        headers: { host: HOST, origin: `http://${HOST}` },
        payload: { question: QUESTION }
      });
      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body).toMatchObject({ status: 'answered', mode: 'fallback' });
      expect(body.status === 'answered' && body.answer).toContain('原包装');
      expect(body.status === 'answered' && body.answer).toContain('赠品');
      expect(spans).toContainEqual(
        expect.objectContaining({
          name: 'generation.answer',
          attributes: expect.objectContaining({ status: 'error', reason: 'timeout' })
        })
      );
    } finally {
      await app.close();
    }
  });
});
