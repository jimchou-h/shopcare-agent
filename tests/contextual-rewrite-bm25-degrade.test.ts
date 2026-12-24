import { describe, expect, it, vi } from 'vitest';
import type { ChatFocus } from '../src/server/chat/context-store';
import { FAQ_CORPUS, FAQ_CORPUS_VERSION, POLICY_INDEX } from '../src/server/faq/corpus';
import type { EmbeddingClient } from '../src/server/faq/vector';
import {
  buildPolicyVectorArtifact,
  readyPolicyVectorIndex
} from '../src/server/faq/policy-vectors';
import { collectGenerationCandidates } from '../src/server/policy/answer-question';
import type { CandidateTimings } from '../src/server/policy/collect-candidates';
import { loadPolicyAspects } from '../src/server/policy/policy-aspects';

/**
 * 改写侧 BM25 整体异常时只用原问结果并撤下历史提示。
 * 只有改写问的检索串抛错，原问检索串保持真实实现，避免把原问侧异常混入本用例。
 */
vi.mock('../src/server/faq/bm25', async () => {
  const actual = await vi.importActual<typeof import('../src/server/faq/bm25')>('../src/server/faq/bm25');
  return {
    ...actual,
    bm25Retrieve: (
      question: string,
      corpus: Parameters<typeof actual.bm25Retrieve>[1],
      version: string,
      budget?: number
    ) => {
      if (question.includes('换货运费由谁承担')) throw new Error('rewrite-side bm25 failed');
      return budget === undefined
        ? actual.bm25Retrieve(question, corpus, version)
        : actual.bm25Retrieve(question, corpus, version, budget);
    }
  };
});

const timings = (): CandidateTimings => ({ retrievalMs: 0, retrievalEndedAt: 0, gateMs: 0 });

async function readyIndex(client: EmbeddingClient) {
  const artifact = await buildPolicyVectorArtifact({
    index: POLICY_INDEX,
    client,
    outputPath: 'unused.json'
  });
  return { status: 'ready', value: readyPolicyVectorIndex(artifact, POLICY_INDEX) } as const;
}

const embeddingClient: EmbeddingClient = {
  model: 'stub-embed',
  dimensions: 4,
  embed: async (inputs) => inputs.map((text) => {
    return text.includes('运费') ? [0, 1, 0, 0] : [0.1, 0.1, 0.1, 0.1];
  })
};

function focusFor(clauseId: string): ChatFocus {
  const loaded = loadPolicyAspects();
  if (!loaded.ok) throw new Error(loaded.message);
  return {
    kind: 'policy',
    policyTopic: '退货',
    corpusVersion: FAQ_CORPUS_VERSION,
    verifiedPolicyId: clauseId,
    policyAspectVersion: loaded.map.identity
  };
}

describe('C 改写侧 BM25 异常降级', () => {
  it('只用原问 BM25 结果，撤下历史提示，不把改写侧结果记为 C 成功', async () => {
    const index = await readyIndex(embeddingClient);
    const collected = await collectGenerationCandidates('那换货呢？', FAQ_CORPUS, {
      mode: 'deepseek',
      strategy: 'rrf-rerank',
      answerChain: 'simplified',
      policyVectorIndex: index,
      embeddingClient,
      focus: focusFor('faq-return-shipping'),
      contextualQueryGroup: 'C'
    }, timings());

    expect(collected.contextualPlan?.assignedGroup).toBe('C');
    expect(collected.contextualPlan?.actualGroup).toBe('A');
    expect(collected.contextualPlan?.skipReason).toBe('rewrite_side_failed');
    expect(collected.contextualPlan?.degradationReason).toBe('rewrite_side_failed');
    expect(collected.contextualPlan?.context).toBeUndefined();
    expect(collected.route.degraded).toBe(true);
    // 原问侧结果仍可用：只融合两张原问表，没有补搜、重试或改写侧表。
    expect(collected.route.contextual?.listCount).toBe(2);
    expect(collected.entries.length).toBeGreaterThan(0);
    expect(collected.route.candidates.length).toBeGreaterThan(0);
  });
});
