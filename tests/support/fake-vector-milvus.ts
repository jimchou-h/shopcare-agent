import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MilvusClientLike, MilvusSdkLike } from '../../src/server/faq/policy-vectors/milvus-store';

export interface FakeCollection {
  fields: Array<Record<string, unknown>>;
  rows: Array<{ clause_id: string; publish_id: string; vector: number[] }>;
  index?: {
    field_name: string;
    index_name: string;
    index_type: string;
    metric_type: string;
    params: Record<string, unknown>;
  };
  loaded: boolean;
}

export interface FakeAliasCall {
  method: 'createAlias' | 'alterAlias';
  alias: string;
  collection_name: string;
  username: string;
}

type Hook = (data: Record<string, unknown>, context: { commit: () => void }) => unknown;

export interface FakeMilvusState {
  users: Map<string, string>;
  permissions: Map<string, Set<string> | '*'>;
  collections: Map<string, FakeCollection>;
  aliases: Map<string, string>;
  aliasCalls: FakeAliasCall[];
  dropCalls: string[];
  clientConfigs: Array<Record<string, unknown>>;
  hooks: Map<string, Hook[]>;
  failNext(method: string, hook: Hook): void;
}

const ok = { status: { error_code: 0, reason: '' } };
const denied = { status: { error_code: 65535, reason: 'permission denied' } };
const notFound = { status: { error_code: 100, reason: 'not found' } };

function str(data: Record<string, unknown> | undefined, key: string): string {
  const value = data?.[key];
  return typeof value === 'string' ? value : '';
}

function normalizeVector(vector: unknown): number[] | undefined {
  if (!Array.isArray(vector) || vector.length === 0) return undefined;
  const result: number[] = [];
  for (const value of vector) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
    result.push(Math.fround(value));
  }
  return result;
}

function cosine(left: readonly number[], right: readonly number[]): number {
  if (left.length !== right.length) return Number.NaN;
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (let index = 0; index < left.length; index += 1) {
    const l = left[index]!;
    const r = right[index]!;
    dot += l * r;
    leftNorm += l * l;
    rightNorm += r * r;
  }
  if (leftNorm === 0 || rightNorm === 0) return 0;
  return dot / (Math.sqrt(leftNorm) * Math.sqrt(rightNorm));
}

