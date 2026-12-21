import { describe, expect, it, vi } from 'vitest';
import { answerChatQuestion } from '../src/server/policy/answer-question';
import type { EmbeddingClient } from '../src/server/faq/vector';
import type { DeepSeekGeneration, DeepSeekGenerator } from '../src/server/deepseek/client';

const embedding: EmbeddingClient = {
  model: 'fake',
  dimensions: 4,
  embed: async (inputs) =>
    inputs.map((text) => {
      if (text.includes('换货') && text.includes('期限')) return [1, 0, 0, 0];
      if (text.includes('换货')) return [0, 1, 0, 0];
      return [0, 0, 1, 0];
    })
};

const generation: DeepSeekGeneration = {
  status: 'answered',
  faqId: 'faq-exchange-window',
  evidenceQuote: '7 天内',
  answer: '自签收起 7 天内可申请换货。'
};

describe('DeepSeek 生成模式使用配置的检索策略', () => {
  it('配置 bm25 时模型收到 BM25 召回的候选，而非旧规则候选', async () => {
    const generate = vi.fn().mockResolvedValue(generation);
    const generator: DeepSeekGenerator = { generate };
    await answerChatQuestion('收到货几天内可以换货', {
      mode: 'deepseek',
      strategy: 'bm25',
      generate: generator
    });
    expect(generate).toHaveBeenCalledTimes(1);
    const ids = generate.mock.calls[0]![0].candidates.map((candidate: { faqId: string }) => candidate.faqId);
    expect(ids).toContain('faq-exchange-window');
  });

  it('配置 rrf 时调用向量适配器，融合候选进入模型请求', async () => {
    const generate = vi.fn().mockResolvedValue(generation);
    let embedCalls = 0;
    const client: EmbeddingClient = {
      ...embedding,
      embed: async (inputs) => {
        embedCalls += 1;
        return embedding.embed(inputs);
      }
    };
    const generator: DeepSeekGenerator = { generate };
    await answerChatQuestion('换货期限是多久？', {
      mode: 'deepseek',
      strategy: 'rrf',
      embeddingClient: client,
      generate: generator
    });
    expect(embedCalls).toBeGreaterThan(0);
    const ids = generate.mock.calls[0]![0].candidates.map((candidate: { faqId: string }) => candidate.faqId);
    expect(ids).toContain('faq-exchange-window');
  });

  it('无策略时保持旧规则选证据行为', async () => {
    const generate = vi.fn().mockResolvedValue(generation);
    const generator: DeepSeekGenerator = { generate };
    await answerChatQuestion('换货期限是多久？', {
      mode: 'deepseek',
      generate: generator
    });
    const ids = generate.mock.calls[0]![0].candidates.map((candidate: { faqId: string }) => candidate.faqId);
    expect(ids).toContain('faq-exchange-window');
  });
});
