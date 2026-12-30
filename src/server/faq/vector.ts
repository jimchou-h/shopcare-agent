import { z } from 'zod';
import type { FaqEntry } from './corpus/build.js';
import { redactPolicyText } from '../guardrails/redact.js';
import { ModelBudgetExhaustedError } from '../model-budget-error.js';
import type { RankedCandidate } from './bm25.js';
import {
  currentServiceRequestSignal,
  executeWithServiceCircuit,
  isServiceConnectionError,
  serviceCircuitHttpSettlement,
  type ServiceCircuits,
  type ServiceCircuitSettlement
} from '../service-circuit.js';
import {
  currentUpstreamOperation,
  elapsedMs,
  httpStatusResult,
  recordUpstream,
  suppressUpstreamTiming,
  withUpstreamCall,
  type UpstreamResult
} from '../tracing/timing.js';

/** 硅基流动 Embeddings 官方端点。Key 只进服务端请求头，不进入客户端资源。 */
const SILICONFLOW_EMBEDDINGS_URL = 'https://api.siliconflow.cn/v1/embeddings';
/** 导出默认配置供离线构建与校验复用，避免构建口径与在线检索漂移。 */
export const DEFAULT_EMBEDDING_MODEL = 'BAAI/bge-large-zh-v1.5';
export const DEFAULT_EMBEDDING_DIMENSIONS = 1024;
const DEFAULT_TIMEOUT_MS = 15_000;

export type EmbeddingFailureReason =
  | 'timeout'
  | 'auth'
  | 'quota'
  | 'unavailable'
  | 'invalid_response'
  | 'dimension_mismatch';

export class EmbeddingError extends Error {
  constructor(readonly reason: EmbeddingFailureReason) {
    super(`向量服务不可用：${reason}`);
    this.name = 'EmbeddingError';
  }
}

export interface EmbeddingFailure {
  reason: EmbeddingFailureReason;
}

/** 可替换的向量适配器接口：后续接入硅基流动向量库或其它服务只需换实现。 */
export interface EmbeddingClient {
  readonly provider?: 'siliconflow' | 'local';
  readonly model: string;
  readonly dimensions: number;
  embed: (inputs: readonly string[]) => Promise<number[][]>;
}

export interface VectorIndex {
  version: string;
  model: string;
  dimensions: number;
  entries: readonly FaqEntry[];
  /** 与 entries 一一对应的向量；构建期一次性生成，查询期只编码问题。 */
  vectors: readonly number[][];
}

export interface SiliconFlowEmbeddingsOptions {
  apiKey: string;
  model?: string;
  dimensions?: number;
  timeoutMs?: number;
  /** 测试注入的 fetch 替身；生产使用全局 fetch。 */
  fetchImpl?: typeof fetch;
  /** 应用装配才传入，离线构建保持原调用。 */
  serviceCircuits?: ServiceCircuits;
}

/** 供应商响应是外部输入：先按 schema 解成 unknown，再核对序号排列。 */
const embeddingResponseSchema = z.object({
  data: z
    .array(
      z.object({
        embedding: z.array(z.number()).optional(),
        index: z.number().int().nonnegative().optional()
      })
    )
    .optional()
});

/**
 * 创建硅基流动 Embeddings 适配器。
 *
 * 查询文本先经过既有脱敏链再发往第三方，Key 只写入 Authorization 头；
 * 上游超时、鉴权、额度和格式异常统一归类，供问答层降级与报告记录原因。
 */
