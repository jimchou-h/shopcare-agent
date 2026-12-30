import { AsyncLocalStorage } from 'node:async_hooks';
import type { MilvusVectorTarget } from '../../config.js';
import type { FaqEntry, PolicyIndex } from '../corpus/build.js';
import type { RankedCandidate } from '../bm25.js';
import { EmbeddingError, type EmbeddingClient } from '../vector.js';
import { withUpstreamCall } from '../../tracing/timing.js';
import {
  currentServiceRequestSignal,
  executeWithServiceCircuit,
  ServiceCircuitOpenError,
  type ServiceCircuitAttempt,
  type ServiceCircuits,
  type ServiceCircuitSettlement
} from '../../service-circuit.js';
import { inputDigestOf } from './artifact.js';
import {
  computePolicyPublishIdentity,
  MILVUS_BINDING_TTL_MS,
  MILVUS_RECHECK_INTERVAL_MS,
  storageVectorOf,
  verifyIndexResponse,
  verifySchema,
  VectorPublishError
} from './publish.js';
import { corpusSignatureOf } from './runtime.js';
import {
  VECTOR_STORE_ERROR_CODES,
  VectorStoreError,
  type VectorStore,
  type VectorStoreBindingInspection,
  type VectorStoreHit,
  type VectorStoreSearchControl,
  type VectorStoreSearchRequest,
  type VectorStoreSearchResult
} from './store.js';
import {
  POLICY_VECTOR_ENCODING_VERSION,
  POLICY_VECTOR_FORMAT_VERSION,
  POLICY_VECTOR_PROVIDER
} from './types.js';

const UNAVAILABLE_PREFIX = 'policy_vector_backend_unavailable';

/** 稳定降级原因只暴露固定类别，不携带地址、凭证、向量、正文或 SDK 原文。 */
export function policyVectorUnavailableReason(detail: string): string {
  return `${UNAVAILABLE_PREFIX}:${detail}`;
}

/**
 * 一轮向量阶段的脱敏观测事实。
 *
 * `backend` 是本轮配置选定的后端，`actualBackend` 是实际完成召回的后端
 * （`none` 表示本轮未进入向量阶段，如规则、BM25、直答或暖缓存）；
 * 两者分开记录，降级、缓存和直答都不能冒充远端成功。
 */
export interface OnlineVectorMeta {
  readonly backend: 'memory' | 'milvus';
  readonly actualBackend?: 'memory' | 'milvus' | 'bm25' | 'none';
  readonly bindingId?: string;
  readonly indexType?: 'FLAT' | 'HNSW';
  readonly recheckMs?: number;
  readonly searchMs?: number;
  readonly encodeCalls: number;
  readonly encodedQueries?: number;
  readonly searchCalls: number;
  readonly rawHitCount?: number;
  readonly candidateCount?: number;
  readonly result: 'ok' | 'degraded' | 'skipped';
  readonly failure?: string;
}

/** 未进入向量阶段时记录的选定后端与跳过事实，确保缓存和直答不被记成已执行。 */
export function skippedVectorMeta(
  backend: 'memory' | 'milvus'
): OnlineVectorMeta {
  return {
    backend,
    actualBackend: 'none',
    encodeCalls: 0,
    searchCalls: 0,
    result: 'skipped'
  };
}

/** 把已知降级原因收敛到追踪白名单内的稳定码；未知文本不进入轨迹。 */
const STABLE_VECTOR_FAILURES: ReadonlySet<string> = new Set([
  'timeout',
  'auth',
  'quota',
  'unavailable',
  'invalid_response',
  'dimension_mismatch',
  'service_circuit_open',
  'cancelled',
  'corpus_mismatch',
  'index_mismatch',
  'fingerprint_mismatch',
  'binding_expired',
  'probe_timeout',
  'milvus_binding_unverified',
  'inspection_unavailable',
  'schema_mismatch',
  'not_loaded',
  'invalid_row',
  'rows_mismatch',
  '向量适配器未配置',
  '向量适配器异常'
]);

