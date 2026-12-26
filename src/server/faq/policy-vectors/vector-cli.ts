import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { parseMilvusVectorTarget, type MilvusVectorTarget } from '../../config.js';
import {
  loadMilvusSdk,
  milvusStatusOf,
  milvusStatusOk,
  type MilvusSdkLike
} from './milvus-store.js';
import type { PolicyIndex } from '../corpus/build.js';
import {
  policyVectorPublishStatus,
  prunePolicyVectors,
  publishAuditSummary,
  recoverPolicyVectorAlias,
  rollbackPolicyVector,
  syncPolicyVectors,
  VectorPublishError
} from './publish.js';

/** 离线命令的稳定错误码；不携带地址、凭证或 SDK 原始异常。 */
export type VectorCliErrorCode =
  | 'vector_cli_invalid_command'
  | 'vector_cli_loopback_only'
  | 'vector_state_missing'
  | 'vector_state_invalid'
  | 'vector_stack_unavailable'
  | 'vector_stack_failed'
  | 'vector_init_failed'
  | 'vector_init_credentials_conflict'
  | 'vector_reader_privilege_too_broad'
  | 'vector_doctor_failed'
  | 'vector_not_initialized';

export class VectorCliError extends Error {
  constructor(
    readonly code: VectorCliErrorCode,
    message: string
  ) {
    super(message);
    this.name = 'VectorCliError';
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

const stateSchema = z.object({
  version: z.literal(1),
  project: z.literal('shopcare-vector'),
  target: targetSchema,
  stack: z.object({
    minioAccessKey: z.string().min(3),
    minioSecretKey: z.string().min(8)
  }),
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
});

export type VectorCliState = z.infer<typeof stateSchema>;

const READER_USERNAME = 'shopcare_vector_reader';
const MANAGER_USERNAME = 'shopcare_vector_manager';
const READER_ROLE = 'shopcare_vector_reader_role';
const MANAGER_ROLE = 'shopcare_vector_manager_role';

const READER_PRIVILEGES = [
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
] as const;

const MANAGER_PRIVILEGES = [
  ...READER_PRIVILEGES,
  'CreateCollection',
  'DropCollection',
  'RenameCollection',
  'CreateIndex',
  'DropIndex',
  'Load',
  'Release',
  'Insert',
  'Upsert',
  'Delete',
  'Flush',
  'Compaction',
  'CreateAlias',
  'DropAlias',
  'ListAliases',
  'CreatePartition',
  'DropPartition'
] as const;

function stateDir(projectRoot: string): string {
  return join(projectRoot, '.shopcare', 'vector');
}

function stateFile(projectRoot: string): string {
  return join(stateDir(projectRoot), 'state.json');
}

function readState(projectRoot: string): VectorCliState | undefined {
  const file = stateFile(projectRoot);
  if (!existsSync(file)) {
    return undefined;
  }
  try {
    const parsed = stateSchema.safeParse(JSON.parse(readFileSync(file, 'utf8')));
    if (!parsed.success) {
      throw new VectorCliError('vector_state_invalid', '本地向量管理状态无效，请核对隔离状态目录。');
    }
    return parsed.data;
  } catch (error) {
    if (error instanceof VectorCliError) throw error;
    throw new VectorCliError('vector_state_invalid', '本地向量管理状态无法读取，请核对隔离状态目录。');
  }
}

function writeState(projectRoot: string, state: VectorCliState): void {
  const dir = stateDir(projectRoot);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = stateFile(projectRoot);
  const temp = `${file}.tmp`;
  writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  renameSync(temp, file);
  try {
    chmodSync(file, 0o600);
  } catch {
    // Windows 等平台不强制 POSIX 权限位。
  }
}

function randomSecret(): string {
  return randomBytes(24).toString('base64url');
}

function randomAccessKey(): string {
  return `scv${randomBytes(8).toString('hex')}`;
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
    throw new VectorCliError('vector_cli_loopback_only', '离线向量命令只管理本机回环隔离实例。');
  }
  return target;
}

type AdminInvoker = (method: string, data?: Record<string, unknown>) => Promise<unknown>;

interface AdminClient {
  invoke: AdminInvoker;
  close: () => Promise<void>;
}

interface AdminClientOptions {
  address: string;
  database: string;
  username: string;
  password: string;
  timeoutMs: number;
}

type SdkLoader = () => Promise<MilvusSdkLike>;

async function openAdminClient(
  options: AdminClientOptions,
  loadSdk: SdkLoader
): Promise<AdminClient> {
  const sdk = await loadSdk();
  const raw = new sdk.MilvusClient({
    address: options.address,
    username: options.username,
    password: options.password,
    database: options.database,
    timeout: options.timeoutMs,
    ssl: options.address.startsWith('https://'),
    logLevel: 'silent'
  });
  const record = raw as unknown as Record<string, unknown>;
  return {
    invoke: async (method, data = {}) => {
      const fn = record[method];
      if (typeof fn !== 'function') {
        throw new VectorCliError('vector_stack_failed', '当前 SDK 缺少所需接口。');
      }
      const call = Promise.resolve(
        (fn as (input: Record<string, unknown>) => Promise<unknown>).call(raw, data)
      );
      let timer: NodeJS.Timeout | undefined;
      const deadline = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new VectorCliError('vector_stack_unavailable', '向量库操作超时。'));
        }, options.timeoutMs + 500);
      });
      try {
        return await Promise.race([call, deadline]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    },
    close: async () => {
      try {
        await raw.closeConnection();
      } catch {
        // 关闭失败不改变命令结果。
      }
    }
  };
}

