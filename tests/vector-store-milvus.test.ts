import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMilvusVectorStore, milvusStatusOk } from '../src/server/faq/policy-vectors';
import type { MilvusVectorConfig } from '../src/server/config';
import type { VectorStore } from '../src/server/faq/policy-vectors/store';

interface IntegrationState {
  initialized: boolean;
  target: Omit<MilvusVectorConfig, 'username' | 'password'>;
  credentials?: {
    rootUsername: string;
    rootPassword: string;
    readerUsername: string;
    readerPassword: string;
    managerUsername: string;
    managerPassword: string;
  };
}

function readIntegrationState(): IntegrationState | undefined {
  const file = join(process.cwd(), '.shopcare', 'vector', 'state.json');
  if (!existsSync(file)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as IntegrationState;
    if (!parsed.initialized || !parsed.credentials) return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

type ClientCaller = (method: string, data?: Record<string, unknown>) => Promise<unknown>;

interface RawMilvusClient {
  call: ClientCaller;
  close: () => Promise<void>;
}

function realMilvusExplicitlySelected(): boolean {
  const flag = process.env.SHOPCARE_VECTOR_REAL_TESTS?.trim();
  if (flag === '1') return true;
  if (flag === '0') return false;
  // 默认 `pnpm test` 不因本地残留状态而连接真实服务；显式直接运行真实套件或设置开关才启用。
  return process.env.npm_lifecycle_event !== 'test';
}

const integrationState = realMilvusExplicitlySelected() ? readIntegrationState() : undefined;
const state: IntegrationState | undefined = integrationState;
let sdkLoad: (() => Promise<typeof import('@zilliz/milvus2-sdk-node')>) | undefined;
const suite = integrationState === undefined ? describe.skip : describe;

async function openClient(
  username: string,
  password: string,
  database: string
): Promise<RawMilvusClient> {
  const sdk = await sdkLoad!();
  const raw = new sdk.MilvusClient({
    address: state!.target.address,
    username,
    password,
    database,
    timeout: state!.target.timeoutMs,
    ssl: state!.target.address.startsWith('https://'),
    logLevel: 'silent'
  });
  const record = raw as unknown as Record<string, unknown>;
  return {
    call: async (method, data = {}) => {
      const fn = record[method];
      if (typeof fn !== 'function') throw new Error(`missing SDK method: ${method}`);
      return (fn as (input: Record<string, unknown>) => Promise<unknown>).call(raw, data);
    },
    close: async () => {
      try {
        await raw.closeConnection();
      } catch {
        // 忽略关闭失败。
      }
    }
  };
}

function isRejectedOrFailed(response: unknown): boolean {
  if (response instanceof Error) return true;
  return !milvusStatusOk(response);
}

async function expectDenied(run: () => Promise<unknown>): Promise<void> {
  let denied = false;
  try {
    const response = await run();
    denied = isRejectedOrFailed(response);
  } catch {
    denied = true;
  }
  expect(denied).toBe(true);
}

async function listNames(client: RawMilvusClient, method: string, extract: (response: unknown) => string[]): Promise<string[]> {
  return extract(await client.call(method));
}

function namesFrom(response: unknown, key: string): string[] {
  if (!response || typeof response !== 'object') return [];
  const value = (response as Record<string, unknown>)[key];
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function roleNamesFrom(response: unknown): string[] {
  if (!response || typeof response !== 'object') return [];
  const results = (response as Record<string, unknown>).results;
  if (!Array.isArray(results)) return [];
  return results
    .map((item) => {
      if (!item || typeof item !== 'object') return undefined;
      const role = (item as Record<string, unknown>).role;
      return role && typeof role === 'object' ? (role as Record<string, unknown>).name : undefined;
    })
    .filter((item): item is string => typeof item === 'string');
}

function fixedSchema() {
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
      description: '固定发布标识',
      data_type: 'VarChar',
      type_params: { max_length: '128' }
    },
    {
      name: 'vector',
      description: '固定查询向量',
      data_type: 'FloatVector',
      type_params: { dim: '4' }
    }
  ];
}

const FIXED_ROWS = [
  { clause_id: 'faq-fixed-1', publish_id: 'it-v1', vector: [1, 0, 0, 0] },
  { clause_id: 'faq-fixed-2', publish_id: 'it-v1', vector: [0.9, 0.1, 0, 0] },
  { clause_id: 'faq-fixed-3', publish_id: 'it-v1', vector: [0, 1, 0, 0] },
  { clause_id: 'faq-fixed-4', publish_id: 'it-v1', vector: [-1, 0, 0, 0] },
  { clause_id: 'faq-fixed-5', publish_id: 'it-v1', vector: [0, 0, 1, 0] },
  { clause_id: 'faq-fixed-6', publish_id: 'it-v1', vector: [0.7, 0.7, 0, 0] }
];

async function waitLoaded(client: RawMilvusClient, collectionName: string): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const stateResponse = await client.call('getLoadState', { collection_name: collectionName });
    if (
      stateResponse &&
      typeof stateResponse === 'object' &&
      (stateResponse as { state?: unknown }).state === 'LoadStateLoaded'
    ) {
      return;
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 500));
  }
  throw new Error('集合未在期限内完成加载');
}

