import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/server/app';
import { answerChatQuestion } from '../src/server/policy/answer-question';
import type { DeepSeekGeneration, DeepSeekGenerator } from '../src/server/deepseek/client';
import type { EmbeddingClient } from '../src/server/faq/vector';
import type { ChatResponse } from '../src/shared/chat';

/** 模型替身故意选中"退货"条款，模拟融合候选混入不适用条款的情况。 */
const wrongTopicGeneration: DeepSeekGeneration = {
  status: 'answered',
  faqId: 'faq-return-window',
  evidenceQuote: '7 天内',
  answer: '顾客自签收商品之日起 7 天内可以申请无理由退货。'
};

describe('生成模式的主题适用性校验', () => {
  it('交给模型的候选不含与问题主题不符的条款', async () => {
    const generate = vi.fn().mockResolvedValue(wrongTopicGeneration);
    const generator: DeepSeekGenerator = { generate };
    await answerChatQuestion('换货期限是多久？', {
      mode: 'deepseek',
      strategy: 'bm25',
      generate: generator
    });
    const candidates = generate.mock.calls[0]![0].candidates as Array<{ faqId: string }>;
    expect(candidates.map((candidate) => candidate.faqId)).not.toContain('faq-return-window');
  });

  it('即使模型选中不适用条款，API 也不返回退货答案', async () => {
    const generator: DeepSeekGenerator = {
      generate: vi.fn().mockResolvedValue(wrongTopicGeneration)
    };
    const app = buildApp({
      config: { chatMode: 'deepseek', retrievalStrategy: 'bm25', databasePath: ':memory:' },
      generate: generator
    });
    const response = await app.inject({
      method: 'POST',
      url: '/api/chat',
      payload: { question: '换货期限是多久？' }
    });
    expect(response.statusCode).toBe(200);
    const body = response.json<ChatResponse>();
    if (body.status === 'answered') {
      expect(body.source?.id).not.toBe('faq-return-window');
      expect(body.answer).not.toContain('无理由退货');
    } else {
      expect(body.status).toBe('insufficient_evidence');
    }
    await app.close();
  });

  it('融合策略下模型选错条款也不通过校验', async () => {
    const embedding: EmbeddingClient = {
      model: 'fake',
      dimensions: 4,
      embed: async (inputs) =>
        inputs.map((text) =>
          (text.includes('换货') && text.includes('期限') ? [1, 0, 0, 0] : [0, 1, 0, 0]))
    };
    const generate = vi.fn().mockResolvedValue(wrongTopicGeneration);
    const generator: DeepSeekGenerator = { generate };
    await answerChatQuestion('换货期限是多久？', {
      mode: 'deepseek',
      strategy: 'rrf',
      embeddingClient: embedding,
      generate: generator
    });
    // 校验失败会走降级，不能返回退货正文。
    const secondGenerator: DeepSeekGenerator = {
      generate: vi.fn().mockResolvedValue(wrongTopicGeneration)
    };
    const result = await answerChatQuestion('换货期限是多久？', {
      mode: 'deepseek',
      strategy: 'rrf',
      embeddingClient: embedding,
      generate: secondGenerator
    });
    if (result.status === 'answered') {
      expect(result.source.id).not.toBe('faq-return-window');
      expect(result.answer).not.toContain('无理由退货');
    }
  });
});
