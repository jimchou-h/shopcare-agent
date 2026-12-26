import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildPolicyVectorArtifact } from '../src/server/faq/policy-vectors/build.js';
import { FAQ_CORPUS, POLICY_INDEX } from '../src/server/faq/corpus.js';
import type { PolicyIndex } from '../src/server/faq/corpus/build.js';
import {
  createMilvusVectorStore,
  loadMilvusSdk,
  milvusStatusOf,
  milvusStatusOk,
  type MilvusClientLike,
  type MilvusSdkLike
} from '../src/server/faq/policy-vectors/milvus-store.js';
import {
  createOnlinePolicyVectorRuntime,
  searchOnlinePolicyVectors,
  type PolicyVectorRuntimeStatus
} from '../src/server/faq/policy-vectors/online.js';
import {
  prunePolicyVectors,
  recoverPolicyVectorAlias,
  rollbackPolicyVector,
  syncPolicyVectors,
  VectorPublishError,
  type VectorPublishRuntime
} from '../src/server/faq/policy-vectors/publish.js';
import type {
  VectorStore,
  VectorStoreBinding,
  VectorStoreSearchRequest
} from '../src/server/faq/policy-vectors/store.js';
import type { EmbeddingClient } from '../src/server/faq/vector.js';
import { loadConfig, type ServerConfig } from '../src/server/config.js';
import { buildApp } from '../src/server/app.js';
import type { IntentClassifier } from '../src/server/chat/handoff.js';
import type { ChatResponse } from '../src/shared/chat.js';
import type { RetrievalObservation } from '../src/server/chat/retrieval-route.js';
import type { DeepSeekGenerator } from '../src/server/deepseek/client.js';
import { createPolicyEmbedding } from './eval/promptfoo/policy-retrieval.js';
import { runVectorStrictEvaluation } from './eval/vector-strict.js';

const FLAT_PREFIX = 'shopcare_int_flat_';
const FLAT_ALIAS = 'shopcare_int_flat_vectors';
const HNSW_PREFIX = 'shopcare_int_hnsw_';
const HNSW_ALIAS = 'shopcare_int_hnsw_vectors';
const B2_PREFIX = 'shopcare_int_b2_';
const B2_ALIAS = 'shopcare_int_b2_vectors';
const B3_PREFIX = 'shopcare_int_b3_';
const B3_ALIAS = 'shopcare_int_b3_vectors';
const B2R_PREFIX = 'shopcare_int_b2r_';
const B2R_ALIAS = 'shopcare_int_b2r_vectors';
const GUARD_PREFIX = 'shopcare_int_guard_';
const GUARD_ALIAS = 'shopcare_int_guard_vectors';
const RESTRICTED_PREFIX = 'shopcare_int_restricted_';
const RESTRICTED_ALIAS = 'shopcare_int_restricted_vectors';
const PERM_PREFIX = 'shopcare_int_perm_';
const PERM_ALIAS = 'shopcare_int_perm_vectors';
const QUESTION = '换货期限是多久？';
const HEADERS = { host: 'vector-integration.test', origin: 'http://vector-integration.test' };

class IntegrationError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'IntegrationError';
  }
}

function fail(message: string): never {
  throw new IntegrationError('vector_integration_failed', message);
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) fail(message);
}

interface IntegrationStateFile {
  version: 1;
  project: 'shopcare-vector';
  target: {
    address: string;
    database: string;
    alias: string;
    collectionPrefix: string;
    timeoutMs: number;
    index: {
      type: 'FLAT' | 'HNSW';
      metricType: 'COSINE';
      m?: number;
      efConstruction?: number;
      ef?: number;
    };
  };
  stack: { minioAccessKey: string; minioSecretKey: string };
  initialized: boolean;
  credentials?: {
    rootUsername: string;
    rootPassword: string;
    readerUsername: string;
    readerPassword: string;
    managerUsername: string;
    managerPassword: string;
  };
}

function readBaseState(projectRoot: string): IntegrationStateFile {
  const path = join(projectRoot, '.shopcare', 'vector', 'state.json');
  let parsed: IntegrationStateFile;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8')) as IntegrationStateFile;
  } catch {
    fail('缺少本机向量栈状态，请先运行 vector up 与 vector init。');
  }
  if (!parsed.initialized || !parsed.credentials) {
    fail('本机向量栈尚未初始化，请先运行 vector init。');
  }
  assert(
    parsed.target.database.length > 0 && parsed.target.collectionPrefix.length > 0,
    '向量栈状态缺少隔离命名空间。'
  );
  return parsed;
}

function writeTempState(
  tempRoot: string,
  base: IntegrationStateFile,
  target: IntegrationStateFile['target']
): void {
  const directory = join(tempRoot, '.shopcare', 'vector');
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    join(directory, 'state.json'),
    JSON.stringify({ ...base, target }, null, 2),
    'utf8'
  );
}

interface RawClient {
  call: (method: string, data?: Record<string, unknown>) => Promise<unknown>;
  close: () => Promise<void>;
}

async function openRaw(
  sdk: MilvusSdkLike,
  target: IntegrationStateFile['target'],
  username: string,
  password: string
): Promise<RawClient> {
  const raw = new sdk.MilvusClient({
    address: target.address,
    username,
    password,
    database: target.database,
    timeout: target.timeoutMs,
    ssl: target.address.startsWith('https://'),
    logLevel: 'silent',
    maxRetries: 0
  });
  const record = raw as unknown as Record<string, unknown>;
  return {
    call: async (method, data = {}) => {
      const fn = record[method];
      if (typeof fn !== 'function') {
        throw new IntegrationError('vector_integration_failed', `向量客户端缺少接口：${method}`);
      }
      return (fn as (input: Record<string, unknown>) => Promise<unknown>).call(raw, data);
    },
    close: async () => {
      try {
        await (raw as { closeConnection?: () => Promise<unknown> }).closeConnection?.();
      } catch {
        // 关闭失败不改变集成结果。
      }
    }
  };
}

function composeEnv(base: IntegrationStateFile): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (/^(MILVUS_|MINIO_|POLICY_VECTOR_|SHOPCARE_VECTOR_)/i.test(key)) continue;
    env[key] = value;
  }
  const parsed = new URL(base.target.address);
  env.MILVUS_PORT = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
  env.MILVUS_MINIO_ACCESS_KEY = base.stack.minioAccessKey;
  env.MILVUS_MINIO_SECRET_KEY = base.stack.minioSecretKey;
  return env;
}

function runCompose(
  projectRoot: string,
  env: NodeJS.ProcessEnv,
  args: readonly string[]
): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(
      process.platform === 'win32' ? 'docker.exe' : 'docker',
      ['compose', '-f', join(projectRoot, 'compose.vector.yaml'), '-p', 'shopcare-vector', ...args],
      { cwd: projectRoot, env, stdio: 'ignore' }
    );
    child.once('error', () => {
      rejectPromise(new IntegrationError('vector_integration_failed', '无法启动 Docker Compose 重启校验。'));
    });
    child.once('close', (code) => {
      if (code === 0) resolvePromise();
      else rejectPromise(new IntegrationError('vector_integration_failed', 'Docker Compose 重启校验失败。'));
    });
  });
}

async function restartStack(
  projectRoot: string,
  base: IntegrationStateFile
): Promise<void> {
  const env = composeEnv(base);
  await runCompose(projectRoot, env, ['--profile', 'attu', 'down']);
  await runCompose(projectRoot, env, ['up', '-d']);
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    let client: RawClient | undefined;
    try {
      client = await openRaw(
        await loadMilvusSdk(),
        base.target,
        base.credentials!.managerUsername,
        base.credentials!.managerPassword
      );
      const health = await client.call('checkHealth');
      if (milvusStatusOk(health)) return;
    } catch {
      // 继续等待真实 Milvus 重启就绪。
    } finally {
      await client?.close();
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 1000));
  }
  fail('真实 Milvus 重启后未在预算内恢复就绪。');
}

async function waitCollectionAfterRestart(
  sdk: MilvusSdkLike,
  base: IntegrationStateFile,
  collectionName: string
): Promise<void> {
  const deadline = Date.now() + 180_000;
  let loadedAttempted = false;
  while (Date.now() < deadline) {
    let client: RawClient | undefined;
    try {
      client = await openRaw(
        sdk,
        base.target,
        base.credentials!.managerUsername,
        base.credentials!.managerPassword
      );
      const alias = await client.call('describeAlias', {
        collection_name: FLAT_ALIAS,
        alias: FLAT_ALIAS,
        db_name: base.target.database
      });
      if (!milvusStatusOk(alias) || (alias as { collection?: unknown }).collection !== collectionName) {
        throw new Error('alias_not_ready');
      }
      const state = await client.call('getLoadState', { collection_name: collectionName });
      const loaded =
        state &&
        typeof state === 'object' &&
        (state as { state?: unknown }).state === 'LoadStateLoaded';
      if (!loaded) {
        if (!loadedAttempted) {
          loadedAttempted = true;
          await client.call('loadCollection', { collection_name: collectionName });
        }
        throw new Error('collection_not_loaded');
      }
      const probe = await client.call('query', {
        collection_name: collectionName,
        filter: 'clause_id != ""',
        output_fields: ['clause_id'],
        limit: 1
      });
      const data =
        probe && typeof probe === 'object'
          ? ((probe as { data?: unknown }).data ?? (probe as { results?: unknown }).results)
          : undefined;
      if (Array.isArray(data) && data.length === 1) return;
      throw new Error('query_not_ready');
    } catch {
      // 重启后等待加载与查询服务真实就绪。
    } finally {
      await client?.close();
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 1000));
  }
  fail('重启后未在预算内恢复集合加载与只读回读。');
}

function collectionNamesFrom(response: unknown): string[] {
  if (!response || typeof response !== 'object') return [];
  const record = response as Record<string, unknown>;
  const raw = record.collection_names ?? record.data ?? record.results;
  if (!Array.isArray(raw)) return [];
  return raw
    .map((item) => {
      if (typeof item === 'string') return item;
      if (item && typeof item === 'object') {
        const entry = item as Record<string, unknown>;
        if (typeof entry.name === 'string') return entry.name;
        if (typeof entry.collection_name === 'string') return entry.collection_name;
      }
      return undefined;
    })
    .filter((item): item is string => typeof item === 'string');
}

async function cleanupNamespace(
  client: RawClient,
  prefix: string,
  alias: string,
  database: string
): Promise<number> {
  try {
    await client.call('dropAlias', { alias });
  } catch {
    // Alias 可能尚未建立。
  }
  const listed = await client.call('showCollections', { db_name: database });
  if (!milvusStatusOk(listed)) fail('无法读取集成命名空间集合列表。');
  let dropped = 0;
  for (const name of collectionNamesFrom(listed)) {
    if (!name.startsWith(prefix)) continue;
    await client.call('dropCollection', { collection_name: name });
    dropped += 1;
  }
  return dropped;
}

interface PublishRecordView {
  current: string | null;
  pending: {
    operationId: string;
    kind: string;
    from: string | null;
    to: string;
    state: string;
  } | null;
  releases: Array<{ physicalName: string; status: string }>;
}

function readPublishRecord(projectRoot: string): PublishRecordView {
  try {
    return JSON.parse(
      readFileSync(join(projectRoot, '.shopcare', 'vector', 'publish.json'), 'utf8')
    ) as PublishRecordView;
  } catch {
    return fail('读取真实集成本地发布记录失败。');
  }
}

async function describeRealAlias(
  client: RawClient,
  alias: string,
  database: string
): Promise<string | null> {
  const response = await client.call('describeAlias', {
    collection_name: alias,
    alias,
    db_name: database
  });
  if (!milvusStatusOk(response)) return null;
  const collection = (response as { collection?: unknown }).collection;
  return typeof collection === 'string' && collection.length > 0 ? collection : null;
}

interface CliChildResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

function childEnvironment(projectRoot: string, argv: readonly string[]): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (/^(MILVUS_|MINIO_|POLICY_VECTOR_|SHOPCARE_VECTOR_)/i.test(key)) continue;
    env[key] = value;
  }
  env.UW_VECTOR_ARGS = JSON.stringify(argv);
  env.UW_VECTOR_PROJECT_ROOT = projectRoot;
  return env;
}

/** 真实跨 CLI 重启：在独立 Node 进程里只经持久状态调用同一 CLI 入口。 */
function runCliChild(
  repoRoot: string,
  projectRoot: string,
  argv: readonly string[]
): Promise<CliChildResult> {
  const script = `
    const { runVectorCli } = await import('./src/server/faq/policy-vectors/vector-cli.ts');
    await runVectorCli(JSON.parse(process.env.UW_VECTOR_ARGS), {
      projectRoot: process.env.UW_VECTOR_PROJECT_ROOT
    });
  `;
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(
      process.execPath,
      ['--import', 'tsx', '--input-type=module', '-e', script],
      { cwd: repoRoot, env: childEnvironment(projectRoot, argv), stdio: ['ignore', 'pipe', 'pipe'] }
    );
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      rejectPromise(new IntegrationError('vector_integration_failed', '跨 CLI 真实重启校验超时。'));
    }, 120_000);
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.once('error', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectPromise(new IntegrationError('vector_integration_failed', '无法启动跨 CLI 校验进程。'));
    });
    child.once('close', (status) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise({ status, stdout, stderr });
    });
  });
}