function responseReason(response: unknown): string {
  return milvusStatusOf(response)?.reason ?? '';
}

function isExistingResponse(response: unknown): boolean {
  if (milvusStatusOk(response)) return true;
  const reason = `${responseReason(response)} ${
    response && typeof response === 'object' && 'reason' in response
      ? String((response as { reason?: unknown }).reason ?? '')
      : ''
  }`.toLowerCase();
  return reason.includes('exist') || reason.includes('already') || reason.includes('duplicate');
}

function ensureResponse(response: unknown, message: string): void {
  if (!milvusStatusOk(response)) {
    throw new VectorCliError('vector_init_failed', message);
  }
}

function ensureResponseOrExisting(response: unknown, message: string): void {
  if (!milvusStatusOk(response) && !isExistingResponse(response)) {
    throw new VectorCliError('vector_init_failed', message);
  }
}

function extractList(response: unknown, key: string): string[] {
  if (!response || typeof response !== 'object') return [];
  const record = response as Record<string, unknown>;
  const value = record[key];
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function extractRoleNames(response: unknown): string[] {
  if (!response || typeof response !== 'object') return [];
  const results = (response as Record<string, unknown>).results;
  if (!Array.isArray(results)) return [];
  const names: string[] = [];
  for (const item of results) {
    if (item && typeof item === 'object') {
      const role = (item as Record<string, unknown>).role;
      if (role && typeof role === 'object') {
        const name = (role as Record<string, unknown>).name;
        if (typeof name === 'string') names.push(name);
      }
    }
  }
  return names;
}

function schemaForTestCollection(dimensions = 4) {
  return [
    {
      name: 'clause_id',
      description: '公开条款 ID',
      data_type: 'VarChar',
      is_primary_key: true,
      type_params: { max_length: '128' }
    },
    {
      name: 'vector',
      description: '固定查询向量',
      data_type: 'FloatVector',
      type_params: { dim: String(dimensions) }
    }
  ];
}

function buildDeniedCollectionName(target: MilvusVectorTarget): string {
  const suffix = randomBytes(4).toString('hex');
  return `${target.collectionPrefix}denied_${suffix}`;
}

async function assertWriteDenied(
  reader: AdminClient,
  target: MilvusVectorTarget,
  cleanup?: AdminClient
): Promise<void> {
  const deniedName = buildDeniedCollectionName(target);
  let created = false;
  try {
    const response = await reader.invoke('createCollection', {
      collection_name: deniedName,
      fields: schemaForTestCollection(4),
      db_name: target.database
    });
    created = milvusStatusOk(response);
  } catch {
    created = false;
  }
  if (created) {
    if (cleanup) {
      try {
        await cleanup.invoke('dropCollection', {
          collection_name: deniedName,
          db_name: target.database
        });
      } catch {
        // 清理失败仍以拒绝检查失败为准。
      }
    }
    throw new VectorCliError(
      'vector_reader_privilege_too_broad',
      '只读身份被允许创建集合，已停止初始化并保留原状态。'
    );
  }
}

async function composeAction(
  projectRoot: string,
  env: NodeJS.ProcessEnv,
  args: readonly string[],
  timeoutMs: number
): Promise<void> {
  const composeFile = join(projectRoot, 'compose.vector.yaml');
  const command = process.platform === 'win32' ? 'docker.exe' : 'docker';
  await new Promise<void>((resolvePromise, rejectPromise) => {
    const child = spawn(
      command,
      ['compose', '-f', composeFile, '-p', 'shopcare-vector', ...args],
      { cwd: projectRoot, env, stdio: ['ignore', 'ignore', 'ignore'] }
    );
    let settled = false;
    const finish = (error?: VectorCliError) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) rejectPromise(error);
      else resolvePromise();
    };
    const timer = setTimeout(() => {
      child.kill();
      finish(new VectorCliError('vector_stack_failed', 'Docker Compose 命令超时。'));
    }, timeoutMs);
    child.once('error', () => {
      finish(new VectorCliError('vector_stack_failed', '无法启动 Docker Compose 命令。'));
    });
    child.once('close', (code) => {
      if (code === 0) finish();
      else finish(new VectorCliError('vector_stack_failed', 'Docker Compose 命令未成功完成。'));
    });
  });
}

