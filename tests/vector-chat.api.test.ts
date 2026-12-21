import { describe, expect, it } from 'vitest';
import { buildApp, type BuildAppOptions } from '../src/server/app';
import type { ServerConfig } from '../src/server/config';
import type { EmbeddingClient } from '../src/server/faq/vector';
import type { ChatResponse } from '../src/shared/chat';

async function ask(question: string, config: Record<string, unknown>, embeddingClient?: EmbeddingClient) {
  const appConfig: ServerConfig = { chatMode: 'preset', retrievalStrategy: 'vector', ...config };
  const options: BuildAppOptions = {
    config: appConfig,
    ...(embeddingClient ? { embeddingClient } : {})
  };
  const app = buildApp(options);
  const response = await app.inject({
    method: 'POST',
    url: '/api/chat',
    payload: { question }
  });
  expect(response.statusCode).toBe(200);
  return response.json<ChatResponse>();
}

const fakeEmbedding: EmbeddingClient = {
  model: 'fake-embedding',
  dimensions: 4,
  embed: async (inputs) =>
    inputs.map((text) => {
      // 四维分别对应换货期限 / 换货其它 / 退货 / 其它，替身可区分同类条款。
      if (text.includes('换货') && (text.includes('期限') || text.includes('几天'))) {
        return [1, 0, 0, 0];
      }
      if (text.includes('换货')) return [0, 1, 0, 0];
      if (text.includes('退货')) return [0, 0, 1, 0];
      return [0, 0, 0, 1];
    })
};

describe('向量策略问答入口', () => {
  it('配置向量策略且有适配器时确实调用向量适配器并返回带出处答复', async () => {
    let called = 0;
    const client: EmbeddingClient = {
      ...fakeEmbedding,
      embed: async (inputs) => {
        called += 1;
        return fakeEmbedding.embed(inputs);
      }
    };
    const response = await ask('换货期限是多久？', {}, client);
    expect(called).toBeGreaterThan(0);
    expect(response.status).toBe('answered');
    if (response.status !== 'answered') return;
    expect(response.source?.id).toBe('faq-exchange-window');
    expect(response.mode).toBe('preset');
  });

  it('未提供凭证或适配器时降级到 BM25，仍给出带出处答复', async () => {
    const response = await ask('收到货几天内可以换货', {});
    expect(response.status).toBe('answered');
    if (response.status !== 'answered') return;
    expect(response.source?.id).toBe('faq-exchange-window');
  });

  it('向量服务失败时降级，不把错误暴露为 500', async () => {
    let called = 0;
    const failing: EmbeddingClient = {
      model: 'failing',
      dimensions: 3,
      embed: async () => {
        called += 1;
        throw new Error('upstream down');
      }
    };
    const response = await ask('换货期限是多久？', {}, failing);
    expect(called).toBeGreaterThan(0);
    expect(response.status).toBe('answered');
    if (response.status !== 'answered') return;
    expect(response.source?.id).toBe('faq-exchange-window');
  });

  it('向量无证据时澄清，不伪造出处', async () => {
    const noEvidence: EmbeddingClient = {
      model: 'zero',
      dimensions: 4,
      embed: async (inputs) => inputs.map(() => [0, 0, 0, 0])
    };
    const response = await ask('会员积分兑换规则', {}, noEvidence);
    expect(response.status).toBe('insufficient_evidence');
    expect(response).not.toHaveProperty('source');
  });
});
