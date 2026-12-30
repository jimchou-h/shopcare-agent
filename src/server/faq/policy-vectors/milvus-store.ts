import type { MilvusVectorConfig } from '../../config.js';
import { isServiceConnectionError, type ServiceCircuitSettlement } from '../../service-circuit.js';
import {
  assertVectorStoreRequest,
  parseVectorStoreHits,
  VECTOR_STORE_ERROR_CODES,
  VectorStoreError,
  type VectorStore,
  type VectorStoreBinding,
  type VectorStoreBindingInspection,
  type VectorStoreErrorCode,
  type VectorStoreRemoteRow
} from './store.js';

/** 测试可替换的最小 SDK 形状；生产默认动态导入官方 Node SDK。 */
export interface MilvusClientLike {
  describeAlias(data: {
    collection_name: string;
    alias: string;
    timeout?: number;
  }): Promise<unknown>;
  search(data: Record<string, unknown>): Promise<unknown>;
  describeCollection?(data: Record<string, unknown>): Promise<unknown>;
  describeIndex?(data: Record<string, unknown>): Promise<unknown>;
  getLoadState?(data: Record<string, unknown>): Promise<unknown>;
  query?(data: Record<string, unknown>): Promise<unknown>;
  closeConnection(): Promise<unknown>;
}

export interface MilvusSdkLike {
  MilvusClient: new (config: Record<string, unknown>) => MilvusClientLike;
}

/**
 * 官方 SDK 只在显式选择 Milvus 或运行离线命令时动态导入；
 * 默认 Memory 路径与默认离线评测不加载它。
 */
export async function loadMilvusSdk(): Promise<MilvusSdkLike> {
  const sdk = await import('@zilliz/milvus2-sdk-node');
  return { MilvusClient: sdk.MilvusClient as unknown as MilvusSdkLike['MilvusClient'] };
}

function isErrorCodeSuccess(value: unknown): boolean {
  if (value === 0 || value === '0' || value === undefined || value === null) {
    return true;
  }
  return typeof value === 'string' && value.toLowerCase() === 'success';
}