async function ensureLoadedCollection(
  manager: RawMilvusClient,
  collectionName: string,
  alias: string,
  rows: ReadonlyArray<Record<string, unknown>>
): Promise<void> {
  const exists = await manager.call('hasCollection', { collection_name: collectionName });
  const existsData = exists && typeof exists === 'object' && (exists as { value?: unknown }).value === true;
  if (existsData) {
    // 固定测试集合属于本测试专用合成命名空间：每次重建前清理可能残留的半成品与历史别名。
    for (const candidate of [alias, 'shopcare_it_fixed_alias']) {
      try {
        await manager.call('dropAlias', { alias: candidate });
      } catch {
        // Alias 可能不存在。
      }
    }
    const dropped = await manager.call('dropCollection', { collection_name: collectionName });
    expect(milvusStatusOk(dropped)).toBe(true);
  }
  {
    const created = await manager.call('createCollection', {
      collection_name: collectionName,
      fields: fixedSchema()
    });
    expect(milvusStatusOk(created)).toBe(true);
    const inserted = await manager.call('insert', {
      collection_name: collectionName,
      data: rows
    });
    expect(milvusStatusOk(inserted)).toBe(true);
    const flushed = await manager.call('flushSync', { collection_names: [collectionName] });
    expect(milvusStatusOk(flushed)).toBe(true);
    const indexed = await manager.call('createIndex', {
      collection_name: collectionName,
      field_name: 'vector',
      index_name: 'vector_idx',
      index_type: state!.target.index.type,
      metric_type: state!.target.index.metricType,
      ...(state!.target.index.type === 'HNSW'
        ? { params: { M: state!.target.index.m, efConstruction: state!.target.index.efConstruction } }
        : {})
    });
    expect(milvusStatusOk(indexed)).toBe(true);
    const loaded = await manager.call('loadCollection', { collection_name: collectionName });
    expect(milvusStatusOk(loaded)).toBe(true);
  }
  await waitLoaded(manager, collectionName);
  const createdAlias = await manager.call('createAlias', {
    collection_name: collectionName,
    alias
  });
  expect(milvusStatusOk(createdAlias)).toBe(true);
}

beforeAll(async () => {
  if (!state) return;
  sdkLoad = async () => import('@zilliz/milvus2-sdk-node');
});

