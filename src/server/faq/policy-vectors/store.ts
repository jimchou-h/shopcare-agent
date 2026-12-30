import type { ReadyPolicyVectorIndex } from './runtime.js';
import type { ServiceCircuitSettlement } from '../../service-circuit.js';

/**
 * 轻量政策向量查询接口与稳定错误。
 *
 * 查询阶段只接收已验证的查询向量和 Top-K 预算，返回有序的不透明 ID 与有限原始分数；
 * 零分与负分是合法原始结果，业务过滤由调用方按既有阈值处理。接口不提供建库、写入、
 * 加载、索引或 Alias 变更能力，管理操作只留在离线 CLI。
 */
export const VECTOR_STORE_ERROR_CODES = {
  invalidRequest: 'vector_store_invalid_request',
  invalidResponse: 'vector_store_invalid_response',
  invalidResult: 'vector_store_invalid_result',
  unavailable: 'vector_store_unavailable',
  timeout: 'vector_store_timeout',
  permissionDenied: 'vector_store_permission_denied',
  aliasMissing: 'vector_store_alias_missing',
  bindingMismatch: 'vector_store_binding_mismatch',
  closed: 'vector_store_closed'
} as const;

export type VectorStoreErrorCode =
  (typeof VECTOR_STORE_ERROR_CODES)[keyof typeof VECTOR_STORE_ERROR_CODES];

export class VectorStoreError extends Error {
  constructor(
    readonly code: VectorStoreErrorCode,
    message: string,
    /** 仅由实际传输提供，合并后的 unavailable 不作为熔断依据。 */
    readonly serviceSettlement?: ServiceCircuitSettlement
  ) {
    super(message);
    this.name = 'VectorStoreError';
  }
}

export interface VectorStoreSearchRequest {
  /** 已由调用方编码并核验维度的查询向量。 */
  readonly vector: readonly number[];
  /** Top-K 预算；必须为正整数。 */
  readonly topK: number;
}

export interface VectorStoreHit {
  readonly id: string;
  readonly score: number;
}

export interface VectorStoreBinding {
  /** 本轮绑定的物理集合名；搜索只访问该名字，不重新解析 Alias。 */
  readonly physicalName: string;
}

export interface VectorStoreSearchResult {
  readonly hits: readonly VectorStoreHit[];
}

export interface VectorStoreSearchControl {
  readonly signal?: AbortSignal;
  readonly onOutbound: () => void;
}

/** 物理集合中公开条款的回读行；仅用于只读核验，不进入业务正文。 */
export interface VectorStoreRemoteRow {
  readonly id: string;
  readonly publishId: string;
  readonly vector: readonly number[];
}

/** 已解析的远端发布元数据、Schema、索引、就绪状态与公开行回读结果。 */
export interface VectorStoreBindingInspection {
  readonly schema: unknown;
  readonly index: unknown;
  readonly loaded: boolean;
  readonly rows: readonly VectorStoreRemoteRow[];
}

export interface VectorStore {
  readonly backend: 'memory' | 'milvus';
  /** 取得一份本轮可用的只读绑定；不包含写入或元数据修改。 */
  resolveBinding(): Promise<VectorStoreBinding>;
  /** 在指定绑定上执行一次只读向量搜索。 */
  search(
    binding: VectorStoreBinding,
    request: VectorStoreSearchRequest,
    control?: VectorStoreSearchControl
  ): Promise<VectorStoreSearchResult>;
  /**
   * 可选只读核验：按物理集合名读取 Schema、索引、加载状态与全部公开行。
   * 只供显式 Milvus 绑定使用；Memory 与旧注入替身可不实现。
   */
  inspectBinding?(binding: VectorStoreBinding): Promise<VectorStoreBindingInspection>;
  /** 释放客户端资源；重复调用安全。 */
  close(): Promise<void>;
}

/** 校验查询向量与预算，错误信息不回显向量值、查询文本或凭证。 */
export function assertVectorStoreRequest(request: VectorStoreSearchRequest): void {
  if (!Array.isArray(request.vector) || request.vector.length === 0) {
    throw new VectorStoreError(VECTOR_STORE_ERROR_CODES.invalidRequest, '查询向量必须非空。');
  }
  if (request.vector.some((value) => typeof value !== 'number' || !Number.isFinite(value))) {
    throw new VectorStoreError(VECTOR_STORE_ERROR_CODES.invalidRequest, '查询向量分量必须是有限数值。');
  }
  if (
    !Number.isSafeInteger(request.topK) ||
    request.topK < 1 ||
    request.topK > 1000
  ) {
    throw new VectorStoreError(VECTOR_STORE_ERROR_CODES.invalidRequest, 'Top-K 必须是 1 到 1000 之间的整数。');
  }
}

