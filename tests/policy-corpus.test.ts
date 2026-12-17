import { describe, expect, it } from 'vitest';
import {
  buildPolicyIndex,
  type CorpusSources,
  type FaqEntry,
  loadPolicyIndex,
  verifyCorpusIndex
} from '../src/server/faq/corpus/build';
import { retrieveFaq } from '../src/server/faq/retrieve';
import { entryText } from '../src/server/faq/vector';

const POLICY_A = `# 换货

## faq-exchange-window
顾客自签收商品之日起 7 天内（含第 7 天）可提交换货申请，逾期不再受理。
结论：顾客自签收商品之日起 7 天内可以申请换货。
主题：换货

## faq-exchange-condition
商品应保持完好，配件齐全。
结论：申请换货的商品需保持完好、配件齐全。
主题：换货
`;

const FAQ_A = `## faq-exchange-window
- 换货期限是多久？
- 收到货几天内能换货？
关键词：换货期限, 期限, 几天

## faq-exchange-condition
- 换货需要什么条件？
关键词：换货条件, 条件, 完好
`;

function sources(overrides: Partial<CorpusSources> = {}): CorpusSources {
  return {
    version: '2026-12-02.1',
    policies: [{ path: 'exchange.md', content: POLICY_A }],
    faqs: [{ path: 'questions.md', content: FAQ_A }],
    ...overrides
  };
}

describe('政策语料索引构建', () => {
  it('FAQ 问法与政策正文关联到同一条款时只生成一个条目', () => {
    const index = buildPolicyIndex(sources());
    expect(index.problems).toEqual([]);
    expect(index.entries).toHaveLength(2);
    expect(index.entries.map((entry: FaqEntry) => entry.id)).toEqual([
      'faq-exchange-window',
      'faq-exchange-condition'
    ]);
    expect(index.entries[0]?.excerpt).toContain('7 天内');
    expect(index.entries[0]?.questions).toContain('换货期限是多久？');
  });

  it('同一输入两次构建得到一致的条款 ID、来源映射和语料指纹', () => {
    const first = buildPolicyIndex(sources());
    const second = buildPolicyIndex(sources());
    expect(first.fingerprint).toBe(second.fingerprint);
    expect(first.entries.map((entry) => entry.id)).toEqual(
      second.entries.map((entry) => entry.id)
    );
    expect(first.sources).toEqual(second.sources);
    expect(first.fingerprint).toMatch(/^[a-f0-9]{16}$/);
  });

  it('FAQ 关联不存在的政策条款时构建报告原因', () => {
    const index = buildPolicyIndex(
      sources({ faqs: [{ path: 'questions.md', content: '## faq-missing\n- 某问题？\n关键词：某\n' }] })
    );
    expect(index.problems.some((problem) => problem.includes('faq-missing'))).toBe(true);
  });

  it('语料与索引版本或指纹不匹配时验证拒绝加载并说明原因', () => {
    const index = buildPolicyIndex(sources());
    expect(verifyCorpusIndex(index, sources())).toEqual([]);
    const drifted = verifyCorpusIndex(
      index,
      sources({ policies: [{ path: 'exchange.md', content: POLICY_A + '\n补充条款。\n' }] })
    );
    expect(drifted.length).toBeGreaterThan(0);
    expect(drifted.some((problem) => problem.includes('指纹'))).toBe(true);
    const wrongVersion = verifyCorpusIndex(index, sources({ version: '2026-12-03.1' }));
    expect(wrongVersion.some((problem) => problem.includes('版本'))).toBe(true);
  });

  it('仓库语料扩充至 20–30 条并覆盖五个主题与易混淆场景', () => {
    const index = loadPolicyIndex();
    expect(index.problems).toEqual([]);
    expect(index.entries.length).toBeGreaterThanOrEqual(20);
    expect(index.entries.length).toBeLessThanOrEqual(30);
    const topics = new Set(index.entries.map((entry) => entry.topic));
    for (const topic of ['换货', '退货', '退款', '配送', '改地址', '保修']) {
      expect(topics.has(topic)).toBe(true);
    }
    for (const id of [
      'faq-exchange-window',
      'faq-exchange-condition',
      'faq-exchange-shipping',
      'faq-return-window',
      'faq-return-shipping',
      'faq-address-before',
      'faq-address-after'
    ]) {
      expect(index.entries.some((entry) => entry.id === id)).toBe(true);
    }
  });

  it('编码文本按固定顺序拼接标题、主题、摘录、结论和全部问法', () => {
    const entry = buildPolicyIndex(sources()).entries[0]!;
    expect(entryText(entry)).toBe(
      [entry.title, entry.topic, entry.excerpt, entry.answer, ...entry.questions].join(' ')
    );
  });

  it('新旧证据冲突时按新条款回答退货运费，同一条款仍只占一位', () => {
    const index = loadPolicyIndex();
    const result = retrieveFaq('退货邮费谁承担？', index.entries);
    expect(result.status).toBe('matched');
    if (result.status !== 'matched') {
      return;
    }
    expect(result.entry.id).toBe('faq-return-shipping');
  });
});