export function stableVectorFailure(reason: string | undefined): string {
  if (!reason) return 'unavailable';
  const trimmed = reason.trim();
  if (STABLE_VECTOR_FAILURES.has(trimmed)) return trimmed;
  if (trimmed.startsWith('policy_vector_index_unavailable:')) {
    const suffix = trimmed.slice('policy_vector_index_unavailable:'.length);
    return suffix === 'corpus_mismatch' ? 'corpus_mismatch' : 'unavailable';
  }
  if (trimmed.startsWith('policy_vector_backend_unavailable:')) {
    const suffix = trimmed.slice('policy_vector_backend_unavailable:'.length);
    return STABLE_VECTOR_FAILURES.has(suffix) ? suffix : 'unavailable';
  }
  return 'unavailable';
}

export interface PolicyVectorBindingView {
  readonly physicalName: string;
  readonly fingerprint: string;
  readonly publishId: string;
  readonly indexType: 'FLAT' | 'HNSW';
  readonly dimensions: number;
  readonly verifiedAt: number;
  readonly expiresAt: number;
  readonly verificationMs: number;
}

export type PolicyVectorBindingOutcome =
  | { readonly ok: true; readonly binding: PolicyVectorBindingView }
  | { readonly ok: false; readonly reason: string; readonly detail: string };

export interface PolicyVectorRuntimeStatus {
  readonly state: 'unverified' | 'verified' | 'unavailable';
  readonly backend: 'milvus';
  readonly binding?: {
    readonly physicalName: string;
    readonly publishId: string;
    readonly indexType: 'FLAT' | 'HNSW';
    readonly verifiedAt: number;
    readonly expiresAt: number;
  };
  readonly reason?: string;
  readonly lastRecheckMs?: number;
}

export interface OnlinePolicyVectorRuntimeOptions {
  readonly store: VectorStore;
  readonly target: MilvusVectorTarget;
  readonly index: PolicyIndex;
  readonly model: string;
  readonly dimensions: number;
  readonly now?: () => number;
  readonly recheckIntervalMs?: number;
  readonly bindingTtlMs?: number;
  readonly probeTimeoutMs?: number;
}

export interface OnlinePolicyVectorRuntime {
  readonly backend: 'milvus';
  readonly corpusVersion: string;
  readonly corpusSignature: string;
  readonly dimensions: number;
  /** 启动后台周期复核与首次探测；重复调用安全。 */
  start(): void;
  /** 停止后台定时器；关闭后不再发起探测。 */
  stop(): void;
  /** 停止定时器、关闭底层查询适配器；重复调用安全。 */
  close(): Promise<void>;
  status(): PolicyVectorRuntimeStatus;
  /** 取得一份本轮已核验且未过期的绑定；已知无有效绑定时立即失败。 */
  acquireRoundBinding(): Promise<PolicyVectorBindingOutcome>;
  /** 立即执行一次只读复核（测试和受控恢复使用）。 */
  checkNow(): Promise<PolicyVectorBindingOutcome>;
  /** 在给定绑定上执行一次有期限的只读搜索。 */
  search(binding: PolicyVectorBindingView, request: VectorStoreSearchRequest, control?: VectorStoreSearchControl): Promise<VectorStoreSearchResult>;
  /** 请求期发现故障或非法结果时撤销当前绑定，等待下一次计划复核恢复。 */
  invalidate(detail: string): void;
}

class BindingProbeError extends Error {
  constructor(readonly detail: string) {
    super(detail);
  }
}

function detailFromError(error: unknown): string {
  if (error instanceof ServiceCircuitOpenError) return 'service_circuit_open';
  if (error instanceof BindingProbeError) return error.detail;
  if (error instanceof VectorStoreError) return error.code;
  if (error instanceof VectorPublishError) {
    return error.code === 'vector_publish_index_mismatch' ? 'index_mismatch' : 'schema_mismatch';
  }
  if (error instanceof EmbeddingError) return error.reason;
  return 'vector_store_unavailable';
}

function withDeadline<T>(
  timeoutMs: number,
  detail: string,
  run: () => Promise<T>,
  signal?: AbortSignal,
  onTimeout?: () => void
): Promise<T> {
  if (signal?.aborted) return Promise.reject(signal.reason);
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(
        detail === 'vector_store_timeout'
          ? new VectorStoreError(VECTOR_STORE_ERROR_CODES.timeout, '向量服务请求超时。')
          : new BindingProbeError(detail)
      );
      onTimeout?.();
    }, timeoutMs);
    onAbort = () => reject(signal?.reason);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
  return Promise.race([Promise.resolve().then(run), deadline]).finally(() => {
    if (timer) clearTimeout(timer);
    if (onAbort) signal?.removeEventListener('abort', onAbort);
  }) as Promise<T>;
}

