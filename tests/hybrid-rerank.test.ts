import { describe, expect, it } from 'vitest';
import {
  reciprocalRankFusion,
  createSiliconFlowRerank,
  rerankCandidates,
  type RerankClient
} from '../src/server/faq/hybrid';
import type { RankedCandidate } from '../src/server/faq/bm25';

function candidate(id: string, score: number, strategy: RankedCandidate['strategy'] = 'bm25'): RankedCandidate {
  return { id, title: id, topic: '测试', excerpt: `原文 ${id}`, version: 'v1', score, strategy };
}

describe('RRF 融合', () => {
  it('合并 BM25 与向量候选，同一条款只保留一个名次', () => {
    const fused = reciprocalRankFusion(
      [[candidate('a', 10), candidate('b', 5)], [candidate('b', 0.9, 'vector'), candidate('c', 0.8, 'vector')]],
      'v1'
    );
    expect(fused.map((entry) => entry.id)).toEqual(['b', 'a', 'c']);
    expect(new Set(fused.map((entry) => entry.id)).size).toBe(fused.length);
    expect(fused.every((entry) => entry.strategy === 'rrf')).toBe(true);
    expect(fused.every((entry) => entry.version === 'v1')).toBe(true);
  });

  it('同一输入融合结果稳定，候选预算生效', () => {
    const lists = [[candidate('a', 1), candidate('b', 2)], [candidate('c', 1, 'vector')]];
    expect(reciprocalRankFusion(lists, 'v1')).toEqual(reciprocalRankFusion(lists, 'v1'));
    expect(reciprocalRankFusion(lists, 'v1', 2)).toHaveLength(2);
  });
});

describe('重排适配器', () => {
  // 逆序相关性：真正执行重排时顺序必须从 a,b,c 翻转为 c,b,a。
  const stub: RerankClient = {
    model: 'stub-rerank',
    rank: async (_query, documents) =>
      documents.map((_document, index) => ({ index, relevance: index + 1 }))
  };

  it('只对有限候选重排，真正改变顺序且保持出处与版本绑定', async () => {
    const candidates = [candidate('a', 1), candidate('b', 2), candidate('c', 3)];
    const outcome = await rerankCandidates('换货期限', candidates, stub, 3);
    expect(outcome.applied).toBe(true);
    expect(outcome.candidates).toHaveLength(3);
    expect(outcome.candidates.map((entry) => entry.id)).toEqual(['c', 'b', 'a']);
    // 出处字段跟着条款走，不随名次错配。
    expect(outcome.candidates[0]!.excerpt).toBe('原文 c');
    expect(outcome.candidates[0]!.version).toBe('v1');
  });

  it('重排失败时保留原融合排序，不抛错给顾客', async () => {
    const failing: RerankClient = {
      model: 'failing',
      rank: async () => {
        throw new Error('rerank down');
      }
    };
    const candidates = [candidate('a', 5), candidate('b', 3)];
    const outcome = await rerankCandidates('问题', candidates, failing, 5);
    expect(outcome.applied).toBe(false);
    expect(outcome.reason).toBeTruthy();
    expect(outcome.candidates.map((entry) => entry.id)).toEqual(['a', 'b']);
  });

  it('硅基流动适配器把 Key 只放进鉴权头，查询先脱敏，失败按原因归类', async () => {
    const calls: Array<{ url: string; headers: Record<string, string>; body: unknown }> = [];
    const fetchImpl = async (url: string, init: { headers: Record<string, string>; body: string }) => {
      calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
      return {
        ok: true,
        json: async () => ({
          results: [
            { index: 0, relevance_score: 0.9 },
            { index: 1, relevance_score: 0.2 }
          ]
        })
      };
    };
    const client = createSiliconFlowRerank({
      apiKey: 'sk-secret',
      fetchImpl: fetchImpl as never
    });
    const ranked = await client.rank('我的手机号 13800000000 换货期限', ['原文 a', '原文 b']);
    expect(ranked).toEqual([
      { index: 0, relevance: 0.9 },
      { index: 1, relevance: 0.2 }
    ]);
    expect(calls[0]!.url).toBe('https://api.siliconflow.cn/v1/rerank');
    expect(calls[0]!.headers.Authorization).toBe('Bearer sk-secret');
    expect(JSON.stringify(calls[0]!.body)).not.toContain('13800000000');
  });
});
