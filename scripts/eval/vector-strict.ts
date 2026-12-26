import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { buildApp, type BuildAppOptions } from '../../src/server/app.js';
import { loadConfig, type AnswerCacheConfig, type ServerConfig } from '../../src/server/config.js';
import { POLICY_INDEX } from '../../src/server/faq/corpus.js';
import { buildPolicyVectorArtifact } from '../../src/server/faq/policy-vectors/build.js';
import {
  computePolicyPublishIdentity,
  storageVectorOf
} from '../../src/server/faq/policy-vectors/publish.js';
import type { PolicyVectorArtifact } from '../../src/server/faq/policy-vectors/types.js';
import {
  createOnlinePolicyVectorRuntime,
  type OnlinePolicyVectorRuntime,
  type OnlineVectorMeta
} from '../../src/server/faq/policy-vectors/online.js';
import { inputDigestOf } from '../../src/server/faq/policy-vectors/artifact.js';
import { corpusSignatureOf } from '../../src/server/faq/policy-vectors/runtime.js';
import {
  VECTOR_STORE_ERROR_CODES,
  VectorStoreError,
  type VectorStore,
  type VectorStoreBinding,
  type VectorStoreBindingInspection,
  type VectorStoreHit,
  type VectorStoreSearchResult
} from '../../src/server/faq/policy-vectors/store.js';
import { createMilvusVectorStore } from '../../src/server/faq/policy-vectors/milvus-store.js';
import {
  POLICY_VECTOR_ENCODING_VERSION,
  POLICY_VECTOR_FORMAT_VERSION,
  POLICY_VECTOR_PROVIDER
} from '../../src/server/faq/policy-vectors/types.js';
import type { EmbeddingClient } from '../../src/server/faq/vector.js';
import type { RetrievalObservation } from '../../src/server/chat/retrieval-route.js';
import type { IntentClassifier } from '../../src/server/chat/handoff.js';
import type { DeepSeekGenerator } from '../../src/server/deepseek/client.js';
import type { AnswerCacheStore } from '../../src/server/chat/answer-cache.js';
import { createRecordingTracer, type TraceRecord } from '../../src/server/tracing/index.js';
import { createPolicyEmbedding } from './promptfoo/policy-retrieval.js';

/**
 * 向量后端严格评测：同一固定样例对成功、故障、未执行与暖缓存分组报告。
 *
 * 默认 `fixture` 使用本地固定替身（模拟已发布物理集合），报告明确标注
 * `backendEvidence=stub`；只有 `service` 模式连接显式配置的本地 Milvus，
 * 并标注 `backendEvidence=service`。严格语义：所选 Milvus 不可用、版本失配
 * 或实际走了 Memory/BM25/缓存都不能计为后端成功；未进入向量阶段单列未执行。
 */

export type VectorStrictGroup =
  | 'milvus_success'
  | 'milvus_unavailable'
  | 'milvus_binding_mismatch'
  | 'bm25_only'
  | 'empty_candidates'
  | 'direct_answer'
  | 'warm_cache';

export type VectorStrictResult = 'passed' | 'failed' | 'not_executed';

export interface VectorStrictGroupSpec {
  readonly group: VectorStrictGroup;
  readonly expected: VectorStrictResult;
  readonly vectorRequired: boolean;
  readonly requireEmpty?: boolean;
}

export const VECTOR_STRICT_GROUPS: readonly VectorStrictGroupSpec[] = [
  { group: 'milvus_success', expected: 'passed', vectorRequired: true },
  { group: 'milvus_unavailable', expected: 'failed', vectorRequired: false },
  { group: 'milvus_binding_mismatch', expected: 'failed', vectorRequired: false },
  { group: 'bm25_only', expected: 'not_executed', vectorRequired: false },
  { group: 'empty_candidates', expected: 'passed', vectorRequired: true, requireEmpty: true },
  { group: 'direct_answer', expected: 'not_executed', vectorRequired: false },
  { group: 'warm_cache', expected: 'not_executed', vectorRequired: false }
];