function publicEntriesById(index: PolicyIndex): Map<string, FaqEntry> {
  return new Map(
    index.entries
      .filter((entry) => entry.access !== 'restricted')
      .map((entry) => [entry.id, entry])
  );
}

function validateInspection(
  inspection: VectorStoreBindingInspection,
  options: OnlinePolicyVectorRuntimeOptions
): { physicalName: string; fingerprint: string; publishId: string } {
  if (!inspection || typeof inspection !== 'object') {
    throw new BindingProbeError('vector_store_invalid_response');
  }
  if (!inspection.loaded) {
    throw new BindingProbeError('not_loaded');
  }
  verifySchema(inspection.schema, options.dimensions);
  verifyIndexResponse(inspection.index, options.target.index);
  if (!Array.isArray(inspection.rows)) {
    throw new BindingProbeError('vector_store_invalid_response');
  }
  const expectedIds = [...publicEntriesById(options.index).keys()].sort();
  const rows: Array<{ clauseId: string; vector: number[] }> = [];
  const seen = new Set<string>();
  for (const row of inspection.rows) {
    if (
      !row ||
      typeof row.id !== 'string' ||
      typeof row.publishId !== 'string' ||
      !Array.isArray(row.vector)
    ) {
      throw new BindingProbeError('invalid_row');
    }
    if (seen.has(row.id)) {
      throw new BindingProbeError('rows_mismatch');
    }
    seen.add(row.id);
    let stored: number[];
    try {
      stored = storageVectorOf(row.vector, options.dimensions);
    } catch {
      throw new BindingProbeError('invalid_row');
    }
    rows.push({ clauseId: row.id, vector: stored });
  }
  if (rows.length !== expectedIds.length) {
    throw new BindingProbeError('rows_mismatch');
  }
  const actualIds = rows.map((row) => row.clauseId).sort();
  if (actualIds.some((id, position) => id !== expectedIds[position])) {
    throw new BindingProbeError('rows_mismatch');
  }
  const identity = computePolicyPublishIdentity({
    formatVersion: POLICY_VECTOR_FORMAT_VERSION,
    encodingVersion: POLICY_VECTOR_ENCODING_VERSION,
    corpusVersion: options.index.version,
    corpusFingerprint: options.index.fingerprint,
    inputDigest: inputDigestOf(options.index),
    corpusSignature: corpusSignatureOf(options.index.entries),
    provider: POLICY_VECTOR_PROVIDER,
    model: options.model,
    dimensions: options.dimensions,
    target: options.target,
    rows
  });
  for (const row of inspection.rows) {
    // 远端行元数据保存完整指纹（与离线 sync 的 publish_id 口径一致）。
    if (row.publishId !== identity.fingerprint) {
      throw new BindingProbeError('fingerprint_mismatch');
    }
  }
  return {
    physicalName: identity.physicalName,
    fingerprint: identity.fingerprint,
    publishId: identity.publishId
  };
}

/**
 * 创建显式 Milvus 后端的只读在线绑定运行时。
 *
 * 启动探测与周期复核均在有限预算内以只读方式读取 Alias、物理集合元数据与公开行，
 * 通过当前语料身份指纹后才原子替换不可变绑定；失败只标记不可用并等待下一次复核。
 */