function composeEnvironment(
  env: NodeJS.ProcessEnv,
  target: MilvusVectorTarget,
  stack: VectorCliState['stack']
): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (/^(MILVUS_|MINIO_|POLICY_VECTOR_|SHOPCARE_VECTOR_)/i.test(key)) continue;
    result[key] = value;
  }
  const port = new URL(target.address).port || (target.address.startsWith('https://') ? '443' : '80');
  result.MILVUS_MINIO_ACCESS_KEY = stack.minioAccessKey;
  result.MILVUS_MINIO_SECRET_KEY = stack.minioSecretKey;
  result.MILVUS_PORT = port;
  if (env.MILVUS_ATTU_PORT?.trim() && /^\d+$/.test(env.MILVUS_ATTU_PORT.trim())) {
    result.MILVUS_ATTU_PORT = env.MILVUS_ATTU_PORT.trim();
  }
  return result;
}

async function probeRoot(
  target: MilvusVectorTarget,
  password: string,
  loadSdk: SdkLoader,
  database = 'default'
): Promise<{ ok: boolean; version?: string }> {
  let client: AdminClient | undefined;
  try {
    client = await openAdminClient({
      address: target.address,
      database,
      username: 'root',
      password,
      timeoutMs: Math.min(target.timeoutMs, 2000)
    }, loadSdk);
    const health = await client.invoke('checkHealth');
    if (!milvusStatusOk(health)) return { ok: false };
    const versionResponse = await client.invoke('getVersion');
    if (
      versionResponse &&
      typeof versionResponse === 'object' &&
      typeof (versionResponse as { version?: unknown }).version === 'string'
    ) {
      const version = (versionResponse as { version: string }).version;
      if (/^[A-Za-z0-9._+-]{1,64}$/.test(version)) {
        return { ok: true, version };
      }
    }
    return { ok: true };
  } catch {
    return { ok: false };
  } finally {
    await client?.close();
  }
}

async function waitForMilvus(
  target: MilvusVectorTarget,
  bootstrapPassword: string,
  timeoutMs: number,
  loadSdk: SdkLoader
): Promise<{ ok: boolean; version?: string }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await probeRoot(target, bootstrapPassword, loadSdk);
    if (result.ok) return result;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 1000));
  }
  return { ok: false };
}