interface PendingChild {
  pid: number;
  ready: Promise<{ code: string }>;
  done: Promise<number | null>;
  release: () => void;
}

/** 真实子进程发布：让旧执行者在超时后保持存活或退出，以证明恢复的进程退出条件。 */
function spawnPendingChild(
  repoRoot: string,
  projectRoot: string,
  artifactPath: string,
  mode: 'commit' | 'hang',
  readyFile: string,
  exitFile: string
): PendingChild {
  const script = `
    import { existsSync, readFileSync, writeFileSync } from 'node:fs';
    import { syncPolicyVectors } from './src/server/faq/policy-vectors/publish.ts';
    import { loadMilvusSdk } from './src/server/faq/policy-vectors/milvus-store.ts';
    const baseSdk = await loadMilvusSdk();
    const mode = process.env.UW_PENDING_MODE;
    const wrappedSdk = {
      MilvusClient: class {
        constructor(config) {
          const real = new baseSdk.MilvusClient(config);
          return new Proxy(this, {
            get(target, property) {
              if (property === 'alterAlias') {
                return async (data) => {
                  if (mode === 'commit') {
                    const fn = real.alterAlias;
                    if (typeof fn !== 'function') throw new Error('missing_alterAlias');
                    await fn.call(real, data);
                  }
                  return new Promise(() => undefined);
                };
              }
              const value = real[String(property)];
              return typeof value === 'function' ? value.bind(real) : value;
            },
            has(target, property) {
              return property in real;
            }
          });
        }
      }
    };
    const artifactPath = process.env.UW_ARTIFACT_PATH;
    const artifact = JSON.parse(readFileSync(artifactPath, 'utf8'));
    let code = '';
    try {
      await syncPolicyVectors({
        projectRoot: process.env.UW_PROJECT_ROOT,
        env: {},
        loadSdk: async () => wrappedSdk,
        artifactPath,
        embeddingModel: artifact.model,
        embeddingDimensions: artifact.dimensions
      });
    } catch (error) {
      code = error && typeof error === 'object' && 'code' in error ? String(error.code) : 'unknown';
    }
    writeFileSync(process.env.UW_READY_FILE, JSON.stringify({ code }));
    while (!existsSync(process.env.UW_EXIT_FILE)) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    process.exitCode = code === 'vector_publish_alias_unresolved' ? 0 : 1;
  `;
  const child = spawn(
    process.execPath,
    ['--import', 'tsx', '--input-type=module', '-e', script],
    {
      cwd: repoRoot,
      env: {
        ...process.env,
        UW_PROJECT_ROOT: projectRoot,
        UW_ARTIFACT_PATH: artifactPath,
        UW_PENDING_MODE: mode,
        UW_READY_FILE: readyFile,
        UW_EXIT_FILE: exitFile
      },
      stdio: ['ignore', 'pipe', 'pipe']
    }
  );
  if (!child.pid) {
    fail('无法启动真实未决发布子进程。');
  }
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => {
    stdout += String(chunk);
  });
  child.stderr.on('data', (chunk) => {
    stderr += String(chunk);
  });
  const done = new Promise<number | null>((resolvePromise, rejectPromise) => {
    child.once('error', () => rejectPromise(new IntegrationError('vector_integration_failed', '真实未决发布子进程启动失败。')));
    child.once('close', (status) => resolvePromise(status));
  });
  const ready = (async () => {
    const deadline = Date.now() + 120_000;
    while (Date.now() < deadline) {
      if (existsSync(readyFile)) {
        try {
          return JSON.parse(readFileSync(readyFile, 'utf8')) as { code: string };
        } catch {
          throw new IntegrationError('vector_integration_failed', '真实未决发布子进程就绪记录无法解析。');
        }
      }
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
    }
    throw new IntegrationError(
      'vector_integration_failed',
      `真实未决发布子进程未在预算内就绪（exit=${String(child.exitCode)}，stdout=${stdout.length}，stderr=${stderr.length}）。`
    );
  })();
  return {
    pid: child.pid,
    ready,
    done,
    release: () => writeFileSync(exitFile, '1')
  };
}

function childErrorCode(result: CliChildResult): string | undefined {
  const line = result.stderr.trim().split(/\r?\n/u).filter(Boolean).at(-1) ?? '{}';
  try {
    const parsed = JSON.parse(line) as { code?: unknown };
    return typeof parsed.code === 'string' ? parsed.code : undefined;
  } catch {
    return undefined;
  }
}

interface AlterBarrier {
  holdNext: boolean;
  invocations: number;
  readonly entered: Promise<void>;
  markEntered: () => void;
  readonly decision: Promise<'send' | 'abort'>;
  decide: (choice: 'send' | 'abort') => void;
  readonly realCompleted: Promise<void>;
  markRealCompleted: () => void;
}

function createAlterBarrier(): AlterBarrier {
  let enterResolve!: () => void;
  let decisionResolve!: (choice: 'send' | 'abort') => void;
  let completedResolve!: () => void;
  return {
    holdNext: false,
    invocations: 0,
    entered: new Promise<void>((resolvePromise) => {
      enterResolve = resolvePromise;
    }),
    markEntered: () => enterResolve(),
    decision: new Promise<'send' | 'abort'>((resolvePromise) => {
      decisionResolve = resolvePromise;
    }),
    decide: (choice) => decisionResolve(choice),
    realCompleted: new Promise<void>((resolvePromise) => {
      completedResolve = resolvePromise;
    }),
    markRealCompleted: () => completedResolve()
  };
}

async function realAlterAlias(
  client: MilvusClientLike,
  data: Record<string, unknown>
): Promise<unknown> {
  const fn = (client as unknown as Record<string, unknown>).alterAlias;
  if (typeof fn !== 'function') fail('真实 SDK 缺少 alterAlias。');
  return await (fn as (input: Record<string, unknown>) => Promise<unknown>).call(client, data);
}

async function closeRealClient(client: MilvusClientLike): Promise<void> {
  try {
    await client.closeConnection();
  } catch {
    // 关闭失败不改变集成结果。
  }
}

/** 可控屏障封装官方 SDK：只挂起 alterAlias，其余调用原样交给真实客户端。 */
function barrierSdk(base: MilvusSdkLike, barrier: AlterBarrier): MilvusSdkLike {
  return {
    MilvusClient: class {
      private readonly real: MilvusClientLike;
      constructor(config: Record<string, unknown>) {
        this.real = new base.MilvusClient(config);
        let deferClose = false;
        return new Proxy(this, {
          get: (target, property) => {
            if (property === 'alterAlias') {
              return async (data: Record<string, unknown>) => {
                barrier.invocations += 1;
                if (!barrier.holdNext) return await realAlterAlias(target.real, data);
                barrier.holdNext = false;
                deferClose = true;
                barrier.markEntered();
                try {
                  const choice = await barrier.decision;
                  if (choice === 'abort') throw new Error('barrier_aborted');
                  return await realAlterAlias(target.real, data);
                } finally {
                  deferClose = false;
                  await closeRealClient(target.real);
                  barrier.markRealCompleted();
                }
              };
            }
            if (property === 'closeConnection') {
              return async () => {
                // 超时后客户端先结束，但真实管理连接保留到屏障放行以复现迟到 RPC。
                if (deferClose) return {};
                await closeRealClient(target.real);
                return {};
              };
            }
            const value = (target.real as unknown as Record<string, unknown>)[String(property)];
            return typeof value === 'function' ? value.bind(target.real) : value;
          },
          has: (target, property) => property in (target.real as object)
        }) as this;
      }
    } as unknown as MilvusSdkLike['MilvusClient']
  };
}

function failFirstMethodSdk(base: MilvusSdkLike, method: string): MilvusSdkLike {
  return {
    MilvusClient: class {
      constructor(config: Record<string, unknown>) {
        const real = new base.MilvusClient(config);
        let failed = false;
        return new Proxy(this, {
          get: (target, property) => {
            if (property === method && !failed) {
              failed = true;
              return async () => ({ status: { error_code: 1, reason: 'injected_failure' } });
            }
            const value = (real as unknown as Record<string, unknown>)[String(property)];
            return typeof value === 'function' ? value.bind(real) : value;
          },
          has: (target, property) => property in (real as object)
        }) as this;
      }
    } as unknown as MilvusSdkLike['MilvusClient']
  };
}

function countingEmbedding(base: EmbeddingClient): EmbeddingClient & { calls: string[][] } {
  const calls: string[][] = [];
  return {
    model: base.model,
    dimensions: base.dimensions,
    calls,
    embed: async (inputs) => {
      calls.push([...inputs]);
      return base.embed(inputs);
    }
  };
}

function variantEmbedding(seed: number, dimensions = 12): EmbeddingClient {
  const base = createPolicyEmbedding(dimensions);
  return {
    model: base.model,
    dimensions: base.dimensions,
    embed: async (inputs) => {
      const vectors = await base.embed(inputs);
      return vectors.map((vector) => {
        const rotated = Array.from(
          { length: vector.length },
          (_value, index) => vector[(index + seed) % vector.length] ?? 0
        );
        const norm = Math.sqrt(rotated.reduce((sum, value) => sum + value * value, 0));
        return norm > 0 ? rotated.map((value) => value / norm) : rotated;
      });
    }
  };
}

async function writeArtifact(
  directory: string,
  name: string,
  embedding: EmbeddingClient,
  index: PolicyIndex = POLICY_INDEX
): Promise<string> {
  const artifact = await buildPolicyVectorArtifact({
    index,
    client: embedding,
    outputPath: join(directory, `${name}.json`),
    now: () => new Date('2026-12-26T00:00:00.000Z')
  });
  const path = join(directory, `${name}.json`);
  writeFileSync(path, JSON.stringify(artifact), 'utf8');
  return path;
}

function statusSummary(response: unknown): string {
  const status = milvusStatusOf(response);
  return status ? `${String(status.errorCode)}:${status.reason}` : 'unknown_status';
}

async function readPublicRows(
  reader: RawClient,
  collectionName: string
): Promise<Array<Record<string, unknown>>> {
  const rows: Array<Record<string, unknown>> = [];
  let offset = 0;
  const limit = 500;
  for (;;) {
    const response = await reader.call('query', {
      collection_name: collectionName,
      filter: 'clause_id != ""',
      output_fields: ['clause_id', 'publish_id', 'vector'],
      offset,
      limit
    });
    if (!milvusStatusOk(response)) fail('真实回读远端公开行失败。');
    const record = response as { data?: unknown; results?: unknown };
    let data: unknown[] = [];
    if (Array.isArray(record.data)) data = record.data;
    else if (Array.isArray(record.results)) data = record.results;
    for (const item of data) {
      if (!item || typeof item !== 'object') fail('远端公开行结构不合法。');
      rows.push(item as Record<string, unknown>);
    }
    if (data.length < limit) break;
    offset += limit;
    if (rows.length > 200_000) fail('远端公开行超出集成预算。');
  }
  return rows;
}

function expectedPublicIds(): string[] {
  return POLICY_INDEX.entries
    .filter((entry) => entry.access !== 'restricted')
    .map((entry) => entry.id)
    .sort();
}

function answerGenerator(): DeepSeekGenerator {
  return {
    generate: async ({ candidates }) => {
      const target = candidates.find((candidate) => candidate.faqId === 'faq-exchange-window') ??
        candidates[0];
      if (!target) return { status: 'insufficient_evidence' };
      return {
        status: 'answered',
        faqId: target.faqId,
        evidenceQuote: target.excerpt.slice(0, 20),
        answer: '换货期限固定回复。'
      };
    }
  };
}

function recordingStore(base: VectorStore, searches: string[]): VectorStore {
  return {
    backend: base.backend,
    resolveBinding: () => base.resolveBinding(),
    inspectBinding: (binding: VectorStoreBinding) => {
      if (!base.inspectBinding) fail('向量适配器缺少只读核验接口。');
      return base.inspectBinding(binding);
    },
    search: async (binding: VectorStoreBinding, request: VectorStoreSearchRequest) => {
      searches.push(binding.physicalName);
      return base.search(binding, request);
    },
    close: () => base.close()
  };
}