export function createOnlinePolicyVectorRuntime(
  options: OnlinePolicyVectorRuntimeOptions
): OnlinePolicyVectorRuntime {
  const now = options.now ?? (() => Date.now());
  const recheckIntervalMs = options.recheckIntervalMs ?? MILVUS_RECHECK_INTERVAL_MS;
  const bindingTtlMs = options.bindingTtlMs ?? MILVUS_BINDING_TTL_MS;
  const probeTimeoutMs = options.probeTimeoutMs ?? options.target.timeoutMs;
  const corpusVersion = options.index.version;
  const corpusSignature = corpusSignatureOf(options.index.entries);

  let started = false;
  let closed = false;
  let timer: NodeJS.Timeout | undefined;
  let current: PolicyVectorBindingView | undefined;
  let statusState: PolicyVectorRuntimeStatus['state'] = 'unverified';
  let lastFailure: { reason: string; detail: string } | undefined;
  let lastRecheckMs: number | undefined;
  let hasCompletedProbe = false;
  let probePromise: Promise<PolicyVectorBindingOutcome> | undefined;

  const status = (): PolicyVectorRuntimeStatus => ({
    state: statusState,
    backend: 'milvus',
    ...(current
      ? {
          binding: {
            physicalName: current.physicalName,
            publishId: current.publishId,
            indexType: current.indexType,
            verifiedAt: current.verifiedAt,
            expiresAt: current.expiresAt
          }
        }
      : {}),
    ...(lastFailure ? { reason: lastFailure.reason } : {}),
    ...(lastRecheckMs !== undefined ? { lastRecheckMs } : {})
  });

  const failure = (detail: string): PolicyVectorBindingOutcome => {
    const reason = policyVectorUnavailableReason(detail);
    lastFailure = { reason, detail };
    statusState = 'unavailable';
    return { ok: false, reason, detail };
  };

  const runProbe = async (): Promise<PolicyVectorBindingOutcome> => {
    const startedAt = performance.now();
    try {
      if (closed) throw new BindingProbeError('vector_store_closed');
      const inspected = await withDeadline(probeTimeoutMs, 'probe_timeout', async () => {
        const binding = await options.store.resolveBinding();
        if (!options.store.inspectBinding) {
          throw new BindingProbeError('inspection_unavailable');
        }
        const inspection = await options.store.inspectBinding(binding);
        return { binding, inspection };
      });
      const verified = validateInspection(inspected.inspection, options);
      if (inspected.binding.physicalName !== verified.physicalName) {
        throw new BindingProbeError('fingerprint_mismatch');
      }
      const verifiedAt = now();
      const verificationMs = Number((performance.now() - startedAt).toFixed(3));
      const binding: PolicyVectorBindingView = {
        physicalName: verified.physicalName,
        fingerprint: verified.fingerprint,
        publishId: verified.publishId,
        indexType: options.target.index.type,
        dimensions: options.dimensions,
        verifiedAt,
        expiresAt: verifiedAt + bindingTtlMs,
        verificationMs
      };
      current = binding;
      lastFailure = undefined;
      lastRecheckMs = verificationMs;
      statusState = 'verified';
      hasCompletedProbe = true;
      return { ok: true, binding };
    } catch (error) {
      current = undefined;
      const outcome = failure(detailFromError(error));
      hasCompletedProbe = true;
      return outcome;
    } finally {
      if (!closed) {
        // 探针耗时即使失败也记录为本次复核的实际耗时。
        const elapsed = Number((performance.now() - startedAt).toFixed(3));
        if (Number.isFinite(elapsed) && elapsed >= 0) lastRecheckMs = elapsed;
      }
    }
  };

  const probe = (): Promise<PolicyVectorBindingOutcome> => {
    if (probePromise) return probePromise;
    probePromise = runProbe().finally(() => {
      probePromise = undefined;
    });
    return probePromise;
  };

  const start = (): void => {
    if (started || closed) return;
    started = true;
    timer = setInterval(() => {
      probe().catch(() => undefined);
    }, recheckIntervalMs);
    timer.unref?.();
    probe().catch(() => undefined);
  };

  const stop = (): void => {
    if (timer) {
      clearInterval(timer);
      timer = undefined;
    }
  };

  const acquireRoundBinding = async (): Promise<PolicyVectorBindingOutcome> => {
    if (closed) return failure('vector_store_closed');
    if (!started) start();
    const currentTime = now();
    if (current && currentTime < current.expiresAt) {
      return { ok: true, binding: current };
    }
    if (current) {
      // 过期绑定不延期，也不在复核未完成时发起新查询。
      current = undefined;
      hasCompletedProbe = true;
      return failure('binding_expired');
    }
    if (!hasCompletedProbe) {
      const pending = probePromise ?? probe();
      return await pending;
    }
    return {
      ok: false,
      reason: lastFailure?.reason ?? policyVectorUnavailableReason('milvus_binding_unverified'),
      detail: lastFailure?.detail ?? 'milvus_binding_unverified'
    };
  };

  const search = async (
    binding: PolicyVectorBindingView,
    request: VectorStoreSearchRequest,
    control?: VectorStoreSearchControl
  ): Promise<VectorStoreSearchResult> => {
    if (closed) {
      throw new VectorStoreError(VECTOR_STORE_ERROR_CODES.closed, '向量存储已关闭。');
    }
    const timeout = control ? new AbortController() : undefined;
    const searchControl = control && timeout ? {
      ...control,
      signal: control.signal ? AbortSignal.any([control.signal, timeout.signal]) : timeout.signal
    } : undefined;
    try {
      return await withDeadline(
        options.target.timeoutMs,
        'vector_store_timeout',
        () => options.store.search({ physicalName: binding.physicalName }, request, searchControl),
        control?.signal,
        () => timeout?.abort()
      );
    } catch (error) {
      if (control?.signal?.aborted) throw error;
      if (error instanceof VectorStoreError) throw error;
      if (error instanceof BindingProbeError) {
        if (error.detail === 'vector_store_timeout') {
          throw new VectorStoreError(VECTOR_STORE_ERROR_CODES.timeout, '向量服务请求超时。');
        }
        throw new VectorStoreError(VECTOR_STORE_ERROR_CODES.unavailable, '向量服务暂时不可用。');
      }
      throw error instanceof VectorStoreError
        ? error
        : new VectorStoreError(VECTOR_STORE_ERROR_CODES.unavailable, '向量服务暂时不可用。');
    }
  };

  const invalidate = (detail: string): void => {
    current = undefined;
    hasCompletedProbe = true;
    failure(detail);
  };

  return {
    backend: 'milvus',
    corpusVersion,
    corpusSignature,
    dimensions: options.dimensions,
    start,
    stop,
    close: async () => {
      if (closed) return;
      closed = true;
      stop();
      await options.store.close();
    },
    status,
    acquireRoundBinding,
    checkNow: async () => {
      if (closed) return failure('vector_store_closed');
      if (!started) start();
      return await probe();
    },
    search,
    invalidate
  };
}