async function upCommand(
  env: NodeJS.ProcessEnv,
  projectRoot: string,
  attu: boolean,
  loadSdk: SdkLoader
): Promise<Record<string, unknown>> {
  const existing = readState(projectRoot);
  const target = resolveTarget(env, existing?.target);
  const state: VectorCliState =
    existing ?? {
      version: 1,
      project: 'shopcare-vector',
      target,
      stack: { minioAccessKey: randomAccessKey(), minioSecretKey: randomSecret() },
      initialized: false
    };
  const next: VectorCliState = { ...state, target };
  writeState(projectRoot, next);
  await composeAction(
    projectRoot,
    composeEnvironment(env, target, next.stack),
    [...(attu ? ['--profile', 'attu'] : []), 'up', '-d'],
    600_000
  );
  const bootstrapPassword = next.credentials?.rootPassword ?? env.MILVUS_BOOTSTRAP_PASSWORD?.trim() ?? 'Milvus';
  const startTimeout = Number(env.MILVUS_START_TIMEOUT_MS?.trim() || '180000');
  const ready = await waitForMilvus(
    target,
    bootstrapPassword,
    Number.isSafeInteger(startTimeout) && startTimeout > 0 ? Math.min(startTimeout, 600_000) : 180_000,
    loadSdk
  );
  if (!ready.ok) {
    throw new VectorCliError('vector_stack_unavailable', '隔离向量栈尚未就绪，请检查 Docker 状态。');
  }
  return {
    ok: true,
    command: 'up',
    ready: true,
    isolated: true,
    attu,
    ...(ready.version ? { version: ready.version } : {})
  };
}

async function downCommand(env: NodeJS.ProcessEnv, projectRoot: string): Promise<Record<string, unknown>> {
  const existing = readState(projectRoot);
  const target = existing?.target ?? resolveTarget(env, undefined);
  const stack = existing?.stack ?? {
    minioAccessKey: randomAccessKey(),
    minioSecretKey: randomSecret()
  };
  await composeAction(
    projectRoot,
    composeEnvironment(env, target, stack),
    ['--profile', 'attu', 'down'],
    300_000
  );
  return { ok: true, command: 'down', dataPreserved: true, isolated: true };
}

