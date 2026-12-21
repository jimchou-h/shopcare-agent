import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp, type BuildAppOptions } from '../src/server/app';
import { loadConfig } from '../src/server/config';
import type { ServerConfig } from '../src/server/config';
import { FAQ_CORPUS_VERSION, POLICY_INDEX } from '../src/server/faq/corpus';
import type { DeepSeekGenerator } from '../src/server/deepseek/client';
import type { FaqEntry, PolicyIndex } from '../src/server/faq/corpus/build';
import { collectGenerationCandidates , answerChatQuestion } from '../src/server/policy/answer-question';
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

/**
 * 正式 C 对照的公开题与应带出处条款：用「换货期限」这条公开政策，
 * 引文逐字取自原文，便于核对生成器是否真的拿到了可定位依据。
 */
const FORMAL_C_QUESTION = '换货期限是多久？';
const FORMAL_C_EXPECTED_ID = 'faq-exchange-window';
const FORMAL_C_QUOTE = '顾客自签收商品之日起 7 天内（含第 7 天）可提交换货申请';
const FORMAL_C_ANSWER = '顾客自签收商品之日起 7 天内可以申请换货。';

type FormalCBehavior = 'grounded' | 'both-fail' | 'wrong-clause';

interface FormalCCalls {
  classify: number;
  rerank: number;
  generate: number;
}

interface FormalCTurn {
  arm: 'A' | 'B';
  httpStatus: number;
  response: ChatResponse;
  route?: RetrievalObservation;
  embeddingCalls: string[][];
  /** 精排器实际收到的候选 ID（精排前顺序）。 */
  rerankInputIds: string[];
  /** 生成器每次实际收到的候选 ID。 */
  generationInputIds: string[][];
  calls: FormalCCalls;
  /** 引文是否能定位到本题应引用的条款原文。 */
  quoteLocatable: boolean;
}

interface FormalCRunOptions {
  arm: 'A' | 'B';
  behavior?: FormalCBehavior;
  protocol?: 'json' | 'sse';
}

/** 固定编码替身：只按关键词生成向量，绝不访问网络；calls 记录每次实际送入的输入。 */
function formalCEmbedding(degrade: boolean): EmbeddingClient & { calls: string[][] } {
  const calls: string[][] = [];
  return {
    model: 'runtime-stub',
    dimensions: 4,
    calls,
    embed: async (inputs) => {
      calls.push([...inputs]);
      // 反例场景：两侧一起降级时连查询编码也失败，用于暴露「结果相同即通过」的假象。
      if (degrade) throw new Error('stub embedding unavailable');
      return inputs.map((text) => {
        if (text.includes('期限') || text.includes('几天')) return [1, 0, 0, 0];
        if (text.includes('运费') || text.includes('邮费')) return [0, 1, 0, 0];
        if (text.includes('退货')) return [0, 0, 1, 0];
        return [0, 0, 0, 1];
      });
    }
  };
}

/** 精排替身：反转分值让顺序必然改变，并留下精排前的真实候选顺序。 */
function formalCRerank(calls: FormalCCalls, rerankInputIds: string[]): RerankClient {
  return {
    model: 'formal-c-rerank',
    rank: async (_query, documents) => {
      calls.rerank += 1;
      // 按摘录映射回条款 ID，供测试核对精排前后名次，不能只凭生成结果倒推。
      rerankInputIds.splice(
        0,
        rerankInputIds.length,
        ...documents.map((document) =>
          POLICY_INDEX.entries.find((entry) => entry.excerpt === document)?.id ?? 'unknown')
      );
      // 首位保持目标条款，其余按原名次反向打分：精排确实改变名次，且目标仍在入模预算内。
      return documents.map((_document, index) => ({
        index,
        relevance: index === 0 ? 1000 : index
      }));
    }
  };
}

