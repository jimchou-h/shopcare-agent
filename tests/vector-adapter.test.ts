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
    const upstream = { ok: false, status: 400 };
    const fetchImpl = async () => upstream as never;
    const client = createSiliconFlowEmbeddings({ apiKey: 'sk-test', fetchImpl });
    await expect(client.embed(['测试'])).rejects.toMatchObject({ reason: 'unavailable' });
  });

  it('批量响应乱序但序号完整唯一时按序号绑定向量', async () => {
    const fetchImpl = async (_url: string, init: { body: string }) => {
      const request = JSON.parse(init.body) as { input: string[] };
      // 供应商允许乱序返回；序号是唯一可靠的绑定依据。
      const data = request.input
        .map((_text, index) => ({ index, embedding: [index + 1, index + 2] }))
        .reverse();
      const response = { ok: true, json: async () => ({ data }) };
      return response as never;
    };
    const client = createSiliconFlowEmbeddings({ apiKey: 'sk-test', fetchImpl: fetchImpl as never });
    await expect(client.embed(['条款甲', '条款乙'])).resolves.toEqual([
      [1, 2],
      [2, 3]
    ]);
  });

  it.each([
    ['序号缺失', [{ index: 0, embedding: [1, 2] }, { embedding: [9, 9] }]],
    ['序号重复', [{ index: 0, embedding: [1, 2] }, { index: 0, embedding: [2, 3] }]],
    ['序号越界', [{ index: 0, embedding: [1, 2] }, { index: 2, embedding: [2, 3] }]]
  ])('%s 时拒绝整批响应，不用补零冒充向量', async (_label, data) => {
    const fetchImpl = async () => {
      const response = { ok: true, json: async () => ({ data }) };
      return response as never;
    };
    const client = createSiliconFlowEmbeddings({ apiKey: 'sk-test', fetchImpl });
    await expect(client.embed(['条款甲', '条款乙'])).rejects.toMatchObject({
      reason: 'invalid_response'
    });
  });
});