interface RoundScope {
  promise?: Promise<PolicyVectorBindingOutcome>;
}

const roundStore = new AsyncLocalStorage<RoundScope>();

/** 同一请求的多个政策问段或分路共享一份已确认绑定；未提供运行时时直接执行。 */
export async function withPolicyVectorRound<T>(
  runtime: OnlinePolicyVectorRuntime | undefined,
  run: () => Promise<T> | T
): Promise<T> {
  if (!runtime || roundStore.getStore()) {
    return await run();
  }
  return await roundStore.run({}, async () => await run());
}

async function resolveRoundBinding(
  runtime: OnlinePolicyVectorRuntime
): Promise<PolicyVectorBindingOutcome> {
  const scope = roundStore.getStore();
  if (!scope) return runtime.acquireRoundBinding();
  if (!scope.promise) scope.promise = runtime.acquireRoundBinding();
  return await scope.promise;
}

export interface OnlinePolicyVectorQueryOptions {
  readonly runtime: OnlinePolicyVectorRuntime;
  readonly embeddingClient: EmbeddingClient;
  readonly corpus: readonly FaqEntry[];
  readonly corpusVersion: string;
  readonly queries: readonly string[];
  readonly budget?: number;
  readonly serviceCircuits?: ServiceCircuits;
}

export interface OnlinePolicyVectorQueryOutcome {
  readonly candidates: RankedCandidate[][];
  readonly used: boolean;
  readonly reason?: string;
  readonly meta: OnlineVectorMeta;
}

async function encodeQueries(
  queries: readonly string[],
  client: EmbeddingClient,
  dimensions: number
): Promise<number[][]> {
  const vectors = await withUpstreamCall('query_embed', () => client.embed(queries));
  if (!Array.isArray(vectors) || vectors.length !== queries.length) {
    throw new EmbeddingError('invalid_response');
  }
  const checked: number[][] = [];
  for (const vector of vectors) {
    if (
      !Array.isArray(vector) ||
      vector.length !== client.dimensions ||
      vector.length !== dimensions ||
      vector.some((value) => typeof value !== 'number' || !Number.isFinite(value))
    ) {
      throw new EmbeddingError(vector.length === client.dimensions ? 'invalid_response' : 'dimension_mismatch');
    }
    checked.push([...vector]);
  }
  return checked;
}

