import type { RankedCandidate } from './bm25.js';
import { redactAddressInfo, redactPii } from '../guardrails/redact.js';

const SILICONFLOW_RERANK_URL = 'https://api.siliconflow.cn/v1/rerank';
const DEFAULT_RERANK_MODEL = 'BAAI/bge-reranker-v2-m3';
const DEFAULT_TIMEOUT_MS = 15_000;

/** RRF 平滑常数：避免排在首位的一条独大，保留多路共识。 */
const RRF_K = 60;

/**
 * 倒数排名融合：按条款 ID 合并多路候选，同一条款只占一个名次。
 *
 * 分数只用于当前区分，融合排名由各路名次决定；结果的 strategy 统一标为 rrf，
 * version 取自调用方传入的语料版本，便于评测和出处核对。
 */
export function reciprocalRankFusion(
  lists: readonly (readonly RankedCandidate[])[],
  version: string,
  budget = 10
): RankedCandidate[] {
  const scores = new Map<string, { score: number; candidate: RankedCandidate }>();
  for (const list of lists) {
    list.forEach((candidate, index) => {
      const contribution = 1 / (RRF_K + index + 1);
      const existing = scores.get(candidate.id);
      if (existing) {
        existing.score += contribution;
        return;
      }
      scores.set(candidate.id, {
        score: contribution,
        candidate: {
          ...candidate,
          version,
          strategy: 'rrf',
          score: 0
        }
      });
    });
  }

  const fused = [...scores.values()].map(({ score, candidate }) => ({
    ...candidate,
    score: Number(score.toFixed(8))
  }));
  fused.sort((left, right) => {
    if (right.score !== left.score) {
      return right.score - left.score;
    }
    return left.id.localeCompare(right.id);
  });
  return fused.slice(0, Math.max(0, budget));
}

export interface RerankResult {
  index: number;
  relevance: number;
}

/** 可替换的重排适配器接口；后续可换硅基流动托管重排或其它实现。 */
export interface RerankClient {
  readonly model: string;
  rank(query: string, documents: readonly string[]): Promise<RerankResult[]>;
}

export interface SiliconFlowRerankOptions {
  apiKey: string;
  model?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

/** 创建硅基流动 Rerank 适配器；查询先脱敏，Key 只进服务端请求头。 */
export function createSiliconFlowRerank(options: SiliconFlowRerankOptions): RerankClient {
  const model = options.model ?? DEFAULT_RERANK_MODEL;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const doFetch = options.fetchImpl ?? fetch;

  return {
    model,
    rank: async (query, documents) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await doFetch(SILICONFLOW_RERANK_URL, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${options.apiKey}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            model,
            query: redactAddressInfo(redactPii(query)),
            documents: [...documents],
            top_n: documents.length,
            return_documents: false
          }),
          signal: controller.signal
        });
        if (!response.ok) {
          throw new Error(`rerank_http_${response.status}`);
        }
        const body = (await response.json()) as {
          results?: Array<{ index?: number; relevance_score?: number }>;
        };
        return (body.results ?? [])
          .filter((row) => typeof row.index === 'number' && typeof row.relevance_score === 'number')
          .map((row) => ({ index: row.index!, relevance: row.relevance_score! }));
      } finally {
        clearTimeout(timer);
      }
    }
  };
}

export interface RerankOutcome {
  candidates: RankedCandidate[];
  /** 重排是否真正执行成功；失败时上层必须把整条路线记为降级。 */
  applied: boolean;
  /** 失败原因；成功时不带此字段。 */
  reason?: string;
}

/**
 * 对有限候选重排；输入输出的条款 ID、原文和版本保持不变。
 *
 * 明确返回执行状态，不靠"顺序是否变化"推断成功：候选截断或原本同序
 * 都会让顺序不变，据此判断会把重排失败误记为完整执行。
 * 失败时保留融合排序的前 budget 个，回答可用但路线标记为降级。
 */
export async function rerankCandidates(
  query: string,
  candidates: readonly RankedCandidate[],
  client: RerankClient,
  budget = 5
): Promise<RerankOutcome> {
  if (candidates.length === 0) {
    return { candidates: [], applied: true };
  }
  const limited = candidates.slice(0, Math.max(1, budget));
  try {
    const ranked = await client.rank(
      query,
      limited.map((candidate) => candidate.excerpt)
    );
    if (ranked.length === 0) {
      return {
        candidates: limited,
        applied: false,
        reason: '重排服务返回空结果'
      };
    }
    const byIndex = new Map(ranked.map((row) => [row.index, row.relevance]));
    const reordered = limited
      .map((candidate, index) => ({
        candidate,
        relevance: byIndex.get(index) ?? 0
      }))
      .sort((left, right) => {
        if (right.relevance !== left.relevance) {
          return right.relevance - left.relevance;
        }
        // 未给出分数的候选维持原相对顺序，避免无依据地提前。
        return limited.indexOf(left.candidate) - limited.indexOf(right.candidate);
      })
      .map((entry) => entry.candidate);
    return { candidates: reordered, applied: true };
  } catch (error) {
    const reason = error instanceof Error ? error.message : '重排服务异常';
    return { candidates: limited, applied: false, reason };
  }
}