async function corruptOneRow(
  manager: RawClient,
  reader: RawClient,
  collectionName: string
): Promise<void> {
  const rows = await readPublicRows(reader, collectionName);
  const first = rows[0];
  assert(
    first && typeof first.clause_id === 'string' && typeof first.publish_id === 'string',
    '错行实测缺少可篡改公开行。'
  );
  const originalId = String(first.clause_id);
  const wrongId = `${originalId}_wrong_row`;
  const deleted = await manager.call('delete', {
    collection_name: collectionName,
    filter: `clause_id == "${originalId}"`
  });
  assert(milvusStatusOk(deleted), '真实错行实测删除原行失败。');
  const flushedDelete = await manager.call('flushSync', { collection_names: [collectionName] });
  assert(milvusStatusOk(flushedDelete), '真实错行实测删除刷新失败。');
  const inserted = await manager.call('insert', {
    collection_name: collectionName,
    data: [
      {
        clause_id: wrongId,
        publish_id: first.publish_id,
        vector: first.vector
      }
    ]
  });
  assert(milvusStatusOk(inserted), '真实错行实测写入错 ID 失败。');
  const flushedInsert = await manager.call('flushSync', { collection_names: [collectionName] });
  assert(milvusStatusOk(flushedInsert), '真实错行实测写入刷新失败。');
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const current = await readPublicRows(reader, collectionName);
    const ids = current.map((row) => row.clause_id);
    if (
      current.length === rows.length &&
      ids.includes(wrongId) &&
      !ids.includes(originalId)
    ) {
      return;
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 200));
  }
  fail('真实错行实测未在期限内可见。');
}

async function runFlatLifecycle(
  base: IntegrationStateFile,
  sdk: MilvusSdkLike,
  manager: RawClient,
  reader: RawClient,
  tempRoot: string
): Promise<{
  v1: string;
  v2: string;
  v3: string;
  rows: number;
  prunePreviewProtected: boolean;
  prunePreviewCandidate: boolean;
  pruneApplied: boolean;
  remaining: number;
  publishRuntime: VectorPublishRuntime;
}> {
  const target: IntegrationStateFile['target'] = {
    ...base.target,
    alias: FLAT_ALIAS,
    collectionPrefix: FLAT_PREFIX,
    index: { type: 'FLAT', metricType: 'COSINE' }
  };
  writeTempState(tempRoot, base, target);
  await cleanupNamespace(manager, FLAT_PREFIX, FLAT_ALIAS, target.database);

  const v1Path = await writeArtifact(tempRoot, 'flat-v1', variantEmbedding(1));
  const v2Path = await writeArtifact(tempRoot, 'flat-v2', variantEmbedding(2));
  const prompt = createPolicyEmbedding(12);
  const v3Path = await writeArtifact(tempRoot, 'flat-v3', prompt);
  let clockMs = 1_780_000_000_000;
  const runtime: VectorPublishRuntime = {
    projectRoot: tempRoot,
    env: {},
    loadSdk: async () => sdk,
    index: POLICY_INDEX,
    embeddingModel: prompt.model,
    embeddingDimensions: prompt.dimensions,
    now: () => clockMs
  };

  const first = await syncPolicyVectors({ ...runtime, artifactPath: v1Path });
  assert(first.published === true && first.reused === false, 'V1 未完成首次真实发布。');
  assert(first.embeddingCalls === 0 && first.indexType === 'FLAT', 'V1 发布调用计数或索引类型不符。');
  const v1 = String(first.physicalName);
  assert(v1.startsWith(FLAT_PREFIX), 'V1 物理集合未落在专用集成命名空间。');

  let v2 = '';
  let v3 = '';
  const shortStore = createMilvusVectorStore({
    config: {
      ...target,
      username: base.credentials!.readerUsername,
      password: base.credentials!.readerPassword
    },
    loadSdk: async () => sdk
  });
  const shortRuntime = createOnlinePolicyVectorRuntime({
    store: shortStore,
    target,
    index: POLICY_INDEX,
    model: prompt.model,
    dimensions: prompt.dimensions,
    now: () => clockMs,
    bindingTtlMs: 1000,
    recheckIntervalMs: 3_600_000
  });
  try {
    const shortProbe = await shortRuntime.checkNow();
    assert(
      shortProbe.ok === true && shortProbe.binding.physicalName === v1,
      '1 秒绑定实例未绑定 V1。'
    );
    clockMs += 100;
    const second = await syncPolicyVectors({ ...runtime, artifactPath: v2Path });
    assert(second.published === true && String(second.physicalName) !== v1, 'V2 未发布为独立物理集合。');
    v2 = String(second.physicalName);

    clockMs += 100;
    const third = await syncPolicyVectors({ ...runtime, artifactPath: v3Path });
    assert(third.published === true && String(third.physicalName) !== v2, 'V3 未发布为独立物理集合。');
    v3 = String(third.physicalName);
    assert(
      shortRuntime.status().state === 'verified' &&
        shortRuntime.status().binding?.physicalName === v1,
      '1 秒绑定在有效期内提前失效。'
    );
    let shortApplyCode = '';
    try {
      await prunePolicyVectors({ ...runtime, approved: [v1] });
    } catch (error) {
      shortApplyCode = error instanceof VectorPublishError ? error.code : '';
    }
    assert(shortApplyCode === 'vector_prune_list_stale', '1 秒绑定仍有效时显式清理 V1 未被拒绝。');
    assert(
      collectionNamesFrom(
        await manager.call('showCollections', { db_name: target.database })
      ).includes(v1),
      '1 秒绑定有效时 V1 集合被删除。'
    );
  } finally {
    shortRuntime.stop();
    await shortRuntime.close();
  }

  const alias = await manager.call('describeAlias', {
    collection_name: FLAT_ALIAS,
    alias: FLAT_ALIAS,
    db_name: target.database
  });
  assert(
    milvusStatusOk(alias) && (alias as { collection?: unknown }).collection === v3,
    '真实 Alias 未指向 V3。'
  );

  const rows = await readPublicRows(reader, v3);
  const ids = rows.map((row) => row.clause_id).filter((id): id is string => typeof id === 'string').sort();
  assert(ids.join(',') === expectedPublicIds().join(','), '远端公开条款集合与当前语料不一致。');
  for (const row of rows) {
    assert(Object.keys(row).every((key) => ['clause_id', 'publish_id', 'vector'].includes(key)), '远端行包含多余字段。');
    const vector = row.vector;
    assert(
      Array.isArray(vector) &&
        vector.length === 12 &&
        vector.every((value) => typeof value === 'number' && Number.isFinite(value) && Math.fround(value) === value),
      '远端存储向量不符合 Float32 口径。'
    );
  }

  clockMs += 1000;
  const rollback = await rollbackPolicyVector({ ...runtime, targetName: v2 });
  assert(
    rollback.ok === true && rollback.current === v2 && rollback.embeddingCalls === 0,
    '兼容 V2 真实回滚失败或发生编码。'
  );
  const aliasAfterRollback = await manager.call('describeAlias', {
    collection_name: FLAT_ALIAS,
    alias: FLAT_ALIAS,
    db_name: target.database
  });
  assert(
    milvusStatusOk(aliasAfterRollback) &&
      (aliasAfterRollback as { collection?: unknown }).collection === v2,
    '真实 Alias 未回滚到 V2。'
  );

  clockMs += 1000;
  const resync = await syncPolicyVectors({ ...runtime, artifactPath: v3Path });
  assert(resync.current === v3 && resync.embeddingCalls === 0, '回滚后再次同步 V3 失败。');

  const defaultPreview = await prunePolicyVectors(runtime);
  const defaultProtected = Array.isArray(defaultPreview.protected)
    ? (defaultPreview.protected as Array<Record<string, unknown>>)
    : [];
  assert(defaultPreview.applied === false, '默认 prune 不应执行删除。');
  assert(
    Array.isArray(defaultPreview.candidates) && defaultPreview.candidates.length === 0,
    '默认保护窗口下不应出现可清理候选。'
  );
  assert(
    defaultProtected.some(
      (item) => item.physicalName === v1 && item.reason === 'protection_window'
    ),
    'V1 未在默认保护窗口内受保护。'
  );

  let earlyCode = '';
  try {
    await prunePolicyVectors({ ...runtime, approved: [v1] });
  } catch (error) {
    earlyCode = error instanceof VectorPublishError ? error.code : '';
  }
  assert(earlyCode === 'vector_prune_list_stale', '保护窗口内真实显式清理未拒绝。');
  const namesBefore = collectionNamesFrom(
    await manager.call('showCollections', { db_name: target.database })
  );
  assert(namesBefore.includes(v1), '保护窗口内 V1 集合被提前删除。');
  assert(
    await describeRealAlias(manager, FLAT_ALIAS, target.database) === v3,
    '保护窗口内拒绝清理改变了 Alias。'
  );

  await corruptOneRow(manager, reader, v1);
  let wrongRowCode = '';
  try {
    await rollbackPolicyVector({ ...runtime, targetName: v1 });
  } catch (error) {
    wrongRowCode = error instanceof VectorPublishError ? error.code : '';
  }
  assert(
    wrongRowCode === 'vector_publish_verification_failed',
    `真实错行候选回滚未按校验失败拒绝：${wrongRowCode}`
  );
  assert(
    await describeRealAlias(manager, FLAT_ALIAS, target.database) === v3,
    '真实错行回滚拒绝后 Alias 发生变化。'
  );

  clockMs += 200_000;
  const preview = await prunePolicyVectors(runtime);
  assert(
    Array.isArray(preview.candidates) && preview.candidates.includes(v1),
    '窗口过期后 V1 未进入可清理候选。'
  );
  const applied = await prunePolicyVectors({ ...runtime, approved: [v1] });
  assert(
    applied.applied === true &&
      Array.isArray(applied.dropped) &&
      applied.dropped.length === 1 &&
      applied.dropped[0] === v1,
    '精确批准清理 V1 失败。'
  );
  const listed = await manager.call('showCollections', { db_name: target.database });
  const names = collectionNamesFrom(listed);
  assert(!names.includes(v1), '清理后 V1 物理集合仍存在。');
  assert(names.includes(v2) && names.includes(v3), '清理误删了受保护版本。');
  const aliasAfterPrune = await manager.call('describeAlias', {
    collection_name: FLAT_ALIAS,
    alias: FLAT_ALIAS,
    db_name: target.database
  });
  assert(
    milvusStatusOk(aliasAfterPrune) &&
      (aliasAfterPrune as { collection?: unknown }).collection === v3,
    '清理改变了当前 Alias。'
  );
  const publishModule = await import('../src/server/faq/policy-vectors/publish.js');
  const status = await publishModule.policyVectorPublishStatus(runtime);
  assert(status.pending === null && status.current === v3, '清理后发布记录状态异常。');

  return {
    v1,
    v2,
    v3,
    rows: rows.length,
    prunePreviewProtected: true,
    prunePreviewCandidate: true,
    pruneApplied: true,
    remaining: names.filter((name) => name.startsWith(FLAT_PREFIX)).length,
    publishRuntime: runtime
  };
}

async function runHnswLifecycle(
  base: IntegrationStateFile,
  sdk: MilvusSdkLike,
  manager: RawClient,
  tempRoot: string
): Promise<{ hnsw: true; flatHnswRejected: boolean; sameHnswRollback: boolean }> {
  const flatTarget: IntegrationStateFile['target'] = {
    ...base.target,
    alias: HNSW_ALIAS,
    collectionPrefix: HNSW_PREFIX,
    index: { type: 'FLAT', metricType: 'COSINE' }
  };
  const target: IntegrationStateFile['target'] = {
    ...base.target,
    alias: HNSW_ALIAS,
    collectionPrefix: HNSW_PREFIX,
    index: {
      type: 'HNSW',
      metricType: 'COSINE',
      m: 16,
      efConstruction: 200,
      ef: 64
    }
  };
  await cleanupNamespace(manager, HNSW_PREFIX, HNSW_ALIAS, base.target.database);
  const embedding = createPolicyEmbedding(12);
  const runtime: VectorPublishRuntime = {
    projectRoot: tempRoot,
    env: {},
    loadSdk: async () => sdk,
    index: POLICY_INDEX,
    embeddingModel: embedding.model,
    embeddingDimensions: embedding.dimensions
  };

  writeTempState(tempRoot, base, flatTarget);
  const flatArtifact = await writeArtifact(tempRoot, 'hnsw-flat-v1', embedding);
  const flat = await syncPolicyVectors({ ...runtime, artifactPath: flatArtifact });
  assert(
    flat.published === true && flat.reused === false && flat.indexType === 'FLAT',
    '真实 FLAT V1 发布失败。'
  );
  const flatName = String(flat.physicalName);

  writeTempState(tempRoot, base, target);
  const hnswArtifact = await writeArtifact(tempRoot, 'hnsw-v2', embedding);
  const synced = await syncPolicyVectors({ ...runtime, artifactPath: hnswArtifact });
  assert(
    synced.published === true && synced.reused === false && synced.indexType === 'HNSW',
    '真实 HNSW V2 发布失败。'
  );
  const name = String(synced.physicalName);
  assert(name !== flatName, 'HNSW V2 未生成独立物理集合。');
  const hnswArtifact3 = await writeArtifact(tempRoot, 'hnsw-v3', variantEmbedding(2));
  const third = await syncPolicyVectors({ ...runtime, artifactPath: hnswArtifact3 });
  assert(
    third.published === true && third.current !== name && String(third.physicalName) !== flatName,
    '真实 HNSW V3 发布失败。'
  );
  const thirdName = String(third.physicalName);

  let mixedCode = '';
  try {
    await rollbackPolicyVector({ ...runtime, targetName: flatName });
  } catch (error) {
    mixedCode = error instanceof VectorPublishError ? error.code : '';
  }
  assert(mixedCode === 'vector_rollback_incompatible', '真实 HNSW 目标回滚 FLAT 版本未拒绝。');
  assert(
    await describeRealAlias(manager, HNSW_ALIAS, target.database) === thirdName,
    '真实 HNSW 回滚 FLAT 拒绝后 Alias 发生变化。'
  );

  const rollback = await rollbackPolicyVector({ ...runtime, targetName: name });
  assert(
    rollback.ok === true && rollback.current === name && rollback.embeddingCalls === 0,
    '真实同型 HNSW 回滚失败或发生编码。'
  );
  assert(
    await describeRealAlias(manager, HNSW_ALIAS, target.database) === name,
    '真实同型 HNSW 回滚 Alias 未切换。'
  );
  const index = await manager.call('describeIndex', {
    collection_name: name,
    field_name: 'vector'
  });
  const descriptions = (index as { index_descriptions?: unknown }).index_descriptions;
  assert(Array.isArray(descriptions) && descriptions.length > 0, '真实 HNSW 索引未回读到定义。');
  return { hnsw: true, flatHnswRejected: true, sameHnswRollback: true };
}