async function initCommand(
  env: NodeJS.ProcessEnv,
  projectRoot: string,
  loadSdk: SdkLoader
): Promise<Record<string, unknown>> {
  const state = readState(projectRoot);
  if (!state) {
    throw new VectorCliError('vector_state_missing', '请先运行 vector up 初始化隔离栈状态。');
  }
  const target = resolveTarget(env, state.target);
  if (state.initialized && state.credentials) {
    // 已初始化时只验证只读身份可用，不重复写入用户、角色或口令。
    const reader = await openAdminClient({
      address: target.address,
      database: target.database,
      username: state.credentials.readerUsername,
      password: state.credentials.readerPassword,
      timeoutMs: target.timeoutMs
    }, loadSdk).catch(() => undefined);
    if (!reader) {
      throw new VectorCliError('vector_init_credentials_conflict', '本地保存的只读凭证无法连接，请核对隔离状态。');
    }
    try {
      const health = await reader.invoke('checkHealth');
      if (!milvusStatusOk(health)) {
        throw new VectorCliError('vector_init_credentials_conflict', '本地保存的只读凭证无法连接，请核对隔离状态。');
      }
    } finally {
      await reader.close();
    }
    return {
      ok: true,
      command: 'init',
      initialized: true,
      alreadyInitialized: true,
      defaultCredentialsCleared: true
    };
  }

  const bootstrap = state.credentials?.rootPassword ?? env.MILVUS_BOOTSTRAP_PASSWORD?.trim() ?? 'Milvus';
  const credentials: NonNullable<VectorCliState['credentials']> = state.credentials ?? {
    rootUsername: 'root',
    rootPassword: bootstrap,
    readerUsername: READER_USERNAME,
    readerPassword: randomSecret(),
    managerUsername: MANAGER_USERNAME,
    managerPassword: randomSecret()
  };
  // 先生成并保存应用身份口令，后续步骤失败重试时可沿用同一组凭证。
  writeState(projectRoot, { ...state, target, credentials });

  let root: AdminClient | undefined;
  let rootDb: AdminClient | undefined;
  let reader: AdminClient | undefined;
  try {
    root = await openAdminClient({
      address: target.address,
      database: 'default',
      username: 'root',
      password: credentials.rootPassword,
      timeoutMs: target.timeoutMs
    }, loadSdk);
    try {
      const health = await root.invoke('checkHealth');
      if (!milvusStatusOk(health)) {
        throw new VectorCliError('vector_stack_unavailable', '向量栈未就绪，无法初始化。');
      }
    } catch (error) {
      if (error instanceof VectorCliError) throw error;
      throw new VectorCliError('vector_stack_unavailable', '向量栈未就绪，无法初始化。');
    }
    const databases = await root.invoke('listDatabases');
    if (!milvusStatusOk(databases)) {
      throw new VectorCliError('vector_init_failed', '读取数据库列表失败。');
    }
    if (!extractList(databases, 'db_names').includes(target.database)) {
      ensureResponseOrExisting(
        await root.invoke('createDatabase', { db_name: target.database }),
        '创建隔离数据库失败。'
      );
    }

    rootDb = await openAdminClient({
      address: target.address,
      database: target.database,
      username: 'root',
      password: credentials.rootPassword,
      timeoutMs: target.timeoutMs
    }, loadSdk);

    const rolesResponse = await rootDb.invoke('listRoles', { includeUserInfo: false });
    const roleNames = new Set(extractRoleNames(rolesResponse));
    for (const roleName of [READER_ROLE, MANAGER_ROLE]) {
      if (!roleNames.has(roleName)) {
        ensureResponseOrExisting(
          await rootDb.invoke('createRole', { roleName }),
          '创建最小权限角色失败。'
        );
      }
    }

    const usersResponse = await rootDb.invoke('listUsers');
    const userNames = new Set(extractList(usersResponse, 'usernames'));
    const users = [
      { username: credentials.readerUsername, password: credentials.readerPassword, roleName: READER_ROLE },
      { username: credentials.managerUsername, password: credentials.managerPassword, roleName: MANAGER_ROLE }
    ];
    for (const user of users) {
      if (!userNames.has(user.username)) {
        ensureResponseOrExisting(
          await rootDb.invoke('createUser', { username: user.username, password: user.password }),
          '创建应用用户失败。'
        );
      }
      const existingRole = await rootDb.invoke('describeUser', { username: user.username, includeRoleInfo: true });
      if (!milvusStatusOk(existingRole)) {
        throw new VectorCliError('vector_init_credentials_conflict', '核对应用用户状态失败。');
      }
      ensureResponseOrExisting(
        await rootDb.invoke('addUserToRole', { username: user.username, roleName: user.roleName }),
        '绑定应用用户角色失败。'
      );
    }

    for (const privilege of READER_PRIVILEGES) {
      ensureResponseOrExisting(
        await rootDb.invoke('grantPrivilegeV2', {
          role: READER_ROLE,
          privilege,
          db_name: target.database,
          collection_name: '*'
        }),
        '授予只读权限失败。'
      );
    }
    for (const privilege of MANAGER_PRIVILEGES) {
      ensureResponseOrExisting(
        await rootDb.invoke('grantPrivilegeV2', {
          role: MANAGER_ROLE,
          privilege,
          db_name: target.database,
          collection_name: '*'
        }),
        '授予管理权限失败。'
      );
    }

    // 用新创建的身份实际连接并核对只读权限，再轮换 root 默认口令。
    const readerCheck = await openAdminClient({
      address: target.address,
      database: target.database,
      username: credentials.readerUsername,
      password: credentials.readerPassword,
      timeoutMs: target.timeoutMs
    }, loadSdk).catch(() => undefined);
    if (!readerCheck) {
      throw new VectorCliError('vector_init_credentials_conflict', '只读身份无法连接。');
    }
    reader = readerCheck;
    const readerHealth = await reader.invoke('checkHealth');
    if (!milvusStatusOk(readerHealth)) {
      throw new VectorCliError('vector_init_failed', '只读身份健康检查失败。');
    }
    const readCollections = await reader.invoke('showCollections', { db_name: target.database });
    if (!milvusStatusOk(readCollections)) {
      throw new VectorCliError('vector_init_failed', '只读身份无法读取集合列表。');
    }
    await assertWriteDenied(reader, target, rootDb);

    await reader.close();
    reader = undefined;

    if (
      credentials.rootPassword === bootstrap &&
      (bootstrap === 'Milvus' || env.MILVUS_BOOTSTRAP_PASSWORD?.trim())
    ) {
      const rotated = randomSecret();
      const rotatedState: VectorCliState = {
        ...state,
        target,
        initialized: false,
        credentials: { ...credentials, rootPassword: rotated }
      };
      writeState(projectRoot, rotatedState);
      try {
        ensureResponse(
          await rootDb.invoke('updateUser', {
            username: 'root',
            oldPassword: credentials.rootPassword,
            newPassword: rotated
          }),
          '清除默认管理口令失败。'
        );
      } catch (error) {
        // 轮换失败时恢复可用的引导口令，避免本地状态与实际身份不一致。
        writeState(projectRoot, { ...state, target, initialized: false, credentials });
        throw error;
      }
      credentials.rootPassword = rotated;
    }

    const finalState: VectorCliState = {
      ...state,
      target,
      initialized: true,
      credentials
    };
    writeState(projectRoot, finalState);
    return {
      ok: true,
      command: 'init',
      initialized: true,
      alreadyInitialized: false,
      defaultCredentialsCleared: credentials.rootPassword !== bootstrap,
      readerRoleVerified: true,
      database: target.database,
      alias: target.alias
    };
  } catch (error) {
    if (error instanceof VectorCliError) throw error;
    throw new VectorCliError('vector_init_failed', '向量库初始化失败，请核对隔离状态与权限。');
  } finally {
    await reader?.close();
    await rootDb?.close();
    await root?.close();
  }
}