/** 读取 SDK 响应状态；兼容顶层 `error_code` 与嵌套 `status.error_code` 两种形状。 */
export function milvusStatusOf(value: unknown): { errorCode: unknown; reason: string } | undefined {
  if (!value || typeof value !== 'object') {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const nested = record.status;
  if (nested && typeof nested === 'object') {
    const status = nested as Record<string, unknown>;
    return {
      errorCode: status.error_code,
      reason: typeof status.reason === 'string' ? status.reason : ''
    };
  }
  if ('error_code' in record) {
    return {
      errorCode: record.error_code,
      reason: typeof record.reason === 'string' ? record.reason : ''
    };
  }
  return undefined;
}

export function milvusStatusOk(value: unknown): boolean {
  const status = milvusStatusOf(value);
  return !status || isErrorCodeSuccess(status.errorCode);
}

function reasonToError(reason: string, fallback: 'unavailable' | 'permissionDenied' | 'timeout' | 'aliasMissing'): VectorStoreErrorCode {
  const normalized = reason.toLowerCase();
  if (normalized.includes('timeout') || normalized.includes('deadline')) {
    return VECTOR_STORE_ERROR_CODES.timeout;
  }
  if (
    normalized.includes('not authorized') ||
    normalized.includes('permission') ||
    normalized.includes('unauthorized') ||
    normalized.includes('access denied')
  ) {
    return VECTOR_STORE_ERROR_CODES.permissionDenied;
  }
  if (
    normalized.includes('alias') &&
    (normalized.includes('not found') || normalized.includes('not exist') || normalized.includes('does not exist'))
  ) {
    return VECTOR_STORE_ERROR_CODES.aliasMissing;
  }
  switch (fallback) {
    case 'timeout':
      return VECTOR_STORE_ERROR_CODES.timeout;
    case 'permissionDenied':
      return VECTOR_STORE_ERROR_CODES.permissionDenied;
    case 'aliasMissing':
      return VECTOR_STORE_ERROR_CODES.aliasMissing;
    default:
      return VECTOR_STORE_ERROR_CODES.unavailable;
  }
}

const ERROR_MESSAGES: Record<VectorStoreErrorCode, string> = {
  [VECTOR_STORE_ERROR_CODES.invalidRequest]: '向量查询请求不合法。',
  [VECTOR_STORE_ERROR_CODES.invalidResponse]: '向量服务返回结构不合法。',
  [VECTOR_STORE_ERROR_CODES.invalidResult]: '向量搜索结果不合法。',
  [VECTOR_STORE_ERROR_CODES.unavailable]: '向量服务暂时不可用。',
  [VECTOR_STORE_ERROR_CODES.timeout]: '向量服务请求超时。',
  [VECTOR_STORE_ERROR_CODES.permissionDenied]: '向量服务拒绝当前身份访问。',
  [VECTOR_STORE_ERROR_CODES.aliasMissing]: '政策向量 Alias 不存在。',
  [VECTOR_STORE_ERROR_CODES.bindingMismatch]: '向量绑定名与请求不匹配。',
  [VECTOR_STORE_ERROR_CODES.closed]: '向量存储已关闭。'
};

function errorMessage(code: VectorStoreErrorCode): string {
  return ERROR_MESSAGES[code] ?? '向量服务暂时不可用。';
}

/**
 * 官方 SDK 的高层搜索把主键放在请求的 output_fields 中；统一归一为轻量接口的 id 字段。
 * 保留原始分数、顺序与非法项，交给 parseVectorStoreHits 严格校验。
 */
function normalizeMilvusSearchResults(raw: unknown): unknown {
  if (!Array.isArray(raw)) return raw;
  return raw.map((item) => {
    if (!item || typeof item !== 'object') return item;
    const record = item as Record<string, unknown>;
    if (typeof record.id === 'string') return record;
    return typeof record.clause_id === 'string' ? { ...record, id: record.clause_id } : record;
  });
}

/** 把 SDK 异常归为稳定码，绝不把原始异常、地址或查询内容带进错误消息。 */
export function classifyMilvusError(
  cause: unknown,
  fallback: 'unavailable' | 'permissionDenied' | 'timeout' | 'aliasMissing' = 'unavailable'
): VectorStoreError {
  if (cause instanceof VectorStoreError) {
    return cause;
  }
  if (cause && typeof cause === 'object') {
    const record = cause as Record<string, unknown>;
    const code = record.code;
    const details = typeof record.details === 'string' ? record.details : '';
    const message = typeof record.message === 'string' ? record.message : '';
    if (
      code === 4 ||
      code === '4' ||
      code === 'DEADLINE_EXCEEDED' ||
      details.toLowerCase().includes('deadline')
    ) {
      return new VectorStoreError(
        VECTOR_STORE_ERROR_CODES.timeout,
        errorMessage(VECTOR_STORE_ERROR_CODES.timeout)
      );
    }
    if (
      code === 7 ||
      code === 16 ||
      code === '7' ||
      code === '16' ||
      code === 'PERMISSION_DENIED' ||
      code === 'UNAUTHENTICATED'
    ) {
      return new VectorStoreError(
        VECTOR_STORE_ERROR_CODES.permissionDenied,
        errorMessage(VECTOR_STORE_ERROR_CODES.permissionDenied)
      );
    }
    const reason = `${details} ${message} ${typeof record.reason === 'string' ? record.reason : ''}`;
    const mapped = reasonToError(reason, fallback);
    return new VectorStoreError(mapped, errorMessage(mapped));
  }
  const mapped = reasonToError('', fallback);
  return new VectorStoreError(mapped, errorMessage(mapped));
}

function assertMilvusResponseOk(
  response: unknown,
  fallback: 'unavailable' | 'aliasMissing' = 'unavailable'
): void {
  const status = milvusStatusOf(response);
  if (!status || isErrorCodeSuccess(status.errorCode)) {
    return;
  }
  const mapped = reasonToError(status.reason, fallback);
  throw new VectorStoreError(mapped, errorMessage(mapped));
}

/** SDK 拒绝的 gRPC 状态和本地超时有明确来源，普通 Milvus 错误码仍走原降级。 */
function milvusSearchSettlement(error: unknown): ServiceCircuitSettlement | undefined {
  if (error instanceof VectorStoreError && error.code === VECTOR_STORE_ERROR_CODES.timeout) return 'failure';
  if (isServiceConnectionError(error)) return 'failure';
  if (!error || typeof error !== 'object' || !('code' in error)) return undefined;
  const code = String(error.code);
  if (['4', '8', '13', '14', 'DEADLINE_EXCEEDED', 'RESOURCE_EXHAUSTED', 'INTERNAL', 'UNAVAILABLE'].includes(code)) return 'failure';
  if (['7', '16', 'PERMISSION_DENIED', 'UNAUTHENTICATED'].includes(code)) return 'auth_rejected';
  return undefined;
}

function withDeadline<T>(timeoutMs: number, run: () => Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new VectorStoreError(
        VECTOR_STORE_ERROR_CODES.timeout,
        errorMessage(VECTOR_STORE_ERROR_CODES.timeout)
      ));
    }, timeoutMs);
  });
  return Promise.race([run(), timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  }) as Promise<T>;
}

export interface CreateMilvusVectorStoreOptions {
  readonly config: MilvusVectorConfig;
  /** 仅测试或受控装配注入；默认动态导入官方 SDK。 */
  readonly loadSdk?: () => Promise<MilvusSdkLike>;
}