async function runHalfWriteLifecycle(
  base: IntegrationStateFile,
  sdk: MilvusSdkLike,
  manager: RawClient,
  tempRoot: string
): Promise<{ halfWriteBlocked: boolean; halfWriteRetryRecovered: boolean }> {
  const target: IntegrationStateFile['target'] = {
    ...base.target,
    alias: GUARD_ALIAS,
    collectionPrefix: GUARD_PREFIX,
    index: { type: 'FLAT', metricType: 'COSINE' }
  };
  writeTempState(tempRoot, base, target);
  await cleanupNamespace(manager, GUARD_PREFIX, GUARD_ALIAS, target.database);
  const embedding = createPolicyEmbedding(12);
  const artifact1 = await writeArtifact(tempRoot, 'guard-v1', variantEmbedding(1));
  const artifact2 = await writeArtifact(tempRoot, 'guard-v2', variantEmbedding(2));
  const runtime: VectorPublishRuntime = {
    projectRoot: tempRoot,
    env: {},
    loadSdk: async () => sdk,
    index: POLICY_INDEX,
    embeddingModel: embedding.model,
    embeddingDimensions: embedding.dimensions
  };
  const first = await syncPolicyVectors({ ...runtime, artifactPath: artifact1 });
  assert(first.published === true, '半写实测 V1 发布失败。');
  const v1 = String(first.physicalName);

  let halfCode = '';
  try {
    await syncPolicyVectors({
      ...runtime,
      loadSdk: async () => failFirstMethodSdk(sdk, 'createIndex'),
      artifactPath: artifact2
    });
  } catch (error) {
    halfCode = error instanceof VectorPublishError ? error.code : '';
  }
  assert(halfCode === 'vector_publish_remote_failed', '半写实测未返回稳定发布错误。');
  const afterHalf = readPublishRecord(tempRoot);
  const staging = afterHalf.releases.find((release) => release.status === 'staging');
  assert(
    staging &&
      afterHalf.current === v1 &&
      afterHalf.pending === null &&
      await describeRealAlias(manager, GUARD_ALIAS, target.database) === v1,
    '半写后原 Alias 或记录状态发生变化。'
  );
  const namesAfterHalf = collectionNamesFrom(
    await manager.call('showCollections', { db_name: target.database })
  );
  assert(
    namesAfterHalf.includes(v1) && namesAfterHalf.includes(staging.physicalName),
    '半写临时集合或原 V1 集合状态异常。'
  );

  const retried = await syncPolicyVectors({ ...runtime, artifactPath: artifact2 });
  assert(
    retried.published === true &&
      retried.reused === false &&
      retried.current !== v1,
    '半成品重试未完成新发布。'
  );
  const namesAfterRetry = collectionNamesFrom(
    await manager.call('showCollections', { db_name: target.database })
  );
  const recordAfterRetry = readPublishRecord(tempRoot);
  assert(
    namesAfterRetry.includes(v1) &&
      namesAfterRetry.includes(String(retried.physicalName)) &&
      namesAfterRetry.filter((name) => name.startsWith(GUARD_PREFIX)).length === 2 &&
      recordAfterRetry.releases.every((release) => release.status !== 'staging'),
    '半成品重试未清理旧临时状态或保留 V1 与新版本。'
  );
  assert(
    await describeRealAlias(manager, GUARD_ALIAS, target.database) === String(retried.physicalName),
    '半成品重试后真实 Alias 未切到新版本。'
  );
  return { halfWriteBlocked: true, halfWriteRetryRecovered: true };
}

async function runRestrictedLifecycle(
  base: IntegrationStateFile,
  sdk: MilvusSdkLike,
  manager: RawClient,
  reader: RawClient,
  tempRoot: string
): Promise<{ restrictedExcluded: boolean; restrictedChangeNewVersion: boolean; restrictedRollbackRejected: boolean }> {
  const target: IntegrationStateFile['target'] = {
    ...base.target,
    alias: RESTRICTED_ALIAS,
    collectionPrefix: RESTRICTED_PREFIX,
    index: { type: 'FLAT', metricType: 'COSINE' }
  };
  writeTempState(tempRoot, base, target);
  await cleanupNamespace(manager, RESTRICTED_PREFIX, RESTRICTED_ALIAS, target.database);
  const firstEntry = POLICY_INDEX.entries[0];
  assert(firstEntry !== undefined, '当前语料缺少可用于受限实测的条款。');
  const restrictedId = firstEntry.id;
  const baseEntries = POLICY_INDEX.entries.map((entry, index) => {
    if (index === 0) return { ...entry, access: 'restricted' as const };
    return entry;
  });
  const baseIndex: PolicyIndex = { ...POLICY_INDEX, entries: baseEntries };
  const changedIndex: PolicyIndex = {
    ...POLICY_INDEX,
    entries: baseEntries.map((entry, index) => {
      if (index === 0) return { ...entry, answer: `${entry.answer}（受限内容变化）` };
      return entry;
    })
  };
  const embedding = createPolicyEmbedding(12);
  const artifact = await writeArtifact(tempRoot, 'restricted-v1', embedding, baseIndex);
  const runtime: VectorPublishRuntime = {
    projectRoot: tempRoot,
    env: {},
    loadSdk: async () => sdk,
    index: baseIndex,
    embeddingModel: embedding.model,
    embeddingDimensions: embedding.dimensions
  };
  const first = await syncPolicyVectors({ ...runtime, artifactPath: artifact });
  assert(first.published === true && first.embeddingCalls === 0, '受限实测 V1 发布失败。');
  const v1 = String(first.physicalName);
  const rows = await readPublicRows(reader, v1);
  const ids = rows
    .map((row) => row.clause_id)
    .filter((id): id is string => typeof id === 'string')
    .sort();
  const expected = baseEntries
    .filter((entry) => entry.access !== 'restricted')
    .map((entry) => entry.id)
    .sort();
  assert(ids.join(',') === expected.join(','), '受限实测远端公开集合与预期不一致。');
  assert(!ids.includes(restrictedId), '受限条款 ID 被写入远端集合。');
  for (const row of rows) {
    assert(
      Object.keys(row).every((key) => ['clause_id', 'publish_id', 'vector'].includes(key)),
      '受限实测远端行包含非公开字段。'
    );
  }
  const serializedRows = JSON.stringify(rows);
  assert(
    !serializedRows.includes(firstEntry.answer) && !serializedRows.includes(firstEntry.excerpt),
    '受限实测远端集合包含受限条款正文。'
  );
  const schemaResponse = await manager.call('describeCollection', { collection_name: v1 });
  const fields = (schemaResponse as { schema?: { fields?: Array<{ name?: string }> } }).schema?.fields ?? [];
  assert(
    fields.map((field) => field.name).join(',') === 'clause_id,publish_id,vector',
    '受限实测远端 Schema 字段不符合公开边界。'
  );

  const changedRuntime: VectorPublishRuntime = { ...runtime, index: changedIndex };
  const second = await syncPolicyVectors({ ...changedRuntime, artifactPath: artifact });
  assert(
    second.published === true && String(second.physicalName) !== v1,
    '受限条款变化未生成新的发布版本。'
  );
  const v2 = String(second.physicalName);
  let rollbackCode = '';
  try {
    await rollbackPolicyVector({ ...changedRuntime, targetName: v1 });
  } catch (error) {
    rollbackCode = error instanceof VectorPublishError ? error.code : '';
  }
  assert(rollbackCode === 'vector_rollback_incompatible', '受限变化后旧版本回滚未被拒绝。');
  assert(
    await describeRealAlias(manager, RESTRICTED_ALIAS, target.database) === v2,
    '受限变化回滚拒绝后 Alias 发生变化。'
  );
  return {
    restrictedExcluded: true,
    restrictedChangeNewVersion: true,
    restrictedRollbackRejected: true
  };
}

async function runPermissionLifecycle(
  base: IntegrationStateFile,
  sdk: MilvusSdkLike,
  manager: RawClient,
  tempRoot: string
): Promise<{ permissionRevokedDenied: boolean }> {
  const target: IntegrationStateFile['target'] = {
    ...base.target,
    alias: PERM_ALIAS,
    collectionPrefix: PERM_PREFIX,
    index: { type: 'FLAT', metricType: 'COSINE' }
  };
  writeTempState(tempRoot, base, target);
  await cleanupNamespace(manager, PERM_PREFIX, PERM_ALIAS, target.database);
  const embedding = createPolicyEmbedding(12);
  const artifact = await writeArtifact(tempRoot, 'perm-v1', variantEmbedding(1));
  const runtime: VectorPublishRuntime = {
    projectRoot: tempRoot,
    env: {},
    loadSdk: async () => sdk,
    index: POLICY_INDEX,
    embeddingModel: embedding.model,
    embeddingDimensions: embedding.dimensions
  };
  const synced = await syncPolicyVectors({ ...runtime, artifactPath: artifact });
  assert(synced.published === true, '权限撤销实测 V1 发布失败。');
  const suffix = `${process.pid}_${Date.now().toString(36)}`;
  const roleName = `perm_r_${suffix}`;
  const userName = `perm_u_${suffix}`;
  const password = 'Perm-int-secret-123456';
  let root: RawClient | undefined;
  let tempStore: VectorStore | undefined;
  try {
    root = await openRaw(
      sdk,
      base.target,
      base.credentials!.rootUsername,
      base.credentials!.rootPassword
    );
    try {
      await root.call('dropUser', { username: userName });
    } catch {
      // 清理上次残留用户。
    }
    try {
      await root.call('dropRole', { roleName });
    } catch {
      // 清理上次残留角色。
    }
    const createdRole = await root.call('createRole', { roleName });
    assert(milvusStatusOk(createdRole), `权限撤销实测创建临时角色失败：${statusSummary(createdRole)}`);
    const createdUser = await root.call('createUser', { username: userName, password });
    assert(milvusStatusOk(createdUser), `权限撤销实测创建临时用户失败：${statusSummary(createdUser)}`);
    const added = await root.call('addUserToRole', { username: userName, roleName });
    assert(milvusStatusOk(added), `权限撤销实测绑定临时角色失败：${statusSummary(added)}`);
    const privileges = [
      'DescribeCollection',
      'ShowCollections',
      'DescribeAlias',
      'IndexDetail',
      'GetLoadState',
      'GetLoadingProgress',
      'GetStatistics',
      'Query',
      'Search',
      'ShowPartitions',
      'HasPartition'
    ];
    for (const privilege of privileges) {
      const granted = await root.call('grantPrivilegeV2', {
        role: roleName,
        privilege,
        db_name: target.database,
        collection_name: '*'
      });
      assert(milvusStatusOk(granted), `权限撤销实测授予只读权限 ${privilege} 失败：${statusSummary(granted)}`);
    }
    tempStore = createMilvusVectorStore({
      config: { ...target, username: userName, password },
      loadSdk: async () => sdk
    });
    const binding = await tempStore.resolveBinding();
    const queryVector = (await embedding.embed([QUESTION]))[0];
    assert(Array.isArray(queryVector), '权限撤销实测无法生成固定查询向量。');
    const before = await tempStore.search(binding, { vector: queryVector, topK: 1 });
    assert(before.hits.length > 0, '权限撤销前临时只读身份真实搜索失败。');
    const revoked = await root.call('revokePrivilegeV2', {
      role: roleName,
      privilege: 'Search',
      db_name: target.database,
      collection_name: '*'
    });
    assert(milvusStatusOk(revoked), `权限撤销实测撤销 Search 权限失败：${statusSummary(revoked)}`);
    let denied = false;
    let deniedCode = '';
    try {
      await tempStore.search(binding, { vector: queryVector, topK: 1 });
    } catch (error) {
      denied = true;
      deniedCode = (error as { code?: string }).code ?? '';
    }
    assert(denied, '权限撤销后真实搜索未被拒绝。');
    assert(deniedCode === 'vector_store_permission_denied', `权限撤销拒绝码异常：${deniedCode}`);
    return { permissionRevokedDenied: true };
  } finally {
    await tempStore?.close();
    if (root) {
      try {
        await root.call('dropUser', { username: userName });
      } catch {
        // 清理临时用户失败不影响已核对结果。
      }
      try {
        await root.call('dropRole', { roleName });
      } catch {
        // 清理临时角色失败不影响已核对结果。
      }
      await root.close();
    }
  }
}

