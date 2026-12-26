import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import {
  parseMilvusVectorTarget,
  type MilvusIndexConfig,
  type MilvusVectorTarget
} from '../../config.js';
import { loadPolicyIndex, type PolicyIndex } from '../corpus/build.js';
import { DEFAULT_EMBEDDING_DIMENSIONS, DEFAULT_EMBEDDING_MODEL } from '../vector.js';
import { inputDigestOf, isValidPolicyVector } from './artifact.js';
import { corpusSignatureOf } from './runtime.js';
import {
  loadMilvusSdk,
  milvusStatusOf,
  milvusStatusOk,
  type MilvusSdkLike
} from './milvus-store.js';
import {
  POLICY_VECTOR_ENCODING_VERSION,
  POLICY_VECTOR_FORMAT_VERSION,
  POLICY_VECTOR_PROVIDER,
  type PolicyVectorArtifact
} from './types.js';
import { verifyPolicyVectorFile } from './verify.js';

/** 发布记录格式；结构变化时提升版本并保留旧记录拒绝自动改写。 */
export const VECTOR_PUBLISH_RECORD_VERSION = 1;
export const VECTOR_PUBLISH_SCHEMA_VERSION = 1;
/** 在线绑定与检索预算上限；清理保护窗口至少覆盖这些时间和定时复核偏差。 */
export const MILVUS_RECHECK_INTERVAL_MS = 30_000;
export const MILVUS_BINDING_TTL_MS = 90_000;
export const MILVUS_MAX_SEARCH_TIMEOUT_MS = 60_000;
export const VECTOR_PROTECTION_WINDOW_MS =
  MILVUS_BINDING_TTL_MS + MILVUS_MAX_SEARCH_TIMEOUT_MS + MILVUS_RECHECK_INTERVAL_MS;
export const VECTOR_RETENTION_VERSIONS = 2;

export type VectorPublishErrorCode =
  | 'vector_state_missing'
  | 'vector_state_invalid'
  | 'vector_state_inconsistent'
  | 'vector_not_initialized'
  | 'vector_publish_locked'
  | 'vector_publish_invalid_command'
  | 'vector_publish_artifact_invalid'
  | 'vector_publish_invalid_vector'
  | 'vector_publish_collection_conflict'
  | 'vector_publish_remote_failed'
  | 'vector_publish_verification_failed'
  | 'vector_publish_index_mismatch'
  | 'vector_publish_trial_failed'
  | 'vector_publish_alias_failed'
  | 'vector_publish_alias_unresolved'
  | 'vector_publish_pending_unresolved'
  | 'vector_rollback_target_missing'
  | 'vector_rollback_target_unverified'
  | 'vector_rollback_incompatible'
  | 'vector_prune_remote_unverified'
  | 'vector_prune_scope_denied'
  | 'vector_prune_list_stale'
  | 'vector_prune_failed'
  | 'vector_recover_denied'
  | 'vector_recover_mismatch'
  | 'vector_cli_loopback_only';

/** 稳定错误码与安全详情；不得携带地址、凭证、向量、原文或 SDK 原始异常。 */
export class VectorPublishError extends Error {
  constructor(
    readonly code: VectorPublishErrorCode,
    message: string,
    readonly details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'VectorPublishError';
  }
}

const targetSchema = z.object({
  address: z.string().min(1),
  database: z.string().min(1),
  alias: z.string().min(1),
  collectionPrefix: z.string().min(1),
  timeoutMs: z.number().int().positive(),
  index: z.object({
    type: z.enum(['FLAT', 'HNSW']),
    metricType: z.literal('COSINE'),
    m: z.number().int().positive().optional(),
    efConstruction: z.number().int().positive().optional(),
    ef: z.number().int().positive().optional()
  })
});

const stateSchema = z
  .object({
    version: z.literal(1),
    project: z.literal('shopcare-vector'),
    target: targetSchema,
    initialized: z.boolean(),
    credentials: z
      .object({
        rootUsername: z.literal('root'),
        rootPassword: z.string().min(1),
        readerUsername: z.string().min(1),
        readerPassword: z.string().min(1),
        managerUsername: z.string().min(1),
        managerPassword: z.string().min(1)
      })
      .optional()
  })
  .loose();

type PublishState = z.infer<typeof stateSchema>;

const indexSchema = z.object({
  type: z.enum(['FLAT', 'HNSW']),
  metricType: z.literal('COSINE'),
  m: z.number().int().positive().optional(),
  efConstruction: z.number().int().positive().optional(),
  ef: z.number().int().positive().optional()
});

const namespaceSchema = z.object({
  database: z.string().min(1),
  alias: z.string().min(1),
  collectionPrefix: z.string().min(1)
});

const releaseSchema = z.object({
  physicalName: z.string().min(1),
  publishId: z.string().regex(/^pub_[a-f0-9]{16}$/u),
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
  schemaVersion: z.literal(VECTOR_PUBLISH_SCHEMA_VERSION),
  formatVersion: z.number().int().positive(),
  encodingVersion: z.number().int().positive(),
  corpusVersion: z.string().min(1),
  corpusFingerprint: z.string().min(1),
  inputDigest: z.string().regex(/^[a-f0-9]{64}$/u),
  corpusSignature: z.string().regex(/^[a-f0-9]{64}$/u),
  provider: z.string().min(1),
  model: z.string().min(1),
  dimensions: z.number().int().positive(),
  index: indexSchema,
  rowCount: z.number().int().nonnegative(),
  storageDigest: z.string().regex(/^[a-f0-9]{64}$/u),
  status: z.enum(['staging', 'verified', 'published', 'removed']),
  createdAt: z.string().min(1),
  verifiedAt: z.string().min(1).optional(),
  activatedAt: z.string().min(1).optional(),
  retiredAt: z.string().min(1).optional(),
  droppedAt: z.string().min(1).optional()
});

type PublishRelease = z.infer<typeof releaseSchema>;

const pendingSchema = z.object({
  operationId: z.string().min(1),
  kind: z.enum(['createAlias', 'alterAlias']),
  alias: z.string().min(1),
  from: z.string().min(1).nullable(),
  to: z.string().min(1),
  issuedAt: z.string().min(1),
  state: z.enum(['prepared', 'issued']),
  /** 发起单次 Alias RPC 的进程；未决恢复必须据此证明旧进程已退出。 */
  issuerPid: z.number().int().positive().optional()
});

type PendingAliasOperation = z.infer<typeof pendingSchema>;

const auditSchema = z.object({
  at: z.string().min(1),
  action: z.enum(['alias_write', 'prune', 'recover', 'pending_clear']),
  result: z.enum(['confirmed', 'failed', 'recovered', 'cleared']),
  operationId: z.string().min(1).optional(),
  from: z.string().min(1).nullable().optional(),
  to: z.string().min(1).optional()
});

const recordSchema = z.object({
  version: z.literal(VECTOR_PUBLISH_RECORD_VERSION),
  project: z.literal('shopcare-vector'),
  namespace: namespaceSchema,
  current: z.string().min(1).nullable(),
  releases: z.array(releaseSchema),
  pending: pendingSchema.nullable(),
  audit: z.array(auditSchema),
  updatedAt: z.string().min(1)
});

type PublishRecord = z.infer<typeof recordSchema>;

export interface VectorPublishRuntime {
  env?: NodeJS.ProcessEnv;
  projectRoot: string;
  /** 默认动态导入官方 SDK；测试或受控装配可注入替身。 */
  loadSdk?: () => Promise<MilvusSdkLike>;
  /** 离线命令默认读取仓库 content；测试可注入当前语料索引。 */
  index?: PolicyIndex;
  now?: () => number;
  protectionWindowMs?: number;
  retentionCount?: number;
  embeddingModel?: string;
  embeddingDimensions?: number;
}

function stateDir(projectRoot: string): string {
  return join(projectRoot, '.shopcare', 'vector');
}

function stateFile(projectRoot: string): string {
  return join(stateDir(projectRoot), 'state.json');
}

function recordFile(projectRoot: string): string {
  return join(stateDir(projectRoot), 'publish.json');
}

function lockDir(projectRoot: string): string {
  return join(stateDir(projectRoot), 'publish.lock');
}

