import { describe, expect, it } from 'vitest';
import {
  buildPolicyIndex,
  type CorpusSources,
  loadPolicyIndex,
  verifyCorpusIndex
} from '../src/server/faq/corpus/build';
import { retrieveFaq } from '../src/server/faq/retrieve';
import { findCapability } from '../src/server/faq/capabilities';

const POLICY = `# 退货与退款

## faq-return-condition
标题：退货商品条件
主题：退货
退货商品应保持完好，配件、赠品及原包装齐全。
结论：退货商品需保持完好并配齐附件。

## faq-return-refund
标题：退货退款时限
主题：退货
商家验收无误后 3 个工作日内发起退款。
结论：验收无误后 3 个工作日内发起退款。

## faq-refund-timeline
标题：退款到账时间
主题：退款
退款到账时间以支付渠道为准。
结论：退款到账以支付渠道为准。
`;

const FAQ = `## faq-return-condition
- 退货有什么条件？
关键词：退货条件, 完好

## faq-return-refund
- 退货后多久退款？
关键词：退货退款, 退款时限

## faq-refund-timeline
- 退款什么时候到账？
关键词：退款到账, 到账
`;

function capabilityDocument(entries: readonly unknown[] = []): string {
  return JSON.stringify({ schemaVersion: 1, corpusVersion: '2026-12-02.1', entries });
}

const CONDITION_CAPABILITY = {
  clauseId: 'faq-return-condition',
  corpusVersion: '2026-12-02.1',
  topic: 'return',
  matter: 'return_condition',
  objects: ['item', 'packaging', 'accessory', 'gift'],
  requires: []
};

function sources(overrides: Partial<CorpusSources> = {}): CorpusSources {
  return {
    version: '2026-12-02.1',
    policies: [{ path: 'return.md', content: POLICY }],
    faqs: [{ path: 'questions.md', content: FAQ }],
    ...overrides
  };
}

describe('政策能力索引', () => {
  it('合法能力声明按条款 ID 可查，并包含在语料指纹内', () => {
    const capability = capabilityDocument([CONDITION_CAPABILITY]);
    const index = buildPolicyIndex(sources({ capabilities: capability }));
    expect(index.problems).toEqual([]);
    expect(index.capabilities).toHaveLength(1);
    expect(findCapability(index.capabilities, 'faq-return-condition')).toMatchObject({
      topic: 'return',
      matter: 'return_condition',
      objects: ['item', 'packaging', 'accessory', 'gift']
    });
    const without = buildPolicyIndex(sources());
    expect(index.fingerprint).not.toBe(without.fingerprint);
  });

  it('能力声明变更会改变指纹，验证拒绝过期索引', () => {
    const first = buildPolicyIndex(
      sources({ capabilities: capabilityDocument([CONDITION_CAPABILITY]) })
    );
    const changed = buildPolicyIndex(
      sources({
        capabilities: capabilityDocument([
          { ...CONDITION_CAPABILITY, objects: ['item'] }
        ])
      })
    );
    expect(first.fingerprint).not.toBe(changed.fingerprint);
    const drifted = verifyCorpusIndex(
      first,
      sources({
        capabilities: capabilityDocument([
          { ...CONDITION_CAPABILITY, objects: ['item'] }
        ])
      })
    );
    expect(drifted.some((problem) => problem.includes('指纹'))).toBe(true);
  });

  it('未知条款、版本不符与重复能力声明均被报告', () => {
    const index = buildPolicyIndex(
      sources({
        capabilities: capabilityDocument([
          { ...CONDITION_CAPABILITY, clauseId: 'faq-unknown' },
          { ...CONDITION_CAPABILITY, corpusVersion: '2020-01-01' },
          CONDITION_CAPABILITY,
          CONDITION_CAPABILITY
        ])
      })
    );
    expect(index.problems.some((problem) => problem.includes('faq-unknown'))).toBe(true);
    expect(index.problems.some((problem) => problem.includes('版本'))).toBe(true);
    expect(index.problems.some((problem) => problem.includes('重复'))).toBe(true);
  });

  it('同一条件键冲突被报告', () => {
    const index = buildPolicyIndex(
      sources({
        capabilities: capabilityDocument([
          {
            ...CONDITION_CAPABILITY,
            requires: [
              { key: 'inspection', value: 'passed' },
              { key: 'inspection', value: 'pending' }
            ]
          }
        ])
      })
    );
    expect(index.problems.some((problem) => problem.includes('条件'))).toBe(true);
  });

  it('未知枚举与外部字段被严格拒绝', () => {
    const index = buildPolicyIndex(
      sources({
        capabilities: capabilityDocument([
          { ...CONDITION_CAPABILITY, matter: 'refund_fee' }
        ])
      })
    );
    expect(index.problems.length).toBeGreaterThan(0);
    const extra = buildPolicyIndex(
      sources({
        capabilities: capabilityDocument([{ ...CONDITION_CAPABILITY, secret: 'x' }])
      })
    );
    expect(extra.problems.length).toBeGreaterThan(0);
  });

  it('条款缺少能力声明不阻塞构建，旧链路仍可回答', () => {
    const index = buildPolicyIndex(sources());
    expect(index.problems).toEqual([]);
    expect(findCapability(index.capabilities, 'faq-return-condition')).toBeUndefined();
    const answer = retrieveFaq('退货条件是什么？', index.entries);
    expect(answer.status).toBe('matched');
  });

  it('仓库语料的能力声明与条款版本一致', () => {
    const index = loadPolicyIndex();
    expect(index.problems).toEqual([]);
    expect(findCapability(index.capabilities, 'faq-refund-timeline')).toMatchObject({
      topic: 'refund',
      matter: 'refund_arrival'
    });
  });
});