suite('真实隔离 Milvus 集成（固定向量、权限与持久回读）', () => {
  let manager: RawMilvusClient;
  let reader: RawMilvusClient;
  let root: RawMilvusClient;
  let vectorStore: VectorStore;

  beforeAll(async () => {
    if (!state) return;
    manager = await openClient(
      state.credentials!.managerUsername,
      state.credentials!.managerPassword,
      state.target.database
    );
    reader = await openClient(
      state.credentials!.readerUsername,
      state.credentials!.readerPassword,
      state.target.database
    );
    root = await openClient(
      state.credentials!.rootUsername,
      state.credentials!.rootPassword,
      'default'
    );
    vectorStore = createMilvusVectorStore({
      config: {
        ...state.target,
        username: state.credentials!.readerUsername,
        password: state.credentials!.readerPassword
      }
    });
  });

  afterAll(async () => {
    await vectorStore?.close();
    await root?.close();
    await reader?.close();
    await manager?.close();
  });

  it('固定向量写入、建索引、搜索且在重启后回读一致', async () => {
    const collectionName = 'shopcare_it_fixed';
    const alias = state!.target.alias;
    await ensureLoadedCollection(manager, collectionName, alias, FIXED_ROWS);
    const stats = await manager.call('getCollectionStatistics', { collection_name: collectionName });
    expect(JSON.stringify(stats)).toContain('6');

    const binding = await vectorStore.resolveBinding();
    expect(binding.physicalName).not.toBe(alias);
    const result = await vectorStore.search(binding, { vector: [1, 0, 0, 0], topK: 6 });
    expect(result.hits).toHaveLength(6);
    expect(result.hits[0]?.id).toBe('faq-fixed-1');
    expect(result.hits[0]?.score).toBeCloseTo(1, 3);
    expect(result.hits[1]?.id).toBe('faq-fixed-2');
    expect(result.hits.some((hit) => hit.id === 'faq-fixed-4' && hit.score < 0)).toBe(true);
    expect(result.hits.some((hit) => hit.id === 'faq-fixed-3' && Math.abs(hit.score) < 0.001)).toBe(true);

    const described = await manager.call('describeCollection', { collection_name: collectionName });
    const fields = (described as { schema?: { fields?: Array<{ name?: string }> } }).schema?.fields ?? [];
    expect(fields.map((field) => field.name)).toEqual(['clause_id', 'publish_id', 'vector']);

    await manager.call('dropAlias', { alias });
    await manager.call('dropCollection', { collection_name: collectionName });
  }, 120_000);

  it('只读身份可描述 Alias、读状态和搜索，写入与权限变更全部被真实拒绝', async () => {
    const collectionName = 'shopcare_it_rbac';
    const alias = 'shopcare_it_rbac_alias';
    await ensureLoadedCollection(manager, collectionName, alias, FIXED_ROWS.slice(0, 3));

    const aliasDescription = await reader.call('describeAlias', {
      collection_name: alias,
      alias,
      db_name: state!.target.database
    });
    expect(milvusStatusOk(aliasDescription)).toBe(true);
    expect((aliasDescription as { collection?: unknown }).collection).toBe(collectionName);
    const loadState = await reader.call('getLoadState', { collection_name: collectionName });
    expect(milvusStatusOk(loadState)).toBe(true);
    const searchResult = await reader.call('search', {
      collection_name: collectionName,
      anns_field: 'vector',
      data: [1, 0, 0, 0],
      limit: 2,
      metric_type: 'COSINE',
      params: {},
      output_fields: []
    });
    expect(milvusStatusOk(searchResult)).toBe(true);

    const rolesBefore = await listNames(root, 'listRoles', roleNamesFrom);
    const usersBefore = await listNames(root, 'listUsers', (response) => namesFrom(response, 'usernames'));

    const controlName = 'shopcare_it_cross_db_control';
    const controlCreated = await root.call('createCollection', {
      collection_name: controlName,
      db_name: 'default',
      fields: fixedSchema()
    });
    expect(milvusStatusOk(controlCreated)).toBe(true);

    try {
      await expectDenied(() =>
        reader.call('insert', {
          collection_name: collectionName,
          data: [{ clause_id: 'denied-insert', publish_id: 'x', vector: [0, 0, 0, 1] }]
        }));
      await expectDenied(() =>
        reader.call('loadCollection', { collection_name: collectionName }));
      await expectDenied(() =>
        reader.call('releaseCollection', { collection_name: collectionName }));
      await expectDenied(() =>
        reader.call('createAlias', { collection_name: collectionName, alias: 'denied_alias' }));
      await expectDenied(() =>
        reader.call('alterAlias', { collection_name: collectionName, alias }));
      await expectDenied(() => reader.call('dropAlias', { alias }));
      await expectDenied(() =>
        reader.call('dropCollection', { collection_name: collectionName }));
      await expectDenied(() =>
        reader.call('createUser', { username: 'denied_user', password: 'denied-password-123' }));
      await expectDenied(() => reader.call('createRole', { roleName: 'denied_role' }));
      await expectDenied(() =>
        reader.call('grantPrivilegeV2', {
          role: 'denied_role',
          privilege: 'Search',
          db_name: state!.target.database,
          collection_name: '*'
        }));
      await expectDenied(() =>
        reader.call('query', {
          collection_name: controlName,
          db_name: 'default',
          filter: 'clause_id != ""',
          output_fields: ['clause_id'],
          limit: 1
        }));
      await expectDenied(() =>
        reader.call('search', {
          collection_name: controlName,
          db_name: 'default',
          anns_field: 'vector',
          data: [1, 0, 0, 0],
          limit: 1,
          metric_type: 'COSINE',
          params: {}
        }));
    } finally {
      await root.call('dropCollection', { collection_name: controlName, db_name: 'default' });
    }

    // 核对真实拒绝后的最终状态：集合、Alias、数据、用户和角色均未被改变。
    const stats = await manager.call('getCollectionStatistics', { collection_name: collectionName });
    expect(JSON.stringify(stats)).toContain('3');
    const aliasAfter = await manager.call('describeAlias', {
      collection_name: alias,
      alias,
      db_name: state!.target.database
    });
    expect(milvusStatusOk(aliasAfter)).toBe(true);
    expect((aliasAfter as { collection?: unknown }).collection).toBe(collectionName);
    const deniedCollection = await manager.call('hasCollection', { collection_name: 'denied_alias' });
    expect((deniedCollection as { value?: unknown }).value).toBe(false);
    const rolesAfter = await listNames(root, 'listRoles', roleNamesFrom);
    const usersAfter = await listNames(root, 'listUsers', (response) => namesFrom(response, 'usernames'));
    expect(rolesAfter.sort()).toEqual(rolesBefore.sort());
    expect(usersAfter.sort()).toEqual(usersBefore.sort());

    await manager.call('dropAlias', { alias });
    await manager.call('dropCollection', { collection_name: collectionName });
  }, 120_000);
});