async function runChildRecoverLifecycle(
  base: IntegrationStateFile,
  sdk: MilvusSdkLike,
  manager: RawClient,
  repoRoot: string,
  tempRoot: string
): Promise<{
  deadProcessProof: boolean;
  liveProcessRecoveryRejected: boolean;
  recoveredTargetVerified: boolean;
  oldAliasTargetVerified: boolean;
}> {
  const target: IntegrationStateFile['target'] = {
    ...base.target,
    alias: B2R_ALIAS,
    collectionPrefix: B2R_PREFIX,
    timeoutMs: 1500,
    index: { type: 'FLAT', metricType: 'COSINE' }
  };
  writeTempState(tempRoot, base, target);
  await cleanupNamespace(manager, B2R_PREFIX, B2R_ALIAS, target.database);
  const embedding = createPolicyEmbedding(12);
  const runtime: VectorPublishRuntime = {
    projectRoot: tempRoot,
    env: {},
    loadSdk: async () => sdk,
    index: POLICY_INDEX,
    embeddingModel: embedding.model,
    embeddingDimensions: embedding.dimensions
  };
  const artifact1 = await writeArtifact(tempRoot, 'b2r-v1', variantEmbedding(1));
  const artifact2 = await writeArtifact(tempRoot, 'b2r-v2', variantEmbedding(2));
  const artifact3 = await writeArtifact(tempRoot, 'b2r-v3', variantEmbedding(3));
  const first = await syncPolicyVectors({ ...runtime, artifactPath: artifact1 });
  assert(first.published === true && first.embeddingCalls === 0, 'B2R 真实 V1 发布失败。');

  const ready1 = join(tempRoot, 'pending-ready-1');
  const exit1 = join(tempRoot, 'pending-exit-1');
  const child1 = spawnPendingChild(repoRoot, tempRoot, artifact2, 'commit', ready1, exit1);
  const readyResult1 = await child1.ready;
  assert(readyResult1.code === 'vector_publish_alias_unresolved', 'B2R 提交丢失子进程未进入未决。');
  const pending1 = readPublishRecord(tempRoot).pending;
  assert(
    pending1 !== null &&
      pending1.state === 'issued' &&
      pending1.from === first.physicalName &&
      pending1.to !== first.physicalName,
    'B2R 提交丢失子进程未持久化未决意图。'
  );
  const rawAfterReady = JSON.parse(
    readFileSync(join(tempRoot, '.shopcare', 'vector', 'publish.json'), 'utf8')
  ) as { pending?: { issuerPid?: number } };
  assert(
    rawAfterReady.pending?.issuerPid === child1.pid,
    'B2R 未持久化未决操作发起进程 PID。'
  );
  assert(
    await describeRealAlias(manager, B2R_ALIAS, target.database) === pending1.to,
    'B2R 提交丢失子进程真实 Alias 未到目标版本。'
  );
  let liveCode1 = '';
  try {
    await recoverPolicyVectorAlias({
      ...runtime,
      operationId: pending1.operationId,
      confirmStopWrite: true
    });
  } catch (error) {
    liveCode1 = error instanceof VectorPublishError ? error.code : '';
  }
  assert(liveCode1 === 'vector_recover_denied', 'B2R 旧进程存活时恢复未拒绝。');
  assert(
    readPublishRecord(tempRoot).pending?.operationId === pending1.operationId,
    'B2R 旧进程存活拒绝后未保留未决保护。'
  );
  child1.release();
  assert(await child1.done === 0, 'B2R 提交丢失子进程未正常退出。');
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
  const recovered1 = await recoverPolicyVectorAlias({
    ...runtime,
    operationId: pending1.operationId,
    confirmStopWrite: true
  });
  assert(
    recovered1.ok === true &&
      recovered1.current === pending1.to &&
      recovered1.targetVerified === true,
    'B2R 旧进程退出后恢复未核验目标版本。'
  );
  const afterRecover1 = readPublishRecord(tempRoot);
  assert(
    afterRecover1.pending === null && afterRecover1.current === pending1.to,
    'B2R 提交丢失恢复后状态异常。'
  );
  const reused = await syncPolicyVectors({ ...runtime, artifactPath: artifact2 });
  assert(
    reused.reused === true && reused.published === false && reused.current === pending1.to,
    'B2R 恢复后同版未复用。'
  );

  const ready2 = join(tempRoot, 'pending-ready-2');
  const exit2 = join(tempRoot, 'pending-exit-2');
  const child2 = spawnPendingChild(repoRoot, tempRoot, artifact3, 'hang', ready2, exit2);
  const readyResult2 = await child2.ready;
  assert(readyResult2.code === 'vector_publish_alias_unresolved', 'B2R 未提交子进程未进入未决。');
  const pending2 = readPublishRecord(tempRoot).pending;
  assert(
    pending2 !== null &&
      pending2.state === 'issued' &&
      pending2.from === pending1.to &&
      pending2.to !== pending1.to,
    'B2R 未提交子进程未持久化未决意图。'
  );
  assert(
    await describeRealAlias(manager, B2R_ALIAS, target.database) === pending2.from,
    'B2R 未提交子进程意外改变了真实 Alias。'
  );
  let liveCode2 = '';
  try {
    await recoverPolicyVectorAlias({
      ...runtime,
      operationId: pending2.operationId,
      confirmStopWrite: true
    });
  } catch (error) {
    liveCode2 = error instanceof VectorPublishError ? error.code : '';
  }
  assert(liveCode2 === 'vector_recover_denied', 'B2R 未提交旧进程存活时恢复未拒绝。');
  child2.release();
  assert(await child2.done === 0, 'B2R 未提交子进程未正常退出。');
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
  const recovered2 = await recoverPolicyVectorAlias({
    ...runtime,
    operationId: pending2.operationId,
    confirmStopWrite: true
  });
  assert(
    recovered2.ok === true &&
      recovered2.current === pending2.from &&
      recovered2.actualAlias === pending2.from &&
      recovered2.targetVerified === true,
    'B2R 未提交旧进程退出后恢复未保留原 Alias 并核验目标版本。'
  );
  const afterRecover2 = readPublishRecord(tempRoot);
  assert(
    afterRecover2.pending === null && afterRecover2.current === pending2.from,
    'B2R 未提交恢复后状态异常。'
  );
  const published = await syncPolicyVectors({ ...runtime, artifactPath: artifact3 });
  assert(
    published.published === true && published.current === pending2.to,
    'B2R 未提交恢复后新版本发布失败。'
  );
  return {
    deadProcessProof: true,
    liveProcessRecoveryRejected: true,
    recoveredTargetVerified: true,
    oldAliasTargetVerified: true
  };
}

function b2Target(base: IntegrationStateFile): IntegrationStateFile['target'] {
  return {
    ...base.target,
    alias: B2_ALIAS,
    collectionPrefix: B2_PREFIX,
    index: { type: 'FLAT', metricType: 'COSINE' }
  };
}

function b2Runtime(
  projectRoot: string,
  loadSdk: () => Promise<MilvusSdkLike>,
  now?: () => number
): VectorPublishRuntime {
  const prompt = createPolicyEmbedding(12);
  return {
    projectRoot,
    env: {},
    loadSdk,
    index: POLICY_INDEX,
    embeddingModel: prompt.model,
    embeddingDimensions: prompt.dimensions,
    ...(now ? { now } : {})
  };
}

async function runB2LateWriteLifecycle(
  base: IntegrationStateFile,
  sdk: MilvusSdkLike,
  manager: RawClient,
  repoRoot: string,
  tempRoot: string
): Promise<{
  lateWriteBlockedAcrossCli: boolean;
  lateWriteAliasApplied: boolean;
  liveRecoverRejected: boolean;
}> {
  const target = b2Target(base);
  writeTempState(tempRoot, base, target);
  await cleanupNamespace(manager, B2_PREFIX, B2_ALIAS, target.database);
  const v1Path = await writeArtifact(tempRoot, 'b2-v1', variantEmbedding(1));
  const v2Path = await writeArtifact(tempRoot, 'b2-v2', variantEmbedding(2));
  const runtime = b2Runtime(tempRoot, async () => sdk);
  const first = await syncPolicyVectors({ ...runtime, artifactPath: v1Path });
  assert(first.published === true && first.embeddingCalls === 0, 'B2 真实 V1 发布失败。');
  const v1 = String(first.physicalName);

  const barrier = createAlterBarrier();
  barrier.holdNext = true;
  const held = syncPolicyVectors({
    ...runtime,
    loadSdk: async () => barrierSdk(sdk, barrier),
    artifactPath: v2Path
  });
  await barrier.entered;
  let timeoutCode = '';
  try {
    await held;
  } catch (error) {
    timeoutCode = error instanceof VectorPublishError ? error.code : '';
  }
  assert(timeoutCode === 'vector_publish_alias_unresolved', 'B2 真实挂起写未进入未决状态。');
  const pendingRecord = readPublishRecord(tempRoot);
  const pending = pendingRecord.pending;
  assert(
    pending !== null &&
      pending.state === 'issued' &&
      pending.from === v1 &&
      pending.to !== v1 &&
      pendingRecord.current === v1,
    'B2 未决意图或当前版状态不正确。'
  );
  assert(
    await describeRealAlias(manager, B2_ALIAS, target.database) === v1,
    'B2 未决时真实 Alias 已偏离原版。'
  );
  assert(barrier.invocations === 1, 'B2 真实迟到写重复发出。');

  // 不释放屏障，换新 CLI 进程读取同一持久状态；即使读到旧 Alias 也必须阻断全部管理写。
  for (const argv of [['sync', v2Path], ['rollback', v1], ['prune']] as const) {
    const child = await runCliChild(repoRoot, tempRoot, argv);
    assert(
      child.status === 1 && childErrorCode(child) === 'vector_publish_pending_unresolved',
      `B2 跨 CLI 重启未阻断 ${argv[0]}。`
    );
  }
  const statusChild = await runCliChild(repoRoot, tempRoot, ['status']);
  assert(statusChild.status === 0, 'B2 跨 CLI status 读取失败。');
  const statusOutput = JSON.parse(statusChild.stdout.trim()) as {
    pendingUnresolved?: boolean;
    actualAlias?: string | null;
  };
  assert(
    statusOutput.pendingUnresolved === true && statusOutput.actualAlias === v1,
    'B2 跨 CLI 未报告未决保护与旧 Alias。'
  );

  // 放行迟到写：真实 Alias 在超时后才提交，未决记录仍保留且旧作业不能抢写。
  barrier.decide('send');
  await barrier.realCompleted;
  assert(
    await describeRealAlias(manager, B2_ALIAS, target.database) === pending.to,
    'B2 晚到真实 Alias 未提交到数据库。'
  );
  const afterLate = readPublishRecord(tempRoot);
  assert(
    afterLate.pending?.state === 'issued' &&
      afterLate.pending.operationId === pending.operationId &&
      afterLate.current === v1,
    'B2 晚到写后未决意图被错误清除。'
  );
  const stillBlocked = await runCliChild(repoRoot, tempRoot, ['sync', v2Path]);
  assert(
    stillBlocked.status === 1 && childErrorCode(stillBlocked) === 'vector_publish_pending_unresolved',
    'B2 晚到写后未继续阻断后续同步。'
  );
  assert(barrier.invocations === 1, 'B2 阻断期间发出额外真实 Alias 写入。');
  const names = collectionNamesFrom(await manager.call('showCollections', { db_name: target.database }));
  assert(names.includes(v1) && names.includes(pending.to), 'B2 晚到写期间删除了受保护集合。');

  let liveRecoverCode = '';
  try {
    await recoverPolicyVectorAlias({
      ...runtime,
      operationId: pending.operationId,
      confirmStopWrite: true
    });
  } catch (error) {
    liveRecoverCode = error instanceof VectorPublishError ? error.code : '';
  }
  assert(liveRecoverCode === 'vector_recover_denied', 'B2 晚到写后存活父进程恢复未被拒绝。');
  const afterDenied = readPublishRecord(tempRoot);
  assert(
    afterDenied.pending?.operationId === pending.operationId &&
      afterDenied.current === v1,
    'B2 存活进程恢复拒绝后未保留未决保护。'
  );
  return {
    lateWriteBlockedAcrossCli: true,
    lateWriteAliasApplied: true,
    liveRecoverRejected: true
  };
}