/** 生成替身：固定返回可定位引文，或按反例要求拒答/引用错误条款。 */
function formalCGenerate(
  behavior: FormalCBehavior,
  calls: FormalCCalls,
  generationInputIds: string[][]
): DeepSeekGenerator {
  return {
    generate: async ({ candidates }) => {
      calls.generate += 1;
      generationInputIds.push(candidates.map((candidate) => candidate.faqId));
      if (behavior === 'both-fail') {
        return { status: 'insufficient_evidence' };
      }
      const wrong = behavior === 'wrong-clause';
      const targetId = wrong ? 'faq-exchange-condition' : FORMAL_C_EXPECTED_ID;
      return {
        status: 'answered',
        faqId: targetId,
        // 引文逐字来自条款原文，服务端引文校验据此判定能否展示。
        evidenceQuote: wrong
          ? '申请换货的商品应保持完好，配件、赠品及原包装齐全'
          : FORMAL_C_QUOTE,
        answer: FORMAL_C_ANSWER
      };
    }
  };
}

/** 在独立实例上走一次正式 C 的 /api/chat（JSON 或 SSE 终态），采集调用与路线证据。 */
async function runFormalCTurn(options: FormalCRunOptions): Promise<FormalCTurn> {
  const behavior = options.behavior ?? 'grounded';
  const protocol = options.protocol ?? 'json';
  const embedding = formalCEmbedding(behavior === 'both-fail');
  const calls: FormalCCalls = { classify: 0, rerank: 0, generate: 0 };
  const rerankInputIds: string[] = [];
  const generationInputIds: string[][] = [];
  const routes: RetrievalObservation[] = [];
  const classify = vi.fn(async () => {
    calls.classify += 1;
    return 'policy';
  });
  const appConfig: ServerConfig = {
    chatMode: 'deepseek',
    deepseekApiKey: 'sk-server-test',
    policyAnswerChain: 'simplified',
    retrievalStrategy: 'rrf-rerank',
    rerankEnabled: true,
    // 关闭答案缓存与审核直答：两侧必须实际走检索、精排和生成。
    directAnswer: { enabled: false },
    policyPreclassificationEnabled: false,
    databasePath: ':memory:'
  };
  const appOptions: BuildAppOptions = {
    config: appConfig,
    handoffClassifier: { classify: classify as never },
    generate: formalCGenerate(behavior, calls, generationInputIds) as never,
    embeddingClient: embedding,
    rerankClient: formalCRerank(calls, rerankInputIds),
    // A 未启用预计算走逐次在线编码；B 注入只读索引，运行期不再文档外呼。
    ...(options.arm === 'B' ? { policyVectorIndex: await readyLoad() } : {}),
    observeRoute: (event: RetrievalObservation) => routes.push(event),
    rateLimit: { limit: 100_000, windowMs: 60_000 }
  };
  const app = buildApp(appOptions);
  try {
    let httpStatus: number;
    let response: ChatResponse;
    if (protocol === 'json') {
      const http = await app.inject({
        method: 'POST',
        url: '/api/chat',
        headers: JSON_HEADERS,
        payload: { question: FORMAL_C_QUESTION }
      });
      httpStatus = http.statusCode;
      response = http.json<ChatResponse>();
    } else {
      const http = await app.inject({
        method: 'POST',
        url: '/api/chat/stream',
        headers: { ...JSON_HEADERS, accept: 'text/event-stream' },
        payload: { question: FORMAL_C_QUESTION }
      });
      httpStatus = http.statusCode;
      const events = http.body
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trim())
        .filter(Boolean)
        .map((line) => chatStreamEventSchema.parse(JSON.parse(line)));
      const finalEvent = events.find((event) => event.type === 'final');
      if (!finalEvent || finalEvent.type !== 'final') throw new Error('SSE 缺少终态事件');
      response = finalEvent.response;
    }
    const expected = POLICY_INDEX.entries.find((entry) => entry.id === FORMAL_C_EXPECTED_ID)!;
    return {
      arm: options.arm,
      httpStatus,
      response,
      route: routes.at(-1),
      embeddingCalls: embedding.calls,
      rerankInputIds: [...rerankInputIds],
      generationInputIds,
      calls,
      quoteLocatable: behavior === 'grounded' && expected.excerpt.includes(FORMAL_C_QUOTE)
    };
  } finally {
    await app.close();
  }
}

