import { z } from 'zod';
import type { BuildAppOptions } from '../../../src/server/app.js';
import { resolveDevelopmentEnvironment } from '../../../src/server/config.js';
import { createHandoffClassifier } from '../../../src/server/chat/handoff-classifier.js';
import {
  createDeepSeekClient,
  DEEPSEEK_ENDPOINT,
  DEFAULT_MODEL
} from '../../../src/server/deepseek/client.js';
import { createSiliconFlowEmbeddings } from '../../../src/server/faq/vector.js';
import { createSiliconFlowRerank } from '../../../src/server/faq/hybrid.js';

export const DEFAULT_EMBEDDING_MODEL = 'BAAI/bge-large-zh-v1.5';
export const DEFAULT_RERANK_MODEL = 'BAAI/bge-reranker-v2-m3';

const endpoints = {
  classification: DEEPSEEK_ENDPOINT,
  generation: DEEPSEEK_ENDPOINT,
  embedding: 'https://api.siliconflow.cn/v1/embeddings',
  rerank: 'https://api.siliconflow.cn/v1/rerank'
};
export type MeterRequestKind = 'classification' | 'generation' | 'embedding' | 'rerank';
type Kind = MeterRequestKind;
export interface MeterRequestObservation {
  kind: MeterRequestKind;
  model: string;
  ms: number;
  status: number;
  input?: number;
  output?: number;
}
interface Observation {
  kind: Kind;
  model: string;
  ms: number;
  status: number;
  input?: number;
  output?: number;
}

const tokens = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const usageSchema = z.object({
  usage: z.object({
    prompt_tokens: tokens.optional(),
    completion_tokens: tokens.optional(),
    total_tokens: tokens.optional()
  })
});

function recordUsage(row: Observation, payload: unknown) {
  const parsed = usageSchema.safeParse(payload);
  if (!parsed.success) return;
  const { usage } = parsed.data;
  // 分类与生成沿用 Langfuse 双字段口径。向量与精排没有生成输出，可采用总量。
  const retrieval = row.kind === 'embedding' || row.kind === 'rerank';
  const input = usage.prompt_tokens ?? (retrieval ? usage.total_tokens : undefined);
  const output = usage.completion_tokens ?? (retrieval ? 0 : undefined);
  if (input === undefined || output === undefined) return;
  row.input = input;
  row.output = output;
}

/** 每次任务新建，limit 是全轮剩余外呼数。只提供脱敏观测，不启用外部追踪。 */
export function createMeter(limit: number, environment?: NodeJS.ProcessEnv, upstream: typeof fetch = fetch) {
  if (!Number.isSafeInteger(limit) || limit < 0) throw new Error('invalid_request_limit');
  const requests: Observation[] = [];
  let denied = 0;

  function counted(kind: Kind, model: string): typeof fetch {
    return async (url, init) => {
      if (url !== endpoints[kind] || init?.method !== 'POST') throw new Error('unexpected_provider_route');
      // 必须在第一个 await 前占用额度；超时与重试都消耗实际发送次数。
      if (requests.length >= limit) {
        denied++;
        throw new Error('request_limit_reached');
      }
      const row: Observation = { kind, model, status: 0, ms: 0 };
      requests.push(row);
      const start = performance.now();
      try {
        const response = await upstream(url, { ...init, redirect: 'error' });
        row.status = response.status;
        try {
          const copy = response.clone();
          if (response.headers.get('content-type')?.includes('text/event-stream')) {
            for (const line of (await copy.text()).split(/\r?\n/)) {
              if (line.startsWith('data:') && line.slice(5).trim() !== '[DONE]') {
                recordUsage(row, JSON.parse(line.slice(5)));
              }
            }
          } else {
            recordUsage(row, await copy.json());
          }
        } catch {
          // 异常响应交由原适配器判定，缺失的计量字段不得补零。
        }
        return response;
      } finally {
        row.ms = Math.round(performance.now() - start);
      }
    };
  }

  function options(): BuildAppOptions {
    const env = environment ?? resolveDevelopmentEnvironment('.env');
    const apiKey = env.DEEPSEEK_API_KEY?.trim();
    const siliconKey = env.SILICONFLOW_API_KEY?.trim();
    if (env.CHAT_MODE !== 'deepseek' || !apiKey || !siliconKey) throw new Error('real_credentials_required');
    const vector = env.EMBEDDING_MODEL?.trim() || DEFAULT_EMBEDDING_MODEL;
    const rerank = env.RERANK_MODEL?.trim() || DEFAULT_RERANK_MODEL;
    // 只有合法的模型标识可进入报告；避免配置错位时把凭证当作模型名记录。
    for (const name of [vector, rerank]) {
      if (
        !/^[A-Za-z0-9._-]{1,64}\/[A-Za-z0-9._-]{1,96}$/.test(name) ||
        name.includes(apiKey) ||
        name.includes(siliconKey)
      ) throw new Error('invalid_retrieval_model');
    }
    return {
      config: {
        chatMode: 'deepseek',
        policyAnswerChain: 'simplified',
        retrievalStrategy: 'rrf-rerank',
        rerankEnabled: true,
        policyPreclassificationEnabled: true,
        databasePath: ':memory:'
      },
      handoffClassifier: createHandoffClassifier({
        apiKey,
        fetchImpl: counted('classification', DEFAULT_MODEL)
      }),
      generate: createDeepSeekClient({ apiKey, fetchImpl: counted('generation', DEFAULT_MODEL) }),
      embeddingClient: createSiliconFlowEmbeddings({
        apiKey: siliconKey,
        model: vector,
        fetchImpl: counted('embedding', vector)
      }),
      rerankClient: createSiliconFlowRerank({
        apiKey: siliconKey,
        model: rerank,
        fetchImpl: counted('rerank', rerank)
      })
    };
  }

  function snapshot() {
    let input = 0;
      let output = 0;
      let covered = 0;
    for (const row of requests) {
      if (row.input === undefined || row.output === undefined) continue;
      input += row.input;
      output += row.output;
      covered++;
    }
    return {
      calls: requests.length,
      input,
      output,
      covered,
      denied,
      requests: requests.map((row): MeterRequestObservation => ({ ...row }))
    };
  }
  return { options, snapshot };
}
