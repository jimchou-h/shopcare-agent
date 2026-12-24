import { describe, expect, it, vi } from 'vitest';
import { FAQ_CORPUS, FAQ_CORPUS_VERSION, POLICY_INDEX } from '../src/server/faq/corpus';
import { reciprocalRankFusion, type RerankClient } from '../src/server/faq/hybrid';
import { EmbeddingError, vectorRetrieveBatch, type EmbeddingClient } from '../src/server/faq/vector';
import type { RankedCandidate } from '../src/server/faq/bm25';
import { loadPolicyAspects, type PolicyAspectsMap } from '../src/server/policy/policy-aspects';
import {
  contextualRerankQuery,
  DEFAULT_CONTEXTUAL_QUERY_GROUP,
  planContextualQuery,
  type ContextualQueryGroup
} from '../src/server/policy/contextual-query-rewrite';
import { collectGenerationCandidates } from '../src/server/policy/answer-question';
import {
  buildPolicyVectorArtifact,
  readyPolicyVectorIndex,
  type PolicyVectorIndexLoad
} from '../src/server/faq/policy-vectors';
import type { ChatFocus } from '../src/server/chat/context-store';

/** 先冻结失败用例：同一短问在不同维度上应得到不同模板改写，负例全部走 A。 */
const aspects: PolicyAspectsMap = (() => {
  const loaded = loadPolicyAspects();
  if (!loaded.ok) throw new Error(loaded.message);
  return loaded.map;
})();

function focusFor(clauseId: string): ChatFocus {
  return {
    kind: 'policy',
    policyTopic: '退货',
    corpusVersion: FAQ_CORPUS_VERSION,
    verifiedPolicyId: clauseId,
    policyAspectVersion: aspects.identity
  };
}

function candidate(id: string, score: number, strategy: RankedCandidate['strategy'] = 'bm25'): RankedCandidate {
  return { id, title: id, topic: '退货', excerpt: `原文 ${id}`, version: FAQ_CORPUS_VERSION, score, strategy };
}

function stubEmbedding(overrides: Partial<EmbeddingClient> = {}): EmbeddingClient & { calls: string[][] } {
  const calls: string[][] = [];
  return {
    model: 'stub-embed',
    dimensions: 4,
    calls,
    embed: async (inputs) => {
      calls.push([...inputs]);
      if (overrides.embed) return overrides.embed(inputs);
      return inputs.map((text) => {
        if (text.includes('运费')) return [0, 1, 0, 0];
        if (text.includes('期限')) return [1, 0, 0, 0];
        if (text.includes('商品条件') || text.includes('条件')) return [0, 0, 1, 0];
        if (text.includes('退货')) return [0, 0, 0, 1];
        return [0.1, 0.1, 0.1, 0.1];
      });
    },
    ...overrides
  };
}

async function readyIndex(client: EmbeddingClient): Promise<PolicyVectorIndexLoad> {
  const artifact = await buildPolicyVectorArtifact({
    index: POLICY_INDEX,
    client,
    outputPath: 'unused.json'
  });
  return { status: 'ready', value: readyPolicyVectorIndex(artifact, POLICY_INDEX) };
}

async function vectorIndexOf(client: EmbeddingClient) {
  const load = await readyIndex(client);
  if (load.status === 'unavailable') throw new Error(load.reason);
  if (load.status === 'unset') throw new Error('索引未就绪');
  return load.value.index;
}

const rerankStub: RerankClient = {
  model: 'stub-rerank',
  rank: async (_query, documents) => documents.map((_doc, index) => ({ index, relevance: documents.length - index }))
};