/**
 * 正式 C 对照验证器：只有逐侧确认真实生成、未降级、引用落在指定条款，
 * 才允许判正例通过。两侧相同、HTTP 200 或生成器被调用都不能替代这些证据。
 */
function formalCVerification(a: FormalCTurn, b: FormalCTurn, expectedId: string): string[] {
  const reasons: string[] = [];
  for (const turn of [a, b]) {
    const label = `${turn.arm} 侧`;
    if (turn.httpStatus !== 200) {
      reasons.push(`${label} HTTP ${turn.httpStatus}`);
    }
    if (turn.route?.degraded || turn.route?.route !== 'rrf-rerank') {
      reasons.push(`${label} 未走完整 rrf-rerank（${turn.route?.route ?? '无路线'}）`);
    }
    if (turn.response.status !== 'answered') {
      reasons.push(`${label} 未回答（${turn.response.status}）`);
    } else {
      if (turn.response.mode !== 'generated') {
        reasons.push(`${label} 非生成模式（${turn.response.mode}）`);
      }
      if (turn.response.source.id !== expectedId) {
        reasons.push(`${label} 出处错误（${turn.response.source.id}）`);
      }
    }
    if (turn.calls.generate !== 1) {
      reasons.push(`${label} 生成调用 ${turn.calls.generate}`);
    }
    if (!turn.quoteLocatable) {
      reasons.push(`${label} 引文无法定位到指定条款`);
    }
    if (turn.generationInputIds.length === 0 || turn.generationInputIds[0]!.length === 0) {
      reasons.push(`${label} 生成器未收到候选`);
    }
  }
  return reasons;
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
    const appConfig: ServerConfig = { chatMode: 'preset', retrievalStrategy: 'vector' };
    const appOptions: BuildAppOptions = {
      config: appConfig,
      embeddingClient: reusedClient,
      policyVectorIndex: load
    };
    const app = buildApp(appOptions);
    try {
      const first = await askJson(app, '换货期限是多久？');
      const second = await askJson(app, '退货邮费谁承担？');
      expect(reusedClient.calls).toHaveLength(2);
      expect(reusedClient.calls.every((inputs) => inputs.length === 1)).toBe(true);

      const onlineClient = stubEmbedding();
      const onlineConfig: ServerConfig = { chatMode: 'preset', retrievalStrategy: 'vector' };
      const onlineOptions: BuildAppOptions = {
        config: onlineConfig,
        embeddingClient: onlineClient,
        policyVectorIndex: { status: 'unset' }
      };
      const online = buildApp(onlineOptions);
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
    const appConfig: ServerConfig = { chatMode: 'preset', retrievalStrategy: 'vector' };
    const appOptions: BuildAppOptions = {
      config: appConfig,
      embeddingClient: client,
      policyVectorIndex: load
    };
    const app = buildApp(appOptions);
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
      const appConfig: ServerConfig = {
        chatMode: 'deepseek',
        deepseekApiKey: 'sk-server-test',
        policyAnswerChain: 'simplified',
        retrievalStrategy: 'rrf-rerank'
      };
      const generator: DeepSeekGenerator = {
        generate: async ({ candidates }: { candidates: ReadonlyArray<{ faqId: string }> }) => ({
          status: 'answered',
          faqId: candidates[0]?.faqId ?? 'faq-exchange-window',
          evidenceQuote: '固定引文',
          answer: '固定答复'
        })
      };
      const appOptions: BuildAppOptions = {
        config: appConfig,
        generate: generator,
        embeddingClient: client,
        policyVectorIndex,
        observeRoute: (event: RetrievalObservation) => observations.push(event)
      };
      const app = buildApp(appOptions);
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
    const appConfig: ServerConfig = { chatMode: 'preset', retrievalStrategy: 'rrf' };
    const appOptions: BuildAppOptions = {
      config: appConfig,
      embeddingClient: client,
      policyVectorIndex: {
        status: 'unavailable',
        code: 'policy_vector_checksum_mismatch',
        reason: 'policy_vector_index_unavailable:policy_vector_checksum_mismatch'
      },
      observeRoute: (event: RetrievalObservation) => reasons.push({ route: event.route, reason: event.reason })
    };
    const app = buildApp(appOptions);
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
    const appConfig: ServerConfig = { chatMode: 'preset', retrievalStrategy: 'vector' };
    const appOptions: BuildAppOptions = {
      config: appConfig,
      embeddingClient: client,
      policyVectorIndex: { status: 'unset' }
    };
    const app = buildApp(appOptions);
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
          (text.includes('期限') || text.includes('几天') ? [1, 0, 0, 0] : [0, 0, 0, 1]));
      }
    };
    const appConfig: ServerConfig = { chatMode: 'preset', retrievalStrategy: 'vector' };
    const appOptions: BuildAppOptions = {
      config: appConfig,
      embeddingClient: client,
      policyVectorIndex: load
    };
    const app = buildApp(appOptions);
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
    const goodConfig: ServerConfig = { chatMode: 'preset', retrievalStrategy: 'vector' };
    const goodOptions: BuildAppOptions = {
      config: goodConfig,
      embeddingClient: goodClient,
      policyVectorIndex: load
    };
    const good = buildApp(goodOptions);
    const badConfig: ServerConfig = { chatMode: 'preset', retrievalStrategy: 'vector' };
    const badOptions: BuildAppOptions = {
      config: badConfig,
      embeddingClient: badClient,
      policyVectorIndex: {
        status: 'unavailable',
        code: 'policy_vector_artifact_mismatch',
        reason: 'policy_vector_index_unavailable:policy_vector_artifact_mismatch'
      }
    };
    const bad = buildApp(badOptions);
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
    const appConfig: ServerConfig = { chatMode: 'preset', retrievalStrategy: 'bm25' };
    const appOptions: BuildAppOptions = {
      config: appConfig,
      embeddingClient: client,
      policyVectorIndex: await readyLoad()
    };
    const app = buildApp(appOptions);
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
        (position === 0
          ? { ...entry, access: 'restricted' as const, effectiveFrom: '2025-01-01' }
          : entry))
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
    const noClientConfig: ServerConfig = { chatMode: 'preset', retrievalStrategy: 'rrf' };
    const noClientOptions: BuildAppOptions = {
      config: noClientConfig,
      policyVectorIndex: load,
      observeRoute: (event: RetrievalObservation) =>
        noClientReasons.push({ route: event.route, reason: event.reason })
    };
    const noClient = buildApp(noClientOptions);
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
    const withRerankConfig: ServerConfig = {
      chatMode: 'preset',
      retrievalStrategy: 'rrf-rerank',
      rerankEnabled: true
    };
    const withRerankOptions: BuildAppOptions = {
      config: withRerankConfig,
      embeddingClient: client,
      rerankClient,
      policyVectorIndex: load,
      observeRoute: (event: RetrievalObservation) =>
        rerankReasons.push({ route: event.route, reason: event.reason })
    };
    const withRerank = buildApp(withRerankOptions);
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
    const generate = vi.fn(async ({ candidates }: {
      question: string;
      candidates: ReadonlyArray<{ faqId: string; excerpt: string }>;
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
    const appConfig: ServerConfig = {
      chatMode: 'deepseek',
      deepseekApiKey: 'sk-server-test',
      policyAnswerChain: 'simplified',
      retrievalStrategy: 'rrf-rerank'
    };
    const generator = { generate };
    const appOptions: BuildAppOptions = {
      config: appConfig,
      handoffClassifier: { classify: classify as never },
      generate: generator as never,
      embeddingClient: client,
      policyVectorIndex: load
    };
    const app = buildApp(appOptions);
    try {
      const contextResponse = await app.inject({
        method: 'POST',
        url: '/api/chat/context',
        headers: JSON_HEADERS,
        payload: {}
      });
      expect(contextResponse.statusCode).toBe(201);
      const { contextId } = contextResponse.json<{ contextId: string }>();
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

describe('正式 C 的 A/B 行为证据（deepseek + simplified + rrf-rerank）', () => {
  it('反例：两侧一起降级并拒答时，仅凭结果相同与 HTTP 200 不得判为通过', async () => {
    const a = await runFormalCTurn({ arm: 'A', behavior: 'both-fail' });
    const b = await runFormalCTurn({ arm: 'B', behavior: 'both-fail' });
    // 旧口径会看到「两侧相同 + HTTP 200 + 生成器已启动」，这正是必须排除的假通过。
    expect(a.httpStatus).toBe(200);
    expect(b.httpStatus).toBe(200);
    expect(JSON.stringify(a.response)).toBe(JSON.stringify(b.response));
    expect(a.calls.generate).toBeGreaterThan(0);
    expect(b.calls.generate).toBeGreaterThan(0);
    const reasons = formalCVerification(a, b, FORMAL_C_EXPECTED_ID);
    expect(reasons.length).toBeGreaterThan(0);
    expect(reasons.join(' ')).toContain('未回答');
    expect(reasons.join(' ')).toContain('rrf-rerank');
  });

  it('反例：两侧都带出处但引用了错误条款时判为验证失败', async () => {
    const a = await runFormalCTurn({ arm: 'A', behavior: 'wrong-clause' });
    const b = await runFormalCTurn({ arm: 'B', behavior: 'wrong-clause' });
    expect(a.response.status).toBe('answered');
    expect(b.response.status).toBe('answered');
    expect(JSON.stringify(a.response)).toBe(JSON.stringify(b.response));
    const reasons = formalCVerification(a, b, FORMAL_C_EXPECTED_ID);
    expect(reasons.join(' ')).toContain('出处错误');
  });

  it('正例：两侧各自完整生成、未降级、出处正确，逐题候选与入模、答案一致', async () => {
    const a = await runFormalCTurn({ arm: 'A' });
    const b = await runFormalCTurn({ arm: 'B' });
    expect(formalCVerification(a, b, FORMAL_C_EXPECTED_ID)).toEqual([]);

    // 先分别断言每一侧，再逐题比对，避免「两侧一起失败」混过正例。
    for (const turn of [a, b]) {
      expect(turn.route?.route).toBe('rrf-rerank');
      expect(turn.route?.degraded).toBe(false);
      expect(turn.response.status).toBe('answered');
      if (turn.response.status !== 'answered') continue;
      expect(turn.response.mode).toBe('generated');
      expect(turn.response.source.id).toBe(FORMAL_C_EXPECTED_ID);
      expect(turn.response.source.version).toBe(FAQ_CORPUS_VERSION);
      expect(turn.response.answer).toContain('7 天');
      expect(turn.quoteLocatable).toBe(true);
    }
    expect(a.response).toEqual(b.response);
    expect(a.route?.candidates).toEqual(b.route?.candidates);
    expect(a.route?.modelInputCandidateIds).toEqual(b.route?.modelInputCandidateIds);
    expect(a.generationInputIds).toEqual(b.generationInputIds);
    expect(a.generationInputIds.every((ids) => ids.includes(FORMAL_C_EXPECTED_ID))).toBe(true);

    // 精排必须实际改变顺序，而不是原样返回融合名次。
    expect(a.rerankInputIds.length).toBeGreaterThan(1);
    expect(a.route?.candidates).not.toEqual(a.rerankInputIds);
    expect(b.route?.candidates).not.toEqual(b.rerankInputIds);
  });

  it('调用账本：A 文档 1/问题 1，B 文档 0/问题 1，分类、精排和生成调用不增加', async () => {
    const a = await runFormalCTurn({ arm: 'A' });
    const b = await runFormalCTurn({ arm: 'B' });
    expect(a.embeddingCalls).toHaveLength(2);
    expect(a.embeddingCalls[0]).toHaveLength(POLICY_INDEX.entries.length);
    expect(a.embeddingCalls[1]).toHaveLength(1);
    expect(b.embeddingCalls).toHaveLength(1);
    expect(b.embeddingCalls[0]).toHaveLength(1);
    expect(a.calls.classify).toBe(1);
    expect(b.calls.classify).toBe(a.calls.classify);
    expect(a.calls.rerank).toBe(1);
    expect(b.calls.rerank).toBe(a.calls.rerank);
    expect(a.calls.generate).toBe(1);
    expect(b.calls.generate).toBe(a.calls.generate);
    // 业务状态与调用同口径：两侧都真正生成并带正确出处。
    expect(formalCVerification(a, b, FORMAL_C_EXPECTED_ID)).toEqual([]);
  });

  it('JSON 与 SSE 终态一致，两侧各自用独立实例可复跑', async () => {
    const aJson = await runFormalCTurn({ arm: 'A', protocol: 'json' });
    const aSse = await runFormalCTurn({ arm: 'A', protocol: 'sse' });
    const bJson = await runFormalCTurn({ arm: 'B', protocol: 'json' });
    const bSse = await runFormalCTurn({ arm: 'B', protocol: 'sse' });
    expect(aSse.response).toEqual(aJson.response);
    expect(bSse.response).toEqual(bJson.response);
    expect(formalCVerification(aJson, bJson, FORMAL_C_EXPECTED_ID)).toEqual([]);
    expect(formalCVerification(aSse, bSse, FORMAL_C_EXPECTED_ID)).toEqual([]);
  });
});

/** 1.1 拆路由专项：两个入口都从应用装配拿到同一份预计算索引依赖。 */
describe('拆路由后两个入口共用索引依赖', () => {
  const askSseQuestion = async (app: FastifyInstance, question: string): Promise<ChatResponse> => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/chat/stream',
      headers: { ...JSON_HEADERS, accept: 'text/event-stream' },
      payload: { question }
    });
    expect(response.statusCode).toBe(200);
    const events = response.body
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim())
      .filter(Boolean)
      .map((line) => chatStreamEventSchema.parse(JSON.parse(line)));
    const final = events.at(-1);
    if (!final || final.type !== 'final') throw new Error('SSE 缺少终态事件');
    return final.response;
  };

  const buildBoth = (
    index: PolicyVectorIndexLoad,
    client: EmbeddingClient,
    strategy: 'vector' | 'rrf' = 'vector'
  ) =>
    buildApp({
      config: { chatMode: 'preset', retrievalStrategy: strategy },
      embeddingClient: client,
      policyVectorIndex: index
    });

  it('有效索引下 JSON 与 SSE 都不编码文档、各自只编码一次问题', async () => {
    const load = await readyLoad();
    const client = stubEmbedding();
    const app = buildBoth(load, client);
    try {
      const json = await askJson(app, '换货期限是多久？');
      const sse = await askSseQuestion(app, '退货邮费谁承担？');
      expect(json.status).toBe('answered');
      expect(sse).toBeDefined();
      // 两次调用各是一个问段，没有一次是全库文档编码。
      expect(client.calls).toHaveLength(2);
      expect(client.calls.every((inputs) => inputs.length === 1)).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('配置失配时两个入口都不编码，未配置时两入口各自保留在线编码', async () => {
    const unavailable: PolicyVectorIndexLoad = {
      status: 'unavailable',
      code: 'policy_vector_checksum_mismatch',
      reason: 'policy_vector_index_unavailable:policy_vector_checksum_mismatch'
    };
    const mismatchClient = stubEmbedding();
    const mismatchApp = buildBoth(unavailable, mismatchClient, 'rrf');
    try {
      expect((await askJson(mismatchApp, '换货期限是多久？')).status).toBe('answered');
      expect(await askSseQuestion(mismatchApp, '退货邮费谁承担？')).toBeDefined();
      expect(mismatchClient.calls).toHaveLength(0);
    } finally {
      await mismatchApp.close();
    }

    const onlineClient = stubEmbedding();
    const onlineApp = buildBoth({ status: 'unset' }, onlineClient);
    try {
      expect((await askJson(onlineApp, '换货期限是多久？')).status).toBe('answered');
      expect(onlineClient.calls[0]).toHaveLength(POLICY_INDEX.entries.length);
      // 首轮在线编码后，随后问题仍按未配置路径逐次编码。
      expect(await askSseQuestion(onlineApp, '退货邮费谁承担？')).toBeDefined();
      expect(onlineClient.calls.length).toBeGreaterThanOrEqual(2);
    } finally {
      await onlineApp.close();
    }
  });
});