export interface VectorStrictObservation {
  readonly httpStatus: number;
  readonly status: string;
  readonly route?: string;
  readonly degraded?: boolean;
  readonly vector?: OnlineVectorMeta;
  readonly cacheHit: boolean;
  readonly directAnswer: boolean;
}

export interface VectorStrictClassification {
  readonly result: VectorStrictResult;
  readonly reason?: string;
  readonly executed: boolean;
  readonly actualBackend: 'milvus' | 'memory' | 'bm25' | 'none';
  readonly expected: VectorStrictResult;
  readonly matched: boolean;
}

export type VectorStrictInjection = 'unavailable' | 'fingerprint_mismatch' | 'empty';

export interface VectorStrictCaseResult {
  readonly caseId: string;
  readonly group: VectorStrictGroup;
  readonly selectedBackend: 'milvus';
  readonly actualBackend: 'milvus' | 'memory' | 'bm25' | 'none';
  readonly executed: boolean;
  readonly httpStatus: number;
  readonly responseStatus: string;
  readonly result: VectorStrictResult;
  readonly expected: VectorStrictResult;
  readonly matched: boolean;
  readonly injection?: VectorStrictInjection;
  readonly reason?: string;
  readonly vectorResult?: OnlineVectorMeta['result'];
  readonly vectorFailure?: string;
  readonly encodeCalls: number;
  readonly searchCalls: number;
}

export interface VectorStrictGroupSummary {
  readonly planned: number;
  readonly passed: number;
  readonly failed: number;
  readonly notExecuted: number;
  readonly reasons: string[];
}

export interface VectorStrictReport {
  readonly version: 'vector-strict-v1';
  readonly mode: 'fixture' | 'service';
  readonly backendEvidence: 'stub' | 'service';
  readonly selectedBackend: 'milvus';
  readonly cases: VectorStrictCaseResult[];
  readonly groups: Record<VectorStrictGroup, VectorStrictGroupSummary>;
  readonly totals: { planned: number; passed: number; failed: number; notExecuted: number };
  readonly mismatches: string[];
  readonly exitCode: 0 | 1;
}

const GROUP_SPEC_BY_NAME = new Map(VECTOR_STRICT_GROUPS.map((spec) => [spec.group, spec]));