async function doctorCommand(
  env: NodeJS.ProcessEnv,
  projectRoot: string,
  loadSdk: SdkLoader
): Promise<Record<string, unknown>> {
  const state = readState(projectRoot);
  if (!state || !state.initialized || !state.credentials) {
    const bootstrap =
      state?.credentials?.rootPassword ?? env.MILVUS_BOOTSTRAP_PASSWORD?.trim() ?? 'Milvus';
    const target = state?.target ?? resolveTarget(env, undefined);
    const health = await probeRoot(target, bootstrap, loadSdk);
    if (!health.ok) {
      throw new VectorCliError('vector_stack_unavailable', '隔离向量栈不可达或不健康。');
    }
    throw new VectorCliError('vector_not_initialized', '向量栈已就绪但尚未初始化。');
  }
  const target = resolveTarget(env, state.target);
  const credentials = state.credentials;
  let reader: AdminClient | undefined;
  let rootDb: AdminClient | undefined;
  try {
    reader = await openAdminClient({
      address: target.address,
      database: target.database,
      username: credentials.readerUsername,
      password: credentials.readerPassword,
      timeoutMs: target.timeoutMs
    }, loadSdk);
    const health = await reader.invoke('checkHealth');
    if (!milvusStatusOk(health)) {
      throw new VectorCliError('vector_doctor_failed', '向量栈健康检查失败。');
    }
    const collections = await reader.invoke('showCollections', { db_name: target.database });
    if (!milvusStatusOk(collections)) {
      throw new VectorCliError('vector_doctor_failed', '只读身份无法读取集合列表。');
    }
    rootDb = await openAdminClient({
      address: target.address,
      database: target.database,
      username: 'root',
      password: credentials.rootPassword,
      timeoutMs: target.timeoutMs
    }, loadSdk);
    await assertWriteDenied(reader, target, rootDb);

    let aliasPresent = false;
    let aliasCollection: string | null = null;
    try {
      const aliasResponse = await reader.invoke('describeAlias', {
        collection_name: target.alias,
        alias: target.alias,
        db_name: target.database
      });
      if (milvusStatusOk(aliasResponse)) {
        const collection = (aliasResponse as { collection?: unknown } | undefined)?.collection;
        aliasPresent = typeof collection === 'string' && collection.length > 0;
        aliasCollection = aliasPresent ? (collection as string) : null;
      } else {
        const reason = responseReason(aliasResponse).toLowerCase();
        const missing =
          reason.includes('not found') || reason.includes('not exist') || reason.includes('does not exist');
        if (!missing) {
          throw new VectorCliError('vector_doctor_failed', '核对 Alias 状态失败。');
        }
      }
    } catch (error) {
      if (error instanceof VectorCliError) throw error;
      const message = error instanceof Error ? error.message.toLowerCase() : '';
      const missing = message.includes('not found') || message.includes('not exist') || message.includes('does not exist');
      if (!missing) {
        throw new VectorCliError('vector_doctor_failed', '核对 Alias 状态失败。');
      }
    }

    const audit = publishAuditSummary(projectRoot);
    return {
      ok: true,
      command: 'doctor',
      ready: true,
      initialized: true,
      readable: true,
      writeDenied: true,
      aliasPresent,
      aliasCollection,
      indexType: target.index.type,
      database: target.database,
      alias: target.alias,
      publishStateValid: audit.valid,
      publishCurrent: audit.current,
      pending: audit.pending
    };
  } catch (error) {
    if (error instanceof VectorCliError) throw error;
    throw new VectorCliError('vector_doctor_failed', '向量栈诊断失败，请核对隔离状态与权限。');
  } finally {
    await rootDb?.close();
    await reader?.close();
  }
}

