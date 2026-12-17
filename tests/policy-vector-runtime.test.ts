import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/server/app';
import { loadConfig } from '../src/server/config';
import { POLICY_INDEX } from '../src/server/faq/corpus';
import type { FaqEntry, PolicyIndex } from '../src/server/faq/corpus/build';
import { collectGenerationCandidates } from '../src/server/chat/answer-question';
import type { IntentClassifierInput } from '../src/server/chat/handoff';
import type { RerankClient } from '../src/server/faq/hybrid';
import { CHAT_CONTEXT_HEADER } from '../src/shared/context';
import type { FastifyInstance } from 'fastify';
import {
  buildPolicyVectorArtifact,
  loadRuntimePolicyVectorIndex,
  readyPolicyVectorIndex,
  type PolicyVectorIndexLoad
} from '../src/server/faq/policy-vectors';
import type { EmbeddingClient } from '../src/server/faq/vector';
import { answerChatQuestion } from '../src/server/chat/answer-question';
import type { RetrievalObservation } from '../src/server/chat/retrieval-route';
import type { ChatResponse } from '../src/shared/chat';
import { chatStreamEventSchema } from '../src/shared/chat-stream';

/** 固定替身：只按关键词生成向量，绝不访问网络；calls 记录每次实际送入的输入。 */
function stubEmbedding(): EmbeddingClient & { calls: string[][] } {
  const calls: string[][] = [];
  return {
    model: 'runtime-stub',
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
  const client = stubEmbedding();
  const artifact = await buildPolicyVectorArtifact({
    index: POLICY_INDEX,
    client,
    outputPath: 'unused.json'
  });
  return { status: 'ready', value: readyPolicyVectorIndex(artifact, POLICY_INDEX) };
}

const JSON_HEADERS = { host: 'eval.shopcare.test', origin: 'http://eval.shopcare.test' };

async function askJson(
  app: Awaited<ReturnType<typeof buildApp>>,
  question: string
): Promise<ChatResponse> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/chat',
    headers: JSON_HEADERS,
    payload: { question }
  });
  expect(response.statusCode).toBe(200);
  return response.json<ChatResponse>();
}

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { force: true, recursive: true });
});

describe('POLICY_VECTOR_INDEX_PATH 配置', () => {
  it('读取显式路径，空串与未设置保持未启用', () => {
    expect(
      loadConfig({ CHAT_MODE: 'preset', POLICY_VECTOR_INDEX_PATH: ' /mnt/vectors.json ' }).policyVectorIndexPath
    ).toBe('/mnt/vectors.json');
    expect(
      loadConfig({ CHAT_MODE: 'preset', POLICY_VECTOR_INDEX_PATH: '   ' }).policyVectorIndexPath
    ).toBeUndefined();
    expect(loadConfig({ CHAT_MODE: 'preset' }).policyVectorIndexPath).toBeUndefined();
  });
});

describe('实例级预计算索引启动加载', () => {
  it('路径未设置返回 unset，不外呼也不读文件', () => {
    expect(loadRuntimePolicyVectorIndex({ path: undefined, index: POLICY_INDEX }).status).toBe('unset');
    expect(
      loadRuntimePolicyVectorIndex({ path: '', index: POLICY_INDEX }).status
    ).toBe('unset');
  });

  it('有效文件加载为 ready；损坏、缺失与配置失配给出稳定原因且不外呼', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'policy-vector-runtime-'));
    tempDirs.push(dir);
    const client = stubEmbedding();
    const artifact = await buildPolicyVectorArtifact({ index: POLICY_INDEX, client, outputPath: 'unused.json' });
    const callsAfterBuild = client.calls.length;
    const good = join(dir, 'good.json');
    const broken = join(dir, 'broken.json');
    writeFileSync(good, JSON.stringify(artifact));
    writeFileSync(broken, '{not json');

    expect(
      loadRuntimePolicyVectorIndex({
        path: good,
        index: POLICY_INDEX,
        expected: { model: 'runtime-stub', dimensions: 4 }
      })
    ).toMatchObject({ status: 'ready' });
    expect(
      loadRuntimePolicyVectorIndex({
        path: good,
        index: POLICY_INDEX,
        expected: { model: 'another-model', dimensions: 4 }
      })
    ).toMatchObject({ status: 'unavailable', code: 'policy_vector_artifact_mismatch' });
    expect(loadRuntimePolicyVectorIndex({ path: broken, index: POLICY_INDEX })).toMatchObject({
      status: 'unavailable',
      code: 'policy_vector_artifact_malformed'
    });
    expect(loadRuntimePolicyVectorIndex({ path: join(dir, 'missing.json'), index: POLICY_INDEX })).toMatchObject({
      status: 'unavailable',
      code: 'policy_vector_io_failed'
    });
    // 读取与校验只碰本地文件，不产生任何额外编码外呼。
    expect(client.calls.length).toBe(callsAfterBuild);
  });
});