export function createSiliconFlowEmbeddings(
  options: SiliconFlowEmbeddingsOptions
): EmbeddingClient {
  const model = options.model ?? DEFAULT_EMBEDDING_MODEL;
  // 多数硅基流动模型（如 BAAI/bge-large-zh-v1.5）维度由模型固定，不接受 dimensions 参数；
  // 带上会被 API 以 400 拒绝。默认按固定维度处理，只有显式配置时才传给上游。
  const dimensions = options.dimensions ?? DEFAULT_EMBEDDING_DIMENSIONS;
  const sendDimensions = options.dimensions !== undefined;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const doFetch = options.fetchImpl ?? fetch;

  return {
    model,
    dimensions,
    embed: async (inputs: readonly string[]) => {
      if (inputs.length === 0) {
        return [];
      }
      const operation = currentUpstreamOperation();
      const circuits = operation === 'query_embed' || operation === 'document_embed' ? options.serviceCircuits : undefined;
      const caller = circuits ? currentServiceRequestSignal() : undefined;
      if (caller?.aborted) {
        suppressUpstreamTiming();
        throw new EmbeddingError('unavailable');
      }
      return executeWithServiceCircuit(circuits, operation === 'document_embed' ? 'document_embed' : 'query_embed', async (attempt) => {
        // 单调时钟从真正调用前开始；响应头与正文完成分开记，缺测不留 0。
        const started = performance.now();
        let headersMs: number | undefined;
        let result: UpstreamResult = 'ok';
        let settlement: ServiceCircuitSettlement = 'neutral';
        let outboundCount = 0;
        let timedOut = false;
        const controller = new AbortController();
        const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
        try {
          outboundCount = 1;
          const response = await doFetch(SILICONFLOW_EMBEDDINGS_URL, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${options.apiKey}`,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({
              model,
              // 与检索侧共用脱敏边界：个人信息与地址原文不得离开服务端。
              input: inputs.map(redactPolicyText),
              encoding_format: 'float',
              ...(sendDimensions ? { dimensions } : {})
            }),
            signal: caller ? AbortSignal.any([caller, controller.signal]) : controller.signal
          });
          // fetch 解析即收到响应头；此后才开始读取正文。
          headersMs = elapsedMs(started);
          if (!response.ok) {
            const { status } = response;
            result = httpStatusResult(status);
            settlement = serviceCircuitHttpSettlement(status);
            if (status === 401 || status === 403) throw new EmbeddingError('auth');
            if (status === 402 || status === 429) throw new EmbeddingError('quota');
            throw new EmbeddingError('unavailable');
          }
          const body = embeddingResponseSchema.safeParse(await response.json());
          if (!body.success) {
            throw new EmbeddingError('invalid_response');
          }
          const rows = body.data.data ?? [];
          if (rows.length !== inputs.length) {
            throw new EmbeddingError('invalid_response');
          }
          // 序号是乱序响应唯一的绑定依据；缺失、重复、越界都不能按位置补零猜测。
          const seen = new Set<number>();
          for (const row of rows) {
            const { index } = row;
            if (
              index === undefined ||
              index >= inputs.length ||
              seen.has(index)
            ) {
              throw new EmbeddingError('invalid_response');
            }
            seen.add(index);
          }
          const vectors = new Array<number[]>(inputs.length);
          for (const row of rows) {
            vectors[row.index!] = row.embedding ?? [];
          }
          if (vectors.some((vector) => !vector || vector.length === 0)) {
            throw new EmbeddingError('invalid_response');
          }
          if (vectors.every((vector) => vector.length === dimensions)) settlement = 'success';
          return vectors;
        } catch (error) {
          if (error instanceof ModelBudgetExhaustedError) {
            outboundCount = 0;
            result = 'budget_rejected';
          } else if (timedOut || isServiceConnectionError(error)) {
            settlement = 'failure';
          }
          if (result === 'ok') {
            if (error instanceof EmbeddingError) result = error.reason;
            else result = error instanceof Error && error.name === 'AbortError' ? 'timeout' : 'unavailable';
          }
          if (error instanceof EmbeddingError) {
            throw error;
          }
          if (error instanceof Error && error.name === 'AbortError') {
            throw new EmbeddingError('timeout');
          }
          throw new EmbeddingError('unavailable');
        } finally {
          clearTimeout(timer);
          attempt.settle(caller?.aborted ? 'neutral' : settlement, outboundCount);
          if (caller?.aborted && outboundCount > 0) result = 'cancelled';
          // 正文读完（或失败）即结算 completeMs；结果只记稳定枚举。
          recordUpstream({ headersMs, completeMs: elapsedMs(started), result });
        }
      });
    }
  };
}

/**
 * 把条款的正文与问法拼成稳定的编码文本，确保构建与检索口径一致。
 *
 * 拼接顺序是制品 `encodingVersion` 的一部分：调整这里必须提升编码版本并重建。
 * 构建期与在线检索期共用本函数，避免两处口径漂移。
 */
export function entryText(entry: FaqEntry): string {
  return [entry.title, entry.topic, entry.excerpt, entry.answer, ...entry.questions].join(' ');
}

/** 构建期一次性把语料编码为向量，并记录模型、维度与语料版本。 */
export async function vectorIndex(
  entries: readonly FaqEntry[],
  version: string,
  client: EmbeddingClient
): Promise<VectorIndex> {
  // 标记本次外呼为文档编码；本地索引命中不会走到这里，也就不算远程调用。
  const vectors = await withUpstreamCall('document_embed', () =>
    client.embed(entries.map(entryText)));
  if (vectors.length !== entries.length) {
    throw new EmbeddingError('invalid_response');
  }
  for (const vector of vectors) {
    if (vector.length !== client.dimensions) {
      throw new EmbeddingError('dimension_mismatch');
    }
  }
  return { version, model: client.model, dimensions: client.dimensions, entries, vectors };
}

function cosine(left: readonly number[], right: readonly number[]): number {
  if (left.length !== right.length) {
    throw new EmbeddingError('dimension_mismatch');
  }
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (let i = 0; i < left.length; i += 1) {
    dot += left[i]! * right[i]!;
    leftNorm += left[i]! * left[i]!;
    rightNorm += right[i]! * right[i]!;
  }
  if (leftNorm === 0 || rightNorm === 0) {
    return 0;
  }
  return dot / (Math.sqrt(leftNorm) * Math.sqrt(rightNorm));
}

/** 在内存索引上按单个查询向量精确余弦检索；结构与 BM25 一致。 */
function rankByVector(queryVector: readonly number[], index: VectorIndex, budget: number): RankedCandidate[] {
  const candidates: RankedCandidate[] = [];
  for (let i = 0; i < index.entries.length; i += 1) {
    const entry = index.entries[i]!;
    const score = cosine(queryVector, index.vectors[i]!);
    if (score <= 0) {
      continue;
    }
    candidates.push({
      id: entry.id,
      title: entry.title,
      topic: entry.topic,
      excerpt: entry.excerpt,
      version: index.version,
      score: Number(score.toFixed(6)),
      strategy: 'vector'
    });
  }
  candidates.sort((left, right) => {
    if (right.score !== left.score) {
      return right.score - left.score;
    }
    return left.id.localeCompare(right.id);
  });
  return candidates.slice(0, Math.max(0, budget));
}

/**
 * 在内存向量索引上做精确余弦检索。
 *
 * 小语料下比近似向量库更准、无需额外服务；候选结构与 BM25 一致，
 * 便于 RRF 融合与评测按同一口径核对出处。
 */
export async function vectorRetrieve(
  question: string,
  index: VectorIndex,
  client: EmbeddingClient,
  budget = 10
): Promise<RankedCandidate[]> {
  // 只编码本轮问题，标记与文档编码分开；预计算命中时这里仍是一次真实外呼。
  const [queryVector] = await withUpstreamCall('query_embed', () =>
    client.embed([question]));
  if (!queryVector) {
    throw new EmbeddingError('invalid_response');
  }
  if (queryVector.length !== client.dimensions || queryVector.length !== index.dimensions) {
    throw new EmbeddingError('dimension_mismatch');
  }
  return rankByVector(queryVector, index, budget);
}

/**
 * 一次批量请求编码两个不同实际查询，并分别独立召回。
 *
 * 适配器按供应商返回的 index 稳定绑定输入位置；这里核对条数、顺序维度与数值，
 * 任一异常整批抛出 EmbeddingError，由调用方按 BM25 降级，绝不拆成两次请求。
 * 返回列表与输入问题按位置一一对应。
 */
export async function vectorRetrieveBatch(
  questions: readonly string[],
  index: VectorIndex,
  client: EmbeddingClient,
  budget = 10
): Promise<RankedCandidate[][]> {
  if (questions.length === 0) return [];
  // 与单查询共用 query_embed 预算口径：一次外呼，不编码任何文档。
  const vectors = await withUpstreamCall('query_embed', () => client.embed(questions));
  if (!Array.isArray(vectors) || vectors.length !== questions.length) {
    throw new EmbeddingError('invalid_response');
  }
  for (const vector of vectors) {
    if (
      !Array.isArray(vector) ||
      vector.length !== client.dimensions ||
      vector.length !== index.dimensions ||
      vector.some((value) => typeof value !== 'number' || !Number.isFinite(value))
    ) {
      throw new EmbeddingError(vector.length === client.dimensions ? 'invalid_response' : 'dimension_mismatch');
    }
  }
  return vectors.map((vector) => rankByVector(vector, index, budget));
}
