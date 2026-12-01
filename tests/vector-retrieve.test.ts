import { describe, expect, it } from 'vitest';
import { loadPolicyIndex } from '../src/server/faq/corpus/build';
import {
  createSiliconFlowEmbeddings,
  vectorRetrieve,
  type EmbeddingClient,
  type EmbeddingFailure,
  vectorIndex
} from '../src/server/faq/vector';

const index = loadPolicyIndex();

/** 可控替身：按关键词给固定向量，不访问网络。 */
function stubClient(): EmbeddingClient {
  return {
    model: 'test-embedding',
    dimensions: 3,
    embed: async (inputs: readonly string[]) =>
      inputs.map((text) => {
        if (text.includes('期限') || text.includes('几天')) return [1, 0, 0];
        if (text.includes('运费') || text.includes('邮费')) return [0, 1, 0];
        return [0, 0, 1];
      })
  };
}

describe('向量适配器与精确余弦检索', () => {
  it('构建索引时记录模型、维度与语料版本，同一语料构建结果稳定', async () => {
    const first = await vectorIndex(index.entries, index.version, stubClient());
    const second = await vectorIndex(index.entries, index.version, stubClient());
    expect(first.model).toBe('test-embedding');
    expect(first.dimensions).toBe(3);
    expect(first.version).toBe(index.version);
    expect(first.vectors).toEqual(second.vectors);
    expect(first.vectors).toHaveLength(index.entries.length);
  });

  it('用固定中文改写样本检索，返回按余弦相似度排序的候选', async () => {
    const built = await vectorIndex(index.entries, index.version, stubClient());
    const results = await vectorRetrieve('换货期限是多久？', built, stubClient(), 3);
    expect(results.length).toBeGreaterThan(0);
    expect(results[0]!.version).toBe(index.version);
    expect(results[0]!.score).toBeGreaterThan(0);
    expect(results[0]!.strategy).toBe('vector');
    for (let i = 1; i < results.length; i += 1) {
      expect(results[i - 1]!.score).toBeGreaterThanOrEqual(results[i]!.score);
    }
  });

  it('维度不一致时报告失败而不是产出错误候选', async () => {
    const built = await vectorIndex(index.entries, index.version, stubClient());
    const wrong: EmbeddingClient = {
      model: 'wrong',
      dimensions: 3,
      embed: async (inputs) => inputs.map(() => [1, 0])
    };
    await expect(vectorRetrieve('换货期限', built, wrong)).rejects.toMatchObject({
      reason: 'dimension_mismatch'
    } satisfies Partial<EmbeddingFailure>);
  });

  it('硅基流动适配器只在服务端发请求，Key 只进鉴权头且查询先脱敏', async () => {
    const calls: Array<{ url: string; headers: Record<string, string>; body: unknown }> = [];
    const fetchImpl = async (url: string, init: { headers: Record<string, string>; body: string }) => {
      calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
      return {
        ok: true,
        json: async () => ({
          object: 'list',
          model: 'BAAI/bge-large-zh-v1.5',
          data: [{ object: 'embedding', index: 0, embedding: [0.1, 0.2, 0.3] }],
          usage: { prompt_tokens: 1, total_tokens: 1 }
        })
      };
    };
    const client = createSiliconFlowEmbeddings({
      apiKey: 'sk-secret',
      fetchImpl: fetchImpl as never
    });
    const vectors = await client.embed(['我的手机号是 13800000000 换货期限']);
    expect(vectors).toEqual([[0.1, 0.2, 0.3]]);
    expect(calls[0]!.url).toBe('https://api.siliconflow.cn/v1/embeddings');
    expect(calls[0]!.headers.Authorization).toBe('Bearer sk-secret');
    expect(JSON.stringify(calls[0]!.body)).not.toContain('13800000000');
  });

  it('超时与上游失败被归类为可降级原因', async () => {
    const fetchImpl = async () => {
      const error = new Error('timeout');
      error.name = 'AbortError';
      throw error;
    };
    const client = createSiliconFlowEmbeddings({ apiKey: 'sk-x', fetchImpl: fetchImpl as never });
    await expect(client.embed(['问题'])).rejects.toMatchObject({ reason: 'timeout' });
  });
});