interface B2StopWritePending {
  operationId: string;
  from: string;
  to: string;
  v3Path: string;
}

async function armB2StopWritePending(
  base: IntegrationStateFile,
  sdk: MilvusSdkLike,
  manager: RawClient,
  repoRoot: string,
  tempRoot: string
): Promise<B2StopWritePending> {
  const target = b2Target(base);
  writeTempState(tempRoot, base, target);
  await cleanupNamespace(manager, B2_PREFIX, B2_ALIAS, target.database);
  const runtime = b2Runtime(tempRoot, async () => sdk);
  const v1Path = await writeArtifact(tempRoot, 'b2-stop-v1', variantEmbedding(1));
  const v2Path = await writeArtifact(tempRoot, 'b2-stop-v2', variantEmbedding(2));
  const v3Path = await writeArtifact(tempRoot, 'b2-stop-v3', variantEmbedding(3));
  const first = await syncPolicyVectors({ ...runtime, artifactPath: v1Path });
  assert(first.published === true, 'B2 停写场景 V1 发布失败。');
  const second = await syncPolicyVectors({ ...runtime, artifactPath: v2Path });
  assert(second.published === true && second.current === second.physicalName, 'B2 停写场景 V2 发布失败。');
  const before = readPublishRecord(tempRoot);
  assert(before.pending === null && typeof before.current === 'string', 'B2 停写场景起点状态异常。');
  const readyFile = join(tempRoot, 'b2-stop-ready');
  const exitFile = join(tempRoot, 'b2-stop-exit');
  const child = spawnPendingChild(repoRoot, tempRoot, v3Path, 'hang', readyFile, exitFile);
  const ready = await child.ready;
  assert(ready.code === 'vector_publish_alias_unresolved', 'B2 停写子进程未进入未决状态。');
  const record = readPublishRecord(tempRoot);
  const pending = record.pending;
  assert(
    pending !== null &&
      pending.state === 'issued' &&
      pending.from === before.current &&
      pending.to !== before.current,
    'B2 停写子进程未持久化未决意图。'
  );
  const rawRecord = JSON.parse(
    readFileSync(join(tempRoot, '.shopcare', 'vector', 'publish.json'), 'utf8')
  ) as { pending?: { issuerPid?: number } };
  assert(rawRecord.pending?.issuerPid === child.pid, 'B2 停写子进程未记录发起 PID。');
  let liveCode = '';
  try {
    await recoverPolicyVectorAlias({
      ...runtime,
      operationId: pending.operationId,
      confirmStopWrite: true
    });
  } catch (error) {
    liveCode = error instanceof VectorPublishError ? error.code : '';
  }
  assert(liveCode === 'vector_recover_denied', 'B2 停写旧进程仍存活时恢复未拒绝。');
  child.release();
  assert(await child.done === 0, 'B2 停写子进程未正常退出。');
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
  assert(
    await describeRealAlias(manager, B2_ALIAS, target.database) === before.current,
    'B2 停写子进程退出后实际 Alias 被提前改变。'
  );
  return {
    operationId: pending.operationId,
    from: before.current as string,
    to: pending.to,
    v3Path
  };
}

async function completeB2StopWriteRecovery(
  base: IntegrationStateFile,
  sdk: MilvusSdkLike,
  manager: RawClient,
  reader: RawClient,
  tempRoot: string,
  pending: B2StopWritePending
): Promise<{ stopWriteRecovered: boolean; stopWriteRestartReadback: boolean }> {
  const target = b2Target(base);
  const runtime = b2Runtime(tempRoot, async () => sdk);
  assert(
    await describeRealAlias(manager, B2_ALIAS, target.database) === pending.from,
    'B2 停写重启后实际 Alias 未保持原版。'
  );
  const beforeRecover = readPublishRecord(tempRoot);
  assert(
    beforeRecover.pending?.operationId === pending.operationId &&
      beforeRecover.pending.state === 'issued',
    'B2 停写重启后未决意图丢失。'
  );
  const recovered = await recoverPolicyVectorAlias({
    ...runtime,
    operationId: pending.operationId,
    confirmStopWrite: true
  });
  assert(
    recovered.ok === true &&
      recovered.current === pending.from &&
      recovered.actualAlias === pending.from,
    'B2 停写恢复失败。'
  );
  const synced = await syncPolicyVectors({ ...runtime, artifactPath: pending.v3Path });
  assert(synced.published === true && synced.current === pending.to, 'B2 停写恢复后重新发布失败。');
  assert(
    await describeRealAlias(manager, B2_ALIAS, target.database) === pending.to,
    'B2 停写恢复后真实 Alias 未切到目标版。'
  );
  const rows = await readPublicRows(reader, pending.to);
  assert(
    rows
      .map((row) => row.clause_id)
      .filter((id): id is string => typeof id === 'string')
      .sort()
      .join(',') === expectedPublicIds().join(','),
    'B2 停写恢复重启后的公开行回读不一致。'
  );
  return { stopWriteRecovered: true, stopWriteRestartReadback: true };
}

async function runB3Lifecycle(
  base: IntegrationStateFile,
  sdk: MilvusSdkLike,
  manager: RawClient,
  tempRoot: string
): Promise<{
  twoInstanceInFlightProtected: boolean;
  stalePruneRejected: boolean;
  expiredBindingRejected: boolean;
  pruneAfterWindowApplied: boolean;
}> {
  const target: IntegrationStateFile['target'] = {
    ...base.target,
    alias: B3_ALIAS,
    collectionPrefix: B3_PREFIX,
    index: { type: 'FLAT', metricType: 'COSINE' }
  };
  writeTempState(tempRoot, base, target);
  await cleanupNamespace(manager, B3_PREFIX, B3_ALIAS, target.database);
  const prompt = createPolicyEmbedding(12);
  let clockMs = 1_780_000_000_000;
  const now = () => clockMs;
  const runtimeBase = b2Runtime(tempRoot, async () => sdk, now);
  const v1Path = await writeArtifact(tempRoot, 'b3-v1', variantEmbedding(1));
  const v2Path = await writeArtifact(tempRoot, 'b3-v2', variantEmbedding(2));
  const v3Path = await writeArtifact(tempRoot, 'b3-v3', variantEmbedding(3));
  const readerConfig = {
    ...target,
    username: base.credentials!.readerUsername,
    password: base.credentials!.readerPassword
  };

  let holdSearch = false;
  let releaseSearch: (() => void) | undefined;
  let searchEnteredResolve: (() => void) | undefined;
  const searchEntered = new Promise<void>((resolvePromise) => {
    searchEnteredResolve = resolvePromise;
  });
  const searchesA: string[] = [];
  const baseStoreA = createMilvusVectorStore({
    config: readerConfig,
    loadSdk: async () => sdk
  });
  const runtimeA = createOnlinePolicyVectorRuntime({
    store: {
      backend: 'milvus',
      resolveBinding: () => baseStoreA.resolveBinding(),
      inspectBinding: (binding) => {
        if (!baseStoreA.inspectBinding) fail('真实只读适配器缺少核验接口。');
        return baseStoreA.inspectBinding(binding);
      },
      search: async (binding, request) => {
        searchesA.push(binding.physicalName);
        if (holdSearch) {
          holdSearch = false;
          searchEnteredResolve?.();
          await new Promise<void>((resolvePromise) => {
            releaseSearch = resolvePromise;
          });
        }
        return baseStoreA.search(binding, request);
      },
      close: () => baseStoreA.close()
    },
    target,
    index: POLICY_INDEX,
    model: prompt.model,
    dimensions: prompt.dimensions,
    now,
    bindingTtlMs: 90_000,
    recheckIntervalMs: 3_600_000
  });
  let runtimeB: ReturnType<typeof createOnlinePolicyVectorRuntime> | undefined;
  try {
    const t0 = clockMs;
    const first = await syncPolicyVectors({ ...runtimeBase, artifactPath: v1Path });
    assert(first.published === true && first.embeddingCalls === 0, 'B3 真实 V1 发布失败。');
    const v1 = String(first.physicalName);
    assert(
      (await runtimeA.checkNow()).ok === true &&
        runtimeA.status().binding?.physicalName === v1,
      'B3 第一实例未绑定 V1。'
    );

    clockMs = t0 + 1000;
    const second = await syncPolicyVectors({ ...runtimeBase, artifactPath: v2Path });
    const v2 = String(second.physicalName);
    clockMs = t0 + 2000;
    const rolledBack = await rollbackPolicyVector({ ...runtimeBase, targetName: v1 });
    assert(
      rolledBack.ok === true && rolledBack.current === v1 && rolledBack.embeddingCalls === 0,
      'B3 兼容回滚 V1 失败。'
    );
    clockMs = t0 + 3000;
    const secondAgain = await syncPolicyVectors({ ...runtimeBase, artifactPath: v2Path });
    assert(secondAgain.current === v2, 'B3 再次同步 V2 失败。');
    clockMs = t0 + 4000;
    const third = await syncPolicyVectors({ ...runtimeBase, artifactPath: v3Path });
    const v3 = String(third.physicalName);
    assert(third.published === true && third.current === v3, 'B3 真实 V3 发布失败。');

    const searchesB: string[] = [];
    const baseStoreB = createMilvusVectorStore({
      config: readerConfig,
      loadSdk: async () => sdk
    });
    runtimeB = createOnlinePolicyVectorRuntime({
      store: {
        backend: 'milvus',
        resolveBinding: () => baseStoreB.resolveBinding(),
        inspectBinding: (binding) => {
          if (!baseStoreB.inspectBinding) fail('真实只读适配器缺少核验接口。');
          return baseStoreB.inspectBinding(binding);
        },
        search: async (binding, request) => {
          searchesB.push(binding.physicalName);
          return baseStoreB.search(binding, request);
        },
        close: () => baseStoreB.close()
      },
      target,
      index: POLICY_INDEX,
      model: prompt.model,
      dimensions: prompt.dimensions,
      now,
      bindingTtlMs: 90_000,
      recheckIntervalMs: 3_600_000
    });
    assert(
      (await runtimeB.checkNow()).ok === true &&
        runtimeB.status().binding?.physicalName === v3,
      'B3 第二实例未绑定 V3。'
    );

    // 第一实例仍持有效旧绑定 V1；在其在途查询挂起期间预览与显式清理都不得删集合。
    clockMs = t0 + 5000;
    holdSearch = true;
    const embeddingA = variantEmbedding(1);
    const inFlight = searchOnlinePolicyVectors({
      runtime: runtimeA,
      embeddingClient: embeddingA,
      corpus: FAQ_CORPUS,
      corpusVersion: POLICY_INDEX.version,
      queries: [QUESTION],
      budget: 10
    });
    await searchEntered;
    assert(
      searchesA.length === 1 && searchesA[0] === v1 && searchesB.length === 0,
      'B3 在途查询未使用第一实例旧物理绑定。'
    );
    const preview = await prunePolicyVectors(runtimeBase);
    assert(
      preview.applied === false &&
        Array.isArray(preview.candidates) &&
        preview.candidates.length === 0,
      'B3 双实例在途期间默认预览出现可清理候选。'
    );
    const protectedList = Array.isArray(preview.protected)
      ? (preview.protected as Array<Record<string, unknown>>)
      : [];
    assert(
      protectedList.some(
        (item) => item.physicalName === v1 && item.reason === 'protection_window'
      ),
      'B3 旧绑定 V1 未处于保护窗口。'
    );
    assert(
      protectedList.some(
        (item) => item.physicalName === v3 && item.reason === 'current_alias'
      ),
      'B3 当前 V3 未被 Alias 保护。'
    );
    assert(
      protectedList.some(
        (item) => item.physicalName === v2 && item.reason === 'retention_recent'
      ),
      'B3 兼容 V2 未按保留版本保护。'
    );
    let staleCode = '';
    try {
      await prunePolicyVectors({ ...runtimeBase, approved: [v1] });
    } catch (error) {
      staleCode = error instanceof VectorPublishError ? error.code : '';
    }
    assert(staleCode === 'vector_prune_list_stale', 'B3 在途期间显式清理未因清单过期拒绝。');
    const namesDuring = collectionNamesFrom(
      await manager.call('showCollections', { db_name: target.database })
    );
    assert(
      namesDuring.includes(v1) && namesDuring.includes(v2) && namesDuring.includes(v3),
      'B3 在途期间真实集合被提前删除。'
    );
    assert(
      await describeRealAlias(manager, B3_ALIAS, target.database) === v3,
      'B3 在途期间真实 Alias 发生变化。'
    );

    releaseSearch?.();
    const completed = await inFlight;
    assert(
      completed.used === true &&
        completed.meta.searchCalls === 1 &&
        (completed.candidates[0]?.length ?? 0) > 0,
      'B3 在途查询未在最后搜索 RPC 完成后返回真实候选。'
    );
    assert(searchesA.length === 1 && searchesA[0] === v1, 'B3 在途查询串用了新物理集合。');

    // 超过绑定寿命后不再编码或搜索，显式拒绝过期绑定。
    clockMs = t0 + 90_001;
    const expiringEmbedding = countingEmbedding(variantEmbedding(1));
    const searchCountBefore = searchesA.length;
    const expired = await searchOnlinePolicyVectors({
      runtime: runtimeA,
      embeddingClient: expiringEmbedding,
      corpus: FAQ_CORPUS,
      corpusVersion: POLICY_INDEX.version,
      queries: [QUESTION],
      budget: 10
    });
    assert(
      expired.used === false &&
        typeof expired.reason === 'string' &&
        expired.reason.includes('binding_expired') &&
        expiringEmbedding.calls.length === 0 &&
        searchesA.length === searchCountBefore,
      'B3 过期绑定未拒绝为零编码零搜索。'
    );

    // 保护窗口结束后仅删除批准的旧 V1，保留当前 V3 与最近兼容 V2。
    clockMs = t0 + 200_000;
    const previewAfterWindow = await prunePolicyVectors(runtimeBase);
    assert(
      Array.isArray(previewAfterWindow.candidates) &&
        previewAfterWindow.candidates.includes(v1),
      'B3 保护窗口过后 V1 未进入可清理候选。'
    );
    const applied = await prunePolicyVectors({ ...runtimeBase, approved: [v1] });
    assert(
      applied.applied === true &&
        Array.isArray(applied.dropped) &&
        applied.dropped.length === 1 &&
        applied.dropped[0] === v1,
      'B3 窗口过后精确清理 V1 失败。'
    );
    const namesAfter = collectionNamesFrom(
      await manager.call('showCollections', { db_name: target.database })
    );
    assert(
      !namesAfter.includes(v1) && namesAfter.includes(v2) && namesAfter.includes(v3),
      'B3 清理误删保留版本或漏删 V1。'
    );
    assert(
      await describeRealAlias(manager, B3_ALIAS, target.database) === v3,
      'B3 清理后当前 Alias 异常。'
    );
    let repeatCode = '';
    try {
      await prunePolicyVectors({ ...runtimeBase, approved: [v1] });
    } catch (error) {
      repeatCode = error instanceof VectorPublishError ? error.code : '';
    }
    assert(repeatCode === 'vector_prune_list_stale', 'B3 重复应用过期清理清单未拒绝。');
    return {
      twoInstanceInFlightProtected: true,
      stalePruneRejected: true,
      expiredBindingRejected: true,
      pruneAfterWindowApplied: true
    };
  } finally {
    runtimeA.stop();
    await runtimeA.close();
    runtimeB?.stop();
    await runtimeB?.close();
  }
}