/**
 * 严格解析后端返回的原始结果。
 *
 * 拒绝非数组、超过预算、缺少 ID、非有限分数与重复 ID；合法空列表正常返回，
 * 零分和负分保留原值，由业务层决定是否过滤。
 */
export function parseVectorStoreHits(
  raw: unknown,
  request: VectorStoreSearchRequest
): VectorStoreHit[] {
  assertVectorStoreRequest(request);
  if (!Array.isArray(raw)) {
    throw new VectorStoreError(VECTOR_STORE_ERROR_CODES.invalidResponse, '向量搜索返回结构不合法。');
  }
  if (raw.length > request.topK) {
    throw new VectorStoreError(VECTOR_STORE_ERROR_CODES.invalidResult, '向量搜索结果超过 Top-K 预算。');
  }
  const seen = new Set<string>();
  const hits: VectorStoreHit[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') {
      throw new VectorStoreError(VECTOR_STORE_ERROR_CODES.invalidResponse, '向量搜索结果项不合法。');
    }
    const record = item as Record<string, unknown>;
    const { id, score } = record;
    if (typeof id !== 'string' || id.trim().length === 0) {
      throw new VectorStoreError(VECTOR_STORE_ERROR_CODES.invalidResult, '向量搜索结果缺少有效 ID。');
    }
    if (typeof score !== 'number' || !Number.isFinite(score)) {
      throw new VectorStoreError(VECTOR_STORE_ERROR_CODES.invalidResult, '向量搜索结果分数不是有限数值。');
    }
    if (seen.has(id)) {
      throw new VectorStoreError(VECTOR_STORE_ERROR_CODES.invalidResult, '向量搜索结果存在重复 ID。');
    }
    seen.add(id);
    hits.push({ id, score });
  }
  return hits;
}

function cosineForStore(left: readonly number[], right: readonly number[]): number {
  if (left.length !== right.length) {
    throw new VectorStoreError(VECTOR_STORE_ERROR_CODES.invalidRequest, '查询向量维度与索引不一致。');
  }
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
  if (leftNorm === 0 || rightNorm === 0) {
    return 0;
  }
  return dot / (Math.sqrt(leftNorm) * Math.sqrt(rightNorm));
}

const MEMORY_BINDING: VectorStoreBinding = Object.freeze({ physicalName: 'memory' });

/**
 * Memory 后端转接现有内存余弦索引。
 *
 * 与既有线路一样按 ID 稳定处理同分，并按 Top-K 截断；此处保留原始零分与负分，
 * 让接口契约与 Milvus 一致，业务过滤仍由原政策检索链执行。
 */
export function createMemoryVectorStore(index: ReadyPolicyVectorIndex): VectorStore {
  let closed = false;
  return {
    backend: 'memory',
    async resolveBinding() {
      if (closed) {
        throw new VectorStoreError(VECTOR_STORE_ERROR_CODES.closed, '向量存储已关闭。');
      }
      return MEMORY_BINDING;
    },
    async search(binding, request) {
      if (closed) {
        throw new VectorStoreError(VECTOR_STORE_ERROR_CODES.closed, '向量存储已关闭。');
      }
      if (binding.physicalName !== MEMORY_BINDING.physicalName) {
        throw new VectorStoreError(VECTOR_STORE_ERROR_CODES.bindingMismatch, 'Memory 绑定名不匹配。');
      }
      assertVectorStoreRequest(request);
      const hits: VectorStoreHit[] = [];
      index.index.entries.forEach((entry, position) => {
        const score = Number(cosineForStore(request.vector, index.index.vectors[position]!).toFixed(6));
        hits.push({ id: entry.id, score });
      });
      hits.sort((left, right) => {
        if (right.score !== left.score) {
          return right.score - left.score;
        }
        return left.id.localeCompare(right.id);
      });
      return { hits: hits.slice(0, request.topK) };
    },
    async close() {
      closed = true;
    }
  };
}