export interface VectorCliRuntime {
  env?: NodeJS.ProcessEnv;
  projectRoot: string;
  /** 受控离线烟测可注入替身；生产默认动态导入官方 SDK。 */
  loadSdk?: () => Promise<MilvusSdkLike>;
  /** 离线发布测试可注入当前语料索引、时钟与保护参数。 */
  index?: PolicyIndex;
  now?: () => number;
  protectionWindowMs?: number;
  retentionCount?: number;
  embeddingModel?: string;
  embeddingDimensions?: number;
}

function parseArtifactPath(rest: readonly string[]): string {
  if (rest.length === 1 && !rest[0]!.startsWith('--')) {
    return rest[0]!;
  }
  if (rest.length === 2 && (rest[0] === '--artifact' || rest[0] === '--file')) {
    return rest[1]!;
  }
  if (rest.length === 1 && (rest[0]!.startsWith('--artifact=') || rest[0]!.startsWith('--file='))) {
    const value = rest[0]!.slice(rest[0]!.indexOf('=') + 1);
    if (value) return value;
  }
  throw new VectorCliError(
    'vector_cli_invalid_command',
    '用法：vector sync <artifact.json> | rollback <physicalName|publishId> | status | prune [--apply <清单>] | recover --operation=<id> --confirm-stop-write'
  );
}

function parsePruneApproval(rest: readonly string[]): readonly string[] | undefined {
  if (rest.length === 0) return undefined;
  let raw: string[] = [];
  if (rest[0] === '--apply' || rest[0] === '--confirm') {
    raw = rest.slice(1);
  } else if (
    rest.length === 1 &&
    (rest[0]!.startsWith('--apply=') || rest[0]!.startsWith('--confirm='))
  ) {
    raw = [rest[0]!.slice(rest[0]!.indexOf('=') + 1)];
  } else {
    throw new VectorCliError(
      'vector_cli_invalid_command',
      '清理默认只预览；显式应用需 --apply <精确集合清单>。'
    );
  }
  const names = raw
    .flatMap((item) => item.split(','))
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  if (names.length === 0) {
    throw new VectorCliError('vector_cli_invalid_command', '清理批准清单不能为空。');
  }
  return names;
}

function parseRecoverArgs(rest: readonly string[]): { operationId: string; confirmStopWrite: boolean } {
  let operationId = '';
  let confirmStopWrite = false;
  for (let position = 0; position < rest.length; position += 1) {
    const item = rest[position]!;
    if (item === '--confirm-stop-write') {
      confirmStopWrite = true;
    } else if (item === '--operation' && rest[position + 1]) {
      operationId = rest[position + 1]!;
      position += 1;
    } else if (item.startsWith('--operation=')) {
      operationId = item.slice('--operation='.length);
    } else {
      throw new VectorCliError(
        'vector_cli_invalid_command',
        '用法：vector recover --operation=<id> --confirm-stop-write'
      );
    }
  }
  if (!operationId) {
    throw new VectorCliError('vector_cli_invalid_command', '恢复命令需要 --operation=<id>。');
  }
  return { operationId, confirmStopWrite };
}