describe('任务 2.1：枚举槽位与固定模板', () => {
  it('同一短问「那换货呢？」配三种上轮锚点得到三种不同 R，原问 O 不变', () => {
    const cases = [
      ['faq-return-shipping', '换货运费由谁承担？', 'shipping_fee'],
      ['faq-return-window', '换货申请期限是多久？', 'application_window'],
      ['faq-return-condition', '换货商品需要满足什么条件？', 'item_condition']
    ] as const;
    for (const [clauseId, expected, aspect] of cases) {
      const plan = planContextualQuery({
        question: '那换货呢？',
        focus: focusFor(clauseId),
        assignedGroup: 'C'
      });
      expect(plan.originalQuestion).toBe('那换货呢？');
      expect(plan.rewrittenQuestion).toBe(expected);
      expect(plan.targetClauseId).toBe(aspects.lookupByTopicAspect('exchange', aspect)?.clauseId);
      expect(plan.context).toEqual({ previousTopic: 'return', previousAspect: aspect, targetTopic: 'exchange' });
      expect(plan.assignedGroup).toBe('C');
      expect(plan.actualGroup).toBe('C');
    }
  });

  it('允许句式变体与反向主题切换', () => {
    const focus = focusFor('faq-exchange-shipping');
    for (const question of ['如果退货的话呢？', '那如果是退货呢', '那退货呢', '退货呢', '那如果是退货呢？']) {
      const plan = planContextualQuery({ question, focus, assignedGroup: 'B' });
      expect(plan.context, question).toEqual({
        previousTopic: 'exchange', previousAspect: 'shipping_fee', targetTopic: 'return'
      });
      expect(plan.rewrittenQuestion, question).toBe('退货运费由谁承担？');
      expect(plan.targetClauseId).toBe('faq-return-shipping');
    }
  });

  it('未显式注入时默认采用 B，未触发仍回退 A 原问', () => {
    expect(DEFAULT_CONTEXTUAL_QUERY_GROUP).toBe('B');
    const focus = focusFor('faq-return-shipping');
    const rewritten = planContextualQuery({ question: '那换货呢？', focus });
    expect(rewritten.assignedGroup).toBe('B');
    expect(rewritten.actualGroup).toBe('B');
    expect(rewritten.rewrittenQuestion).toBe('换货运费由谁承担？');
    expect(rewritten.context).toEqual({
      previousTopic: 'return', previousAspect: 'shipping_fee', targetTopic: 'exchange'
    });

    const fallback = planContextualQuery({ question: '那退货呢？', focus });
    expect(fallback.assignedGroup).toBe('B');
    expect(fallback.actualGroup).toBe('A');
    expect(fallback.skipReason).toBe('same_topic');
    expect(fallback.rewrittenQuestion).toBeUndefined();
    expect(fallback.context).toBeUndefined();
  });

  it('负例全部走 A：完整问法、同主题、退款、多问、未登记、否定、办理、人工、无映射与无效焦点', () => {
    const focus = focusFor('faq-return-shipping');
    const negatives = [
      '我买的耳机坏了，申请换货需要准备什么东西？',
      '换货期限是多久？',
      '换货运费由谁承担？',
      '那退款呢',
      '那换货呢，运费和期限怎么说',
      '退货还是换货呢？',
      '不换货呢？',
      '我要换货',
      '帮我申请换货',
      '转人工',
      '那换货呢？转人工',
      '换货'
    ];
    for (const question of negatives) {
      const plan = planContextualQuery({ question, focus, assignedGroup: 'C' });
      expect(plan.actualGroup, question).toBe('A');
      expect(plan.rewrittenQuestion, question).toBeUndefined();
      expect(plan.context, question).toBeUndefined();
      expect(plan.skipReason, question).toBeTruthy();
    }

    for (const invalidFocus of [
      undefined,
      { ...focusFor('faq-return-shipping'), verifiedPolicyId: 'faq-refund-partial' },
      { ...focusFor('faq-return-shipping'), policyAspectVersion: 'policy-aspects.v1@stale' },
      { ...focusFor('faq-return-shipping'), corpusVersion: '2000-01-01.1' },
      { ...focusFor('faq-return-shipping'), kind: 'product' as const }
    ]) {
      const plan = planContextualQuery({ question: '那换货呢？', focus: invalidFocus, assignedGroup: 'C' });
      expect(plan.actualGroup).toBe('A');
      expect(plan.context).toBeUndefined();
    }
  });

  it('A 与策略不符时三组都走 A 一次，并记分配组与跳过原因', () => {
    for (const group of ['A', 'B', 'C'] as ContextualQueryGroup[]) {
      const plan = planContextualQuery({
        question: '那换货呢？',
        focus: focusFor('faq-return-shipping'),
        assignedGroup: group,
        eligible: false
      });
      expect(plan.assignedGroup).toBe(group);
      expect(plan.actualGroup).toBe('A');
      expect(plan.skipReason).toBe(group === 'A' ? 'group_a' : 'ineligible_strategy');
    }
    const a = planContextualQuery({
      question: '那换货呢？', focus: focusFor('faq-return-shipping'), assignedGroup: 'A'
    });
    expect(a.skipReason).toBe('group_a');
    expect(a.actualGroup).toBe('A');
    const eligibleA = planContextualQuery({
      question: '那换货呢？', focus: focusFor('faq-return-shipping'), assignedGroup: 'A'
    });
    expect(eligibleA.skipReason).toBe('group_a');
  });

  it('精排与生成提示只使用固定短语和枚举槽位', () => {
    const plan = planContextualQuery({ question: '那换货呢？', focus: focusFor('faq-return-shipping'), assignedGroup: 'B' });
    expect(contextualRerankQuery(plan.originalQuestion, plan.context!)).toBe('当前问题：那换货呢？／上一轮咨询维度：运费承担');
  });
});

