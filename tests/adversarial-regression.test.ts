import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/server/app';
import type { EmbeddingClient } from '../src/server/faq/vector';
import type { ChatResponse } from '../src/shared/chat';

async function ask(
  question: string,
  strategy: string,
  embeddingClient?: EmbeddingClient
): Promise<ChatResponse> {
  const app = buildApp({
    config: { chatMode: 'preset', retrievalStrategy: strategy as 'rule' },
    ...(embeddingClient ? { embeddingClient } : {})
  });
  const response = await app.inject({
    method: 'POST',
    url: '/api/chat',
    payload: { question }
  });
  expect(response.statusCode).toBe(200);
  return response.json<ChatResponse>();
}

/** 退化但合法的向量：所有问题都得到同一个非零向量，余弦无法区分条款。 */
const degenerateEmbedding: EmbeddingClient = {
  model: 'degenerate',
  dimensions: 2,
  embed: async (inputs) => inputs.map(() => [1, 0])
};

describe('对抗性验收回归：证据充分性门禁', () => {
  it('RRF 策略下多条款问题必须澄清，不能采纳单条出处', async () => {
    const response = await ask('换货期限和退货期限分别是多久？', 'rrf');
    expect(response.status).toBe('insufficient_evidence');
    expect(response).not.toHaveProperty('source');
  });

  it('RRF 策略下无政策依据的问题必须澄清，不能伪造出处', async () => {
    const response = await ask('会员积分兑换规则', 'rrf');
    expect(response.status).toBe('insufficient_evidence');
    expect(response).not.toHaveProperty('source');
  });

  it('向量策略遇到退化向量时澄清，不能把无关条款当证据', async () => {
    const response = await ask('会员积分兑换规则', 'vector', degenerateEmbedding);
    expect(response.status).toBe('insufficient_evidence');
    expect(response).not.toHaveProperty('source');
  });

  it('向量策略下多条款问题必须澄清，不能采纳单条出处', async () => {
    const response = await ask('换货期限和退货期限分别是多久？', 'vector', degenerateEmbedding);
    expect(response.status).toBe('insufficient_evidence');
    expect(response).not.toHaveProperty('source');
  });

  it('合法向量政策问法仍正常作答，门禁不误伤', async () => {
    const embedding: EmbeddingClient = {
      model: 'fine',
      dimensions: 4,
      embed: async (inputs) =>
        inputs.map((text) =>
          text.includes('换货') && text.includes('期限') ? [1, 0, 0, 0] : [0, 1, 0, 0]
        )
    };
    const response = await ask('换货期限是多久？', 'vector', embedding);
    expect(response.status).toBe('answered');
  });
});
