import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { buildApp, type BuildAppOptions } from '../src/server/app';
import type { ServerConfig } from '../src/server/config';
import { FAQ_CORPUS_VERSION, POLICY_INDEX } from '../src/server/faq/corpus';
import {
  buildPolicyVectorArtifact,
  readyPolicyVectorIndex,
  type PolicyVectorIndexLoad
} from '../src/server/faq/policy-vectors';
import type { EmbeddingClient } from '../src/server/faq/vector';
import type { RetrievalObservation } from '../src/server/chat/retrieval-route';
import type { ChatResponse } from '../src/shared/chat';
import type { DeepSeekGenerator } from '../src/server/deepseek/client';

const HEADERS = { host: 'vector-parent.test', origin: 'http://vector-parent.test' };

function stubEmbedding(): EmbeddingClient & { calls: string[][] } {
  const calls: string[][] = [];
  return {
    model: 'parent-stub',
    dimensions: 4,
    calls,
    embed: async (inputs) => {
      calls.push([...inputs]);
      return inputs.map((text) => {
        if (text.includes('期限') || text.includes('几天')) return [1, 0, 0, 0];
        if (text.includes('运费') || text.includes('邮费')) return [0, 1, 0, 0];
        if (text.includes('退货')) return [0, 0, 1, 0];
        return [0, 0, 0, 1];
      });
    }
  };
}

async function readyLoad(): Promise<PolicyVectorIndexLoad> {
  const artifact = await buildPolicyVectorArtifact({
    index: POLICY_INDEX,
    client: stubEmbedding(),
    outputPath: 'unused.json'
  });
  return { status: 'ready', value: readyPolicyVectorIndex(artifact, POLICY_INDEX) };
}

function routeOf(event: RetrievalObservation | undefined) {
  if (!event) return null;
  return {
    route: event.route,
    degraded: event.degraded,
    reason: event.reason,
    requested: event.requested,
    candidates: event.candidates,
    modelInputCandidateIds: event.modelInputCandidateIds
  };
}

async function askPreset(
  load: PolicyVectorIndexLoad,
  strategy: ServerConfig['retrievalStrategy']
): Promise<{ response: unknown; calls: string[][]; route: unknown }> {
  const embedding = stubEmbedding();
  const routes: RetrievalObservation[] = [];
  const app = buildApp({
    config: { chatMode: 'preset', retrievalStrategy: strategy },
    embeddingClient: embedding,
    policyVectorIndex: load,
    observeRoute: (event) => routes.push(event)
  });
  try {
    const http = await app.inject({
      method: 'POST',
      url: '/api/chat',
      headers: HEADERS,
      payload: { question: '换货期限是多久？' }
    });
    expect(http.statusCode).toBe(200);
    return {
      response: http.json<ChatResponse>(),
      calls: embedding.calls,
      route: routeOf(routes.at(-1))
    };
  } finally {
    await app.close();
  }
}

const formalGenerator: DeepSeekGenerator = {
  generate: async ({ candidates }) => {
    const target = candidates.find((candidate) => candidate.faqId === 'faq-exchange-window');
    if (!target) return { status: 'insufficient_evidence' };
    const expected = POLICY_INDEX.entries.find((entry) => entry.id === 'faq-exchange-window')!;
    const quote = expected.excerpt.slice(0, 24);
    return {
      status: 'answered',
      faqId: expected.id,
      evidenceQuote: quote,
      answer: '固定答复'
    };
  }
};

async function askGeneration(load: PolicyVectorIndexLoad) {
  const embedding = stubEmbedding();
  const routes: RetrievalObservation[] = [];
  const options: BuildAppOptions = {
    config: {
      chatMode: 'deepseek',
      deepseekApiKey: 'sk-server-test',
      policyAnswerChain: 'simplified',
      retrievalStrategy: 'rrf',
      directAnswer: { enabled: false },
      policyPreclassificationEnabled: false,
      databasePath: ':memory:'
    },
    generate: formalGenerator,
    embeddingClient: embedding,
    policyVectorIndex: load,
    observeRoute: (event) => routes.push(event),
    rateLimit: { limit: 100_000, windowMs: 60_000 }
  };
  const app = buildApp(options);
  try {
    const http = await app.inject({
      method: 'POST',
      url: '/api/chat',
      headers: HEADERS,
      payload: { question: '换货期限是多久？' }
    });
    expect(http.statusCode).toBe(200);
    return {
      response: http.json<ChatResponse>(),
      calls: embedding.calls,
      route: routeOf(routes.at(-1))
    };
  } finally {
    await app.close();
  }
}

describe('实际父版政策向量基线（固定替身入口）', () => {
  it('同输入下 Memory 未配置、有效制品、失配降级、仅 BM25 与正式 C 的候选/编码/入模/引用', async () => {
    const unset = await askPreset({ status: 'unset' }, 'vector');
    const ready = await askPreset(await readyLoad(), 'vector');
    const broken = await askPreset(
      {
        status: 'unavailable',
        code: 'policy_vector_checksum_mismatch',
        reason: 'policy_vector_index_unavailable:policy_vector_checksum_mismatch'
      },
      'vector'
    );
    const bm25 = await askPreset({ status: 'unset' }, 'bm25');
    const generation = await askGeneration(await readyLoad());

    expect((unset.response as ChatResponse).status).toBe('answered');
    expect(unset.calls).toHaveLength(2);
    expect(unset.calls[0]!.length).toBe(POLICY_INDEX.entries.length);
    expect(unset.calls[1]).toHaveLength(1);
    expect(ready.calls).toHaveLength(1);
    expect(ready.calls[0]).toHaveLength(1);
    expect(ready.response).toEqual(unset.response);
    expect(ready.route).toEqual(unset.route);
    expect((unset.response as ChatResponse).status).toBe('answered');
    expect((unset.response as Extract<ChatResponse, { status: 'answered' }>).source?.id).toBe(
      'faq-exchange-window'
    );
    expect((broken.response as { status: string }).status).toBe('answered');
    expect(broken.calls).toHaveLength(0);
    expect((broken.route as { route?: string })?.route).toBe('vector-fallback-bm25');
    expect((broken.route as { reason?: string })?.reason).toContain('policy_vector_checksum_mismatch');
    expect(bm25.calls).toHaveLength(0);
    expect((generation.response as { status: string }).status).toBe('answered');
    expect(generation.calls).toHaveLength(1);
    expect((generation.route as { modelInputCandidateIds?: string[] })?.modelInputCandidateIds?.length).toBeGreaterThan(0);
    expect(
      (generation.response as Extract<ChatResponse, { status: 'answered' }>).source?.version
    ).toBe(FAQ_CORPUS_VERSION);

    const baseline = { unset, ready, broken, bm25, generation };
    const digest = createHash('sha256').update(JSON.stringify(baseline)).digest('hex');
    expect(digest).toBe('4b498a129fe83c93f6d912d8097a6209798512853767ae5357321e0e29b034fe');
  }, 60_000);
});