function isLoopbackAddress(address: string): boolean {
  try {
    const host = new URL(address).hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

function resolveTarget(env: NodeJS.ProcessEnv, existing?: MilvusVectorTarget): MilvusVectorTarget {
  const overrideKeys = [
    'MILVUS_ADDRESS',
    'MILVUS_DATABASE',
    'MILVUS_ALIAS',
    'MILVUS_COLLECTION_PREFIX',
    'MILVUS_TIMEOUT_MS',
    'MILVUS_INDEX_TYPE',
    'MILVUS_HNSW_M',
    'MILVUS_HNSW_EF_CONSTRUCTION',
    'MILVUS_HNSW_EF'
  ];
  const hasOverride = overrideKeys.some((key) => env[key]?.trim());
  const target =
    existing && !hasOverride
      ? existing
      : parseMilvusVectorTarget(
          existing
            ? {
                ...env,
                MILVUS_ADDRESS: env.MILVUS_ADDRESS?.trim() || existing.address,
                MILVUS_DATABASE: env.MILVUS_DATABASE?.trim() || existing.database,
                MILVUS_ALIAS: env.MILVUS_ALIAS?.trim() || existing.alias,
                MILVUS_COLLECTION_PREFIX:
                  env.MILVUS_COLLECTION_PREFIX?.trim() || existing.collectionPrefix,
                MILVUS_TIMEOUT_MS: env.MILVUS_TIMEOUT_MS?.trim() || String(existing.timeoutMs),
                MILVUS_INDEX_TYPE: env.MILVUS_INDEX_TYPE?.trim() || existing.index.type,
                ...(existing.index.m ? { MILVUS_HNSW_M: String(existing.index.m) } : {}),
                ...(existing.index.efConstruction
                  ? { MILVUS_HNSW_EF_CONSTRUCTION: String(existing.index.efConstruction) }
                  : {}),
                ...(existing.index.ef ? { MILVUS_HNSW_EF: String(existing.index.ef) } : {})
              }
            : env,
          { allowDefaults: true }
        );
  if (!isLoopbackAddress(target.address)) {
    throw new VectorPublishError('vector_cli_loopback_only', '离线向量命令只管理本机回环隔离实例。');
  }
  return target;
}

function readState(projectRoot: string): PublishState {
  const file = stateFile(projectRoot);
  if (!existsSync(file)) {
    throw new VectorPublishError('vector_state_missing', '缺少本地向量状态，请先运行 vector up 与 init。');
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8')) as unknown;
  } catch {
    throw new VectorPublishError('vector_state_invalid', '本地向量状态无法读取，已停止管理写入。');
  }
  const parsed = stateSchema.safeParse(raw);
  if (!parsed.success) {
    throw new VectorPublishError('vector_state_invalid', '本地向量状态结构无效，已停止管理写入。');
  }
  return parsed.data;
}

function readRecord(projectRoot: string): PublishRecord | undefined {
  const file = recordFile(projectRoot);
  if (!existsSync(file)) {
    return undefined;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8')) as unknown;
  } catch {
    throw new VectorPublishError('vector_state_invalid', '本地发布记录无法读取，已停止管理写入。');
  }
  const parsed = recordSchema.safeParse(raw);
  if (!parsed.success) {
    throw new VectorPublishError('vector_state_invalid', '本地发布记录结构无效，已停止管理写入。');
  }
  const names = new Set(parsed.data.releases.map((release) => release.physicalName));
  if (names.size !== parsed.data.releases.length) {
    throw new VectorPublishError('vector_state_invalid', '本地发布记录包含重复物理集合。');
  }
  return parsed.data;
}

function writeJsonAtomic(file: string, value: unknown): void {
  const directory = dirname(file);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  const serialized = `${JSON.stringify(value, null, 2)}\n`;
  const fd = openSync(temp, 'wx', 0o600);
  try {
    writeFileSync(fd, serialized, { encoding: 'utf8' });
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temp, file);
  try {
    chmodSync(file, 0o600);
  } catch {
    // Windows 等平台不强制 POSIX 权限位。
  }
  try {
    const dirFd = openSync(directory, 'r');
    try {
      fsyncSync(dirFd);
    } finally {
      closeSync(dirFd);
    }
  } catch {
    // 目录 fsync 在部分平台不可用；文件内容已同步。
  }
}

function writeRecord(projectRoot: string, record: PublishRecord, nowMs: number): void {
  record.updatedAt = new Date(nowMs).toISOString();
  writeJsonAtomic(recordFile(projectRoot), record);
}

function createEmptyRecord(target: MilvusVectorTarget, nowMs: number): PublishRecord {
  return {
    version: VECTOR_PUBLISH_RECORD_VERSION,
    project: 'shopcare-vector',
    namespace: {
      database: target.database,
      alias: target.alias,
      collectionPrefix: target.collectionPrefix
    },
    current: null,
    releases: [],
    pending: null,
    audit: [],
    updatedAt: new Date(nowMs).toISOString()
  };
}

function assertNamespace(record: PublishRecord, target: MilvusVectorTarget): void {
  const namespace = record.namespace;
  if (
    namespace.database !== target.database ||
    namespace.alias !== target.alias ||
    namespace.collectionPrefix !== target.collectionPrefix
  ) {
    throw new VectorPublishError('vector_state_inconsistent', '发布记录命名空间与当前目标不一致，已停止管理写入。');
  }
}

function processAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

interface PublishLock {
  release: () => void;
}

function acquireLock(projectRoot: string, nowMs: number): PublishLock {
  const directory = lockDir(projectRoot);
  mkdirSync(stateDir(projectRoot), { recursive: true, mode: 0o700 });
  const token = randomBytes(12).toString('hex');
  const ownerFile = join(directory, 'owner.json');
  // 锁目录由内核原子 mkdir 争抢；拒绝自动回收过期锁，避免双进程重命名竞争后同时持锁。
  try {
    mkdirSync(directory, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new VectorPublishError('vector_publish_locked', '本地发布锁被占用，已停止管理写入。');
    }
    throw new VectorPublishError('vector_publish_locked', '无法创建本地发布锁，已停止管理写入。');
  }
  try {
    writeFileSync(
      ownerFile,
      JSON.stringify({ pid: process.pid, token, createdAt: new Date(nowMs).toISOString() }),
      { encoding: 'utf8', mode: 0o600, flag: 'wx' }
    );
  } catch {
    try {
      rmSync(directory, { recursive: true, force: true });
    } catch {
      // 清理失败保留锁目录，后续命令安全阻断。
    }
    throw new VectorPublishError('vector_publish_locked', '无法写入本地发布锁，已停止管理写入。');
  }
  let released = false;
  return {
    release: () => {
      if (released) return;
      released = true;
      try {
        const owner = JSON.parse(readFileSync(ownerFile, 'utf8')) as { token?: unknown };
        if (owner.token !== token) return;
      } catch {
        return;
      }
      try {
        rmSync(directory, { recursive: true, force: true });
      } catch {
        // 释放失败时保留锁，后续管理命令安全阻断。
      }
    }
  };
}

interface PublishClient {
  supports(method: string): boolean;
  invoke(
    method: string,
    data?: Record<string, unknown>,
    timeoutMs?: number
  ): Promise<unknown>;
  close(): Promise<void>;
}

type AdminOpenOptions = {
  address: string;
  database: string;
  username: string;
  password: string;
  timeoutMs: number;
};

async function openClient(
  loadSdk: () => Promise<MilvusSdkLike>,
  options: AdminOpenOptions
): Promise<PublishClient> {
  let sdk: MilvusSdkLike;
  try {
    sdk = await loadSdk();
  } catch {
    throw new VectorPublishError('vector_publish_remote_failed', '无法加载向量库只读/管理客户端。');
  }
  let raw: Record<string, unknown>;
  try {
    raw = new sdk.MilvusClient({
      address: options.address,
      username: options.username,
      password: options.password,
      database: options.database,
      timeout: options.timeoutMs,
      ssl: options.address.startsWith('https://'),
      logLevel: 'silent',
      maxRetries: 0
    }) as unknown as Record<string, unknown>;
  } catch {
    throw new VectorPublishError('vector_publish_remote_failed', '无法建立向量库客户端。');
  }
  const methodOf = (method: string): ((input: Record<string, unknown>) => Promise<unknown>) | undefined => {
    const fn = raw[method];
    return typeof fn === 'function'
      ? (fn as (input: Record<string, unknown>) => Promise<unknown>).bind(raw)
      : undefined;
  };
  return {
    supports: (method) => methodOf(method) !== undefined,
    invoke: async (method, data = {}, timeoutMs = options.timeoutMs) => {
      const fn = methodOf(method);
      if (!fn) {
        throw new VectorPublishError('vector_publish_remote_failed', '当前向量库客户端缺少所需接口。');
      }
      let timer: NodeJS.Timeout | undefined;
      const deadline = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new VectorPublishError('vector_publish_remote_failed', '向量库操作超时。'));
        }, timeoutMs);
      });
      try {
        return await Promise.race([Promise.resolve(fn(data)), deadline]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    },
    close: async () => {
      try {
        const close = raw.closeConnection;
        if (typeof close === 'function') {
          await (close as () => Promise<unknown>).call(raw);
        }
      } catch {
        // 关闭失败不改变命令结论。
      }
    }
  };
}

function isMissingReason(response: unknown): boolean {
  const status = milvusStatusOf(response);
  const rawReason =
    response && typeof response === 'object' && 'reason' in response
      ? String((response as { reason?: unknown }).reason ?? '')
      : '';
  const reason = `${status?.reason ?? ''} ${rawReason}`.toLowerCase();
  return (
    reason.includes('not found') ||
    reason.includes('not exist') ||
    reason.includes('does not exist') ||
    reason.includes("can't find") ||
    reason.includes('cannot find') ||
    reason.includes('missing')
  );
}

function ensureResponse(response: unknown, code: VectorPublishErrorCode, message: string): void {
  if (response === undefined || response === null || !milvusStatusOk(response)) {
    throw new VectorPublishError(code, message);
  }
}

async function readAlias(
  client: PublishClient,
  target: Pick<MilvusVectorTarget, 'alias' | 'database'>
): Promise<{ kind: 'present'; collection: string } | { kind: 'missing' }> {
  let response: unknown;
  try {
    response = await client.invoke('describeAlias', {
      collection_name: target.alias,
      alias: target.alias,
      db_name: target.database
    });
  } catch {
    throw new VectorPublishError('vector_publish_remote_failed', '无法读取实际 Alias 状态。');
  }
  if (!milvusStatusOk(response)) {
    if (isMissingReason(response)) {
      return { kind: 'missing' };
    }
    throw new VectorPublishError('vector_publish_remote_failed', '无法读取实际 Alias 状态。');
  }
  const collection = (response as { collection?: unknown }).collection;
  if (typeof collection === 'string' && collection.trim().length > 0) {
    return { kind: 'present', collection };
  }
  return { kind: 'missing' };
}

function float32Bits(values: readonly number[]): string {
  const buffer = Buffer.alloc(values.length * 4);
  for (let index = 0; index < values.length; index += 1) {
    buffer.writeFloatBE(values[index]!, index * 4);
  }
  return buffer.toString('hex');
}

export function storageVectorOf(vector: readonly number[], dimensions: number): number[] {
  if (vector.length !== dimensions) {
    throw new VectorPublishError('vector_publish_invalid_vector', '向量维度与发布身份不一致。');
  }
  const stored = vector.map((value) => Math.fround(value));
  if (!isValidPolicyVector(stored)) {
    throw new VectorPublishError('vector_publish_invalid_vector', '向量无法以 Float32 安全存储。');
  }
  return stored;
}