async function runOnlineLifecycle(
  base: IntegrationStateFile,
  manager: RawClient,
  flat: { v1: string; v2: string; v3: string }
): Promise<{
  route: string;
  encodeCalls: number;
  searchCalls: number;
  bindingStable: boolean;
  recheckRebound: boolean;
  degradedZeroCalls: boolean;
  recovered: boolean;
}> {
  const target: IntegrationStateFile['target'] = {
    ...base.target,
    alias: FLAT_ALIAS,
    collectionPrefix: FLAT_PREFIX,
    index: { type: 'FLAT', metricType: 'COSINE' }
  };
  const embedding = createPolicyEmbedding(12);
  const config: ServerConfig = {
    ...loadConfig({
      CHAT_MODE: 'preset',
      RETRIEVAL_STRATEGY: 'vector',
      POLICY_VECTOR_BACKEND: 'milvus',
      MILVUS_ADDRESS: target.address,
      MILVUS_DATABASE: target.database,
      MILVUS_ALIAS: FLAT_ALIAS,
      MILVUS_COLLECTION_PREFIX: FLAT_PREFIX,
      MILVUS_TIMEOUT_MS: String(target.timeoutMs),
      MILVUS_INDEX_TYPE: 'FLAT',
      MILVUS_USERNAME: base.credentials!.readerUsername,
      MILVUS_PASSWORD: base.credentials!.readerPassword
    }),
    databasePath: ':memory:'
  };
  const searches: string[] = [];
  const baseStore = createMilvusVectorStore({ config: config.milvusVector! });
  const runtime = createOnlinePolicyVectorRuntime({
    store: recordingStore(baseStore, searches),
    target: config.milvusVector!,
    index: POLICY_INDEX,
    model: embedding.model,
    dimensions: embedding.dimensions,
    recheckIntervalMs: 30_000
  });
  const observations: RetrievalObservation[] = [];
  const app = buildApp({
    config,
    embeddingClient: embedding,
    onlinePolicyVectorRuntime: runtime,
    handoffClassifier: { classify: async () => 'policy' } satisfies IntentClassifier,
    generate: answerGenerator(),
    observeRoute: (event) => observations.push(event)
  });
  try {
    const firstProbe = await runtime.checkNow();
    assert(
      firstProbe.ok && firstProbe.binding.physicalName === flat.v3,
      '在线绑定未指向真实 V3 物理集合。'
    );
    searches.length = 0;
    embedding.calls.length = 0;
    const first = await app.inject({
      method: 'POST',
      url: '/api/chat',
      headers: HEADERS,
      payload: { question: QUESTION }
    });
    assert(first.statusCode === 200, '真实 Milvus 在线问答 HTTP 失败。');
    assert(
      first.json<ChatResponse>().status === 'answered',
      '真实 Milvus 在线问答未得到有据答复。'
    );
    assert(embedding.calls.length === 1 && embedding.calls[0]![0] === QUESTION, '查询编码次数或内容异常。');
    assert(observations.at(-1)?.route === 'vector' && observations.at(-1)?.degraded === false, '在线问答未走 Milvus 向量路线。');
    assert(searches.length >= 1 && searches.every((name) => name === flat.v3), '本轮搜索未绑定已验 V3 物理名。');
    const encodeCalls = embedding.calls.length;
    const searchCalls = searches.length;

    // 绑定有效期内切换真实 Alias，本轮仍只查已绑定物理名。
    const switchedAway = await manager.call('alterAlias', {
      collection_name: flat.v2,
      alias: FLAT_ALIAS
    });
    assert(milvusStatusOk(switchedAway), '真实 Alias 切换失败。');
    searches.length = 0;
    embedding.calls.length = 0;
    const second = await app.inject({
      method: 'POST',
      url: '/api/chat',
      headers: HEADERS,
      payload: { question: QUESTION }
    });
    assert(second.statusCode === 200, 'Alias 切换后的在途绑定请求失败。');
    assert(searches.length >= 1 && searches.every((name) => name === flat.v3), 'Alias 切换后请求串用了新物理名。');
    const bindingStable = true;

    const recheck = await runtime.checkNow();
    assert(
      recheck.ok && recheck.binding.physicalName === flat.v2,
      '定期复核未绑定到切换后的 V2。'
    );
    searches.length = 0;
    const third = await app.inject({
      method: 'POST',
      url: '/api/chat',
      headers: HEADERS,
      payload: { question: QUESTION }
    });
    assert(
      third.statusCode === 200 && searches.length >= 1 && searches.every((name) => name === flat.v2),
      '复核后新请求未使用 V2 物理名。'
    );
    const recheckRebound = true;

    // 恢复 V3 后验证停用 Alias 时的零编码降级，以及恢复后无重启只读搜索。
    const restoredAlias = await manager.call('alterAlias', {
      collection_name: flat.v3,
      alias: FLAT_ALIAS
    });
    assert(milvusStatusOk(restoredAlias), '恢复 V3 Alias 失败。');
    assert((await runtime.checkNow()).ok === true, '恢复 V3 后的复核失败。');
    const dropped = await manager.call('dropAlias', { alias: FLAT_ALIAS });
    assert(milvusStatusOk(dropped), '删除集成 Alias 失败。');
    const degradedProbe = await runtime.checkNow();
    assert(degradedProbe.ok === false, 'Alias 缺失时在线运行时应标记不可用。');
    searches.length = 0;
    embedding.calls.length = 0;
    const degraded = await app.inject({
      method: 'POST',
      url: '/api/chat',
      headers: HEADERS,
      payload: { question: QUESTION }
    });
    assert(degraded.statusCode === 200, 'Alias 缺失时降级请求 HTTP 失败。');
    const degradedObservation = observations.at(-1);
    assert(
      degradedObservation?.degraded === true &&
        degradedObservation.reason?.includes('policy_vector_backend_unavailable'),
      'Alias 缺失时未标记稳定降级原因。'
    );
    assert(embedding.calls.length === 0 && searches.length === 0, '无有效绑定时仍发生编码或搜索。');
    const degradedZeroCalls = true;

    const recreated = await manager.call('createAlias', {
      collection_name: flat.v3,
      alias: FLAT_ALIAS
    });
    assert(milvusStatusOk(recreated), '重建集成 Alias 失败。');
    assert((await runtime.checkNow()).ok === true, 'Alias 恢复后的在线复核失败。');
    searches.length = 0;
    embedding.calls.length = 0;
    const recovered = await app.inject({
      method: 'POST',
      url: '/api/chat',
      headers: HEADERS,
      payload: { question: QUESTION }
    });
    assert(
      recovered.statusCode === 200 &&
        observations.at(-1)?.route === 'vector' &&
        observations.at(-1)?.degraded === false &&
        embedding.calls.length === 1 &&
        searches.every((name) => name === flat.v3),
      'Alias 恢复后未无重启恢复只读向量搜索。'
    );

    const status: PolicyVectorRuntimeStatus = runtime.status();
    assert(status.state === 'verified' && status.backend === 'milvus', '在线运行时最终状态异常。');
    return {
      route: 'vector',
      encodeCalls,
      searchCalls,
      bindingStable,
      recheckRebound,
      degradedZeroCalls,
      recovered: true
    };
  } finally {
    await app.close();
    runtime.stop();
    await runtime.close();
  }
}