describe('有效预计算索引的在线复用', () => {
  it('同一实例跨请求只编码实际检索问题，文档编码为零，结果与逐次构建一致', async () => {
    const load = await readyLoad();
    const reusedClient = stubEmbedding();
    const app = buildApp({
      config: { chatMode: 'preset', retrievalStrategy: 'vector' } as never,
      embeddingClient: reusedClient,
      policyVectorIndex: load
    } as never);
    try {
      const first = await askJson(app, '换货期限是多久？');
      const second = await askJson(app, '退货邮费谁承担？');
      expect(reusedClient.calls).toHaveLength(2);
      expect(reusedClient.calls.every((inputs) => inputs.length === 1)).toBe(true);

      const onlineClient = stubEmbedding();
      const online = buildApp({
        config: { chatMode: 'preset', retrievalStrategy: 'vector' } as never,
        embeddingClient: onlineClient,
        policyVectorIndex: { status: 'unset' }
      } as never);
      try {
        const baselineFirst = await askJson(online, '换货期限是多久？');
        const baselineSecond = await askJson(online, '退货邮费谁承担？');
        expect(first).toEqual(baselineFirst);
        expect(second).toEqual(baselineSecond);
        // 旧行为每轮都整库重编码一次文档。
        expect(onlineClient.calls[0]!.length).toBe(POLICY_INDEX.entries.length);
      } finally {
        await online.close();
      }
    } finally {
      await app.close();
    }
  });

  it('并发与 SSE 首问同样共用只读文档索引，每个问段只编码一次问题', async () => {
    const load = await readyLoad();
    const client = stubEmbedding();
    const app = buildApp({
      config: { chatMode: 'preset', retrievalStrategy: 'vector' } as never,
      embeddingClient: client,
      policyVectorIndex: load
    } as never);
    try {
      const [json, sse] = await Promise.all([
        askJson(app, '换货期限是多久？'),
        app.inject({
          method: 'POST',
          url: '/api/chat/stream',
          headers: { ...JSON_HEADERS, accept: 'text/event-stream' },
          payload: { question: '退货邮费谁承担？' }
        })
      ]);
      expect(json.status).toBe('answered');
      expect(sse.statusCode).toBe(200);
      const events = sse.body
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trim())
        .filter(Boolean)
        .map((line) => chatStreamEventSchema.parse(JSON.parse(line)));
      expect(events.at(-1)?.type).toBe('final');
      expect(client.calls).toHaveLength(2);
      expect(client.calls.every((inputs) => inputs.length === 1)).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('注入不同语料或不同权限集合不借用全库向量，走 BM25 降级', async () => {
    const load = await readyLoad();
    const client = stubEmbedding();
    const subset: FaqEntry[] = POLICY_INDEX.entries.slice(0, 1);
    const response = await answerChatQuestion('换货期限是多久？', {
      mode: 'preset',
      strategy: 'rrf',
      embeddingClient: client,
      policyVectorIndex: load,
      corpus: subset
    });
    expect(response.status).toBe('answered');
    expect(client.calls).toHaveLength(0);
  });
});

describe('候选与入模逐题一致', () => {
  it('有效索引与逐次在线构建的候选顺序、实际入模与出处逐题一致', async () => {
    const load = await readyLoad();
    const capture = async (policyVectorIndex: PolicyVectorIndexLoad, client: EmbeddingClient) => {
      const observations: RetrievalObservation[] = [];
      const app = buildApp({
        config: {
          chatMode: 'deepseek',
          deepseekApiKey: 'sk-server-test',
          policyAnswerChain: 'simplified',
          retrievalStrategy: 'rrf-rerank'
        } as never,
        generate: {
          generate: async ({ candidates }: { candidates: readonly { faqId: string }[] }) => ({
            status: 'answered',
            faqId: candidates[0]?.faqId ?? 'faq-exchange-window',
            evidenceQuote: '固定引文',
            answer: '固定答复'
          })
        } as never,
        embeddingClient: client,
        policyVectorIndex,
        observeRoute: (event: RetrievalObservation) => observations.push(event)
      } as never);
      try {
        const response = await askJson(app, '换货期限是多久？');
        return { response, observations };
      } finally {
        await app.close();
      }
    };
    const reused = await capture(load, stubEmbedding());
    const online = await capture({ status: 'unset' }, stubEmbedding());
    expect(reused.response).toEqual(online.response);
    expect(reused.observations.map((item) => item.candidates)).toEqual(
      online.observations.map((item) => item.candidates)
    );
    expect(reused.observations.map((item) => item.modelInputCandidateIds)).toEqual(
      online.observations.map((item) => item.modelInputCandidateIds)
    );
  });
});

describe('索引不可用与失败降级', () => {
  it('文件缺失或失配时不编码问题、不重建，按 BM25 降级并记录真实原因', async () => {
    const client = stubEmbedding();
    const reasons: Array<{ route: string; reason?: string }> = [];
    const app = buildApp({
      config: { chatMode: 'preset', retrievalStrategy: 'rrf' } as never,
      embeddingClient: client,
      policyVectorIndex: {
        status: 'unavailable',
        code: 'policy_vector_checksum_mismatch',
        reason: 'policy_vector_index_unavailable:policy_vector_checksum_mismatch'
      },
      observeRoute: (event: RetrievalObservation) => reasons.push({ route: event.route, reason: event.reason })
    } as never);
    try {
      const response = await askJson(app, '换货期限是多久？');
      expect(response.status).toBe('answered');
      if (response.status !== 'answered') return;
      expect(response.source?.id).toBe('faq-exchange-window');
      expect(client.calls).toHaveLength(0);
      expect(reasons[0]?.route).toBe('rrf-fallback-bm25');
      expect(reasons[0]?.reason).toContain('policy_vector_checksum_mismatch');
    } finally {
      await app.close();
    }
  });

  it('未设置路径保留逐次在线构建文档向量的旧行为', async () => {
    const client = stubEmbedding();
    const app = buildApp({
      config: { chatMode: 'preset', retrievalStrategy: 'vector' } as never,
      embeddingClient: client,
      policyVectorIndex: { status: 'unset' }
    } as never);
    try {
      const response = await askJson(app, '换货期限是多久？');
      expect(response.status).toBe('answered');
      expect(client.calls).toHaveLength(2);
      expect(client.calls[0]).toHaveLength(POLICY_INDEX.entries.length);
    } finally {
      await app.close();
    }
  });

  it('问题编码暂时失败后索引仍可用，下一问复用同一份向量', async () => {
    const load = await readyLoad();
    let failOnce = true;
    const client: EmbeddingClient = {
      model: 'runtime-stub',
      dimensions: 4,
      embed: async (inputs) => {
        if (failOnce) {
          failOnce = false;
          throw new Error('temporary upstream failure');
        }
        return inputs.map((text) =>
          text.includes('期限') || text.includes('几天') ? [1, 0, 0, 0] : [0, 0, 0, 1]
        );
      }
    };
    const app = buildApp({
      config: { chatMode: 'preset', retrievalStrategy: 'vector' } as never,
      embeddingClient: client,
      policyVectorIndex: load
    } as never);
    try {
      const first = await askJson(app, '换货期限是多久？');
      expect(first.status).toBe('answered');
      const second = await askJson(app, '换货期限是多久？');
      expect(second.status).toBe('answered');
      if (second.status !== 'answered') return;
      expect(second.source?.id).toBe('faq-exchange-window');
    } finally {
      await app.close();
    }
  });

  it('两个实例各配不同索引状态互不影响', async () => {
    const load = await readyLoad();
    const goodClient = stubEmbedding();
    const badClient = stubEmbedding();
    const good = buildApp({
      config: { chatMode: 'preset', retrievalStrategy: 'vector' } as never,
      embeddingClient: goodClient,
      policyVectorIndex: load
    } as never);
    const bad = buildApp({
      config: { chatMode: 'preset', retrievalStrategy: 'vector' } as never,
      embeddingClient: badClient,
      policyVectorIndex: {
        status: 'unavailable',
        code: 'policy_vector_artifact_mismatch',
        reason: 'policy_vector_index_unavailable:policy_vector_artifact_mismatch'
      }
    } as never);
    try {
      await askJson(good, '换货期限是多久？');
      await askJson(bad, '换货期限是多久？');
      expect(goodClient.calls).toHaveLength(1);
      expect(goodClient.calls[0]).toHaveLength(1);
      expect(badClient.calls).toHaveLength(0);
    } finally {
      await good.close();
      await bad.close();
    }
  });

  it('预置直答、规则与纯 BM25 请求不触发任何向量外呼', async () => {
    const client = stubEmbedding();
    const app = buildApp({
      config: { chatMode: 'preset', retrievalStrategy: 'bm25' } as never,
      embeddingClient: client,
      policyVectorIndex: await readyLoad()
    } as never);
    try {
      const response = await askJson(app, '换货期限是多久？');
      expect(response.status).toBe('answered');
      expect(client.calls).toHaveLength(0);
    } finally {
      await app.close();
    }
  });
});

describe('注入语料一致性与故障恢复', () => {
  it('访问范围或有效期变化使有效文件失配，修复文件后重新加载恢复', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'policy-vector-recover-'));
    tempDirs.push(dir);
    const artifact = await buildPolicyVectorArtifact({
      index: POLICY_INDEX,
      client: stubEmbedding(),
      outputPath: 'unused.json'
    });
    const file = join(dir, 'index.json');
    writeFileSync(file, '{broken');
    expect(loadRuntimePolicyVectorIndex({ path: file, index: POLICY_INDEX })).toMatchObject({
      status: 'unavailable',
      code: 'policy_vector_artifact_malformed'
    });

    writeFileSync(file, JSON.stringify(artifact));
    const changed: PolicyIndex = {
      ...POLICY_INDEX,
      entries: POLICY_INDEX.entries.map((entry, position) =>
        position === 0
          ? { ...entry, access: 'restricted' as const, effectiveFrom: '2025-01-01' }
          : entry
      )
    };
    expect(
      loadRuntimePolicyVectorIndex({
        path: file,
        index: changed,
        expected: { model: 'runtime-stub', dimensions: 4 }
      })
    ).toMatchObject({ status: 'unavailable', code: 'policy_vector_artifact_mismatch' });
    expect(
      loadRuntimePolicyVectorIndex({
        path: file,
        index: POLICY_INDEX,
        expected: { model: 'runtime-stub', dimensions: 4 }
      })
    ).toMatchObject({ status: 'ready' });
  });

  it('两个问段分别编码一次问题并共用一份只读文档索引', async () => {
    const load = await readyLoad();
    const client = stubEmbedding();
    const deps = {
      mode: 'preset' as const,
      strategy: 'rrf' as const,
      answerChain: 'simplified' as const,
      embeddingClient: client,
      policyVectorIndex: load
    };
    await collectGenerationCandidates(
      '换货期限是多久？',
      POLICY_INDEX.entries,
      deps,
      { retrievalMs: 0, retrievalEndedAt: 0, gateMs: 0 }
    );
    await collectGenerationCandidates(
      '退货邮费谁承担？',
      POLICY_INDEX.entries,
      deps,
      { retrievalMs: 0, retrievalEndedAt: 0, gateMs: 0 }
    );
    expect(client.calls).toHaveLength(2);
    expect(client.calls.every((inputs) => inputs.length === 1)).toBe(true);
  });

  it('无查询客户端与精排失败各走原路线，不误报索引损坏', async () => {
    const load = await readyLoad();
    const noClientReasons: Array<{ route: string; reason?: string }> = [];
    const noClient = buildApp({
      config: { chatMode: 'preset', retrievalStrategy: 'rrf' } as never,
      policyVectorIndex: load,
      observeRoute: (event: RetrievalObservation) =>
        noClientReasons.push({ route: event.route, reason: event.reason })
    } as never);
    try {
      const response = await askJson(noClient, '换货期限是多久？');
      expect(response.status).toBe('answered');
      expect(noClientReasons[0]?.route).toBe('rrf-fallback-bm25');
      expect(noClientReasons[0]?.reason).toBe('向量适配器未配置');
    } finally {
      await noClient.close();
    }

    const client = stubEmbedding();
    const rerankClient: RerankClient = {
      model: 'failing-rerank',
      rank: async () => {
        throw new Error('rerank down');
      }
    };
    const rerankReasons: Array<{ route: string; reason?: string }> = [];
    const withRerank = buildApp({
      config: { chatMode: 'preset', retrievalStrategy: 'rrf-rerank', rerankEnabled: true } as never,
      embeddingClient: client,
      rerankClient,
      policyVectorIndex: load,
      observeRoute: (event: RetrievalObservation) =>
        rerankReasons.push({ route: event.route, reason: event.reason })
    } as never);
    try {
      const response = await askJson(withRerank, '换货期限是多久？');
      expect(response.status).toBe('answered');
      expect(client.calls).toHaveLength(1);
      expect(client.calls[0]).toHaveLength(1);
      expect(rerankReasons[0]?.route).toBe('rrf-rerank-fallback-rrf');
      expect(rerankReasons[0]?.reason).not.toContain('policy_vector');
    } finally {
      await withRerank.close();
    }
  });

  it('商品联合追问只编码本轮政策问题，商品焦点不入共享索引', async () => {
    const load = await readyLoad();
    const client = stubEmbedding();
    const classify = vi.fn(async (input: IntentClassifierInput | string) => {
      const text = typeof input === 'string' ? input : input.question;
      return text.includes('充电线') ? 'product_policy_qa' : 'product_qa';
    });
    const generate = vi.fn(async ({ question: _question, candidates }: {
      question: string;
      candidates: readonly { faqId: string; excerpt: string }[];
    }) => {
      const policy = candidates.find((candidate) => candidate.faqId.startsWith('faq-'));
      if (!policy) return { status: 'insufficient_evidence' };
      return {
        status: 'answered',
        faqId: policy.faqId,
        evidenceQuote: policy.excerpt,
        answer: policy.excerpt
      };
    });
    const app = buildApp({
      config: {
        chatMode: 'deepseek',
        deepseekApiKey: 'sk-server-test',
        policyAnswerChain: 'simplified',
        retrievalStrategy: 'rrf-rerank'
      } as never,
      handoffClassifier: { classify: classify as never },
      generate: { generate } as never,
      embeddingClient: client,
      policyVectorIndex: load
    } as never);
    try {
      const contextResponse = await app.inject({
        method: 'POST',
        url: '/api/chat/context',
        headers: JSON_HEADERS,
        payload: {}
      });
      expect(contextResponse.statusCode).toBe(201);
      const contextId = contextResponse.json<{ contextId: string }>().contextId;
      const cookie = String(contextResponse.headers['set-cookie']).split(';')[0]!;
      const askJoint = async (question: string) => {
        const response = await app.inject({
          method: 'POST',
          url: '/api/chat',
          headers: {
            ...JSON_HEADERS,
            cookie,
            [CHAT_CONTEXT_HEADER]: contextId
          },
          payload: { question }
        });
        expect(response.statusCode).toBe(200);
        return response.json<ChatResponse>();
      };
      expect((await askJoint('L1 Pro 的续航多久？')).status).toBe('answered');
      const joint = await askJoint('它的充电线丢了还能退吗？');
      expect(joint.status).toBe('answered');
      if (joint.status !== 'answered') return;
      const sources = joint.sources ?? [joint.source];
      expect(sources.some((source) => source.kind === 'product' && source.id === 'product:l1-pro:accessories')).toBe(true);
      // 焦点来自上一轮商品；政策侧只编码本轮脱敏问题，没有整库文档重建。
      expect(client.calls).toHaveLength(1);
      expect(client.calls[0]).toHaveLength(1);
      expect(generate.mock.calls[0]?.[0].question).toBe('它的充电线丢了还能退吗？');
    } finally {
      await app.close();
    }
  });
});
