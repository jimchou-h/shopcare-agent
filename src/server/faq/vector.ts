import type { FaqEntry } from './corpus/build.js';
import { redactAddressInfo, redactPii } from '../guardrails/redact.js';
import type { RankedCandidate } from './bm25.js';

/** 硅基流动 Embeddings 官方端点。Key 只进服务端请求头，不进入客户端资源。 */
const SILICONFLOW_EMBEDDINGS_URL = 'https://api.siliconflow.cn/v1/embeddings';
const DEFAULT_EMBEDDING_MODEL = 'BAAI/bge-large-zh-v1.5';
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
  readonly model: string;
  readonly dimensions: number;
  embed(inputs: readonly string[]): Promise<number[][]>;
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
}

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
  const dimensions = options.dimensions ?? 1024;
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
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await doFetch(SILICONFLOW_EMBEDDINGS_URL, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${options.apiKey}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            model,
            // 与检索侧共用脱敏边界：个人信息与地址原文不得离开服务端。
            input: inputs.map((text) => redactAddressInfo(redactPii(text))),
            encoding_format: 'float',
            ...(sendDimensions ? { dimensions } : {})
          }),
          signal: controller.signal
        });
        if (!response.ok) {
          const status = response.status;
          throw new EmbeddingError(
            status === 401 || status === 403
              ? 'auth'
              : status === 402 || status === 429
                ? 'quota'
                : 'unavailable'
          );
        }
        const body = (await response.json()) as {
          data?: Array<{ embedding?: number[]; index?: number }>;
        };
        const rows = [...(body.data ?? [])].sort(
          (left, right) => (left.index ?? 0) - (right.index ?? 0)
        );
        const vectors = rows.map((row) => row.embedding ?? []);
        if (vectors.length !== inputs.length || vectors.some((vector) => vector.length === 0)) {
          throw new EmbeddingError('invalid_response');
        }
        return vectors;
      } catch (error) {
        if (error instanceof EmbeddingError) {
          throw error;
        }
        if (error instanceof Error && error.name === 'AbortError') {
          throw new EmbeddingError('timeout');
        }
        throw new EmbeddingError('unavailable');
      } finally {
        clearTimeout(timer);
      }
    }
  };
}

/** 把条款的正文与问法拼成稳定的编码文本，确保构建与检索口径一致。 */
function entryText(entry: FaqEntry): string {
  return [entry.title, entry.topic, entry.excerpt, entry.answer, ...entry.questions].join(' ');
}

/** 构建期一次性把语料编码为向量，并记录模型、维度与语料版本。 */
export async function vectorIndex(
  entries: readonly FaqEntry[],
  version: string,
  client: EmbeddingClient
): Promise<VectorIndex> {
  const vectors = await client.embed(entries.map(entryText));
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
  const [queryVector] = await client.embed([question]);
  if (!queryVector) {
    throw new EmbeddingError('invalid_response');
  }
  if (queryVector.length !== client.dimensions || queryVector.length !== index.dimensions) {
    throw new EmbeddingError('dimension_mismatch');
  }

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