function compareClauseId(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

export function storageDigestOf(rows: readonly StorageRow[]): string {
  const normalized = [...rows]
    .sort((left, right) => compareClauseId(left.clauseId, right.clauseId))
    .map((row) => [row.clauseId, float32Bits(row.vector)]);
  return createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
}

export interface StorageRow {
  clauseId: string;
  vector: number[];
}

function normalizedIndex(index: MilvusIndexConfig): MilvusIndexConfig {
  return {
    type: index.type,
    metricType: index.metricType,
    ...(index.type === 'HNSW'
      ? { m: index.m, efConstruction: index.efConstruction, ef: index.ef }
      : {})
  };
}

export interface PolicyPublishIdentityInput {
  formatVersion: number;
  encodingVersion: number;
  corpusVersion: string;
  corpusFingerprint: string;
  inputDigest: string;
  corpusSignature: string;
  provider: string;
  model: string;
  dimensions: number;
  target: MilvusVectorTarget;
  rows: readonly StorageRow[];
}

export interface PolicyPublishIdentityResult {
  physicalName: string;
  publishId: string;
  fingerprint: string;
  storageDigest: string;
  rows: StorageRow[];
}

interface PublishIdentity extends PolicyPublishIdentityResult {}

/** 离线发布与在线绑定共用同一身份口径，避免物理名、元数据与存储摘要漂移。 */
export function computePolicyPublishIdentity(
  input: PolicyPublishIdentityInput
): PolicyPublishIdentityResult {
  const rows = [...input.rows]
    .map((row) => ({ clauseId: row.clauseId, vector: [...row.vector] }))
    .sort((left, right) => compareClauseId(left.clauseId, right.clauseId));
  const storageDigest = storageDigestOf(rows);
  const fingerprint = createHash('sha256')
    .update(
      JSON.stringify({
        schemaVersion: VECTOR_PUBLISH_SCHEMA_VERSION,
        formatVersion: input.formatVersion,
        encodingVersion: input.encodingVersion,
        corpusVersion: input.corpusVersion,
        corpusFingerprint: input.corpusFingerprint,
        inputDigest: input.inputDigest,
        corpusSignature: input.corpusSignature,
        provider: input.provider,
        model: input.model,
        dimensions: input.dimensions,
        namespace: {
          database: input.target.database,
          alias: input.target.alias,
          collectionPrefix: input.target.collectionPrefix
        },
        index: normalizedIndex(input.target.index),
        rowCount: rows.length,
        storageDigest
      })
    )
    .digest('hex');
  return {
    physicalName: `${input.target.collectionPrefix}v_${fingerprint.slice(0, 16)}`,
    publishId: `pub_${fingerprint.slice(0, 16)}`,
    fingerprint,
    storageDigest,
    rows
  };
}

function buildIdentity(
  artifact: PolicyVectorArtifact,
  index: PolicyIndex,
  target: MilvusVectorTarget
): PublishIdentity {
  const rows = [...artifact.rows]
    .sort((left, right) => compareClauseId(left.clauseId, right.clauseId))
    .map((row) => ({
      clauseId: row.clauseId,
      vector: storageVectorOf(row.vector, artifact.dimensions)
    }));
  const identity = computePolicyPublishIdentity({
    formatVersion: artifact.formatVersion,
    encodingVersion: artifact.encodingVersion,
    corpusVersion: artifact.corpusVersion,
    corpusFingerprint: artifact.corpusFingerprint,
    inputDigest: artifact.inputDigest,
    corpusSignature: corpusSignatureOf(index.entries),
    provider: artifact.provider,
    model: artifact.model,
    dimensions: artifact.dimensions,
    target,
    rows
  });
  return {
    physicalName: identity.physicalName,
    publishId: identity.publishId,
    fingerprint: identity.fingerprint,
    storageDigest: identity.storageDigest,
    rows: identity.rows
  };
}

function schemaFieldsOf(dimensions: number): Array<Record<string, unknown>> {
  return [
    {
      name: 'clause_id',
      description: '公开条款 ID',
      data_type: 'VarChar',
      is_primary_key: true,
      type_params: { max_length: '128' }
    },
    {
      name: 'publish_id',
      description: '发布身份摘要',
      data_type: 'VarChar',
      type_params: { max_length: '128' }
    },
    {
      name: 'vector',
      description: '公开条款向量',
      data_type: 'FloatVector',
      type_params: { dim: String(dimensions) }
    }
  ];
}

function normalizeType(value: unknown): string {
  if (typeof value === 'string') return value.toLowerCase();
  if (typeof value === 'number') {
    if (value === 21) return 'varchar';
    if (value === 101) return 'floatvector';
  }
  return String(value ?? '').toLowerCase();
}

function numericParam(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function fieldListOf(response: unknown): Array<Record<string, unknown>> {
  if (!response || typeof response !== 'object') return [];
  const record = response as Record<string, unknown>;
  const schema = record.schema;
  const fromSchema =
    schema && typeof schema === 'object'
      ? (schema as { fields?: unknown }).fields
      : undefined;
  let fields: unknown[] = [];
  if (Array.isArray(fromSchema)) fields = fromSchema;
  else if (Array.isArray(record.fields)) fields = record.fields;
  return fields.filter(
    (field): field is Record<string, unknown> => Boolean(field && typeof field === 'object')
  );
}

export function verifySchema(response: unknown, dimensions: number): void {
  const fields = fieldListOf(response);
  const expected = schemaFieldsOf(dimensions);
  if (fields.length !== expected.length) {
    throw new VectorPublishError(
      'vector_publish_verification_failed',
      '远端集合字段数量与发布 Schema 不一致。'
    );
  }
  for (let index = 0; index < expected.length; index += 1) {
    const actualField = fields[index]!;
    const expectedField = expected[index]!;
    if (actualField.name !== expectedField.name) {
      throw new VectorPublishError(
        'vector_publish_verification_failed',
        '远端集合字段名称与发布 Schema 不一致。'
      );
    }
    const actualType = normalizeType(actualField.data_type ?? actualField.type);
    const expectedType = normalizeType(expectedField.data_type);
    if (actualType !== expectedType) {
      throw new VectorPublishError(
        'vector_publish_verification_failed',
        '远端集合字段类型与发布 Schema 不一致。'
      );
    }
    const primary = Boolean(actualField.is_primary_key ?? actualField.primary_key);
    if (primary !== (expectedField.name === 'clause_id')) {
      throw new VectorPublishError(
        'vector_publish_verification_failed',
        '远端集合主键定义与发布 Schema 不一致。'
      );
    }
    const params = indexParamsOf(actualField.type_params ?? actualField.params);
    for (const key of ['dim', 'max_length', 'maxLength'] as const) {
      if (params[key] === undefined && actualField[key] !== undefined) {
        params[key] = actualField[key];
      }
    }
    if (expectedField.name === 'vector') {
      if (numericParam(params.dim) !== dimensions) {
        throw new VectorPublishError(
          'vector_publish_verification_failed',
          '远端集合向量维度与发布身份不一致。'
        );
      }
    } else {
      const maxLength = numericParam(params.max_length ?? params.maxLength);
      if (maxLength === undefined || maxLength < 128) {
        throw new VectorPublishError(
          'vector_publish_verification_failed',
          '远端集合标识字段长度不足。'
        );
      }
    }
  }
}

function indexParamsOf(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') {
    try {
      return indexParamsOf(JSON.parse(value) as unknown);
    } catch {
      return {};
    }
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const raw = value as Record<string, unknown>;
    const params: Record<string, unknown> = { ...raw };
    if (typeof raw.params === 'string') {
      Object.assign(params, indexParamsOf(raw.params));
    } else if (raw.params && typeof raw.params === 'object') {
      Object.assign(params, indexParamsOf(raw.params));
    }
    return params;
  }
  if (Array.isArray(value)) {
    const params: Record<string, unknown> = {};
    for (const item of value) {
      if (item && typeof item === 'object') {
        const entry = item as Record<string, unknown>;
        const key = entry.key ?? entry.name;
        if (typeof key === 'string') {
          if (key === 'params' && typeof entry.value === 'string') {
            Object.assign(params, indexParamsOf(entry.value));
          } else {
            params[key] = entry.value;
          }
        }
      }
    }
    return params;
  }
  return {};
}

function indexListOf(response: unknown): Array<Record<string, unknown>> {
  if (!response || typeof response !== 'object') return [];
  const record = response as Record<string, unknown>;
  const candidate =
    record.indexes ?? record.index_descriptions ?? record.results ?? record.data;
  if (Array.isArray(candidate)) {
    return candidate.filter(
      (item): item is Record<string, unknown> => Boolean(item && typeof item === 'object')
    );
  }
  return Array.isArray(response)
    ? (response as unknown[]).filter(
        (item): item is Record<string, unknown> => Boolean(item && typeof item === 'object')
      )
    : [];
}

export function verifyIndexResponse(response: unknown, index: MilvusIndexConfig): void {
  if (!milvusStatusOk(response)) {
    throw new VectorPublishError('vector_publish_index_mismatch', '无法核对远端索引定义。');
  }
  const indexes = indexListOf(response);
  const vectorIndex = indexes.find((item) => item.field_name === 'vector');
  if (!vectorIndex) {
    throw new VectorPublishError('vector_publish_index_mismatch', '远端缺少向量索引。');
  }
  const params = indexParamsOf(vectorIndex.params);
  const actualType = String(
    vectorIndex.index_type ?? params.index_type ?? params.indexType ?? ''
  ).toUpperCase();
  if (actualType !== index.type) {
    throw new VectorPublishError('vector_publish_index_mismatch', '远端索引类型与配置不一致。');
  }
  const metric = String(
    vectorIndex.metric_type ?? params.metric_type ?? params.metricType ?? ''
  ).toUpperCase();
  if (metric !== index.metricType) {
    throw new VectorPublishError('vector_publish_index_mismatch', '远端索引度量与配置不一致。');
  }
  if (index.type === 'HNSW') {
    if (
      numericParam(params.M ?? params.m) !== index.m ||
      numericParam(params.efConstruction ?? params.efconstruction) !== index.efConstruction
    ) {
      throw new VectorPublishError('vector_publish_index_mismatch', '远端 HNSW 构建参数与配置不一致。');
    }
  }
}

async function verifyIndex(
  manager: PublishClient,
  collectionName: string,
  index: MilvusIndexConfig
): Promise<void> {
  let response: unknown;
  try {
    response = await manager.invoke('describeIndex', {
      collection_name: collectionName,
      field_name: 'vector'
    });
  } catch {
    throw new VectorPublishError('vector_publish_index_mismatch', '无法核对远端索引定义。');
  }
  verifyIndexResponse(response, index);
}

async function describeCollectionIfExists(
  manager: PublishClient,
  collectionName: string
): Promise<Record<string, unknown> | undefined> {
  let response: unknown;
  try {
    response = await manager.invoke('describeCollection', { collection_name: collectionName });
  } catch {
    throw new VectorPublishError('vector_publish_remote_failed', '无法读取远端集合状态。');
  }
  if (!milvusStatusOk(response)) {
    if (isMissingReason(response)) return undefined;
    throw new VectorPublishError('vector_publish_remote_failed', '无法读取远端集合状态。');
  }
  return response && typeof response === 'object' ? (response as Record<string, unknown>) : {};
}

async function waitForLoaded(
  manager: PublishClient,
  collectionName: string,
  timeoutMs: number
): Promise<void> {
  const deadline = Date.now() + Math.max(timeoutMs, 5000);
  while (Date.now() <= deadline) {
    let state: unknown;
    try {
      state = await manager.invoke('getLoadState', { collection_name: collectionName });
    } catch {
      throw new VectorPublishError('vector_publish_verification_failed', '无法读取集合加载状态。');
    }
    if (!milvusStatusOk(state)) {
      throw new VectorPublishError('vector_publish_verification_failed', '集合加载状态读取失败。');
    }
    const value = (state as { state?: unknown }).state;
    if (value === 'LoadStateLoaded' || value === 'Loaded' || value === 3) {
      return;
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
  }
  throw new VectorPublishError('vector_publish_verification_failed', '集合未在预算内完成加载。');
}

async function loadCollection(
  manager: PublishClient,
  collectionName: string,
  timeoutMs: number
): Promise<void> {
  // 加载需要载入已落盘段，独立有限预算覆盖重启/冷加载，避免按单次查询预算误超时。
  const loadBudgetMs = Math.min(Math.max(timeoutMs, 30_000), 60_000);
  let response: unknown;
  try {
    response = await manager.invoke(
      'loadCollection',
      { collection_name: collectionName, timeout: loadBudgetMs },
      loadBudgetMs
    );
  } catch {
    throw new VectorPublishError('vector_publish_verification_failed', '无法加载候选集合。');
  }
  if (!milvusStatusOk(response)) {
    const status = milvusStatusOf(response);
    const reason = `${status?.reason ?? ''}`.toLowerCase();
    if (!reason.includes('already') && !reason.includes('loaded')) {
      throw new VectorPublishError('vector_publish_verification_failed', '候选集合加载被拒绝。');
    }
  }
  await waitForLoaded(manager, collectionName, loadBudgetMs);
}

async function readCollectionRows(
  manager: PublishClient,
  collectionName: string,
  expectedPublishId: string
): Promise<StorageRow[]> {
  const rows: StorageRow[] = [];
  const limit = 500;
  let offset = 0;
  for (;;) {
    let response: unknown;
    try {
      response = await manager.invoke('query', {
        collection_name: collectionName,
        filter: 'clause_id != ""',
        output_fields: ['clause_id', 'publish_id', 'vector'],
        offset,
        limit
      });
    } catch {
      throw new VectorPublishError('vector_publish_verification_failed', '无法回读远端集合内容。');
    }
    if (!milvusStatusOk(response)) {
      throw new VectorPublishError('vector_publish_verification_failed', '远端集合回读失败。');
    }
    const record = response as Record<string, unknown>;
    let data: unknown[] = [];
    if (Array.isArray(record.data)) data = record.data;
    else if (Array.isArray(record.results)) data = record.results;
    if (!Array.isArray(data)) {
      throw new VectorPublishError('vector_publish_verification_failed', '远端集合回读结构不合法。');
    }
    for (const item of data) {
      if (!item || typeof item !== 'object') {
        throw new VectorPublishError('vector_publish_verification_failed', '远端集合回读条目不合法。');
      }
      const row = item as Record<string, unknown>;
      const clauseId = row.clause_id;
      const publishId = row.publish_id;
      const vector = row.vector;
      if (typeof clauseId !== 'string' || clauseId.length === 0 || typeof publishId !== 'string') {
        throw new VectorPublishError('vector_publish_verification_failed', '远端集合缺少公开条款定位字段。');
      }
      if (publishId !== expectedPublishId) {
        throw new VectorPublishError('vector_publish_verification_failed', '远端发布元数据身份不匹配。');
      }
      if (!Array.isArray(vector) || vector.some((value) => typeof value !== 'number' || !Number.isFinite(value))) {
        throw new VectorPublishError('vector_publish_verification_failed', '远端集合向量回读不合法。');
      }
      rows.push({ clauseId, vector: vector as number[] });
    }
    if (data.length < limit) break;
    offset += limit;
    if (rows.length > 200_000) {
      throw new VectorPublishError('vector_publish_verification_failed', '远端集合行数超过安全上限。');
    }
  }
  return rows;
}

function sameFloat32(left: unknown, right: number): boolean {
  return typeof left === 'number' && Number.isFinite(left) && Math.fround(left) === right;
}

async function verifyRemoteRows(
  manager: PublishClient,
  collectionName: string,
  expected: {
    publishId: string;
    fingerprint: string;
    dimensions: number;
    storageDigest: string;
    rows?: readonly StorageRow[];
  }
): Promise<StorageRow[]> {
  const rows = await readCollectionRows(manager, collectionName, expected.fingerprint);
  const normalized: StorageRow[] = rows.map((row) => ({
    clauseId: row.clauseId,
    vector: storageVectorOf(row.vector, expected.dimensions)
  }));
  const expectedRows = expected.rows
    ? [...expected.rows].sort((left, right) => compareClauseId(left.clauseId, right.clauseId))
    : undefined;
  const actualSorted = [...normalized].sort((left, right) =>
    compareClauseId(left.clauseId, right.clauseId));
  if (new Set(actualSorted.map((row) => row.clauseId)).size !== actualSorted.length) {
    throw new VectorPublishError('vector_publish_verification_failed', '远端集合存在重复条款 ID。');
  }
  if (expectedRows) {
    if (actualSorted.length !== expectedRows.length) {
      throw new VectorPublishError('vector_publish_verification_failed', '远端集合行数与发布身份不一致。');
    }
    for (let index = 0; index < expectedRows.length; index += 1) {
      const actual = actualSorted[index]!;
      const wanted = expectedRows[index]!;
      if (actual.clauseId !== wanted.clauseId) {
        throw new VectorPublishError('vector_publish_verification_failed', '远端集合条款 ID 集合与发布身份不一致。');
      }
      if (actual.vector.length !== wanted.vector.length) {
        throw new VectorPublishError('vector_publish_verification_failed', '远端集合向量维度与发布身份不一致。');
      }
      for (let position = 0; position < wanted.vector.length; position += 1) {
        if (!sameFloat32(actual.vector[position], wanted.vector[position]!)) {
          throw new VectorPublishError('vector_publish_verification_failed', '远端集合向量内容与发布身份不一致。');
        }
      }
    }
  }
  const digest = storageDigestOf(actualSorted);
  if (digest !== expected.storageDigest) {
    throw new VectorPublishError('vector_publish_verification_failed', '远端集合存储摘要与发布身份不一致。');
  }
  return actualSorted;
}

async function trialSearch(
  reader: PublishClient,
  target: MilvusVectorTarget,
  collectionName: string,
  index: MilvusIndexConfig,
  queryVector: readonly number[],
  knownIds: ReadonlySet<string>,
  limit: number
): Promise<void> {
  let response: unknown;
  try {
    response = await reader.invoke('search', {
      collection_name: collectionName,
      db_name: target.database,
      anns_field: 'vector',
      data: [...queryVector],
      limit,
      metric_type: index.metricType,
      params: index.type === 'HNSW' && index.ef !== undefined ? { ef: index.ef } : {},
      output_fields: ['clause_id']
    });
  } catch {
    throw new VectorPublishError('vector_publish_trial_failed', '只读身份试搜失败。');
  }
  if (!milvusStatusOk(response)) {
    throw new VectorPublishError('vector_publish_trial_failed', '只读身份试搜失败。');
  }
  const results = (response as { results?: unknown }).results;
  if (!Array.isArray(results)) {
    throw new VectorPublishError('vector_publish_trial_failed', '试搜返回结构不合法。');
  }
  if (results.length === 0 || results.length > limit) {
    throw new VectorPublishError('vector_publish_trial_failed', '试搜未返回预期候选。');
  }
  const seen = new Set<string>();
  for (const item of results) {
    if (!item || typeof item !== 'object') {
      throw new VectorPublishError('vector_publish_trial_failed', '试搜结果项不合法。');
    }
    const hit = item as { id?: unknown; clause_id?: unknown; score?: unknown };
    const hitId = typeof hit.id === 'string' ? hit.id : hit.clause_id;
    if (typeof hitId !== 'string' || !knownIds.has(hitId) || seen.has(hitId)) {
      throw new VectorPublishError('vector_publish_trial_failed', '试搜返回未知或重复条款。');
    }
    if (typeof hit.score !== 'number' || !Number.isFinite(hit.score)) {
      throw new VectorPublishError('vector_publish_trial_failed', '试搜返回非有限分数。');
    }
    seen.add(hitId);
  }
}

async function verifyRemoteCollection(
  manager: PublishClient,
  reader: PublishClient,
  target: MilvusVectorTarget,
  collectionName: string,
  index: MilvusIndexConfig,
  expected: {
    publishId: string;
    fingerprint: string;
    dimensions: number;
    storageDigest: string;
    rows?: readonly StorageRow[];
  }
): Promise<StorageRow[]> {
  const described = await describeCollectionIfExists(manager, collectionName);
  if (!described) {
    throw new VectorPublishError('vector_publish_verification_failed', '远端集合不存在。');
  }
  verifySchema(described, expected.dimensions);
  await verifyIndex(manager, collectionName, index);
  await loadCollection(manager, collectionName, target.timeoutMs);
  const rows = await verifyRemoteRows(manager, collectionName, expected);
  const queryVector = expected.rows?.[0]?.vector ?? rows[0]?.vector;
  if (!queryVector) {
    throw new VectorPublishError('vector_publish_verification_failed', '集合没有可用于试搜的向量。');
  }
  const knownIds = new Set(rows.map((row) => row.clauseId));
  await trialSearch(
    reader,
    target,
    collectionName,
    index,
    queryVector,
    knownIds,
    Math.min(3, rows.length)
  );
  return rows;
}

async function flushCollection(manager: PublishClient, collectionName: string): Promise<void> {
  let response: unknown;
  try {
    response = await manager.invoke('flushSync', { collection_names: [collectionName] });
  } catch {
    throw new VectorPublishError('vector_publish_remote_failed', '写入后同步刷新失败。');
  }
  if (!milvusStatusOk(response)) {
    throw new VectorPublishError('vector_publish_remote_failed', '写入后同步刷新失败。');
  }
}

async function createAndIndexCollection(
  manager: PublishClient,
  identity: PublishIdentity,
  dimensions: number,
  index: MilvusIndexConfig
): Promise<void> {
  let created: unknown;
  try {
    created = await manager.invoke('createCollection', {
      collection_name: identity.physicalName,
      fields: schemaFieldsOf(dimensions)
    });
  } catch {
    throw new VectorPublishError('vector_publish_remote_failed', '创建物理集合失败。');
  }
  ensureResponse(created, 'vector_publish_remote_failed', '创建物理集合被拒绝。');
  const batchSize = 200;
  for (let offset = 0; offset < identity.rows.length; offset += batchSize) {
    const batch = identity.rows.slice(offset, offset + batchSize).map((row) => ({
      clause_id: row.clauseId,
      publish_id: identity.fingerprint,
      vector: row.vector
    }));
    let inserted: unknown;
    try {
      inserted = await manager.invoke('insert', {
        collection_name: identity.physicalName,
        data: batch
      });
    } catch {
      throw new VectorPublishError('vector_publish_remote_failed', '写入公开政策向量失败。');
    }
    ensureResponse(inserted, 'vector_publish_remote_failed', '写入公开政策向量被拒绝。');
  }
  await flushCollection(manager, identity.physicalName);
  let indexed: unknown;
  try {
    indexed = await manager.invoke('createIndex', {
      collection_name: identity.physicalName,
      field_name: 'vector',
      index_name: 'vector_idx',
      index_type: index.type,
      metric_type: index.metricType,
      ...(index.type === 'HNSW'
        ? { params: { M: index.m, efConstruction: index.efConstruction } }
        : { params: {} })
    });
  } catch {
    throw new VectorPublishError('vector_publish_remote_failed', '创建向量索引失败。');
  }
  ensureResponse(indexed, 'vector_publish_remote_failed', '创建向量索引被拒绝。');
}

function ensureInitialized(state: PublishState): NonNullable<PublishState['credentials']> {
  if (!state.initialized || !state.credentials) {
    throw new VectorPublishError('vector_not_initialized', '向量栈尚未初始化，请先运行 vector init。');
  }
  return state.credentials;
}

function normalizeModel(runtime: VectorPublishRuntime, env: NodeJS.ProcessEnv): string {
  return runtime.embeddingModel ?? env.EMBEDDING_MODEL?.trim() ?? DEFAULT_EMBEDDING_MODEL;
}

function normalizeDimensions(runtime: VectorPublishRuntime): number {
  return runtime.embeddingDimensions ?? DEFAULT_EMBEDDING_DIMENSIONS;
}

function currentIndex(runtime: VectorPublishRuntime): PolicyIndex {
  if (runtime.index) return runtime.index;
  const local = join(runtime.projectRoot, 'content');
  if (existsSync(join(local, 'version.json'))) {
    return loadPolicyIndex(local);
  }
  const moduleRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
  return loadPolicyIndex(join(moduleRoot, 'content'));
}

function protectionWindowOf(runtime: VectorPublishRuntime, env: NodeJS.ProcessEnv): number {
  const validate = (value: number): number => {
    // 安全下限覆盖最大绑定寿命、最大在途检索期限与定时复核偏差，且不得被测试或环境下调。
    if (
      !Number.isSafeInteger(value) ||
      value < VECTOR_PROTECTION_WINDOW_MS ||
      value > 86_400_000
    ) {
      throw new VectorPublishError(
        'vector_publish_invalid_command',
        `保护窗口不得低于 ${VECTOR_PROTECTION_WINDOW_MS} 毫秒的安全下限，且不能超过 86400000 毫秒。`
      );
    }
    return value;
  };
  if (runtime.protectionWindowMs !== undefined) {
    return validate(runtime.protectionWindowMs);
  }
  const raw = env.VECTOR_PROTECTION_WINDOW_MS?.trim();
  if (!raw) return VECTOR_PROTECTION_WINDOW_MS;
  return validate(Number(raw));
}

function retentionCountOf(runtime: VectorPublishRuntime): number {
  const value = runtime.retentionCount ?? VECTOR_RETENTION_VERSIONS;
  if (!Number.isSafeInteger(value) || value < 1 || value > 64) {
    throw new VectorPublishError('vector_publish_invalid_command', '保留版本数不合法。');
  }
  return value;
}

function settlePreparedPending(record: PublishRecord, nowMs: number): boolean {
  if (!record.pending || record.pending.state !== 'prepared') return false;
  const pending = record.pending;
  // 持久意图停在 prepared 说明尚未切换为 issued，可证明尚未发出 Alias RPC。
  record.pending = null;
  record.audit.push({
    at: new Date(nowMs).toISOString(),
    action: 'pending_clear',
    result: 'cleared',
    operationId: pending.operationId,
    from: pending.from,
    to: pending.to
  });
  return true;
}

function assertNoIssuedPending(record: PublishRecord): void {
  if (record.pending && record.pending.state === 'issued') {
    const pending = record.pending;
    throw new VectorPublishError(
      'vector_publish_pending_unresolved',
      '存在终态未核实的 Alias 操作，已阻断后续切换、回滚与清理。',
      {
        operationId: pending.operationId,
        kind: pending.kind,
        from: pending.from,
        to: pending.to,
        issuedAt: pending.issuedAt
      }
    );
  }
}

function sameIndexConfig(left: MilvusIndexConfig, right: MilvusIndexConfig): boolean {
  if (left.type !== right.type || left.metricType !== right.metricType) {
    return false;
  }
  if (left.type === 'HNSW') {
    return (
      left.m === right.m &&
      left.efConstruction === right.efConstruction &&
      left.ef === right.ef
    );
  }
  return true;
}

function compatibleRelease(
  release: PublishRelease,
  index: PolicyIndex,
  model: string,
  dimensions: number,
  indexConfig: MilvusIndexConfig
): boolean {
  return (
    release.schemaVersion === VECTOR_PUBLISH_SCHEMA_VERSION &&
    release.formatVersion === POLICY_VECTOR_FORMAT_VERSION &&
    release.encodingVersion === POLICY_VECTOR_ENCODING_VERSION &&
    release.corpusVersion === index.version &&
    release.corpusFingerprint === index.fingerprint &&
    release.inputDigest === inputDigestOf(index) &&
    release.corpusSignature === corpusSignatureOf(index.entries) &&
    release.provider === POLICY_VECTOR_PROVIDER &&
    release.model === model &&
    release.dimensions === dimensions &&
    sameIndexConfig(release.index, indexConfig)
  );
}

async function aliasMutation(
  options: {
    manager: PublishClient;
    record: PublishRecord;
    projectRoot: string;
    target: MilvusVectorTarget;
    to: string;
    previous: string | null;
    nowMs: number;
    now: () => number;
  }
): Promise<void> {
  const { manager, record, projectRoot, target, to, previous, nowMs } = options;
  const actual = await readAlias(manager, target);
  if (record.current !== null) {
    if (actual.kind !== 'present' || actual.collection !== record.current) {
      throw new VectorPublishError('vector_state_inconsistent', '实际 Alias 与发布记录不一致，已停止写入。');
    }
  } else if (actual.kind === 'present') {
    throw new VectorPublishError('vector_state_inconsistent', '实际 Alias 已存在但发布记录为空，已停止写入。');
  }
  if (actual.kind === 'present' && actual.collection === to && record.current === to) {
    return;
  }
  const kind = actual.kind === 'present' ? 'alterAlias' : 'createAlias';
  if (!manager.supports(kind)) {
    throw new VectorPublishError('vector_publish_alias_failed', '当前客户端不支持 Alias 写入。');
  }
  const operationId = randomUUID();
  const pending: PendingAliasOperation = {
    operationId,
    kind,
    alias: target.alias,
    from: previous,
    to,
    issuedAt: new Date(nowMs).toISOString(),
    state: 'prepared',
    issuerPid: process.pid
  };
  record.pending = pending;
  writeRecord(projectRoot, record, nowMs);
  pending.state = 'issued';
  writeRecord(projectRoot, record, nowMs);
  let response: unknown;
  try {
    response = await manager.invoke(kind, { collection_name: to, alias: target.alias });
  } catch {
    throw new VectorPublishError(
      'vector_publish_alias_unresolved',
      'Alias 写入终态未知，已持久化待核实意图并阻断后续写操作。',
      { operationId, kind, from: previous, to }
    );
  }
  const status = milvusStatusOf(response);
  if (!status || !milvusStatusOk(response)) {
    if (status) {
      record.pending = null;
      record.audit.push({
        at: new Date(nowMs).toISOString(),
        action: 'alias_write',
        result: 'failed',
        operationId,
        from: previous,
        to
      });
      writeRecord(projectRoot, record, nowMs);
      throw new VectorPublishError('vector_publish_alias_failed', 'Alias 写入被拒绝，原 Alias 保持不变。', {
        operationId
      });
    }
    throw new VectorPublishError(
      'vector_publish_alias_unresolved',
      'Alias 写入响应无法判定，已持久化待核实意图并阻断后续写操作。',
      { operationId, kind, from: previous, to }
    );
  }
  const nowIso = new Date(options.now()).toISOString();
  record.pending = null;
  if (previous) {
    const previousRelease = record.releases.find((release) => release.physicalName === previous);
    if (previousRelease && previousRelease.status === 'published') {
      previousRelease.retiredAt = nowIso;
    }
  }
  const targetRelease = record.releases.find((release) => release.physicalName === to);
  if (targetRelease) {
    targetRelease.status = 'published';
    targetRelease.verifiedAt = targetRelease.verifiedAt ?? nowIso;
    targetRelease.activatedAt = nowIso;
    delete targetRelease.retiredAt;
    delete targetRelease.droppedAt;
  }
  record.current = to;
  record.audit.push({
    at: nowIso,
    action: 'alias_write',
    result: 'confirmed',
    operationId,
    from: previous,
    to
  });
  writeRecord(projectRoot, record, options.now());
}

export interface SyncPolicyVectorsOptions extends VectorPublishRuntime {
  artifactPath: string;
}

export async function syncPolicyVectors(
  options: SyncPolicyVectorsOptions
): Promise<Record<string, unknown>> {
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  const nowMs = now();
  const lock = acquireLock(options.projectRoot, nowMs);
  try {
    const state = readState(options.projectRoot);
    const credentials = ensureInitialized(state);
    const target = resolveTarget(env, state.target);
    const index = currentIndex(options);
    const model = normalizeModel(options, env);
    const dimensions = normalizeDimensions(options);
    const record =
      readRecord(options.projectRoot) ?? createEmptyRecord(target, nowMs);
    assertNamespace(record, target);
    if (settlePreparedPending(record, nowMs)) {
      writeRecord(options.projectRoot, record, nowMs);
    }
    assertNoIssuedPending(record);
    const artifactPath = resolve(process.cwd(), options.artifactPath);
    const verification = verifyPolicyVectorFile(artifactPath, index, {
      expected: { model, dimensions }
    });
    if (!verification.ok) {
      throw new VectorPublishError(
        'vector_publish_artifact_invalid',
        `制品校验失败（${verification.code}）。`
      );
    }
    if (verification.artifact.provider !== POLICY_VECTOR_PROVIDER) {
      throw new VectorPublishError('vector_publish_artifact_invalid', '制品供应商标识不合法。');
    }
    const identity = buildIdentity(verification.artifact, index, target);
    const loadSdk = options.loadSdk ?? loadMilvusSdk;
    let manager: PublishClient | undefined;
    let reader: PublishClient | undefined;
    try {
      manager = await openClient(loadSdk, {
        address: target.address,
        database: target.database,
        username: credentials.managerUsername,
        password: credentials.managerPassword,
        timeoutMs: target.timeoutMs
      });
      reader = await openClient(loadSdk, {
        address: target.address,
        database: target.database,
        username: credentials.readerUsername,
        password: credentials.readerPassword,
        timeoutMs: target.timeoutMs
      });
      const existingRelease = record.releases.find(
        (release) => release.physicalName === identity.physicalName
      );
      let reused = false;
      let release: PublishRelease | undefined = existingRelease;
      if (release && release.fingerprint !== identity.fingerprint) {
        throw new VectorPublishError('vector_publish_collection_conflict', '物理集合名称与发布身份冲突。');
      }
      if (release && (release.status === 'published' || release.status === 'verified')) {
        await verifyRemoteCollection(
          manager,
          reader,
          target,
          identity.physicalName,
          target.index,
          {
            publishId: identity.fingerprint,
            fingerprint: identity.fingerprint,
            dimensions: verification.artifact.dimensions,
            storageDigest: identity.storageDigest,
            rows: identity.rows
          }
        );
        reused = true;
        if (release.status === 'verified') {
          release.verifiedAt = release.verifiedAt ?? new Date(nowMs).toISOString();
          writeRecord(options.projectRoot, record, nowMs);
        }
      } else {
        if (release && release.status === 'staging') {
          // 从未激活的半成品只能丢弃重建，不能作为发布版本复用。
          const described = await describeCollectionIfExists(manager, identity.physicalName);
          if (described) {
            let dropped: unknown;
            try {
              dropped = await manager.invoke('dropCollection', {
                collection_name: identity.physicalName
              });
            } catch {
              throw new VectorPublishError('vector_publish_collection_conflict', '无法清理未完成半成品集合。');
            }
            ensureResponse(dropped, 'vector_publish_collection_conflict', '无法清理未完成半成品集合。');
          }
          record.releases = record.releases.filter(
            (item) => item.physicalName !== identity.physicalName
          );
          release = undefined;
        } else if (release && release.status === 'removed') {
          record.releases = record.releases.filter(
            (item) => item.physicalName !== identity.physicalName
          );
          release = undefined;
        }
        const described = await describeCollectionIfExists(manager, identity.physicalName);
        if (described) {
          throw new VectorPublishError(
            'vector_publish_collection_conflict',
            '目标物理集合已存在且无已核验发布记录，拒绝覆盖。'
          );
        }
        const staging: PublishRelease = {
          physicalName: identity.physicalName,
          publishId: identity.publishId,
          fingerprint: identity.fingerprint,
          schemaVersion: VECTOR_PUBLISH_SCHEMA_VERSION,
          formatVersion: verification.artifact.formatVersion,
          encodingVersion: verification.artifact.encodingVersion,
          corpusVersion: verification.artifact.corpusVersion,
          corpusFingerprint: verification.artifact.corpusFingerprint,
          inputDigest: verification.artifact.inputDigest,
          corpusSignature: corpusSignatureOf(index.entries),
          provider: verification.artifact.provider,
          model: verification.artifact.model,
          dimensions: verification.artifact.dimensions,
          index: normalizedIndex(target.index),
          rowCount: identity.rows.length,
          storageDigest: identity.storageDigest,
          status: 'staging',
          createdAt: new Date(nowMs).toISOString()
        };
        record.releases.push(staging);
        writeRecord(options.projectRoot, record, nowMs);
        release = staging;
        await createAndIndexCollection(manager, identity, verification.artifact.dimensions, target.index);
        await verifyRemoteCollection(
          manager,
          reader,
          target,
          identity.physicalName,
          target.index,
          {
            publishId: identity.fingerprint,
            fingerprint: identity.fingerprint,
            dimensions: verification.artifact.dimensions,
            storageDigest: identity.storageDigest,
            rows: identity.rows
          }
        );
        release.status = 'verified';
        release.verifiedAt = new Date(nowMs).toISOString();
        writeRecord(options.projectRoot, record, nowMs);
      }
      const actual = await readAlias(manager, target);
      if (record.current === identity.physicalName && actual.kind === 'present' && actual.collection === identity.physicalName) {
        if (release) {
          release.status = 'published';
          release.verifiedAt = release.verifiedAt ?? new Date(nowMs).toISOString();
          release.activatedAt = release.activatedAt ?? new Date(nowMs).toISOString();
        }
        record.current = identity.physicalName;
        writeRecord(options.projectRoot, record, nowMs);
        return {
          ok: true,
          command: 'sync',
          published: false,
          reused: true,
          publishId: identity.publishId,
          physicalName: identity.physicalName,
          current: identity.physicalName,
          previous: identity.physicalName,
          indexType: target.index.type,
          count: identity.rows.length,
          storageDigest: identity.storageDigest,
          embeddingCalls: 0
        };
      }
      const previous = record.current;
      await aliasMutation({
        manager,
        record,
        projectRoot: options.projectRoot,
        target,
        to: identity.physicalName,
        previous,
        nowMs,
        now
      });
      return {
        ok: true,
        command: 'sync',
        published: true,
        reused,
        publishId: identity.publishId,
        physicalName: identity.physicalName,
        current: identity.physicalName,
        previous,
        indexType: target.index.type,
        count: identity.rows.length,
        storageDigest: identity.storageDigest,
        embeddingCalls: 0
      };
    } catch (error) {
      if (error instanceof VectorPublishError) throw error;
      throw new VectorPublishError('vector_publish_remote_failed', '向量发布失败，原 Alias 保持不变。');
    } finally {
      await reader?.close();
      await manager?.close();
    }
  } finally {
    lock.release();
  }
}

export interface RollbackPolicyVectorsOptions extends VectorPublishRuntime {
  targetName: string;
}

export async function rollbackPolicyVector(
  options: RollbackPolicyVectorsOptions
): Promise<Record<string, unknown>> {
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  const nowMs = now();
  const lock = acquireLock(options.projectRoot, nowMs);
  try {
    const state = readState(options.projectRoot);
    const credentials = ensureInitialized(state);
    const target = resolveTarget(env, state.target);
    const index = currentIndex(options);
    const model = normalizeModel(options, env);
    const dimensions = normalizeDimensions(options);
    const record = readRecord(options.projectRoot);
    if (!record) {
      throw new VectorPublishError('vector_rollback_target_missing', '没有可回滚的已发布版本。');
    }
    assertNamespace(record, target);
    if (settlePreparedPending(record, nowMs)) {
      writeRecord(options.projectRoot, record, nowMs);
    }
    assertNoIssuedPending(record);
    const release = record.releases.find(
      (item) =>
        item.physicalName === options.targetName ||
        item.publishId === options.targetName ||
        item.fingerprint === options.targetName
    );
    if (!release) {
      throw new VectorPublishError('vector_rollback_target_missing', '回滚目标不在当前发布记录中。');
    }
    if (release.status !== 'published' || !release.verifiedAt) {
      throw new VectorPublishError('vector_rollback_target_unverified', '回滚目标尚未完成发布校验。');
    }
    if (!compatibleRelease(release, index, model, dimensions, target.index)) {
      throw new VectorPublishError('vector_rollback_incompatible', '回滚目标与当前语料或编码契约不兼容。');
    }
    const loadSdk = options.loadSdk ?? loadMilvusSdk;
    let manager: PublishClient | undefined;
    let reader: PublishClient | undefined;
    try {
      manager = await openClient(loadSdk, {
        address: target.address,
        database: target.database,
        username: credentials.managerUsername,
        password: credentials.managerPassword,
        timeoutMs: target.timeoutMs
      });
      reader = await openClient(loadSdk, {
        address: target.address,
        database: target.database,
        username: credentials.readerUsername,
        password: credentials.readerPassword,
        timeoutMs: target.timeoutMs
      });
      const actual = await readAlias(manager, target);
      if (record.current !== null) {
        if (actual.kind !== 'present' || actual.collection !== record.current) {
          throw new VectorPublishError('vector_state_inconsistent', '实际 Alias 与发布记录不一致，已停止回滚。');
        }
      } else if (actual.kind === 'present') {
        throw new VectorPublishError('vector_state_inconsistent', '实际 Alias 已存在但发布记录为空，已停止回滚。');
      }
      if (record.current === release.physicalName) {
        return {
          ok: true,
          command: 'rollback',
          alreadyCurrent: true,
          target: release.physicalName,
          publishId: release.publishId,
          current: release.physicalName,
          previous: release.physicalName,
          embeddingCalls: 0
        };
      }
      if (!manager.supports('alterAlias')) {
        throw new VectorPublishError('vector_rollback_incompatible', '当前管理客户端不支持 Alias 回滚。');
      }
      await verifyRemoteCollection(
        manager,
        reader,
        target,
        release.physicalName,
        release.index,
        {
          publishId: release.fingerprint,
          fingerprint: release.fingerprint,
          dimensions: release.dimensions,
          storageDigest: release.storageDigest
        }
      );
      const previous = record.current;
      await aliasMutation({
        manager,
        record,
        projectRoot: options.projectRoot,
        target,
        to: release.physicalName,
        previous,
        nowMs,
        now
      });
      return {
        ok: true,
        command: 'rollback',
        alreadyCurrent: false,
        target: release.physicalName,
        publishId: release.publishId,
        current: release.physicalName,
        previous,
        embeddingCalls: 0
      };
    } catch (error) {
      if (error instanceof VectorPublishError) throw error;
      throw new VectorPublishError('vector_publish_remote_failed', '回滚失败，原 Alias 保持不变。');
    } finally {
      await reader?.close();
      await manager?.close();
    }
  } finally {
    lock.release();
  }
}

async function showCollections(manager: PublishClient): Promise<string[]> {
  let response: unknown;
  try {
    response = await manager.invoke('showCollections');
  } catch {
    throw new VectorPublishError('vector_prune_remote_unverified', '无法读取远端集合列表。');
  }
  if (!milvusStatusOk(response)) {
    throw new VectorPublishError('vector_prune_remote_unverified', '无法读取远端集合列表。');
  }
  const record = response as { collection_names?: unknown; data?: unknown; results?: unknown };
  const raw = record.collection_names ?? record.data ?? record.results;
  if (!Array.isArray(raw)) {
    throw new VectorPublishError('vector_prune_remote_unverified', '远端集合列表结构不合法。');
  }
  return raw.filter((name): name is string => typeof name === 'string');
}

interface PrunePlan {
  candidates: string[];
  protected: Array<{ physicalName: string; reason: string }>;
  unmanaged: string[];
  missing: string[];
}

function buildPrunePlan(
  record: PublishRecord,
  target: MilvusVectorTarget,
  index: PolicyIndex,
  model: string,
  dimensions: number,
  indexConfig: MilvusIndexConfig,
  remoteCollections: ReadonlySet<string>,
  nowMs: number,
  protectionWindowMs: number,
  retentionCount: number
): PrunePlan {
  const kept = new Map<string, string>();
  const recordedNames = new Set(record.releases.map((release) => release.physicalName));
  const unmanaged = [...remoteCollections]
    .filter((name) => name.startsWith(target.collectionPrefix) && !recordedNames.has(name))
    .sort();
  const missing: string[] = [];
  const compatible = record.releases
    .filter(
      (release) =>
        release.status === 'published' &&
        compatibleRelease(release, index, model, dimensions, indexConfig)
    )
    .sort((left, right) => {
      const leftTime = Date.parse(left.activatedAt ?? left.verifiedAt ?? left.createdAt);
      const rightTime = Date.parse(right.activatedAt ?? right.verifiedAt ?? right.createdAt);
      return rightTime - leftTime;
    });
  const retained = new Set(compatible.slice(0, retentionCount).map((release) => release.physicalName));
  if (record.current && !recordedNames.has(record.current)) {
    throw new VectorPublishError('vector_state_inconsistent', '当前发布版本不在本地发布记录中。');
  }
  const candidates: string[] = [];
  for (const release of record.releases) {
    const name = release.physicalName;
    if (release.status === 'removed') {
      kept.set(name, 'removed');
      continue;
    }
    if (!name.startsWith(target.collectionPrefix)) {
      kept.set(name, 'namespace_mismatch');
      continue;
    }
    if (record.current === name) {
      kept.set(name, 'current_alias');
      continue;
    }
    if (release.status !== 'published') {
      kept.set(name, release.status === 'staging' ? 'staging_unverified' : 'unverified');
      continue;
    }
    if (retained.has(name)) {
      kept.set(name, 'retention_recent');
      continue;
    }
    if (!release.retiredAt) {
      kept.set(name, 'never_retired');
      continue;
    }
    const retiredMs = Date.parse(release.retiredAt);
    if (!Number.isFinite(retiredMs)) {
      kept.set(name, 'retire_time_invalid');
      continue;
    }
    if (retiredMs + protectionWindowMs > nowMs) {
      kept.set(name, 'protection_window');
      continue;
    }
    if (!remoteCollections.has(name)) {
      missing.push(name);
      kept.set(name, 'collection_missing');
      continue;
    }
    candidates.push(name);
  }
  candidates.sort();
  return {
    candidates,
    protected: [...kept.entries()].map(([physicalName, reason]) => ({ physicalName, reason })),
    unmanaged,
    missing
  };
}

export interface PrunePolicyVectorsOptions extends VectorPublishRuntime {
  approved?: readonly string[] | null;
}

export async function prunePolicyVectors(
  options: PrunePolicyVectorsOptions
): Promise<Record<string, unknown>> {
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  const nowMs = now();
  const lock = acquireLock(options.projectRoot, nowMs);
  try {
    const state = readState(options.projectRoot);
    const credentials = ensureInitialized(state);
    const target = resolveTarget(env, state.target);
    const index = currentIndex(options);
    const model = normalizeModel(options, env);
    const dimensions = normalizeDimensions(options);
    const protectionWindowMs = protectionWindowOf(options, env);
    const retentionCount = retentionCountOf(options);
    const record = readRecord(options.projectRoot);
    if (!record) {
      if (options.approved === undefined || options.approved === null) {
        return {
          ok: true,
          command: 'prune',
          applied: false,
          remoteVerified: false,
          current: null,
          candidates: [],
          protected: [],
          unmanaged: [],
          missing: []
        };
      }
      throw new VectorPublishError('vector_state_inconsistent', '缺少发布记录，拒绝清理。');
    }
    assertNamespace(record, target);
    if (settlePreparedPending(record, nowMs)) {
      writeRecord(options.projectRoot, record, nowMs);
    }
    assertNoIssuedPending(record);
    const loadSdk = options.loadSdk ?? loadMilvusSdk;
    let manager: PublishClient | undefined;
    try {
      manager = await openClient(loadSdk, {
        address: target.address,
        database: target.database,
        username: credentials.managerUsername,
        password: credentials.managerPassword,
        timeoutMs: target.timeoutMs
      });
      const actual = await readAlias(manager, target);
      const actualName = actual.kind === 'present' ? actual.collection : null;
      if (record.current !== actualName) {
        throw new VectorPublishError(
          'vector_prune_remote_unverified',
          '实际 Alias 与发布记录不一致，拒绝清理。'
        );
      }
      const collectionsList = await showCollections(manager);
      const collections = new Set(collectionsList);
      const plan = buildPrunePlan(
        record,
        target,
        index,
        model,
        dimensions,
        target.index,
        collections,
        nowMs,
        protectionWindowMs,
        retentionCount
      );
      if (options.approved === undefined || options.approved === null) {
        return {
          ok: true,
          command: 'prune',
          applied: false,
          remoteVerified: true,
          current: record.current,
          candidates: plan.candidates,
          protected: plan.protected,
          unmanaged: plan.unmanaged,
          missing: plan.missing
        };
      }
      const approved = [...options.approved];
      if (approved.length !== new Set(approved).size) {
        throw new VectorPublishError('vector_prune_list_stale', '批准清单包含重复集合。');
      }
      for (const name of approved) {
        if (!name.startsWith(target.collectionPrefix)) {
          throw new VectorPublishError('vector_prune_scope_denied', '批准清单包含非本命名空间集合。');
        }
        if (!record.releases.some((release) => release.physicalName === name)) {
          throw new VectorPublishError('vector_prune_list_stale', '批准清单包含未登记集合。');
        }
      }
      const expected = [...plan.candidates].sort();
      const provided = [...approved].sort();
      if (
        expected.length !== provided.length ||
        expected.some((name, position) => name !== provided[position])
      ) {
        throw new VectorPublishError(
          'vector_prune_list_stale',
          '批准清单与当前可清理集合不一致，请重新预览。'
        );
      }
      const dropped: string[] = [];
      for (const name of plan.candidates) {
        const freshNow = now();
        const release = record.releases.find((item) => item.physicalName === name);
        if (!release || !release.retiredAt) {
          throw new VectorPublishError('vector_prune_list_stale', '清理条件已变化，请重新预览。');
        }
        const retiredMs = Date.parse(release.retiredAt);
        if (!Number.isFinite(retiredMs) || retiredMs + protectionWindowMs > freshNow) {
          throw new VectorPublishError('vector_prune_list_stale', '集合仍处于保护窗口，请重新预览。');
        }
        const freshAlias = await readAlias(manager, target);
        const freshAliasName = freshAlias.kind === 'present' ? freshAlias.collection : null;
        if (freshAliasName !== record.current) {
          throw new VectorPublishError('vector_prune_remote_unverified', '清理前 Alias 发生变化，已停止删除。');
        }
        let response: unknown;
        try {
          response = await manager.invoke('dropCollection', { collection_name: name });
        } catch {
          throw new VectorPublishError('vector_prune_failed', '删除旧集合失败。');
        }
        ensureResponse(response, 'vector_prune_failed', '删除旧集合被拒绝。');
        release.status = 'removed';
        release.droppedAt = new Date(freshNow).toISOString();
        record.audit.push({
          at: new Date(freshNow).toISOString(),
          action: 'prune',
          result: 'confirmed',
          to: name
        });
        writeRecord(options.projectRoot, record, freshNow);
        dropped.push(name);
      }
      const finalActual = await readAlias(manager, target);
      const finalAliasName = finalActual.kind === 'present' ? finalActual.collection : null;
      if (finalAliasName !== record.current) {
        throw new VectorPublishError('vector_prune_remote_unverified', '清理后 Alias 状态异常。');
      }
      const remaining = (await showCollections(manager)).filter((name) => name.startsWith(target.collectionPrefix));
      return {
        ok: true,
        command: 'prune',
        applied: true,
        remoteVerified: true,
        current: record.current,
        dropped,
        protected: plan.protected,
        remaining: remaining.sort(),
        embeddingCalls: 0
      };
    } catch (error) {
      if (error instanceof VectorPublishError) throw error;
      throw new VectorPublishError('vector_prune_failed', '清理失败。');
    } finally {
      await manager?.close();
    }
  } finally {
    lock.release();
  }
}

export interface PublishAuditSummary {
  valid: boolean;
  current: string | null;
  pending: {
    operationId: string;
    kind: 'createAlias' | 'alterAlias';
    from: string | null;
    to: string;
    state: 'prepared' | 'issued';
    issuedAt: string;
  } | null;
}

/** 只读读取本地发布记录摘要；结构损坏时返回无效标记，不泄漏记录原文。 */
export function publishAuditSummary(projectRoot: string): PublishAuditSummary {
  try {
    const record = readRecord(projectRoot);
    return {
      valid: true,
      current: record?.current ?? null,
      pending: record?.pending
        ? {
            operationId: record.pending.operationId,
            kind: record.pending.kind,
            from: record.pending.from,
            to: record.pending.to,
            state: record.pending.state,
            issuedAt: record.pending.issuedAt
          }
        : null
    };
  } catch {
    return { valid: false, current: null, pending: null };
  }
}

export interface PublishStatusOptions extends VectorPublishRuntime {}

function publicRelease(release: PublishRelease): Record<string, unknown> {
  return {
    physicalName: release.physicalName,
    publishId: release.publishId,
    fingerprint: release.fingerprint,
    status: release.status,
    corpusVersion: release.corpusVersion,
    model: release.model,
    dimensions: release.dimensions,
    indexType: release.index.type,
    rowCount: release.rowCount,
    storageDigest: release.storageDigest,
    createdAt: release.createdAt,
    ...(release.verifiedAt ? { verifiedAt: release.verifiedAt } : {}),
    ...(release.activatedAt ? { activatedAt: release.activatedAt } : {}),
    ...(release.retiredAt ? { retiredAt: release.retiredAt } : {}),
    ...(release.droppedAt ? { droppedAt: release.droppedAt } : {})
  };
}

export async function policyVectorPublishStatus(
  options: PublishStatusOptions
): Promise<Record<string, unknown>> {
  const env = options.env ?? process.env;
  const stateFilePresent = existsSync(stateFile(options.projectRoot));
  if (!stateFilePresent) {
    const record = readRecord(options.projectRoot);
    return {
      ok: true,
      command: 'status',
      initialized: false,
      current: record?.current ?? null,
      actualAlias: null,
      remoteOk: false,
      pending: record?.pending ?? null,
      pendingUnresolved: record?.pending?.state === 'issued',
      releases: record?.releases.map(publicRelease) ?? []
    };
  }
  const state = readState(options.projectRoot);
  const target = resolveTarget(env, state.target);
  const record = readRecord(options.projectRoot);
  const base = {
    ok: true,
    command: 'status',
    initialized: state.initialized,
    database: target.database,
    alias: target.alias,
    locked: existsSync(lockDir(options.projectRoot)),
    current: record?.current ?? null,
    pending: record?.pending
      ? {
          operationId: record.pending.operationId,
          kind: record.pending.kind,
          from: record.pending.from,
          to: record.pending.to,
          issuedAt: record.pending.issuedAt,
          state: record.pending.state
        }
      : null,
    pendingUnresolved: record?.pending?.state === 'issued',
    releases: record?.releases.map(publicRelease) ?? []
  };
  if (!state.initialized || !state.credentials) {
    return { ...base, actualAlias: null, remoteOk: false };
  }
  const loadSdk = options.loadSdk ?? loadMilvusSdk;
  let reader: PublishClient | undefined;
  try {
    reader = await openClient(loadSdk, {
      address: target.address,
      database: target.database,
      username: state.credentials.readerUsername,
      password: state.credentials.readerPassword,
      timeoutMs: target.timeoutMs
    });
    const actual = await readAlias(reader, target);
    return {
      ...base,
      actualAlias: actual.kind === 'present' ? actual.collection : null,
      remoteOk: true
    };
  } catch (error) {
    const code = error instanceof VectorPublishError ? error.code : 'vector_publish_remote_failed';
    return { ...base, actualAlias: null, remoteOk: false, remoteError: code };
  } finally {
    await reader?.close();
  }
}

export interface RecoverPolicyVectorAliasOptions extends VectorPublishRuntime {
  operationId: string;
  /** 人工确认已停止全部管理入口、旧进程退出并完成停写核实。 */
  confirmStopWrite: boolean;
}

export async function recoverPolicyVectorAlias(
  options: RecoverPolicyVectorAliasOptions
): Promise<Record<string, unknown>> {
  if (!options.confirmStopWrite) {
    throw new VectorPublishError('vector_recover_denied', '解除未决保护需要显式确认已停止管理写入。');
  }
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  const nowMs = now();
  const lock = acquireLock(options.projectRoot, nowMs);
  try {
    const state = readState(options.projectRoot);
    const credentials = ensureInitialized(state);
    const target = resolveTarget(env, state.target);
    const record = readRecord(options.projectRoot);
    if (!record || !record.pending) {
      throw new VectorPublishError('vector_recover_denied', '当前没有待核实的 Alias 操作。');
    }
    assertNamespace(record, target);
    const pending = record.pending;
    if (pending.operationId !== options.operationId) {
      throw new VectorPublishError('vector_recover_denied', '操作标识与待核实意图不一致。');
    }
    const issuerPid = pending.issuerPid;
    if (
      typeof issuerPid !== 'number' ||
      !Number.isSafeInteger(issuerPid) ||
      issuerPid <= 0 ||
      issuerPid === process.pid ||
      processAlive(issuerPid)
    ) {
      throw new VectorPublishError(
        'vector_recover_denied',
        '无法证明原 Alias 执行进程已退出，保留未决保护。'
      );
    }
    const index = currentIndex(options);
    const model = normalizeModel(options, env);
    const dimensions = normalizeDimensions(options);
    const targetRelease = record.releases.find(
      (release) => release.physicalName === pending.to
    );
    if (
      !targetRelease ||
      !targetRelease.verifiedAt ||
      (targetRelease.status !== 'verified' && targetRelease.status !== 'published')
    ) {
      throw new VectorPublishError(
        'vector_recover_denied',
        '目标版本未完成已验证发布，保留未决保护。'
      );
    }
    if (!compatibleRelease(targetRelease, index, model, dimensions, target.index)) {
      throw new VectorPublishError(
        'vector_recover_denied',
        '目标版本与当前语料或编码契约不兼容，保留未决保护。'
      );
    }
    const loadSdk = options.loadSdk ?? loadMilvusSdk;
    let manager: PublishClient | undefined;
    let reader: PublishClient | undefined;
    try {
      manager = await openClient(loadSdk, {
        address: target.address,
        database: target.database,
        username: credentials.managerUsername,
        password: credentials.managerPassword,
        timeoutMs: target.timeoutMs
      });
      reader = await openClient(loadSdk, {
        address: target.address,
        database: target.database,
        username: credentials.readerUsername,
        password: credentials.readerPassword,
        timeoutMs: target.timeoutMs
      });
      const actual = await readAlias(manager, target);
      const actualName = actual.kind === 'present' ? actual.collection : null;
      const matchesTarget = actualName === pending.to;
      const matchesOriginal = actualName === pending.from;
      if (!matchesTarget && !matchesOriginal) {
        throw new VectorPublishError(
          'vector_recover_mismatch',
          '实际 Alias 既不指向原版本也不指向目标版本，保持未决保护。'
        );
      }
      if (record.current !== pending.from && record.current !== pending.to) {
        throw new VectorPublishError(
          'vector_recover_mismatch',
          '发布记录当前版与未决意图不一致，保持未决保护。'
        );
      }
      if (matchesOriginal && record.current !== pending.from) {
        throw new VectorPublishError(
          'vector_recover_mismatch',
          '实际 Alias 与发布记录当前版不一致，保持未决保护。'
        );
      }
      // 无论最终保留原版还是确认目标版，都必须回读并加载已验兼容的目标物理集合。
      await verifyRemoteCollection(
        manager,
        reader,
        target,
        targetRelease.physicalName,
        target.index,
        {
          publishId: targetRelease.fingerprint,
          fingerprint: targetRelease.fingerprint,
          dimensions: targetRelease.dimensions,
          storageDigest: targetRelease.storageDigest
        }
      );
      const nowIso = new Date(now()).toISOString();
      if (matchesTarget) {
        if (pending.from) {
          const previous = record.releases.find((release) => release.physicalName === pending.from);
          if (previous && previous.status === 'published') {
            previous.retiredAt = nowIso;
          }
        }
        targetRelease.status = 'published';
        targetRelease.verifiedAt = targetRelease.verifiedAt ?? nowIso;
        targetRelease.activatedAt = nowIso;
        delete targetRelease.retiredAt;
        delete targetRelease.droppedAt;
        record.current = pending.to;
      } else {
        record.current = pending.from;
      }
      record.pending = null;
      record.audit.push({
        at: nowIso,
        action: 'recover',
        result: 'recovered',
        operationId: pending.operationId,
        from: pending.from,
        to: pending.to
      });
      writeRecord(options.projectRoot, record, now());
      return {
        ok: true,
        command: 'recover',
        operationId: pending.operationId,
        current: record.current,
        actualAlias: actualName,
        pending: null,
        targetVerified: true,
        embeddingCalls: 0
      };
    } catch (error) {
      if (error instanceof VectorPublishError) throw error;
      throw new VectorPublishError('vector_publish_remote_failed', '恢复核验失败，保持未决保护。');
    } finally {
      await reader?.close();
      await manager?.close();
    }
  } finally {
    lock.release();
  }
}
