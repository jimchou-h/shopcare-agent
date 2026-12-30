import { z } from 'zod';
import type { RankedCandidate } from './bm25.js';
import { redactPolicyText } from '../guardrails/redact.js';
import { ModelBudgetExhaustedError } from '../model-budget-error.js';
import {
  currentServiceRequestSignal,
  executeWithServiceCircuit,
  isServiceConnectionError,
  serviceCircuitHttpSettlement,
  ServiceCircuitOpenError,
  type ServiceCircuits,
  type ServiceCircuitSettlement
} from '../service-circuit.js';
import {
  elapsedMs,
  errorResult,
  httpStatusResult,
  recordUpstream,
  suppressUpstreamTiming,
  withUpstreamCall
} from '../tracing/timing.js';

const SILICONFLOW_RERANK_URL = 'https://api.siliconflow.cn/v1/rerank';
const DEFAULT_RERANK_MODEL = 'BAAI/bge-reranker-v2-m3';
const DEFAULT_TIMEOUT_MS = 15_000;
const rerankResponseSchema = z.object({
  results: z.array(z.unknown().refine((row) => row !== null && row !== undefined)).nullish()
});
const rerankRowSchema = z.object({ index: z.number(), relevance_score: z.number() });

/** 普通政策简化链路的精排输入上限。模型仍最多接收五条有效政策。 */
export const POLICY_RERANK_POOL = 10;

/** RRF 平滑常数：避免排在首位的一条独大，保留多路共识。 */
const RRF_K = 60;

/**
 * 倒数排名融合：按条款 ID 合并多路候选，同一条款只占一个名次。
 *
 * 分数只用于当前区分，融合排名由各路名次决定；结果的 strategy 统一标为 rrf，
 * version 取自调用方传入的语料版本，便于评测和出处核对。
 * 可选 weights 与 lists 一一对应（缺省均 1）；每表按条款 ID 保留首次出现，
 * 仅在全部贡献求和后再按预算截断，禁止先按问截断再融合。
 */