function compareIds(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function compareHits(left: VectorStoreHit, right: VectorStoreHit): number {
  if (right.score !== left.score) return right.score - left.score;
  return left.id.localeCompare(right.id);
}

/**
 * 对单组观测套用严格判据。
 *
 * `passed` 只给真实执行并成功的 Milvus（含合法空候选）；故障样本记为 `failed`
 * 并保留稳定原因；BM25、直答与暖缓存等未进入向量阶段的样本记为 `not_executed`。
 */
export function classifyVectorStrictCase(
  group: VectorStrictGroup,
  observation: VectorStrictObservation
): VectorStrictClassification {
  const spec = GROUP_SPEC_BY_NAME.get(group);
  if (!spec) throw new Error('未知严格评测分组');
  const vector = observation.vector;
  const actualBackend = vector?.actualBackend ?? 'none';
  const executed = (vector?.searchCalls ?? 0) > 0;
  const build = (
    result: VectorStrictResult,
    reason?: string,
    matchedOverride?: boolean
  ): VectorStrictClassification => ({
    result,
    ...(reason ? { reason } : {}),
    executed,
    actualBackend,
    expected: spec.expected,
    matched: matchedOverride ?? result === spec.expected
  });

  if (spec.vectorRequired) {
    if (observation.directAnswer) return build('failed', 'direct_not_vector');
    if (observation.cacheHit) return build('failed', 'cache_not_vector');
    if (!vector || actualBackend !== 'milvus') {
      return build('failed', vector?.failure ?? 'vector_not_executed');
    }
    if (vector.result !== 'ok') return build('failed', vector.failure ?? 'vector_failed');
    if ((vector.searchCalls ?? 0) < 1) return build('failed', 'vector_search_missing');
    if ((vector.encodeCalls ?? 0) < 1) return build('failed', 'vector_encode_missing');
    if (observation.httpStatus !== 200) return build('failed', `http_${observation.httpStatus}`);
    if (spec.requireEmpty) {
      // 缺少候选计数说明未观测到完整搜索结算，不能视为合法空结果。
      if (typeof vector.candidateCount !== 'number') {
        return build('failed', 'candidate_count_missing');
      }
      if (vector.candidateCount !== 0) return build('failed', 'expected_empty_candidates');
    }
    return build('passed');
  }

  if (spec.expected === 'failed') {
    // 故障组必须观察到所选后端的真实故障；缓存、直答、无向量观测或意外成功
    // 都不能记为 passed，并保留不匹配以便非零退出。
    if (observation.cacheHit) return build('failed', 'cache_not_fault', false);
    if (observation.directAnswer) return build('failed', 'direct_not_fault', false);
    if (!vector) return build('failed', 'vector_not_reached', false);
    if (vector.result === 'ok') {
      return build('failed', 'unexpected_vector_success', false);
    }
    if (vector.result === 'degraded') {
      if (!vector.failure) return build('failed', 'fault_not_observed', false);
      if (group === 'milvus_binding_mismatch' && vector.failure !== 'fingerprint_mismatch') {
        return build('failed', vector.failure, false);
      }
      if (group === 'milvus_unavailable' && vector.failure === 'fingerprint_mismatch') {
        return build('failed', vector.failure, false);
      }
      return build('failed', vector.failure, true);
    }
    if (vector.result === 'skipped') {
      return build('failed', vector.failure ?? 'vector_not_executed', false);
    }
    return build('failed', vector.failure ?? 'vector_not_executed', false);
  }

  // 未执行组：只有确实没有向量调用且业务路径符合预期才算未执行；
  // 意外成功执行向量同样不得记为 passed，须以失败和不匹配暴露。
  if (vector?.result === 'ok' && executed) {
    return build('failed', 'unexpected_vector_execution', false);
  }
  if ((vector?.searchCalls ?? 0) > 0 || (vector?.encodeCalls ?? 0) > 0) {
    return build('failed', 'unexpected_vector_calls', false);
  }
  if (group === 'warm_cache') {
    return observation.cacheHit ? build('not_executed', 'cache_hit') : build('failed', 'cache_not_hit');
  }
  if (group === 'direct_answer') {
    return observation.directAnswer
      ? build('not_executed', 'direct_answer')
      : build('failed', 'direct_not_taken');
  }
  if (observation.route !== 'bm25' || observation.degraded) {
    return build('failed', 'bm25_not_observed');
  }
  return build('not_executed', 'bm25_only');
}

type StubOutcome =
  | 'ok'
  | 'empty'
  | 'unavailable'
  | 'fingerprint_mismatch'
  | 'search_timeout';

export interface FixtureMilvusOptions {
  readonly artifact: PolicyVectorArtifact;
  readonly index: typeof POLICY_INDEX;
  readonly target: NonNullable<ServerConfig['milvusVector']>;
  readonly outcome: StubOutcome;
}

const STUB_SCHEMA_FIELDS = [
  {
    name: 'clause_id',
    description: '公开条款 ID',
    data_type: 'VarChar',
    is_primary_key: true,
    type_params: { max_length: 128 }
  },
  {
    name: 'publish_id',
    description: '发布身份摘要',
    data_type: 'VarChar',
    type_params: { max_length: 128 }
  },
  {
    name: 'vector',
    description: '公开条款向量',
    data_type: 'FloatVector',
    type_params: { dim: 0 }
  }
];

function stubSchema(dimensions: number): unknown {
  return {
    schema: {
      fields: STUB_SCHEMA_FIELDS.map((field) => {
        if (field.name === 'vector') {
          return { ...field, type_params: { dim: dimensions } };
        }
        return { ...field };
      })
    }
  };
}

function stubIndex(target: NonNullable<ServerConfig['milvusVector']>): unknown {
  return {
    indexes: [
      {
        field_name: 'vector',
        index_name: 'vector_idx',
        index_type: target.index.type,
        metric_type: target.index.metricType,
        params:
          target.index.type === 'HNSW'
            ? { M: target.index.m, efConstruction: target.index.efConstruction }
            : {}
      }
    ]
  };
}

function scoreOf(left: readonly number[], right: readonly number[]): number {
  if (left.length !== right.length) return 0;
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

/**
 * 构造只读 Milvus 协议替身，供严格评测的 fixture 模式与故障注入使用。
 * 返回的 store 明确是合成替身，绝不冒充真实服务。
 */
export function createFixtureMilvusStore(options: FixtureMilvusOptions): VectorStore {
  const { artifact, index, target, outcome } = options;
  const dimensions = artifact.dimensions;
  const rows = artifact.rows
    .map((row): { clauseId: string; vector: number[] } => ({
      clauseId: row.clauseId,
      vector: storageVectorOf(row.vector, dimensions)
    }))
    .sort((left: { clauseId: string }, right: { clauseId: string }) =>
      compareIds(left.clauseId, right.clauseId));
  const identity = computePolicyPublishIdentity({
    formatVersion: POLICY_VECTOR_FORMAT_VERSION,
    encodingVersion: POLICY_VECTOR_ENCODING_VERSION,
    corpusVersion: index.version,
    corpusFingerprint: index.fingerprint,
    inputDigest: inputDigestOf(index),
    corpusSignature: corpusSignatureOf(index.entries),
    provider: POLICY_VECTOR_PROVIDER,
    model: artifact.model,
    dimensions,
    target,
    rows
  });
  const binding: VectorStoreBinding = { physicalName: identity.physicalName };
  const storedRows = rows.map((row: { clauseId: string; vector: number[] }) => ({
    id: row.clauseId,
    // 故障注入：同版指纹不符，应被在线绑定核验拒绝。
    publishId: outcome === 'fingerprint_mismatch' ? 'pub_' + '0'.repeat(16) : identity.fingerprint,
    vector: row.vector
  }));
  const inspection: VectorStoreBindingInspection = {
    schema: stubSchema(dimensions),
    index: stubIndex(target),
    loaded: true,
    rows: storedRows
  };
  return {
    backend: 'milvus',
    async resolveBinding() {
      if (outcome === 'unavailable') {
        throw new VectorStoreError(VECTOR_STORE_ERROR_CODES.unavailable, '合成远端不可用');
      }
      return binding;
    },
    async inspectBinding() {
      return inspection;
    },
    async search(_binding, request): Promise<VectorStoreSearchResult> {
      if (outcome === 'search_timeout') {
        throw new VectorStoreError(VECTOR_STORE_ERROR_CODES.timeout, '合成搜索超时');
      }
      if (outcome === 'empty') return { hits: [] };
      const hits: VectorStoreHit[] = rows
        .map((row: { clauseId: string; vector: number[] }) => ({
          id: row.clauseId,
          score: scoreOf(request.vector, row.vector)
        }))
        .filter((hit: VectorStoreHit) => hit.score > 0)
        .sort(compareHits)
        .slice(0, request.topK);
      return { hits };
    },
    async close() {
      return undefined;
    }
  };
}

function fixtureGenerator(): DeepSeekGenerator {
  return {
    generate: async ({ candidates }) => {
      const target = candidates.find((candidate) => candidate.faqId === 'faq-exchange-window') ?? candidates[0];
      if (!target) return { status: 'insufficient_evidence' };
      return {
        status: 'answered',
        faqId: target.faqId,
        evidenceQuote: target.excerpt.slice(0, 20),
        answer: '换货期限固定答复。'
      };
    }
  };
}

export interface VectorStrictOptions {
  readonly mode?: 'fixture' | 'service';
  readonly env?: NodeJS.ProcessEnv;
  /** 仅测试使用：替换 fixture 嵌入向量，保持同维度固定输入。 */
  readonly embedding?: EmbeddingClient;
}

interface FixtureBundle {
  readonly embedding: EmbeddingClient;
  readonly artifact: PolicyVectorArtifact;
  readonly target: NonNullable<ServerConfig['milvusVector']>;
}

async function createFixtureBundle(embeddingOverride?: EmbeddingClient): Promise<FixtureBundle> {
  const embedding = embeddingOverride ?? createPolicyEmbedding();
  const artifact = await buildPolicyVectorArtifact({
    index: POLICY_INDEX,
    client: embedding,
    outputPath: 'unused.json'
  });
  const target: NonNullable<ServerConfig['milvusVector']> = {
    address: 'http://127.0.0.1:19530',
    database: 'shopcare_policy',
    alias: 'shopcare_policy_vectors',
    collectionPrefix: 'shopcare_policy_',
    timeoutMs: 2000,
    index: { type: 'FLAT', metricType: 'COSINE' },
    username: 'shopcare_vector_reader',
    password: 'reader-secret-123456'
  };
  return { embedding, artifact, target };
}

const FIXED_QUESTION = '换货期限是多久？';

/** 只从追踪白名单允许的字段重建向量观测；缺失或非法值不补造。 */
function traceVectorMeta(attributes: Record<string, unknown>): OnlineVectorMeta | undefined {
  const result = attributes.vectorResult;
  if (result !== 'ok' && result !== 'degraded' && result !== 'skipped') return undefined;
  const toCount = (value: unknown): number => {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
    return 0;
  };
  const backend = attributes.vectorBackend === 'milvus' ? 'milvus' : 'memory';
  const actual = attributes.vectorActualBackend;
  const actualBackend =
    actual === 'milvus' || actual === 'memory' || actual === 'bm25' || actual === 'none'
      ? actual
      : undefined;
  return {
    backend,
    ...(actualBackend ? { actualBackend } : {}),
    ...(typeof attributes.vectorBinding === 'string' ? { bindingId: attributes.vectorBinding } : {}),
    ...(attributes.vectorIndexType === 'FLAT' || attributes.vectorIndexType === 'HNSW'
      ? { indexType: attributes.vectorIndexType }
      : {}),
    ...(typeof attributes.vectorRecheckMs === 'number' ? { recheckMs: attributes.vectorRecheckMs } : {}),
    ...(typeof attributes.vectorSearchMs === 'number' ? { searchMs: attributes.vectorSearchMs } : {}),
    encodeCalls: toCount(attributes.vectorEncodeCalls),
    ...(typeof attributes.vectorEncodedQueries === 'number'
      ? { encodedQueries: attributes.vectorEncodedQueries }
      : {}),
    searchCalls: toCount(attributes.vectorSearchCalls),
    ...(typeof attributes.vectorRawHits === 'number' ? { rawHitCount: attributes.vectorRawHits } : {}),
    ...(typeof attributes.vectorCandidateCount === 'number'
      ? { candidateCount: attributes.vectorCandidateCount }
      : {}),
    result,
    ...(typeof attributes.vectorFailure === 'string' ? { failure: attributes.vectorFailure } : {})
  };
}
const DIRECT_QUESTION = '退货期限是多久？';
const HEADERS = { host: 'eval.shopcare.test', origin: 'http://eval.shopcare.test' };

function cacheConfig(): AnswerCacheConfig {
  return {
    enabled: true,
    url: 'redis://fixture-cache',
    ttlMs: 600_000,
    timeoutMs: 50,
    namespace: 'vector-strict'
  };
}

function memoryCacheStore(): AnswerCacheStore {
  const seed = new Map<string, string>();
  return {
    get: async (key) => seed.get(key),
    set: async (key, value) => {
      seed.set(key, value);
    }
  };
}

async function createCaseApp(
  group: VectorStrictGroup,
  bundle: FixtureBundle,
  options: VectorStrictOptions
): Promise<{
  app: ReturnType<typeof buildApp>;
  runtime?: OnlinePolicyVectorRuntime;
  records: TraceRecord[];
  routes: RetrievalObservation[];
  injection?: VectorStrictInjection;
}> {
  const records: TraceRecord[] = [];
  const routes: RetrievalObservation[] = [];
  const tracer = createRecordingTracer({ sink: { record: (record) => records.push(record) } });
  let groupInjection: VectorStrictInjection | undefined;
  if (group === 'milvus_unavailable') groupInjection = 'unavailable';
  else if (group === 'milvus_binding_mismatch') groupInjection = 'fingerprint_mismatch';
  else if (group === 'empty_candidates') groupInjection = 'empty';
  let runtime: OnlinePolicyVectorRuntime | undefined;
  if (options.mode === 'service') {
    let config: ServerConfig | undefined;
    try {
      config = loadConfig({ ...options.env, POLICY_VECTOR_BACKEND: 'milvus' });
    } catch {
      config = undefined;
    }
    if (config?.milvusVector) {
      const baseStore = createMilvusVectorStore({ config: config.milvusVector });
      // 逐组独立在真实服务上注入故障或合法空结果：不可用、绑定失配、合法空
      // 都从已配置的本地 Milvus 派生，正例组保持原样真实执行。
      let store: VectorStore = baseStore;
      if (groupInjection === 'unavailable') {
        store = {
          ...baseStore,
          resolveBinding: async () => {
            throw new VectorStoreError(
              VECTOR_STORE_ERROR_CODES.unavailable,
              '真实注入远端不可用'
            );
          }
        };
      } else if (groupInjection === 'fingerprint_mismatch') {
        store = {
          backend: baseStore.backend,
          resolveBinding: () => baseStore.resolveBinding(),
          inspectBinding: async (binding) => {
            if (!baseStore.inspectBinding) {
              throw new VectorStoreError(
                VECTOR_STORE_ERROR_CODES.unavailable,
                '真实只读身份缺少核验接口'
              );
            }
            const inspected = await baseStore.inspectBinding(binding);
            return {
              ...inspected,
              rows: inspected.rows.map((row, index) => {
                if (index === 0) return { ...row, publishId: `pub_${'0'.repeat(16)}` };
                return row;
              })
            };
          },
          search: (binding, request) => baseStore.search(binding, request),
          close: () => baseStore.close()
        };
      } else if (groupInjection === 'empty') {
        store = {
          backend: baseStore.backend,
          resolveBinding: () => baseStore.resolveBinding(),
          inspectBinding: (binding) => {
            if (!baseStore.inspectBinding) {
              throw new VectorStoreError(
                VECTOR_STORE_ERROR_CODES.unavailable,
                '真实只读身份缺少核验接口'
              );
            }
            return baseStore.inspectBinding(binding);
          },
          search: async (binding, request) => {
            // 真实执行一次 Milvus 查询后按合法空结果返回，保持实际后端与调用数与证据。
            await baseStore.search(binding, request);
            return { hits: [] };
          },
          close: () => baseStore.close()
        };
      }
      runtime = createOnlinePolicyVectorRuntime({
        store,
        target: config.milvusVector,
        index: POLICY_INDEX,
        model: bundle.embedding.model,
        dimensions: bundle.embedding.dimensions,
        recheckIntervalMs: 60_000
      });
    }
  } else {
    const outcome: StubOutcome =
      groupInjection ?? 'ok';
    const store = createFixtureMilvusStore({
      artifact: bundle.artifact,
      index: POLICY_INDEX,
      target: bundle.target,
      outcome
    });
    runtime = createOnlinePolicyVectorRuntime({
      store,
      target: bundle.target,
      index: POLICY_INDEX,
      model: bundle.embedding.model,
      dimensions: bundle.embedding.dimensions,
      recheckIntervalMs: 60_000
    });
  }
  const strategy = group === 'bm25_only' ? 'bm25' : 'vector';
  const config: ServerConfig = {
    chatMode: 'deepseek',
    deepseekApiKey: 'fixture-key',
    policyAnswerChain: 'simplified',
    retrievalStrategy: strategy,
    rerankEnabled: false,
    policyPreclassificationEnabled: group === 'direct_answer',
    ...(group === 'direct_answer' ? { directAnswer: { enabled: true } } : {}),
    ...(group === 'warm_cache' ? { answerCache: cacheConfig() } : {}),
    databasePath: ':memory:'
  };
  const store = group === 'warm_cache' ? memoryCacheStore() : undefined;
  const appOptions: BuildAppOptions = {
    config,
    handoffClassifier: { classify: async () => 'policy' } satisfies IntentClassifier,
    generate: fixtureGenerator(),
    embeddingClient: bundle.embedding,
    ...(runtime ? { onlinePolicyVectorRuntime: runtime } : {}),
    ...(store ? { answerCacheStore: store } : {}),
    observeRoute: (event) => {
      routes.push(event);
    },
    tracer,
    rateLimit: { limit: 100_000, windowMs: 60_000 }
  };
  const app = buildApp(appOptions);
  return { app, runtime, records, routes, ...(groupInjection ? { injection: groupInjection } : {}) };
}

async function runStrictGroup(
  group: VectorStrictGroup,
  bundle: FixtureBundle,
  options: VectorStrictOptions
): Promise<VectorStrictCaseResult> {
  const { app, runtime, records, routes, injection } = await createCaseApp(group, bundle, options);
  try {
    const question = group === 'direct_answer' ? DIRECT_QUESTION : FIXED_QUESTION;
    if (group === 'warm_cache') {
      // 第一条请求用于建立真实缓存条目；只考察第二条请求的命中事实。
      const warm = await app.inject({
        method: 'POST',
        url: '/api/chat',
        headers: HEADERS,
        payload: { question }
      });
      if (warm.statusCode !== 200) {
        return {
          caseId: `${group}-1`,
          group,
          selectedBackend: 'milvus',
          actualBackend: 'none',
          executed: false,
          httpStatus: warm.statusCode,
          responseStatus: 'warmup_failed',
          result: 'failed',
          expected: 'not_executed',
          matched: false,
          ...(injection ? { injection } : {}),
          reason: `warmup_http_${warm.statusCode}`,
          encodeCalls: 0,
          searchCalls: 0
        };
      }
      records.length = 0;
      routes.length = 0;
    }
    const response = await app.inject({
      method: 'POST',
      url: '/api/chat',
      headers: HEADERS,
      payload: { question }
    });
    const parsed = response.json<{ status?: string }>();
    const observation = routes.at(-1);
    const record = records.at(-1);
    const spans = record?.spans ?? [];
    const cacheHit = spans.some(
      (span) => span.name === 'cache.lookup' && span.attributes.decision === 'hit'
    );
    const directAnswer = spans.some(
      (span) => span.name === 'direct.answer' && span.attributes.decision === 'direct'
    );
    const vectorSpan = spans.find((span) => span.name === 'retrieval.candidates');
    // 直答/暖缓存路径的向量事实写在请求级记录；普通检索取 retrieval Span。
    let rootVectorMeta: OnlineVectorMeta | undefined;
    if (vectorSpan) rootVectorMeta = traceVectorMeta(vectorSpan.attributes);
    else if (record) rootVectorMeta = traceVectorMeta(record.attributes);
    const effectiveVector = observation?.vector ?? rootVectorMeta;
    const classified = classifyVectorStrictCase(group, {
      httpStatus: response.statusCode,
      status: parsed.status ?? `http_${response.statusCode}`,
      ...(observation?.route ? { route: observation.route } : {}),
      ...(observation ? { degraded: observation.degraded } : {}),
      ...(effectiveVector ? { vector: effectiveVector } : {}),
      cacheHit,
      directAnswer
    });
    return {
      caseId: `${group}-1`,
      group,
      selectedBackend: 'milvus',
      actualBackend: classified.actualBackend,
      executed: classified.executed,
      httpStatus: response.statusCode,
      responseStatus: parsed.status ?? `http_${response.statusCode}`,
      result: classified.result,
      expected: classified.expected,
      matched: classified.matched,
      ...(injection ? { injection } : {}),
      ...(classified.reason ? { reason: classified.reason } : {}),
      ...(effectiveVector ? { vectorResult: effectiveVector.result } : {}),
      ...(effectiveVector?.failure ? { vectorFailure: effectiveVector.failure } : {}),
      encodeCalls: effectiveVector?.encodeCalls ?? 0,
      searchCalls: effectiveVector?.searchCalls ?? 0
    };
  } finally {
    await app.close();
    if (runtime) await runtime.close();
  }
}

/** 运行全部固定严格评测组；fixture 模式不加载真实 SDK、不连接任何远端服务。 */
export async function runVectorStrictEvaluation(
  options: VectorStrictOptions = {}
): Promise<VectorStrictReport> {
  const mode = options.mode ?? 'fixture';
  const bundle = await createFixtureBundle(options.embedding);
  const cases: VectorStrictCaseResult[] = [];
  // 顺序执行，避免共享替身与缓存相互影响；每组独立应用实例。
  for (const spec of VECTOR_STRICT_GROUPS) {
    cases.push(await runStrictGroup(spec.group, bundle, { ...options, mode }));
  }
  const groups = Object.fromEntries(
    VECTOR_STRICT_GROUPS.map((spec) => [
      spec.group,
      { planned: 0, passed: 0, failed: 0, notExecuted: 0, reasons: [] as string[] }
    ])
  ) as Record<VectorStrictGroup, VectorStrictGroupSummary>;
  const reasonsByGroup = new Map<VectorStrictGroup, Set<string>>();
  for (const entry of cases) {
    const summary = groups[entry.group];
    (summary as { planned: number }).planned += 1;
    if (entry.result === 'passed') (summary as { passed: number }).passed += 1;
    if (entry.result === 'failed') (summary as { failed: number }).failed += 1;
    if (entry.result === 'not_executed') (summary as { notExecuted: number }).notExecuted += 1;
    if (entry.reason) {
      const set = reasonsByGroup.get(entry.group) ?? new Set<string>();
      set.add(entry.reason);
      reasonsByGroup.set(entry.group, set);
    }
  }
  for (const [group, reasons] of reasonsByGroup) {
    (groups[group] as { reasons: string[] }).reasons = [...reasons].sort();
  }
  const totals = cases.reduce(
    (accumulator, entry) => ({
      planned: accumulator.planned + 1,
      passed: accumulator.passed + (entry.result === 'passed' ? 1 : 0),
      failed: accumulator.failed + (entry.result === 'failed' ? 1 : 0),
      notExecuted: accumulator.notExecuted + (entry.result === 'not_executed' ? 1 : 0)
    }),
    { planned: 0, passed: 0, failed: 0, notExecuted: 0 }
  );
  const mismatches = cases.filter((entry) => !entry.matched).map((entry) => entry.caseId);
  return {
    version: 'vector-strict-v1',
    mode,
    backendEvidence: mode === 'service' ? 'service' : 'stub',
    selectedBackend: 'milvus',
    cases,
    groups,
    totals,
    mismatches,
    exitCode: mismatches.length > 0 ? 1 : 0
  };
}

export interface VectorStrictCliOptions {
  readonly mode: 'fixture' | 'service';
  readonly out?: string;
}

export function parseVectorStrictArgs(argv: readonly string[]): VectorStrictCliOptions {
  let mode: 'fixture' | 'service' = 'fixture';
  let out: string | undefined;
  for (const arg of argv) {
    if (arg.startsWith('--mode=')) {
      const value = arg.slice('--mode='.length);
      if (value !== 'fixture' && value !== 'service') {
        throw new Error('--mode 只支持 fixture 或 service');
      }
      mode = value;
    } else if (arg.startsWith('--out=')) {
      const value = arg.slice('--out='.length);
      if (!value) throw new Error('--out 需要文件路径');
      out = value;
    } else {
      throw new Error('未知参数（已脱敏）');
    }
  }
  return { mode, ...(out ? { out } : {}) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const options = parseVectorStrictArgs(process.argv.slice(2));
    const report = await runVectorStrictEvaluation({ mode: options.mode });
    const serialized = `${JSON.stringify(report, null, 2)}\n`;
    if (options.out) writeFileSync(options.out, serialized, 'utf8');
    process.stdout.write(serialized);
    process.exitCode = report.exitCode;
  } catch (error) {
    const message = error instanceof Error ? error.message : '严格评测执行失败（已脱敏）';
    process.stderr.write(`向量严格评测失败：${message}\n`);
    process.exitCode = 1;
  }
}