describe('任务 2.2：加权 RRF 与批量向量编码', () => {
  it('固定算例：O 两表 [甲,乙]、R 两表 [乙,丙]，权重 1/1/0.5/0.5 → [乙,甲,丙]', () => {
    const o = [candidate('甲', 1), candidate('乙', 0.5)];
    const oVec = [candidate('甲', 0.9, 'vector'), candidate('乙', 0.8, 'vector')];
    const r = [candidate('乙', 1), candidate('丙', 0.5)];
    const rVec = [candidate('乙', 0.9, 'vector'), candidate('丙', 0.8, 'vector')];
    const fused = reciprocalRankFusion([o, oVec, r, rVec], FAQ_CORPUS_VERSION, 10, [1, 1, 0.5, 0.5]);
    expect(fused.map((entry) => entry.id)).toEqual(['乙', '甲', '丙']);
    expect(fused[0]!.score).toBeCloseTo(2 / 62 + 1 / 61, 8);
    expect(fused[1]!.score).toBeCloseTo(2 / 61, 8);
    expect(fused[2]!.score).toBeCloseTo(1 / 62, 8);
  });

  it('单表重复 ID 仅按首次出现贡献一次', () => {
    const list = [candidate('甲', 9), candidate('甲', 8), candidate('乙', 7)];
    const fused = reciprocalRankFusion([list], FAQ_CORPUS_VERSION, 10, [1]);
    expect(fused.map((entry) => entry.id)).toEqual(['甲', '乙']);
    expect(fused[0]!.score).toBeCloseTo(1 / 61, 8);
    expect(fused[1]!.score).toBeCloseTo(1 / 62, 8);
  });

  it('一次批量编码两条不同查询，按位置稳定绑定且文档零编码', async () => {
    const builder = stubEmbedding();
    const index = await vectorIndexOf(builder);
    const client = stubEmbedding();
    const lists = await vectorRetrieveBatch(['换货运费由谁承担？', '换货申请期限是多久？'], index, client);
    expect(client.calls).toEqual([['换货运费由谁承担？', '换货申请期限是多久？']]);
    expect(lists).toHaveLength(2);
    expect(lists[0]![0]?.id).toBe('faq-exchange-shipping');
    expect(lists[1]![0]?.id).toBe('faq-exchange-window');
  });

  it('批量条数不符、维度错、顺序无法核实或超时均整批失败，不拆两次请求', async () => {
    const index = await vectorIndexOf(stubEmbedding());
    const failures: EmbeddingClient[] = [
      stubEmbedding({ embed: async () => [[0, 1, 0, 0]] }),
      stubEmbedding({ embed: async () => [[0, 1, 0], [1, 0, 0, 0]] }),
      stubEmbedding({ embed: async () => {
        throw new EmbeddingError('timeout');
      } }),
      stubEmbedding({ embed: async (inputs) => inputs.map(() => [Number.NaN, 0, 0, 0]) })
    ];
    for (const client of failures) {
      const calls: string[][] = [];
      const wrapped: EmbeddingClient = {
        ...client,
        embed: async (inputs) => { calls.push([...inputs]); return client.embed(inputs); }
      };
      await expect(vectorRetrieveBatch(['O', 'R'], index, wrapped)).rejects.toBeInstanceOf(EmbeddingError);
      expect(calls).toHaveLength(1);
    }
  });
});