function mapHitsToCandidates(
  hits: readonly VectorStoreHit[],
  publicById: ReadonlyMap<string, FaqEntry>,
  corpusVersion: string,
  budget: number
): RankedCandidate[] {
  if (!Array.isArray(hits) || hits.length > budget) {
    throw new VectorStoreError(VECTOR_STORE_ERROR_CODES.invalidResult, '向量搜索结果超出预算或结构不合法。');
  }
  const seen = new Set<string>();
  const candidates: RankedCandidate[] = [];
  for (const hit of hits) {
    if (
      !hit ||
      typeof hit.id !== 'string' ||
      typeof hit.score !== 'number' ||
      !Number.isFinite(hit.score) ||
      seen.has(hit.id)
    ) {
      throw new VectorStoreError(VECTOR_STORE_ERROR_CODES.invalidResult, '向量搜索结果不合法。');
    }
    seen.add(hit.id);
    const entry = publicById.get(hit.id);
    if (!entry) {
      throw new VectorStoreError(VECTOR_STORE_ERROR_CODES.invalidResult, '向量搜索结果包含未知或受限条款。');
    }
    // 与既有 Memory 业务口径一致：原始零分/负分保留在适配器，业务候选只采用正分。
    if (hit.score <= 0) continue;
    candidates.push({
      id: entry.id,
      title: entry.title,
      topic: entry.topic,
      excerpt: entry.excerpt,
      version: corpusVersion,
      score: Number(hit.score.toFixed(6)),
      strategy: 'vector'
    });
  }
  return candidates;
}

/**
 * 在已核验的 Milvus 物理绑定上执行一次政策向量召回。
 *
 * 调用前必须选定绑定；编码与搜索都按实际发起次数记录。任一编码、搜索或候选校验失败时
 * 整批返回空向量结果并撤销当前绑定，由调用方按既有 BM25 路线继续并保留证据核验。
 */
export async function searchOnlinePolicyVectors(
  options: OnlinePolicyVectorQueryOptions
): Promise<OnlinePolicyVectorQueryOutcome> {
  const queries = options.queries;
  const budget = options.budget ?? 10;
  let meta: OnlineVectorMeta = {
    backend: 'milvus',
    encodeCalls: 0,
    searchCalls: 0,
    result: 'skipped'
  };
  const empty = () => queries.map(() => []);
  if (options.corpusVersion !== options.runtime.corpusVersion ||
      corpusSignatureOf(options.corpus) !== options.runtime.corpusSignature) {
    meta = { ...meta, actualBackend: 'bm25', result: 'degraded', failure: 'corpus_mismatch' };
    return { candidates: empty(), used: false, reason: policyVectorUnavailableReason('corpus_mismatch'), meta };
  }
  const bindingOutcome = await resolveRoundBinding(options.runtime);
  if (!bindingOutcome.ok) {
    meta = { ...meta, actualBackend: 'bm25', result: 'degraded', failure: bindingOutcome.detail };
    return { candidates: empty(), used: false, reason: bindingOutcome.reason, meta };
  }
  const binding = bindingOutcome.binding;
  meta = {
    ...meta,
    bindingId: binding.publishId,
    indexType: binding.indexType,
    recheckMs: binding.verificationMs
  };
  const circuits = options.serviceCircuits;
  const caller = circuits ? currentServiceRequestSignal() : undefined;
  let vectors: number[][];
  let encodingStarted = false;
  try {
    caller?.throwIfAborted();
    // 无绑定按原流程先返回。已知开路或正在探测时无需付费编码，实际探测权在搜索前再领取。
    circuits?.rejectIfBlocked('milvus_search');
    encodingStarted = true;
    vectors = await encodeQueries(queries, options.embeddingClient, binding.dimensions);
    meta = { ...meta, encodeCalls: 1, encodedQueries: queries.length };
  } catch (error) {
    let reason = '向量适配器异常';
    if (error instanceof ServiceCircuitOpenError) reason = 'service_circuit_open';
    else if (caller?.aborted) reason = 'cancelled';
    else if (error instanceof EmbeddingError) reason = error.reason;
    if (encodingStarted && !(error instanceof ServiceCircuitOpenError)) {
      meta = { ...meta, encodeCalls: 1, encodedQueries: queries.length };
    }
    meta = { ...meta, actualBackend: 'bm25', result: 'degraded', failure: reason };
    return { candidates: empty(), used: false, reason, meta };
  }
  try {
    caller?.throwIfAborted();
    const searchBatch = (attempt: ServiceCircuitAttempt) =>
      searchVectorBatch(options, binding, vectors, budget, caller, (updates) => { meta = { ...meta, ...updates }; }, attempt);
    const candidates = vectors.length
      ? await executeWithServiceCircuit(circuits, 'milvus_search', searchBatch)
      : [];
    meta = {
      ...meta,
      candidateCount: candidates.reduce((sum, list) => sum + list.length, 0),
      actualBackend: 'milvus',
      result: 'ok'
    };
    return { candidates, used: true, meta };
  } catch (error) {
    const detail = caller?.aborted ? 'cancelled' : detailFromError(error);
    if (detail !== 'service_circuit_open' && detail !== 'cancelled') options.runtime.invalidate(detail);
    meta = {
      ...meta,
      actualBackend: 'bm25',
      result: 'degraded',
      failure: detail
    };
    return { candidates: empty(), used: false, reason: policyVectorUnavailableReason(detail), meta };
  }
}