export function createFakeMilvus(): { sdk: MilvusSdkLike; state: FakeMilvusState } {
  const state: FakeMilvusState = {
    users: new Map(),
    permissions: new Map(),
    collections: new Map(),
    aliases: new Map(),
    aliasCalls: [],
    dropCalls: [],
    clientConfigs: [],
    hooks: new Map(),
    failNext(method, hook) {
      const list = state.hooks.get(method) ?? [];
      list.push(hook);
      state.hooks.set(method, list);
    }
  };
  const takeHook = (method: string): Hook | undefined => state.hooks.get(method)?.shift();

  class FakeClient implements MilvusClientLike {
    readonly username: string;
    readonly password: string;
    readonly database: string;
    readonly config: Record<string, unknown>;

    constructor(config: Record<string, unknown>) {
      this.config = { ...config };
      state.clientConfigs.push(this.config);
      this.username = str(config, 'username');
      this.password = str(config, 'password');
      this.database = str(config, 'database') || 'default';
    }

    private authenticated(): boolean {
      return state.users.get(this.username) === this.password;
    }

    private allowed(method: string): boolean {
      const permission = state.permissions.get(this.username);
      return permission === '*' || Boolean(permission?.has(method)) || Boolean(permission?.has('*'));
    }

    private guard(method: string): unknown | undefined {
      if (!this.authenticated()) {
        return { status: { error_code: 1800, reason: 'unauthenticated' } };
      }
      if (!this.allowed(method)) return denied;
      return undefined;
    }

    private async call(method: string, data: Record<string, unknown> = {}): Promise<unknown> {
      const blocked = this.guard(method);
      if (blocked) return blocked;
      const hook = takeHook(method);
      if (hook) {
        const result = await hook(data, { commit: () => undefined });
        if (result !== undefined) return result;
      }
      return this.handle(method, data);
    }

    private handle(method: string, data: Record<string, unknown>): unknown {
      if (method === 'describeCollection') {
        const name = str(data, 'collection_name');
        const collection = state.collections.get(name);
        if (!collection) return { status: { error_code: 100, reason: `collection ${name} not found` } };
        return {
          ...ok,
          collection_name: name,
          schema: { fields: collection.fields }
        };
      }
      if (method === 'createCollection') {
        const name = str(data, 'collection_name');
        if (state.collections.has(name)) {
          return { status: { error_code: 1, reason: 'collection already exists' } };
        }
        const fields = Array.isArray(data.fields)
          ? (data.fields as Array<Record<string, unknown>>).map((field) => ({ ...field }))
          : [];
        state.collections.set(name, { fields, rows: [], loaded: false });
        return ok;
      }
      if (method === 'insert') {
        const name = str(data, 'collection_name');
        const collection = state.collections.get(name);
        if (!collection) return notFound;
        const rows = Array.isArray(data.data) ? data.data : [];
        for (const item of rows) {
          if (!item || typeof item !== 'object') return { status: { error_code: 1, reason: 'invalid row' } };
          const row = item as Record<string, unknown>;
          const clauseId = row.clause_id;
          const publishId = row.publish_id;
          const vector = normalizeVector(row.vector);
          if (typeof clauseId !== 'string' || typeof publishId !== 'string' || !vector) {
            return { status: { error_code: 1, reason: 'invalid row' } };
          }
          collection.rows.push({ clause_id: clauseId, publish_id: publishId, vector });
        }
        return { ...ok, insert_cnt: String(rows.length) };
      }
      if (method === 'flushSync' || method === 'flush') {
        return ok;
      }
      if (method === 'createIndex') {
        const name = str(data, 'collection_name');
        const collection = state.collections.get(name);
        if (!collection) return notFound;
        collection.index = {
          field_name: str(data, 'field_name'),
          index_name: str(data, 'index_name'),
          index_type: str(data, 'index_type'),
          metric_type: str(data, 'metric_type'),
          params:
            data.params && typeof data.params === 'object'
              ? { ...(data.params as Record<string, unknown>) }
              : {}
        };
        return ok;
      }
      if (method === 'describeIndex') {
        const name = str(data, 'collection_name');
        const collection = state.collections.get(name);
        if (!collection) return notFound;
        if (!collection.index) return { status: { error_code: 100, reason: 'index not found' } };
        return { ...ok, indexes: [{ ...collection.index }] };
      }
      if (method === 'loadCollection') {
        const name = str(data, 'collection_name');
        const collection = state.collections.get(name);
        if (!collection) return notFound;
        collection.loaded = true;
        return ok;
      }
      if (method === 'releaseCollection') {
        const name = str(data, 'collection_name');
        const collection = state.collections.get(name);
        if (!collection) return notFound;
        collection.loaded = false;
        return ok;
      }
      if (method === 'getLoadState') {
        const name = str(data, 'collection_name');
        const collection = state.collections.get(name);
        if (!collection) return notFound;
        return {
          ...ok,
          state: collection.loaded ? 'LoadStateLoaded' : 'LoadStateNotLoad'
        };
      }
      if (method === 'query') {
        const name = str(data, 'collection_name');
        const collection = state.collections.get(name);
        if (!collection) return notFound;
        if (!collection.loaded) {
          return { status: { error_code: 1, reason: 'collection not loaded' } };
        }
        const offset = typeof data.offset === 'number' ? data.offset : 0;
        const limit = typeof data.limit === 'number' ? data.limit : 100;
        const output = Array.isArray(data.output_fields)
          ? (data.output_fields as string[])
          : ['clause_id', 'publish_id', 'vector'];
        const rows = collection.rows.slice(offset, offset + limit).map((row) => {
          const projected: Record<string, unknown> = {};
          for (const field of output) {
            if (field in row) projected[field] = (row as unknown as Record<string, unknown>)[field];
          }
          return projected;
        });
        return { ...ok, data: rows };
      }
      if (method === 'search') {
        const name = str(data, 'collection_name');
        const collection = state.collections.get(name);
        if (!collection) return notFound;
        if (!collection.loaded) {
          return { status: { error_code: 1, reason: 'collection not loaded' } };
        }
        const vector = normalizeVector(data.data);
        if (!vector) return { status: { error_code: 1, reason: 'invalid query vector' } };
        const limit = typeof data.limit === 'number' ? data.limit : 10;
        const results = collection.rows
          .map((row) => ({
            id: row.clause_id,
            score: cosine(vector, row.vector)
          }))
          .sort((left, right) => {
            if (right.score !== left.score) return right.score - left.score;
            return left.id.localeCompare(right.id);
          })
          .slice(0, limit);
        return { ...ok, results };
      }
      if (method === 'showCollections') {
        return { ...ok, collection_names: [...state.collections.keys()] };
      }
      if (method === 'describeAlias') {
        const alias = str(data, 'alias');
        const collection = state.aliases.get(alias);
        if (!collection) return { status: { error_code: 100, reason: 'alias not found' } };
        return { ...ok, alias, collection };
      }
      if (method === 'dropCollection') {
        const name = str(data, 'collection_name');
        if (!state.collections.has(name)) return notFound;
        state.collections.delete(name);
        state.dropCalls.push(name);
        return ok;
      }
      if (method === 'dropAlias') {
        const alias = str(data, 'alias');
        if (!state.aliases.has(alias)) return notFound;
        state.aliases.delete(alias);
        return ok;
      }
      if (method === 'checkHealth') return ok;
      if (method === 'getVersion') return { ...ok, version: 'v2.6.28-fake' };
      return { status: { error_code: 1, reason: `unsupported method ${method}` } };
    }

    private async aliasMutation(method: 'createAlias' | 'alterAlias', data: Record<string, unknown>): Promise<unknown> {
      const blocked = this.guard(method);
      if (blocked) return blocked;
      const alias = str(data, 'alias');
      const collectionName = str(data, 'collection_name');
      state.aliasCalls.push({ method, alias, collection_name: collectionName, username: this.username });
      const commit = (): void => {
        if (!state.collections.has(collectionName)) {
          throw new Error('target collection missing');
        }
        state.aliases.set(alias, collectionName);
      };
      const hook = takeHook(method);
      if (hook) {
        return await hook(data, { commit });
      }
      if (method === 'createAlias' && state.aliases.has(alias)) {
        return { status: { error_code: 1, reason: 'alias already exists' } };
      }
      if (method === 'alterAlias' && !state.aliases.has(alias)) {
        return { status: { error_code: 1, reason: 'alias not found' } };
      }
      if (!state.collections.has(collectionName)) return notFound;
      state.aliases.set(alias, collectionName);
      return ok;
    }

    async describeCollection(data: Record<string, unknown>) {
      return this.call('describeCollection', data);
    }
    async createCollection(data: Record<string, unknown>) {
      return this.call('createCollection', data);
    }
    async insert(data: Record<string, unknown>) {
      return this.call('insert', data);
    }
    async flushSync(data: Record<string, unknown>) {
      return this.call('flushSync', data);
    }
    async createIndex(data: Record<string, unknown>) {
      return this.call('createIndex', data);
    }
    async describeIndex(data: Record<string, unknown>) {
      return this.call('describeIndex', data);
    }
    async loadCollection(data: Record<string, unknown>) {
      return this.call('loadCollection', data);
    }
    async getLoadState(data: Record<string, unknown>) {
      return this.call('getLoadState', data);
    }
    async query(data: Record<string, unknown>) {
      return this.call('query', data);
    }
    async search(data: Record<string, unknown>) {
      return this.call('search', data);
    }
    async showCollections(data: Record<string, unknown> = {}) {
      return this.call('showCollections', data);
    }
    async describeAlias(data: Record<string, unknown>) {
      return this.call('describeAlias', data);
    }
    async dropCollection(data: Record<string, unknown>) {
      return this.call('dropCollection', data);
    }
    async createAlias(data: Record<string, unknown>) {
      return this.aliasMutation('createAlias', data);
    }
    async alterAlias(data: Record<string, unknown>) {
      return this.aliasMutation('alterAlias', data);
    }
    async dropAlias(data: Record<string, unknown>) {
      return this.call('dropAlias', data);
    }
    async checkHealth() {
      const blocked = this.guard('checkHealth');
      if (blocked) return blocked;
      return ok;
    }
    async getVersion() {
      const blocked = this.guard('getVersion');
      if (blocked) return blocked;
      return { ...ok, version: 'v2.6.28-fake' };
    }
    async closeConnection() {
      return {};
    }
  }

  return { sdk: { MilvusClient: FakeClient as unknown as MilvusSdkLike['MilvusClient'] }, state };
}

