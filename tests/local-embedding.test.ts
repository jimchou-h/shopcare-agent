import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runProcess } from './support/async-process';
import { describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/server/config';
import { createLocalEmbeddings } from '../src/server/faq/local-embedding';

import { POLICY_INDEX } from '../src/server/faq/corpus';
import { buildPolicyVectorArtifact, checksumOf, verifyArtifact } from '../src/server/faq/policy-vectors';
import { buildApp } from '../src/server/app';
import { openDatabase } from '../src/server/db/database';
import { prepareLocalEmbeddingDeployment } from '../src/server/local-embedding-deployment';
import { createRecordingTracer } from '../src/server/tracing/recorder';
import type { TraceRecord } from '../src/server/tracing/types';

const local = { CHAT_MODE: 'preset', EMBEDDING_PROVIDER: 'local' };
const ask = (app: ReturnType<typeof buildApp>) => app.inject({
  method: 'POST',
  url: '/api/chat',
  payload: { question: '换货期限是多久？' },
  headers: { host: 'eval.shopcare.test', origin: 'http://eval.shopcare.test' }
});

describe('本地向量', () => {
  it('显式选择本地空间，禁止拼接云端配置与既有 Milvus', () => {
    expect(loadConfig(local)).toMatchObject({ embeddingProvider: 'local', embeddingModel: 'Xenova/bge-small-zh-v1.5' });
    expect(loadConfig({ CHAT_MODE: 'preset' }).embeddingProvider).toBeUndefined();
    expect(() => loadConfig({ ...local, EMBEDDING_PROVIDER: 'typo' })).toThrow(/EMBEDDING_PROVIDER/);
    expect(() => loadConfig({ ...local, EMBEDDING_MODEL: 'cloud' })).toThrow(/EMBEDDING_MODEL/);
    expect(() => loadConfig({ ...local, POLICY_VECTOR_BACKEND: 'milvus' })).toThrow(/local/);
  });

  it('惰性加载一次，按原顺序跨批返回，加载失败可重试', async () => {
    const run = vi.fn(async (texts: string[]) => {
      const data = new Float32Array(texts.length * 512);
      texts.forEach((text, i) => { data[i * 512 + Number(text)] = 1; });
      return { dims: [texts.length, 512], data };
    });
    const load = vi.fn().mockRejectedValueOnce(new Error('path')).mockResolvedValue(run);
    const client = createLocalEmbeddings(undefined, load);
    expect(await client.embed([])).toEqual([]);
    expect(load).not.toHaveBeenCalled();
    await expect(client.embed(['1'])).rejects.toMatchObject({ reason: 'unavailable' });
    const [rows, other] = await Promise.all([client.embed(Array.from({ length: 35 }, (_, i) => String(i))), client.embed(['8'])]);
    expect(load).toHaveBeenCalledTimes(2);
    expect(rows.map((r) => r.indexOf(1))).toEqual(Array.from({ length: 35 }, (_, i) => i));
    expect(other[0]?.[8]).toBe(1);
    expect(run.mock.calls.length).toBeGreaterThan(2);
  });

  it('文件绑定本地提供方，即使模型名与维度相同也拒绝云端制品', async () => {
    const client = createLocalEmbeddings(undefined, async () => async (texts) => {
      const data = new Float32Array(512 * texts.length);
      texts.forEach((_, i) => { data[512 * i] = 1; });
      return { dims: [texts.length, 512], data };
    });
    const artifact = await buildPolicyVectorArtifact({ index: POLICY_INDEX, client, outputPath: 'unused' });
    expect(artifact.provider).toBe('local');
    expect(verifyArtifact(artifact, POLICY_INDEX, { expected: client }).ok).toBe(true);
    expect(verifyArtifact(artifact, POLICY_INDEX, { expected: { ...client, provider: 'siliconflow' } }).ok).toBe(false);
    const cloud = { ...artifact, provider: 'siliconflow' as const };
    cloud.checksum = checksumOf(cloud);
    expect(verifyArtifact(cloud, POLICY_INDEX, { expected: client }).ok).toBe(false);

    // 即使没有云端凭证也要在装载阶段识别跨空间文件，不能误报为适配器缺失。
    const root = mkdtempSync(join(tmpdir(), 'shopcare-local-mismatch-'));
    try {
      const path = join(root, 'local.json');
      writeFileSync(path, JSON.stringify(artifact));
      for (const provider of [undefined, 'siliconflow']) {
        const reasons: Array<string | undefined> = [];
        const app = buildApp({
          config: loadConfig({
            CHAT_MODE: 'preset',
            DATABASE_PATH: ':memory:',
            EMBEDDING_PROVIDER: provider,
            RETRIEVAL_STRATEGY: 'vector',
            POLICY_VECTOR_INDEX_PATH: path
          }),
          observeRoute: (event) => { reasons.push(event.reason); }
        });
        try {
          expect((await ask(app)).statusCode).toBe(200);
          expect(reasons).toEqual(['policy_vector_index_unavailable:policy_vector_artifact_mismatch']);
        } finally {
          await app.close();
        }
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('本地文件缺失时即使环境中有云端 Key 也只降级到 BM25', async () => {
    const request = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network'));
    const routes: string[] = [];
    const app = buildApp({
      config: loadConfig({
        ...local,
        DATABASE_PATH: ':memory:',
        RETRIEVAL_STRATEGY: 'vector',
        LOCAL_EMBEDDING_CACHE_DIR: 'missing-model',
        SILICONFLOW_API_KEY: 'fixture-key'
      }),
      observeRoute: (info) => { routes.push(info.route); }
    });
    try {
      const response = await ask(app);
      expect(response.statusCode).toBe(200);
      expect(request).not.toHaveBeenCalled();
      expect(routes).toEqual(['vector-fallback-bm25']);
    } finally {
      await app.close();
      request.mockRestore();
    }
  });

  it('启用熔断时，简化版 C 只计实际出站，本地编码与缓存命中扣零次', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shopcare-local-usage-'));
    const databasePath = join(dir, 'usage.sqlite');
    const policyVectorIndexPath = join(dir, 'policy.json');
    const query = vi.fn(async (texts: string[]) => {
      const data = new Float32Array(512 * texts.length);
      texts.forEach((text, i) => { data[512 * i + (/期限|几天/u.test(text) ? 0 : 1)] = 1; });
      return { dims: [texts.length, 512], data };
    });
    const client = createLocalEmbeddings(undefined, async () => query);
    const artifact = await buildPolicyVectorArtifact({ index: POLICY_INDEX, client, outputPath: policyVectorIndexPath });
    writeFileSync(policyVectorIndexPath, JSON.stringify(artifact));
    query.mockClear();
    const { excerpt } = POLICY_INDEX.entries.find((entry) => entry.id === 'faq-exchange-window')!;
    const request = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      if (String(input) === 'https://api.siliconflow.cn/v1/rerank') {
        const { documents } = JSON.parse(String(init?.body)) as { documents: string[] };
        return Response.json({ results: documents.map((text, index) => ({ index, relevance_score: text === excerpt ? 1 : 0 })) });
      }
      if (String(input) === 'https://api.deepseek.com/chat/completions') {
        const content = `${JSON.stringify({
          id: 'q1',
          status: 'answered',
          faqId: 'faq-exchange-window',
          evidenceQuote: '顾客自签收商品之日起 7 天内（含第 7 天）可提交换货申请',
          answer: '顾客自签收商品之日起 7 天内可以申请换货。' })}\n`;
        const frame = JSON.stringify({ choices: [{ delta: { content }, finish_reason: 'stop' }] });
        return new Response(`data: ${frame}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
      }
      throw new Error('unexpected provider');
    });
    const records: TraceRecord[] = [];
    const cache = new Map<string, string>();
    const app = buildApp({
      serviceCircuit: {},
      config: {
        chatMode: 'deepseek',
        policyAnswerChain: 'simplified',
        retrievalStrategy: 'rrf-rerank',
        policyPreclassificationEnabled: true,
        deepseekApiKey: 'fixture-deepseek',
        siliconFlowApiKey: 'fixture-rerank',
        demoAccess: 'restricted',
        databasePath,
        policyVectorIndexPath,
        rerankEnabled: true,
        directAnswer: { enabled: true },
        answerCache: {
          enabled: true, url: 'redis://127.0.0.1:6379', ttlMs: 10000, timeoutMs: 50, namespace: 'fixture'
        }
      },
      embeddingClient: client,
      answerCacheStore: {
        get: async (key) => cache.get(key),
        set: async (key, value) => { cache.set(key, value); }
      },
      tracer: createRecordingTracer({ sink: { record: (record) => { records.push(record); } } })
    });
    const usageDb = openDatabase(databasePath, { readOnly: true });
    const used = () => usageDb.prepare('SELECT COALESCE(SUM(calls), 0) AS used FROM model_daily_usage').get()?.used;
    try {
      expect(used()).toBe(0);
      const generated = await ask(app);
      expect(generated.json()).toMatchObject({ status: 'answered', source: { id: 'faq-exchange-window' } });
      expect(records[0]?.attributes).toMatchObject({ indexSource: 'snapshot', localQueryEncodeCalls: 1, localDocumentEncodeCalls: 0 });
      expect(request.mock.calls.map(([url]) => url)).toEqual([
        'https://api.siliconflow.cn/v1/rerank', 'https://api.deepseek.com/chat/completions'
      ]);
      expect(used()).toBe(2);
      expect(query).toHaveBeenCalledTimes(1);
      expect((await ask(app)).json()).toMatchObject({ status: 'answered' });
      expect(records[1]?.attributes).toMatchObject({ indexSource: 'unused', localQueryEncodeCalls: 0, localDocumentEncodeCalls: 0 });
      const direct = await app.inject({
        method: 'POST',
        url: '/api/chat',
        headers: { host: 'eval.shopcare.test', origin: 'http://eval.shopcare.test' },
        payload: { question: '退货期限是多久？' }
      });
      expect(direct.json()).toMatchObject({ status: 'answered', source: { id: 'faq-return-window' } });
      expect(records[2]?.attributes).toMatchObject({ indexSource: 'unused', localQueryEncodeCalls: 0, localDocumentEncodeCalls: 0 });
      expect(request).toHaveBeenCalledTimes(2);
      expect(query).toHaveBeenCalledTimes(1);
      expect(used()).toBe(2);
    } finally {
      usageDb.close();
      await app.close();
      request.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.runIf(process.env.SHOPCARE_TEST_LOCAL_EMBEDDING === '1')('真实离线构建、HTTP 查询和语义输入复用同一模型', async () => {
    const root = mkdtempSync(join(tmpdir(), 'shopcare-local-embedding-'));
    const output = join(root, 'policy.json');
    const sentences = join(root, 'sentences.json');
    const env: NodeJS.ProcessEnv = { ...process.env, ...local, EMBEDDING_MODEL: '', SILICONFLOW_API_KEY: '' };
    const cli = (file: string, ...args: string[]) => runProcess(process.execPath,
      ['--import', 'tsx', file, ...args], { env, timeoutMs: 60000 });
    const policy = 'src/server/faq/policy-vectors/cli.ts';
    const embed = 'scripts/bench/embed-chunking.ts';
    try {
      for (const flag of ['--output', '--verify']) {
        const result = await cli(policy, flag, output);
        expect(result.status, result.stderr).toBe(0);
        expect(JSON.parse(result.stdout)).toMatchObject({ provider: 'local', dimensions: 512 });
      }
      const deployEnv = {
        ...env,
        LOCAL_EMBEDDING_CACHE_DIR: env.LOCAL_EMBEDDING_CACHE_DIR ?? 'reports/models',
        RETRIEVAL_STRATEGY: 'vector',
        POLICY_VECTOR_INDEX_PATH: output,
        POLICY_VECTOR_INDEX_SHA256: createHash('sha256').update(readFileSync(output)).digest('hex')
      };
      const config = { ...loadConfig(deployEnv), databasePath: ':memory:' };
      const routes: string[] = [];
      const traces: TraceRecord[] = [];
      const prepared = await prepareLocalEmbeddingDeployment(config, deployEnv);
      const app = buildApp({
        config: { ...config, traceMode: 'local' },
        ...prepared,
        tracer: createRecordingTracer({ sink: { record: (record) => { traces.push(record); } } }),
        observeRoute: (event) => { routes.push(event.route); }
      });
      const onlineTraces: TraceRecord[] = [];
      const onlineApp = buildApp({
        config: { ...config, policyVectorIndexPath: undefined },
        embeddingClient: prepared.embeddingClient,
        tracer: createRecordingTracer({ sink: { record: (record) => { onlineTraces.push(record); } } })
      });
      const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network'));
      try {
        const response = await ask(app);
        expect(response.statusCode).toBe(200);
        expect(response.body).toContain('faq-exchange-window');
        const stream = await app.inject({
          method: 'POST',
          url: '/api/chat/stream',
          headers: { host: 'eval.shopcare.test', origin: 'http://eval.shopcare.test' },
          payload: { question: '换货期限是多久？' } });
        const final = stream.body.split('\n').filter((line) => line.startsWith('data: '))
          .map((line) => JSON.parse(line.slice(6))).find((event) => event.type === 'final');
        expect(final.response).toMatchObject({ status: 'answered', source: { id: 'faq-exchange-window' } });
        expect(routes).toEqual(['vector', 'vector']);
        expect(traces.map(({ traceId }) => traceId)).toEqual([
          response.headers['x-shopcare-trace-id'], stream.headers['x-shopcare-trace-id']
        ]);
        for (const trace of traces) {
          expect(trace.attributes).toMatchObject({ indexSource: 'snapshot', localQueryEncodeCalls: 1, localDocumentEncodeCalls: 0 });
        }
        for (const question of ['换货期限是多久？', '退货期限是多久？', '退货运费谁出？',
          '签收后多少天内可以换货？', '商品拆封以后还能换货吗？']) {
          const request = {
            method: 'POST' as const,
            url: '/api/chat',
            headers: { host: 'eval.shopcare.test', origin: 'http://eval.shopcare.test' },
            payload: { question }
          };
          const snapshot = await app.inject(request);
          const online = await onlineApp.inject(request);
          // 此处验证相同模型的两条路线等价，条款正确性另外核对。
          expect(snapshot.json()).toMatchObject({ status: 'answered', source: { id: expect.stringMatching(/^faq-/u) } });
          expect(online.json()).toEqual(snapshot.json());
          const retrieval = (trace: TraceRecord | undefined) => trace?.spans.find(
            ({ name }) => name === 'retrieval.candidates'
          )?.attributes;
          const ranked = retrieval(traces.at(-1));
          const comparison = retrieval(onlineTraces.at(-1));
          expect(ranked).toMatchObject({ actualRoute: 'vector', degraded: false });
          expect(comparison).toMatchObject({ actualRoute: 'vector', degraded: false });
          const candidates = ranked?.candidateIds;
          const onlineCandidates = comparison?.candidateIds;
          expect(Array.isArray(candidates) && candidates.length > 0 && candidates.slice(0, 5))
            .toEqual(Array.isArray(onlineCandidates) && onlineCandidates.slice(0, 5));
          expect(onlineTraces.at(-1)?.attributes).toMatchObject({
            indexSource: 'online', localQueryEncodeCalls: 1, localDocumentEncodeCalls: 1
          });
        }
        expect(fetch).not.toHaveBeenCalled();
      } finally {
        fetch.mockRestore();
        await onlineApp.close();
        await app.close();
      }
      const source = join(root, 'knowledge');
      const built = await cli('scripts/knowledge.ts', 'build', '--version', 'v1', '--out', source);
      expect(built.status, built.stderr).toBe(0);
      const args = ['--snapshot-root', source, '--out', sentences];
      const first = await cli(embed, ...args);
      expect(first.status, first.stderr).toBe(0);
      const bytes = readFileSync(sentences);
      expect(JSON.parse(bytes.toString())).toMatchObject({ source: 'embedding', dimension: 512 });
      const plan = await cli('scripts/bench/chunking.ts', 'plan', '--snapshot-root', source, '--vectors', sentences);
      expect(plan.status, plan.stderr).toBe(0);
      expect((await cli(embed, ...args)).status).not.toBe(0);
      expect(readFileSync(sentences).equals(bytes)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 150000);

  it('拒绝错维、零向量、非有限数和错行数', async () => {
    for (const [dims, value] of [[[1, 2], 1], [[1, 512], 0], [[1, 512], NaN], [[2, 512], 1]] as const) {
      const client = createLocalEmbeddings(undefined, async () => async () => ({
        dims: [...dims], data: new Float32Array(512).fill(value)
      }));
      await expect(client.embed(['退货'])).rejects.toMatchObject({ name: 'EmbeddingError' });
    }
  });
});