describe('任务 2.2：C 四表独立召回与降级不补搜', () => {
  const timings = () => ({ retrievalMs: 0, retrievalEndedAt: 0, gateMs: 0 });

  it('A/B 各两表、C 四表独立召回，C 一次 embed([O,R]) 并只精排一次', async () => {
    const client = stubEmbedding();
    const index = await readyIndex(client);
    client.calls.length = 0;
    const focus = focusFor('faq-return-shipping');
    const baseDeps = {
      mode: 'deepseek' as const,
      strategy: 'rrf-rerank' as const,
      answerChain: 'simplified' as const,
      policyVectorIndex: index,
      embeddingClient: client,
      rerankEnabled: true,
      rerankClient: rerankStub,
      focus
    };

    const a = await collectGenerationCandidates('那换货呢？', FAQ_CORPUS, { ...baseDeps, contextualQueryGroup: 'A' }, timings());
    expect(a.contextualPlan?.assignedGroup).toBe('A');
    expect(a.contextualPlan?.actualGroup).toBe('A');
    expect(client.calls).toEqual([['那换货呢？']]);

    client.calls.length = 0;
    const b = await collectGenerationCandidates('那换货呢？', FAQ_CORPUS, { ...baseDeps, contextualQueryGroup: 'B' }, timings());
    expect(b.contextualPlan?.actualGroup).toBe('B');
    expect(b.contextualPlan?.rewrittenQuestion).toBe('换货运费由谁承担？');
    expect(client.calls).toEqual([['换货运费由谁承担？']]);

    client.calls.length = 0;
    const c = await collectGenerationCandidates('那换货呢？', FAQ_CORPUS, { ...baseDeps, contextualQueryGroup: 'C' }, timings());
    expect(c.contextualPlan?.actualGroup).toBe('C');
    expect(client.calls).toEqual([['那换货呢？', '换货运费由谁承担？']]);
    expect(c.rerank?.requestedCount).toBeLessThanOrEqual(10);
    expect(c.rerank?.scoresById).toBeDefined();
  });

  it('向量批量失败时 C 融合两份 BM25 且不重试、不拆两次请求', async () => {
    const index = await readyIndex(stubEmbedding());
    const embed = vi.fn(async () => { throw new EmbeddingError('timeout'); });
    const client = stubEmbedding({ embed });
    const collected = await collectGenerationCandidates('那换货呢？', FAQ_CORPUS, {
      mode: 'deepseek',
      strategy: 'rrf-rerank',
      answerChain: 'simplified',
      policyVectorIndex: index,
      embeddingClient: client,
      rerankEnabled: true,
      rerankClient: rerankStub,
      focus: focusFor('faq-return-shipping'),
      contextualQueryGroup: 'C'
    }, timings());
    expect(embed).toHaveBeenCalledTimes(1);
    expect(collected.route.degraded).toBe(true);
    expect(collected.contextualPlan?.degradationReason).toBe('vector_unavailable');
    expect(collected.contextualPlan?.context).toBeDefined();
  });

  it('索引无效时不编码问题；改写侧异常只用原问结果并撤下历史提示', async () => {
    const client = stubEmbedding();
    const collected = await collectGenerationCandidates('那换货呢？', FAQ_CORPUS, {
      mode: 'deepseek',
      strategy: 'rrf-rerank',
      answerChain: 'simplified',
      policyVectorIndex: {
        status: 'unavailable',
        code: 'policy_vector_artifact_malformed',
        reason: 'policy_vector_index_unavailable:corrupt'
      },
      embeddingClient: client,
      focus: focusFor('faq-return-shipping'),
      contextualQueryGroup: 'C'
    }, timings());
    expect(client.calls).toEqual([]);
    expect(collected.contextualPlan?.degradationReason).toBe('vector_unavailable');
  });
});