async function runStrictService(
  base: IntegrationStateFile
): Promise<Record<string, unknown>> {
  const target: IntegrationStateFile['target'] = {
    ...base.target,
    alias: FLAT_ALIAS,
    collectionPrefix: FLAT_PREFIX,
    index: { type: 'FLAT', metricType: 'COSINE' }
  };
  const env: Record<string, string> = {
    CHAT_MODE: 'preset',
    MILVUS_ADDRESS: target.address,
    MILVUS_DATABASE: target.database,
    MILVUS_ALIAS: FLAT_ALIAS,
    MILVUS_COLLECTION_PREFIX: FLAT_PREFIX,
    MILVUS_TIMEOUT_MS: String(target.timeoutMs),
    MILVUS_INDEX_TYPE: 'FLAT',
    MILVUS_USERNAME: base.credentials!.readerUsername,
    MILVUS_PASSWORD: base.credentials!.readerPassword,
    POLICY_VECTOR_BACKEND: 'milvus'
  };
  const report = await runVectorStrictEvaluation({ mode: 'service', env });
  const successCase = report.cases.find((entry) => entry.group === 'milvus_success');
  assert(
    report.mode === 'service' &&
      report.backendEvidence === 'service' &&
      report.groups.milvus_success.passed === 1 &&
      successCase?.actualBackend === 'milvus' &&
      successCase.executed === true &&
      successCase.encodeCalls >= 1 &&
      successCase.searchCalls >= 1,
    '严格 service 模式未真实执行并成功 Milvus 正例。'
  );
  // 逐组独立注入：健康真实服务下正例与合法空通过，不可用/绑定失配保留失败分母，
  // BM25/直答/暖缓存未执行；任何故障组意外成功或分组与预期不符都必须阻断。
  assert(
    report.exitCode === 0 && report.mismatches.length === 0,
    `严格 service 健康分组与预期不符或退出码非零：exit=${report.exitCode} mismatches=${report.mismatches.length}`
  );
  assert(
    report.totals.planned === 7 &&
      report.totals.passed === 2 &&
      report.totals.failed === 2 &&
      report.totals.notExecuted === 3,
    '严格 service 健康分母与预期不符。'
  );
  assert(
    report.groups.milvus_success.passed === 1 &&
      report.groups.empty_candidates.passed === 1 &&
      report.groups.empty_candidates.failed === 0 &&
      report.groups.milvus_unavailable.passed === 0 &&
      report.groups.milvus_unavailable.failed === 1 &&
      report.groups.milvus_binding_mismatch.passed === 0 &&
      report.groups.milvus_binding_mismatch.failed === 1 &&
      report.groups.bm25_only.notExecuted === 1 &&
      report.groups.direct_answer.notExecuted === 1 &&
      report.groups.warm_cache.notExecuted === 1,
    '严格 service 健康七组分母归属异常。'
  );
  const byGroup = new Map(report.cases.map((entry) => [entry.group, entry]));
  assert(
    byGroup.get('milvus_unavailable')?.result === 'failed' &&
      byGroup.get('milvus_unavailable')?.matched === true &&
      byGroup.get('milvus_unavailable')?.actualBackend !== 'milvus' &&
      byGroup.get('milvus_unavailable')?.injection === 'unavailable' &&
      byGroup.get('milvus_binding_mismatch')?.result === 'failed' &&
      byGroup.get('milvus_binding_mismatch')?.matched === true &&
      byGroup.get('milvus_binding_mismatch')?.injection === 'fingerprint_mismatch' &&
      byGroup.get('empty_candidates')?.result === 'passed' &&
      byGroup.get('empty_candidates')?.actualBackend === 'milvus' &&
      byGroup.get('empty_candidates')?.injection === 'empty' &&
      report.cases.every((entry) => entry.matched === true),
    '严格 service 真实故障注入或合法空判定不符合预期。'
  );
  const missingEnv = { ...env, MILVUS_ALIAS: `${FLAT_ALIAS}_missing` };
  const failureReport = await runVectorStrictEvaluation({ mode: 'service', env: missingEnv });
  assert(
    failureReport.groups.milvus_success.failed === 1 &&
      failureReport.groups.milvus_success.passed === 0 &&
      failureReport.groups.milvus_unavailable.failed === 1 &&
      failureReport.groups.milvus_unavailable.passed === 0 &&
      failureReport.groups.empty_candidates.failed === 1 &&
      failureReport.groups.empty_candidates.passed === 0 &&
      failureReport.cases.some(
        (entry) => entry.group === 'milvus_success' && entry.actualBackend !== 'milvus'
      ),
    '严格 service 模式未把真实缺服务样本计为失败。'
  );
  assert(
    failureReport.exitCode !== 0 && failureReport.exitCode === 1,
    '严格 service 真实不可用时退出码必须非零。'
  );
  assert(
    failureReport.mismatches.length > 0 &&
      failureReport.cases
        .filter((entry) => entry.expected === 'passed')
        .every((entry) => entry.result === 'failed' && entry.matched === false),
    '严格 service 真实不可用未暴露成功组不匹配。'
  );
  return {
    mode: report.mode,
    backendEvidence: report.backendEvidence,
    success: {
      passed: report.groups.milvus_success.passed,
      failed: report.groups.milvus_success.failed,
      notExecuted: report.groups.milvus_success.notExecuted,
      actualBackend: successCase.actualBackend,
      encodeCalls: successCase.encodeCalls,
      searchCalls: successCase.searchCalls
    },
    validTotals: report.totals,
    validExitCode: report.exitCode,
    validMismatches: report.mismatches.length,
    failureTotals: failureReport.totals,
    failureExitCode: failureReport.exitCode,
    failureMismatches: failureReport.mismatches.length,
    failureSuccessGroup: {
      passed: failureReport.groups.milvus_success.passed,
      failed: failureReport.groups.milvus_success.failed
    },
    failureUnavailableGroup: {
      passed: failureReport.groups.milvus_unavailable.passed,
      failed: failureReport.groups.milvus_unavailable.failed
    }
  };
}

export interface VectorIntegrationRuntime {
  projectRoot: string;
}

export async function runVectorIntegration(
  argv: readonly string[],
  runtime: VectorIntegrationRuntime
): Promise<Record<string, unknown>> {
  if (argv.length > 0) {
    throw new IntegrationError(
      'vector_cli_invalid_command',
      '用法：vector integration（无额外参数，真实运行并自动清理专用集成命名空间）'
    );
  }
  const base = readBaseState(runtime.projectRoot);
  const sdk = await loadMilvusSdk();
  const dir = join(runtime.projectRoot, '.shopcare', 'vector');
  mkdirSync(dir, { recursive: true });
  const tempFlat = mkdtempSync(join(dir, 'integration-flat-'));
  const tempHnsw = mkdtempSync(join(dir, 'integration-hnsw-'));
  const tempB2 = mkdtempSync(join(dir, 'integration-b2-'));
  const tempB2s = mkdtempSync(join(dir, 'integration-b2s-'));
  const tempB3 = mkdtempSync(join(dir, 'integration-b3-'));
  const tempB2r = mkdtempSync(join(dir, 'integration-b2r-'));
  const tempGuard = mkdtempSync(join(dir, 'integration-guard-'));
  const tempRestricted = mkdtempSync(join(dir, 'integration-restricted-'));
  const tempPerm = mkdtempSync(join(dir, 'integration-perm-'));
  let manager: RawClient | undefined;
  let reader: RawClient | undefined;
  try {
    manager = await openRaw(
      sdk,
      base.target,
      base.credentials!.managerUsername,
      base.credentials!.managerPassword
    );
    reader = await openRaw(
      sdk,
      base.target,
      base.credentials!.readerUsername,
      base.credentials!.readerPassword
    );
    await cleanupNamespace(manager, HNSW_PREFIX, HNSW_ALIAS, base.target.database);
    await cleanupNamespace(manager, B2_PREFIX, B2_ALIAS, base.target.database);
    await cleanupNamespace(manager, B3_PREFIX, B3_ALIAS, base.target.database);
    await cleanupNamespace(manager, B2R_PREFIX, B2R_ALIAS, base.target.database);
    await cleanupNamespace(manager, GUARD_PREFIX, GUARD_ALIAS, base.target.database);
    await cleanupNamespace(manager, RESTRICTED_PREFIX, RESTRICTED_ALIAS, base.target.database);
    await cleanupNamespace(manager, PERM_PREFIX, PERM_ALIAS, base.target.database);
    const flat = await runFlatLifecycle(base, sdk, manager, reader, tempFlat);
    const b2Late = await runB2LateWriteLifecycle(
      base,
      sdk,
      manager,
      runtime.projectRoot,
      tempB2
    );
    const b2StopPending = await armB2StopWritePending(
      base,
      sdk,
      manager,
      runtime.projectRoot,
      tempB2s
    );
    await reader.close();
    await manager.close();
    reader = undefined;
    manager = undefined;
    await restartStack(runtime.projectRoot, base);
    await waitCollectionAfterRestart(sdk, base, flat.v3);
    manager = await openRaw(
      sdk,
      base.target,
      base.credentials!.managerUsername,
      base.credentials!.managerPassword
    );
    reader = await openRaw(
      sdk,
      base.target,
      base.credentials!.readerUsername,
      base.credentials!.readerPassword
    );
    const restartedAlias = await manager.call('describeAlias', {
      collection_name: FLAT_ALIAS,
      alias: FLAT_ALIAS,
      db_name: base.target.database
    });
    assert(
      milvusStatusOk(restartedAlias) &&
        (restartedAlias as { collection?: unknown }).collection === flat.v3,
      '重启后 Alias 未保持指向 V3。'
    );
    const restartedRows = await readPublicRows(reader, flat.v3);
    assert(
      restartedRows.length === flat.rows &&
        restartedRows
          .map((row) => row.clause_id)
          .filter((id): id is string => typeof id === 'string')
          .sort()
          .join(',') === expectedPublicIds().join(','),
      '重启后回读的公开条款数据不一致。'
    );
    const b2Stop = await completeB2StopWriteRecovery(
      base,
      sdk,
      manager,
      reader,
      tempB2s,
      b2StopPending
    );
    const childRecover = await runChildRecoverLifecycle(
      base,
      sdk,
      manager,
      runtime.projectRoot,
      tempB2r
    );
    const halfWrite = await runHalfWriteLifecycle(base, sdk, manager, tempGuard);
    const restricted = await runRestrictedLifecycle(
      base,
      sdk,
      manager,
      reader,
      tempRestricted
    );
    const permission = await runPermissionLifecycle(base, sdk, manager, tempPerm);
    const online = await runOnlineLifecycle(base, manager, flat);
    const b3 = await runB3Lifecycle(base, sdk, manager, tempB3);
    const hnsw = await runHnswLifecycle(base, sdk, manager, tempHnsw);
    const strict = await runStrictService(base);
    return {
      ok: true,
      command: 'integration',
      b: {
        flatVersions: 3,
        readbackRows: flat.rows,
        rollbackWithoutEncode: true,
        prunePreviewProtected: flat.prunePreviewProtected,
        prunePreviewCandidate: flat.prunePreviewCandidate,
        pruneApplied: flat.pruneApplied,
        remaining: flat.remaining,
        restartReadback: true,
        hnswVerified: hnsw.hnsw,
        hnswFlatHnswRejected: hnsw.flatHnswRejected,
        sameHnswRollback: hnsw.sameHnswRollback,
        lateWriteBlockedAcrossCli: b2Late.lateWriteBlockedAcrossCli,
        lateWriteAliasApplied: b2Late.lateWriteAliasApplied,
        lateWriteLiveRecoverRejected: b2Late.liveRecoverRejected,
        stopWriteRecovered: b2Stop.stopWriteRecovered,
        stopWriteRestartReadback: b2Stop.stopWriteRestartReadback,
        childDeadProcessProof: childRecover.deadProcessProof,
        childLiveRecoverRejected: childRecover.liveProcessRecoveryRejected,
        childRecoveredTargetVerified: childRecover.recoveredTargetVerified,
        childOldAliasRecovered: childRecover.oldAliasTargetVerified,
        halfWriteBlocked: halfWrite.halfWriteBlocked,
        halfWriteRetryRecovered: halfWrite.halfWriteRetryRecovered,
        restrictedExcluded: restricted.restrictedExcluded,
        restrictedChangeNewVersion: restricted.restrictedChangeNewVersion,
        restrictedRollbackRejected: restricted.restrictedRollbackRejected,
        permissionRevokedDenied: permission.permissionRevokedDenied,
        twoInstanceInFlightProtected: b3.twoInstanceInFlightProtected,
        stalePruneRejected: b3.stalePruneRejected,
        expiredBindingRejected: b3.expiredBindingRejected,
        pruneAfterWindowApplied: b3.pruneAfterWindowApplied
      },
      c: {
        route: online.route,
        encodeCalls: online.encodeCalls,
        searchCalls: online.searchCalls,
        bindingStable: online.bindingStable,
        recheckRebound: online.recheckRebound,
        degradedZeroCalls: online.degradedZeroCalls,
        recovered: online.recovered
      },
      d: strict
    };
  } finally {
    try {
      if (!manager) {
        manager = await openRaw(
          sdk,
          base.target,
          base.credentials!.managerUsername,
          base.credentials!.managerPassword
        );
      }
      await cleanupNamespace(manager, FLAT_PREFIX, FLAT_ALIAS, base.target.database);
      await cleanupNamespace(manager, HNSW_PREFIX, HNSW_ALIAS, base.target.database);
      await cleanupNamespace(manager, B2_PREFIX, B2_ALIAS, base.target.database);
      await cleanupNamespace(manager, B3_PREFIX, B3_ALIAS, base.target.database);
      await cleanupNamespace(manager, B2R_PREFIX, B2R_ALIAS, base.target.database);
      await cleanupNamespace(manager, GUARD_PREFIX, GUARD_ALIAS, base.target.database);
      await cleanupNamespace(manager, RESTRICTED_PREFIX, RESTRICTED_ALIAS, base.target.database);
      await cleanupNamespace(manager, PERM_PREFIX, PERM_ALIAS, base.target.database);
    } catch {
      // 清理失败不覆盖原始执行结果；保留命名空间供复核。
    }
    await reader?.close();
    await manager?.close();
    rmSync(tempFlat, { recursive: true, force: true });
    rmSync(tempHnsw, { recursive: true, force: true });
    rmSync(tempB2, { recursive: true, force: true });
    rmSync(tempB2s, { recursive: true, force: true });
    rmSync(tempB3, { recursive: true, force: true });
    rmSync(tempB2r, { recursive: true, force: true });
    rmSync(tempGuard, { recursive: true, force: true });
    rmSync(tempRestricted, { recursive: true, force: true });
    rmSync(tempPerm, { recursive: true, force: true });
  }
}