/**
 * 创建只读 Milvus 向量查询适配器。
 *
 * 工厂本身不导入 SDK；首次解析绑定或搜索时才动态加载并建立只读客户端。
 * 客户端只配置应用只读身份，不读取任何管理或引导凭证。
 */
export function createMilvusVectorStore(options: CreateMilvusVectorStoreOptions): VectorStore {
  const { config } = options;
  const loadSdk = options.loadSdk ?? loadMilvusSdk;
  let client: MilvusClientLike | undefined;
  let pending: Promise<MilvusClientLike> | undefined;
  let closed = false;

  const ensureClient = async (): Promise<MilvusClientLike> => {
    if (closed) {
      throw new VectorStoreError(VECTOR_STORE_ERROR_CODES.closed, errorMessage(VECTOR_STORE_ERROR_CODES.closed));
    }
    if (client) {
      return client;
    }
    if (!pending) {
      pending = (async () => {
        try {
          const sdk = await withDeadline(config.timeoutMs, loadSdk);
          const created = new sdk.MilvusClient({
            address: config.address,
            username: config.username,
            password: config.password,
            database: config.database,
            timeout: config.timeoutMs,
            ssl: config.address.startsWith('https://'),
            logLevel: 'silent'
          });
          client = created;
          return created;
        } catch (error) {
          throw classifyMilvusError(error, 'unavailable');
        }
      })().finally(() => {
        pending = undefined;
      });
    }
    return pending;
  };

  const resetClient = async (): Promise<void> => {
    const current = client;
    client = undefined;
    if (!current) return;
    try {
      await current.closeConnection();
    } catch {
      // 关闭失败不影响稳定降级结果。
    }
  };

  const callClient = async (
    active: MilvusClientLike,
    method: 'describeCollection' | 'describeIndex' | 'getLoadState' | 'query',
    data: Record<string, unknown>
  ): Promise<unknown> => {
    const fn = active[method];
    if (typeof fn !== 'function') {
      throw new VectorStoreError(
        VECTOR_STORE_ERROR_CODES.unavailable,
        errorMessage(VECTOR_STORE_ERROR_CODES.unavailable)
      );
    }
    return withDeadline(config.timeoutMs, () => fn.call(active, { ...data, timeout: config.timeoutMs }));
  };

  const readAllRows = async (active: MilvusClientLike, physicalName: string): Promise<VectorStoreRemoteRow[]> => {
    const rows: VectorStoreRemoteRow[] = [];
    const limit = 500;
    let offset = 0;
    for (;;) {
      const response = await callClient(active, 'query', {
        collection_name: physicalName,
        db_name: config.database,
        filter: 'clause_id != ""',
        output_fields: ['clause_id', 'publish_id', 'vector'],
        offset,
        limit
      });
      assertMilvusResponseOk(response, 'unavailable');
      const record = response && typeof response === 'object'
        ? (response as Record<string, unknown>)
        : {};
      let data: unknown[] | undefined;
      if (Array.isArray(record.data)) data = record.data;
      else if (Array.isArray(record.results)) data = record.results;
      if (!data) {
        throw new VectorStoreError(
          VECTOR_STORE_ERROR_CODES.invalidResponse,
          errorMessage(VECTOR_STORE_ERROR_CODES.invalidResponse)
        );
      }
      for (const item of data) {
        if (!item || typeof item !== 'object') {
          throw new VectorStoreError(
            VECTOR_STORE_ERROR_CODES.invalidResponse,
            errorMessage(VECTOR_STORE_ERROR_CODES.invalidResponse)
          );
        }
        const row = item as Record<string, unknown>;
        const id = row.clause_id;
        const publishId = row.publish_id;
        const vector = row.vector;
        if (
          typeof id !== 'string' ||
          id.length === 0 ||
          typeof publishId !== 'string' ||
          !Array.isArray(vector) ||
          vector.some((value) => typeof value !== 'number' || !Number.isFinite(value))
        ) {
          throw new VectorStoreError(
            VECTOR_STORE_ERROR_CODES.invalidResponse,
            errorMessage(VECTOR_STORE_ERROR_CODES.invalidResponse)
          );
        }
        rows.push({ id, publishId, vector: vector as number[] });
      }
      if (data.length < limit) break;
      offset += limit;
      if (rows.length > 200_000) {
        throw new VectorStoreError(
          VECTOR_STORE_ERROR_CODES.invalidResponse,
          errorMessage(VECTOR_STORE_ERROR_CODES.invalidResponse)
        );
      }
    }
    return rows;
  };

  return {
    backend: 'milvus',
    async resolveBinding(): Promise<VectorStoreBinding> {
      try {
        const active = await ensureClient();
        const response = await withDeadline(
          config.timeoutMs,
          () => active.describeAlias({
            collection_name: config.alias,
            alias: config.alias,
            timeout: config.timeoutMs
          })
        );
        assertMilvusResponseOk(response, 'aliasMissing');
        const collection = (response as { collection?: unknown }).collection;
        if (typeof collection !== 'string' || collection.trim().length === 0) {
          throw new VectorStoreError(
            VECTOR_STORE_ERROR_CODES.invalidResponse,
            errorMessage(VECTOR_STORE_ERROR_CODES.invalidResponse)
          );
        }
        return { physicalName: collection };
      } catch (error) {
        const mapped = classifyMilvusError(error, 'aliasMissing');
        if (mapped.code === VECTOR_STORE_ERROR_CODES.timeout) {
          await resetClient();
        }
        throw mapped;
      }
    },
    async search(binding, request, control) {
      assertVectorStoreRequest(request);
      if (closed) {
        throw new VectorStoreError(VECTOR_STORE_ERROR_CODES.closed, errorMessage(VECTOR_STORE_ERROR_CODES.closed));
      }
      if (!binding.physicalName) {
        throw new VectorStoreError(
          VECTOR_STORE_ERROR_CODES.bindingMismatch,
          errorMessage(VECTOR_STORE_ERROR_CODES.bindingMismatch)
        );
      }
      let settlement: ServiceCircuitSettlement | undefined;
      let dispatched = false;
      try {
        control?.signal?.throwIfAborted();
        const active = await ensureClient();
        const searchParams = config.index.type === 'HNSW' && config.index.ef !== undefined
          ? { ef: config.index.ef }
          : {};
        const response = await withDeadline(config.timeoutMs, () => {
          control?.signal?.throwIfAborted();
          dispatched = true;
          control?.onOutbound();
          return active.search({
            collection_name: binding.physicalName,
            db_name: config.database,
            anns_field: 'vector',
            data: [...request.vector],
            limit: request.topK,
            metric_type: config.index.metricType,
            params: searchParams,
            output_fields: ['clause_id'],
            timeout: config.timeoutMs
          });
        }).catch((error: unknown) => {
          settlement = milvusSearchSettlement(error);
          throw error;
        });
        assertMilvusResponseOk(response, 'unavailable');
        const rawResults = (response as { results?: unknown }).results;
        return { hits: parseVectorStoreHits(normalizeMilvusSearchResults(rawResults), request) };
      } catch (error) {
        const mapped = classifyMilvusError(error, 'unavailable');
        if (mapped.code === VECTOR_STORE_ERROR_CODES.timeout) {
          await resetClient();
        }
        if (dispatched && mapped.code === VECTOR_STORE_ERROR_CODES.permissionDenied) settlement = 'auth_rejected';
        throw settlement ? new VectorStoreError(mapped.code, mapped.message, settlement) : mapped;
      }
    },
    async inspectBinding(binding): Promise<VectorStoreBindingInspection> {
      if (closed) {
        throw new VectorStoreError(VECTOR_STORE_ERROR_CODES.closed, errorMessage(VECTOR_STORE_ERROR_CODES.closed));
      }
      if (!binding.physicalName) {
        throw new VectorStoreError(
          VECTOR_STORE_ERROR_CODES.bindingMismatch,
          errorMessage(VECTOR_STORE_ERROR_CODES.bindingMismatch)
        );
      }
      try {
        const active = await ensureClient();
        const schema = await callClient(active, 'describeCollection', {
          collection_name: binding.physicalName,
          db_name: config.database
        });
        assertMilvusResponseOk(schema, 'unavailable');
        const index = await callClient(active, 'describeIndex', {
          collection_name: binding.physicalName,
          field_name: 'vector',
          db_name: config.database
        });
        assertMilvusResponseOk(index, 'unavailable');
        const loadState = await callClient(active, 'getLoadState', {
          collection_name: binding.physicalName,
          db_name: config.database
        });
        assertMilvusResponseOk(loadState, 'unavailable');
        const rawState = loadState && typeof loadState === 'object'
          ? (loadState as { state?: unknown }).state
          : undefined;
        const loaded = rawState === 'LoadStateLoaded' || rawState === 'Loaded' || rawState === 3 || rawState === '3';
        const rows = await readAllRows(active, binding.physicalName);
        return { schema, index, loaded, rows };
      } catch (error) {
        const mapped = classifyMilvusError(error, 'unavailable');
        if (mapped.code === VECTOR_STORE_ERROR_CODES.timeout) {
          await resetClient();
        }
        throw mapped;
      }
    },
    async close() {
      closed = true;
      pending = undefined;
      await resetClient();
    }
  };
}
