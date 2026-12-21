import { describe, expect, it } from 'vitest';
import {
  createSiliconFlowRerank,
  rerankCandidates,
  type RerankClient
} from '../src/server/faq/hybrid';
import type { RankedCandidate } from '../src/server/faq/bm25';

function candidate(id: string): RankedCandidate {
  return { id, title: id, topic: '测试', excerpt: `原文 ${id}`, version: 'v1', score: 1, strategy: 'rrf' };
}

describe('重排执行状态可判定', () => {
  const candidates = [candidate('a'), candidate('b'), candidate('c')];

  it('重排成功时 applied=true 且顺序按相关性变化', async () => {
    const client: RerankClient = {
      model: 'stub',
      rank: async (_query, documents) =>
        documents.map((_doc, index) => ({ index, relevance: index + 1 }))
    };
    const result = await rerankCandidates('问题', candidates, client, 3);
    expect(result.applied).toBe(true);
    expect(result.reason).toBeUndefined();
    expect(result.candidates.map((entry) => entry.id)).toEqual(['c', 'b', 'a']);
  });

  it('重排抛错时 applied=false 且给出原因，即使候选顺序未变也不误判成功', async () => {
    const failing: RerankClient = {
      model: 'failing',
      rank: async () => {
        throw new Error('rerank down');
      }
    };
    const result = await rerankCandidates('问题', candidates, failing, 3);
    expect(result.applied).toBe(false);
    expect(result.reason).toMatch(/rerank|失败|异常/i);
    expect(result.candidates.map((entry) => entry.id)).toEqual(['a', 'b', 'c']);
  });

  it('重排返回空结果时 applied=false，不把"没有结果"当成成功', async () => {
    const empty: RerankClient = {
      model: 'empty',
      rank: async () => []
    };
    const result = await rerankCandidates('问题', candidates, empty, 3);
    expect(result.applied).toBe(false);
    expect(result.reason).toBeTruthy();
  });

  it('重排候选截断但顺序不变时仍 applied=true（截断不是降级）', async () => {
    const client: RerankClient = {
      model: 'identity',
      rank: async (_query, documents) =>
        documents.map((_doc, index) => ({ index, relevance: documents.length - index }))
    };
    const result = await rerankCandidates('问题', candidates, client, 2);
    expect(result.applied).toBe(true);
    expect(result.candidates).toHaveLength(2);
  });

  it('硅基流动适配器上游 5xx 时抛出异常供上层判降级', async () => {
    const upstream = { ok: false, status: 503 };
    const fetchImpl = async () => upstream as never;
    const client = createSiliconFlowRerank({ apiKey: 'sk-x', fetchImpl });
    await expect(client.rank('问题', ['原文'])).rejects.toThrow();
  });
});