export interface VectorProjectFixture {
  projectRoot: string;
  fake: ReturnType<typeof createFakeMilvus>;
  stateFile: string;
  runtime: {
    projectRoot: string;
    env: Record<string, string>;
    loadSdk: () => Promise<MilvusSdkLike>;
    embeddingModel: string;
    embeddingDimensions: number;
  };
  cleanup: () => void;
}

export function setupVectorProject(options: {
  indexType?: 'FLAT' | 'HNSW';
  timeoutMs?: number;
} = {}): VectorProjectFixture {
  const projectRoot = mkdtempSync(join(tmpdir(), 'vector-publish-'));
  const vectorDir = join(projectRoot, '.shopcare', 'vector');
  mkdirSync(vectorDir, { recursive: true });
  const fake = createFakeMilvus();
  const credentials = {
    rootUsername: 'root',
    rootPassword: 'root-secret-123456',
    readerUsername: 'shopcare_vector_reader',
    readerPassword: 'reader-secret-123456',
    managerUsername: 'shopcare_vector_manager',
    managerPassword: 'manager-secret-123456'
  };
  fake.state.users.set(credentials.rootUsername, credentials.rootPassword);
  fake.state.users.set(credentials.readerUsername, credentials.readerPassword);
  fake.state.users.set(credentials.managerUsername, credentials.managerPassword);
  fake.state.permissions.set(credentials.rootUsername, '*');
  fake.state.permissions.set(credentials.managerUsername, '*');
  fake.state.permissions.set(
    credentials.readerUsername,
    new Set([
      'describeAlias',
      'showCollections',
      'describeCollection',
      'describeIndex',
      'getLoadState',
      'query',
      'search',
      'checkHealth'
    ])
  );
  const indexType = options.indexType ?? 'FLAT';
  const target = {
    address: 'http://127.0.0.1:19530',
    database: 'shopcare_policy',
    alias: 'shopcare_policy_vectors',
    collectionPrefix: 'shopcare_policy_',
    timeoutMs: options.timeoutMs ?? 3000,
    index:
      indexType === 'HNSW'
        ? {
            type: 'HNSW' as const,
            metricType: 'COSINE' as const,
            m: 16,
            efConstruction: 200,
            ef: 64
          }
        : { type: 'FLAT' as const, metricType: 'COSINE' as const }
  };
  const stateFile = join(vectorDir, 'state.json');
  writeFileSync(
    stateFile,
    JSON.stringify(
      {
        version: 1,
        project: 'shopcare-vector',
        target,
        stack: { minioAccessKey: 'scvtestkey', minioSecretKey: 'test-minio-secret-1234' },
        initialized: true,
        credentials
      },
      null,
      2
    )
  );
  return {
    projectRoot,
    fake,
    stateFile,
    runtime: {
      projectRoot,
      env: {},
      loadSdk: async () => fake.sdk,
      embeddingModel: 'stub-embedding',
      embeddingDimensions: 4
    },
    cleanup: () => rmSync(projectRoot, { recursive: true, force: true })
  };
}

export const fakeOk = ok;