export function reciprocalRankFusion(
  lists: ReadonlyArray<readonly RankedCandidate[]>,
  version: string,
  budget = 10,
  weights: readonly number[] = []
): RankedCandidate[] {
  const scores = new Map<string, { score: number; candidate: RankedCandidate }>();
  lists.forEach((list, listIndex) => {
    const weight = weights[listIndex] ?? 1;
    const seen = new Set<string>();
    let rank = 0;
    for (const candidate of list) {
      if (seen.has(candidate.id)) continue;
      seen.add(candidate.id);
      rank += 1;
      const contribution = weight / (RRF_K + rank);
      const existing = scores.get(candidate.id);
      if (existing) {
        existing.score += contribution;
        continue;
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
    }
  });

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
  rank: (query: string, documents: readonly string[]) => Promise<RerankResult[]>;
}

export interface SiliconFlowRerankOptions {
  apiKey: string;
  model?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  serviceCircuits?: ServiceCircuits;
}

/** 创建硅基流动 Rerank 适配器；查询先脱敏，Key 只进服务端请求头。 */
export function createSiliconFlowRerank(options: SiliconFlowRerankOptions): RerankClient {
  const model = options.model ?? DEFAULT_RERANK_MODEL;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const doFetch = options.fetchImpl ?? fetch;

  return {
    model,
    rank: async (query, documents) => {
      const caller = options.serviceCircuits ? currentServiceRequestSignal() : undefined;
      if (caller?.aborted) {
        suppressUpstreamTiming();
        throw new Error('rerank_cancelled');
      }
      return executeWithServiceCircuit(options.serviceCircuits, 'rerank', async (attempt) => {
        const started = performance.now();
        let headersMs: number | undefined;
        let result: ReturnType<typeof errorResult> = 'ok';
        let timedOut = false;
        let settlement: ServiceCircuitSettlement = 'neutral';
        let outboundCount = 0;
        const controller = new AbortController();
        const timer = setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, timeoutMs);
        try {
          outboundCount = 1;
          const response = await doFetch(SILICONFLOW_RERANK_URL, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${options.apiKey}`,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({
              model,
              query: redactPolicyText(query),
              documents: [...documents],
              top_n: documents.length,
              return_documents: false
            }),
            signal: caller ? AbortSignal.any([caller, controller.signal]) : controller.signal
          });
          headersMs = elapsedMs(started);
          if (!response.ok) {
            result = httpStatusResult(response.status);
            settlement = serviceCircuitHttpSettlement(response.status);
            throw new Error(`rerank_http_${response.status}`);
          }
          const body = rerankResponseSchema.safeParse(await response.json());
          if (!body.success) {
            result = 'invalid_response';
            throw new Error('rerank_invalid_response');
          }
          const rows = body.data.results ?? [];
          const rankings = rows.flatMap((row) => {
            const parsed = rerankRowSchema.safeParse(row);
            return parsed.success ? [{ index: parsed.data.index, relevance: parsed.data.relevance_score }] : [];
          });
          if (rankings.length > 0 && rankings.length === rows.length &&
              new Set(rankings.map((row) => row.index)).size === rankings.length &&
              rankings.every((row) => Number.isInteger(row.index) && row.index >= 0 &&
                row.index < documents.length && Number.isFinite(row.relevance))) {
            settlement = 'success';
          }
          return rankings;
        } catch (error) {
          if (error instanceof ModelBudgetExhaustedError) {
            outboundCount = 0;
            result = 'budget_rejected';
          } else if (timedOut || isServiceConnectionError(error)) {
            settlement = 'failure';
          }
          if (result === 'ok') {
            result = timedOut ? 'timeout' : errorResult(error);
          }
          throw error;
        } finally {
          clearTimeout(timer);
          attempt.settle(caller?.aborted ? 'neutral' : settlement, outboundCount);
          if (caller?.aborted && outboundCount > 0) result = 'cancelled';
          recordUpstream({ headersMs, completeMs: elapsedMs(started), result });
        }
      });
    }
  };
}

export interface RerankOutcome {
  candidates: RankedCandidate[];
  /** 精排器按条款 ID 返回的原始分数；融合分数不得写入这里。 */
  scores: Record<string, number>;
  /** 实际拿到有效分数的条款数；用于区分完整打分与供应商漏分。 */
  scoredCount: number;
  /** 本轮实际请求精排的条款数。 */
  requestedCount: number;
  /** 精排前可供选择的条款总数；小于它说明只请求了 Top N。 */
  availableCount: number;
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
    return {
      candidates: [],
      scores: {},
      scoredCount: 0,
      requestedCount: 0,
      availableCount: 0,
      applied: true
    };
  }
  const limited = candidates.slice(0, Math.max(1, budget));
  const failure = (reason: string): RerankOutcome => ({
    candidates: limited,
    scores: {},
    scoredCount: 0,
    requestedCount: limited.length,
    availableCount: candidates.length,
    applied: false,
    reason
  });
  try {
    // 标记本次外呼为精排；缺适配器或空候选分支不会走到这里，不算已发出的调用。
    const ranked = await withUpstreamCall('rerank', () =>
      client.rank(
        query,
        limited.map((candidate) => candidate.excerpt)
      ));
    if (ranked.length === 0) {
      return failure('重排服务返回空结果');
    }
    const byIndex = new Map<number, number>();
    for (const row of ranked) {
      if (
        Number.isInteger(row.index) &&
        row.index >= 0 &&
        row.index < limited.length &&
        Number.isFinite(row.relevance)
      ) {
        byIndex.set(row.index, row.relevance);
      }
    }
    // 供应商漏分时不能把融合分数或 0 分冒充实测分数；无分候选按原顺序排在有分候选之后。
    const scored = new Map<string, number>();
    const reordered = limited
      .map((candidate, index) => {
        const relevance = byIndex.get(index);
        if (relevance !== undefined) {
          scored.set(candidate.id, relevance);
        }
        return { candidate, index, relevance };
      })
      .sort((left, right) => {
        if (left.relevance !== undefined && right.relevance !== undefined) {
          if (right.relevance !== left.relevance) {
            return right.relevance - left.relevance;
          }
        } else if (left.relevance !== undefined) {
          return -1;
        } else if (right.relevance !== undefined) {
          return 1;
        }
        return left.index - right.index;
      })
      .map((entry) => entry.candidate);
    return {
      candidates: reordered,
      scores: Object.fromEntries(scored),
      scoredCount: scored.size,
      requestedCount: limited.length,
      availableCount: candidates.length,
      applied: true
    };
  } catch (error) {
    if (error instanceof ServiceCircuitOpenError) return failure(error.message);
    return failure(error instanceof Error ? error.message : '重排服务异常');
  }
}
