import { describe, expect, it } from 'vitest';
import { loadPolicyIndex } from '../src/server/faq/corpus/build';
import { bm25Retrieve, tokenizeChinese, type RankedCandidate } from '../src/server/faq/bm25';

const index = loadPolicyIndex();

describe('确定性中文切词', () => {
  it('按 CJK 单字和双字组合切词，保留 ASCII 词，忽略标点空白', () => {
    expect(tokenizeChinese('换货期限是多久？')).toContain('换货');
    expect(tokenizeChinese('换货期限是多久？')).toContain('期限');
    expect(tokenizeChinese('换货期限是多久？')).toContain('多久');
    expect(tokenizeChinese('换货期限是多久？')).not.toContain('？');
    expect(tokenizeChinese('SC-12345 退货')).toContain('sc');
  });

  it('同一输入多次切词结果一致', () => {
    expect(tokenizeChinese('质量问题换货运费谁承担？')).toEqual(
      tokenizeChinese('质量问题换货运费谁承担？')
    );
  });
});

describe('BM25 检索', () => {
  it('为政策问法返回带版本和原文定位的排序候选', () => {
    const result = bm25Retrieve('换货期限是多久？', index.entries, index.version);
    expect(result.length).toBeGreaterThan(0);
    const top = result[0]!;
    expect(top.id).toBe('faq-exchange-window');
    expect(top.version).toBe(index.version);
    expect(top.excerpt).toContain('7 天内');
    expect(top.score).toBeGreaterThan(0);
    expect(result.every((candidate: RankedCandidate) => candidate.score > 0)).toBe(true);
  });

  it('相同问题与语料得到完全一致的排序', () => {
    const first = bm25Retrieve('退货邮费谁承担？', index.entries, index.version);
    const second = bm25Retrieve('退货邮费谁承担？', index.entries, index.version);
    expect(second).toEqual(first);
    expect(first[0]?.id).toBe('faq-return-shipping');
  });

  it('同一条款的 FAQ 问法与政策正文只占一个名次', () => {
    const result = bm25Retrieve('换货期限', index.entries, index.version);
    expect(new Set(result.map((candidate) => candidate.id)).size).toBe(result.length);
  });

  it('无相关词的问题不产生候选', () => {
    expect(bm25Retrieve('今天天气怎么样', index.entries, index.version)).toEqual([]);
  });

  it('按候选预算截断且结果按分数降序', () => {
    const result = bm25Retrieve('换货', index.entries, index.version, 2);
    expect(result.length).toBeLessThanOrEqual(2);
    for (let i = 1; i < result.length; i += 1) {
      expect(result[i - 1]!.score).toBeGreaterThanOrEqual(result[i]!.score);
    }
  });
});