/**
 * 执行离线向量维护命令并输出脱敏 JSON。
 *
 * `up`/`down` 只管理独立 Compose 项目与本地状态；`init` 创建只读/管理身份并清除默认 root 口令；
 * `doctor` 只读核对真实可达、权限与 Alias 状态；`sync`/`rollback`/`prune`/`status`/`recover`
 * 执行受保护的发布、回滚、清理与未决恢复。所有输出不含地址、凭证、向量或 SDK 原始异常。
 */
export async function runVectorCli(
  argv: readonly string[],
  runtime: VectorCliRuntime
): Promise<void> {
  const [command, ...rest] = argv;
  const env = runtime.env ?? process.env;
  const loadSdk = runtime.loadSdk ?? loadMilvusSdk;
  const publishRuntime = {
    env,
    projectRoot: runtime.projectRoot,
    loadSdk,
    ...(runtime.index ? { index: runtime.index } : {}),
    ...(runtime.now ? { now: runtime.now } : {}),
    ...(runtime.protectionWindowMs !== undefined
      ? { protectionWindowMs: runtime.protectionWindowMs }
      : {}),
    ...(runtime.retentionCount !== undefined ? { retentionCount: runtime.retentionCount } : {}),
    ...(runtime.embeddingModel ? { embeddingModel: runtime.embeddingModel } : {}),
    ...(runtime.embeddingDimensions !== undefined
      ? { embeddingDimensions: runtime.embeddingDimensions }
      : {})
  };
  try {
    let result: Record<string, unknown>;
    const upWithAttu =
      rest.length === 1 && (rest[0] === '--profile=attu' || rest[0] === '--attu');
    if (command === 'up' && (rest.length === 0 || upWithAttu)) {
      result = await upCommand(env, runtime.projectRoot, upWithAttu, loadSdk);
    } else if (command === 'attu' && rest.length === 0) {
      result = await upCommand(env, runtime.projectRoot, true, loadSdk);
    } else if (command === 'init' && rest.length === 0) {
      result = await initCommand(env, runtime.projectRoot, loadSdk);
    } else if (command === 'doctor' && rest.length === 0) {
      result = await doctorCommand(env, runtime.projectRoot, loadSdk);
    } else if (command === 'down' && rest.length === 0) {
      result = await downCommand(env, runtime.projectRoot);
    } else if (command === 'sync') {
      result = await syncPolicyVectors({
        ...publishRuntime,
        artifactPath: parseArtifactPath(rest)
      });
    } else if (command === 'status' && rest.length === 0) {
      result = await policyVectorPublishStatus(publishRuntime);
    } else if (command === 'rollback') {
      if (rest.length !== 1 || rest[0]!.startsWith('--')) {
        throw new VectorCliError('vector_cli_invalid_command', '用法：vector rollback <physicalName|publishId>');
      }
      result = await rollbackPolicyVector({ ...publishRuntime, targetName: rest[0]! });
    } else if (command === 'prune') {
      const approved = parsePruneApproval(rest);
      result = await prunePolicyVectors({
        ...publishRuntime,
        ...(approved !== undefined ? { approved } : {})
      });
    } else if (command === 'recover') {
      const parsed = parseRecoverArgs(rest);
      result = await recoverPolicyVectorAlias({
        ...publishRuntime,
        operationId: parsed.operationId,
        confirmStopWrite: parsed.confirmStopWrite
      });
    } else {
      throw new VectorCliError(
        'vector_cli_invalid_command',
        '用法：vector up [--profile=attu|--attu] | attu | init | doctor | down | sync | status | rollback | prune | recover'
      );
    }
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) {
    const known = error instanceof VectorCliError || error instanceof VectorPublishError;
    const code = known ? error.code : 'vector_cli_failed';
    const message =
      error instanceof VectorCliError || error instanceof VectorPublishError
        ? error.message
        : '向量命令执行失败。';
    const details =
      error instanceof VectorPublishError && error.details ? { details: error.details } : {};
    process.stderr.write(
      `${JSON.stringify({ ok: false, command: command ?? null, code, message, ...details })}\n`
    );
    process.exitCode = 1;
  }
}