async function searchVectorBatch(
  options: OnlinePolicyVectorQueryOptions,
  binding: PolicyVectorBindingView,
  vectors: readonly number[][],
  budget: number,
  caller: AbortSignal | undefined,
  update: (meta: Partial<OnlineVectorMeta>) => void,
  attempt: ServiceCircuitAttempt
): Promise<RankedCandidate[][]> {
  const started = performance.now();
  const hits: VectorStoreHit[][] = [];
  let searchCalls = 0;
  let outboundCount = 0;
  let settlement: ServiceCircuitSettlement = 'neutral';
  let mapping = false;
  const control = options.serviceCircuits
    ? { signal: caller, onOutbound: () => { outboundCount += 1; } }
    : undefined;
  try {
    for (const vector of vectors) {
      searchCalls += 1;
      const response = await options.runtime.search(binding, { vector, topK: budget }, control);
      if (!response || !Array.isArray(response.hits)) {
        throw new VectorStoreError(VECTOR_STORE_ERROR_CODES.invalidResponse, '向量搜索结果结构不合法。');
      }
      hits.push([...response.hits]);
    }
    mapping = true;
    update({ rawHitCount: hits.reduce((sum, list) => sum + list.length, 0) });
    const publicById = new Map(options.corpus.filter((entry) => entry.access !== 'restricted')
      .map((entry) => [entry.id, entry]));
    const candidates = hits.map((list) => mapHitsToCandidates(list, publicById, options.corpusVersion, budget));
    if (outboundCount > 0) settlement = 'success';
    return candidates;
  } catch (error) {
    if (mapping) update({ candidateCount: 0 });
    if (outboundCount > 0 && error instanceof VectorStoreError) {
      settlement = error.serviceSettlement ?? (error.code === VECTOR_STORE_ERROR_CODES.timeout ? 'failure' : 'neutral');
    }
    throw error;
  } finally {
    update({
      searchCalls: control ? outboundCount : searchCalls,
      ...(outboundCount > 0 || !control ? { searchMs: Number((performance.now() - started).toFixed(3)) } : {})
    });
    attempt.settle(caller?.aborted ? 'neutral' : settlement, outboundCount);
  }
}

/** 把在线向量阶段事实展开为允许列表内的标量追踪属性。 */
export function vectorTraceAttributes(meta: OnlineVectorMeta | undefined): Record<string, string | number> {
  if (!meta) return {};
  return {
    vectorBackend: meta.backend,
    vectorResult: meta.result,
    ...(meta.actualBackend ? { vectorActualBackend: meta.actualBackend } : {}),
    vectorEncodeCalls: meta.encodeCalls,
    vectorSearchCalls: meta.searchCalls,
    ...(meta.bindingId ? { vectorBinding: meta.bindingId } : {}),
    ...(meta.indexType ? { vectorIndexType: meta.indexType } : {}),
    ...(meta.encodedQueries !== undefined ? { vectorEncodedQueries: meta.encodedQueries } : {}),
    ...(meta.recheckMs !== undefined ? { vectorRecheckMs: meta.recheckMs } : {}),
    ...(meta.searchMs !== undefined ? { vectorSearchMs: meta.searchMs } : {}),
    ...(meta.rawHitCount !== undefined ? { vectorRawHits: meta.rawHitCount } : {}),
    ...(meta.candidateCount !== undefined ? { vectorCandidateCount: meta.candidateCount } : {}),
    ...(meta.failure ? { vectorFailure: meta.failure } : {})
  };
}
