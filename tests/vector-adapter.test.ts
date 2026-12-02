import { describe, expect, it } from 'vitest';
import { createSiliconFlowEmbeddings } from '../src/server/faq/vector';

describe('硅基流动 Embeddings 适配器请求体', () => {
  it('默认不发送 dimensions，避免固定维度模型返回 400', async () => {
    let body: Record<string, unknown> = {};
    const fetchImpl = async (_url: string, init: { body: string }) => {
      body = JSON.parse(init.body) as Record<string, unknown>;
      return {
        ok: true,
        json: async () => ({ data: [{ index: 0, embedding: [0.1, 0.2] }] })
      };
    };
    const client = createSiliconFlowEmbeddings({ apiKey: 'sk-test', fetchImpl: fetchImpl as never });
    // 替身返回 2 维，声明 dimensions=2 让索引校验口径一致（这里只关心请求体）。
    const result = await client.embed(['测试']);
    expect(result).toHaveLength(1);
    expect(body).not.toHaveProperty('dimensions');
    expect(body).toMatchObject({ model: 'BAAI/bge-large-zh-v1.5', encoding_format: 'float' });
  });

  it('显式声明 dimensions 时才发送给上游', async () => {
    let body: Record<string, unknown> = {};
    const fetchImpl = async (_url: string, init: { body: string }) => {
      body = JSON.parse(init.body) as Record<string, unknown>;
      return {
        ok: true,
        json: async () => ({ data: [{ index: 0, embedding: [0.1, 0.2] }] })
      };
    };
    const client = createSiliconFlowEmbeddings({
      apiKey: 'sk-test',
      dimensions: 2,
      fetchImpl: fetchImpl as never
    });
    await client.embed(['测试']);
    expect(body.dimensions).toBe(2);
  });

  it('上游 400 归类为 unavailable 并触发降级', async () => {
    const fetchImpl = async () => ({ ok: false, status: 400 }) as never;
    const client = createSiliconFlowEmbeddings({ apiKey: 'sk-test', fetchImpl });
    await expect(client.embed(['测试'])).rejects.toMatchObject({ reason: 'unavailable' });
  });
});
