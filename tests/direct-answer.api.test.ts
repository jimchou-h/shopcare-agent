import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/server/app';
import { answerChatQuestion, decideDirectAnswer } from '../src/server/chat/answer-question';
import type {
  DeepSeekGeneration,
  DeepSeekGenerator,
  EvidenceCandidate
} from '../src/server/deepseek/client';
import { FAQ_CORPUS } from '../src/server/faq/corpus';
import type { EmbeddingClient } from '../src/server/faq/vector';
import type { RerankClient, RerankResult } from '../src/server/faq/hybrid';
import { createRecordingTracer, type SupportTracer, type TraceRecord } from '../src/server/tracing';
import type { ChatResponse } from '../src/shared/chat';

const returnWindow = FAQ_CORPUS.find((entry) => entry.id === 'faq-return-window')!;
const directAnswer = {
  enabled: true,
  multiTop1Min: 0.98,
  multiTop2Max: 0.4,
  singleMin: 0.98
};

const embeddingClient: EmbeddingClient = {
  model: 'test-embedding',
  dimensions: 4,
  embed: async (inputs) => inputs.map(() => [1, 0, 0, 0])
};

const validGeneration: DeepSeekGeneration = {
  status: 'answered',
  faqId: returnWindow.id,
  evidenceQuote: returnWindow.excerpt,
  answer: returnWindow.answer
};

function generator(): DeepSeekGenerator {
  return {
    generate: vi.fn(async (_input: { question: string; candidates: readonly EvidenceCandidate[] }) => validGeneration)
  };
}

function rerankWith(
  score: (document: string, index: number, documents: readonly string[]) => number,
  options: { throwError?: boolean; dropHigh?: boolean } = {}
): RerankClient {
  return {
    model: 'test-reranker',
    rank: async (_query, documents) => {
      if (options.throwError) {
        throw new Error('rerank_http_503');
      }
      const results: RerankResult[] = documents.map((document, index) => ({
        index,
        relevance: score(document, index, documents)
      }));
      return options.dropHigh ? results.filter((row) => row.relevance < 0.9) : results;
    }
  };
}

const highForReturnWindow = (document: string) =>
  document.includes('无理由退货申请') ? 0.99 : 0.1;

function recording() {
  const records: TraceRecord[] = [];
  return { records, tracer: createRecordingTracer({ sink: { record: (r) => records.push(r) } }) };
}

function span(record: TraceRecord, name: string) {
  return record.spans.find((item) => item.name === name);
}

function directReason(records: TraceRecord[]) {
  return span(records[0]!, 'direct.answer')?.attributes.reason;
}

function parseSse(body: string) {
  return body
    .split('\n\n')
    .map((block) =>
      block
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart())
        .join('\n')
        .trim()
    )
    .filter(Boolean)
    .map((data) => JSON.parse(data));
}

async function askHttp(
  question: string,
  rerankClient: RerankClient,
  generate = generator(),
  tracer?: SupportTracer
) {
  const app = buildApp({
    config: {
      chatMode: 'deepseek',
      deepseekApiKey: 'sk-test',
      retrievalStrategy: 'rrf-rerank',
      policyAnswerChain: 'simplified',
      rerankEnabled: true,
      directAnswer,
      databasePath: ':memory:'
    },
    rerankClient,
    embeddingClient,
    generate,
    ...(tracer ? { tracer } : {})
  });
  try {
    const response = await app.inject({ method: 'POST', url: '/api/chat', payload: { question } });
    return { statusCode: response.statusCode, body: response.json() as ChatResponse };
  } finally {
    await app.close();
  }
}

describe('精排后直答', () => {
  it('HTTP 命中时返回带出处答复且 DeepSeek 调用为零', async () => {
    const { records, tracer } = recording();
    const generate = generator();
    const { body } = await askHttp('退货期限是多久？', rerankWith(highForReturnWindow), generate, tracer);

    expect(body).toMatchObject({ status: 'answered', mode: 'direct', source: { id: returnWindow.id } });
    expect(generate.generate).not.toHaveBeenCalled();
    expect(directReason(records)).toBe('direct_selected');
    expect(span(records[0]!, 'direct.answer')?.attributes.decision).toBe('direct');
  });

  it('SSE 与 HTTP 共用分流，命中时同样不调用模型', async () => {
    const generate = generator();
    const app = buildApp({
      config: {
        chatMode: 'deepseek',
        deepseekApiKey: 'sk-test',
        retrievalStrategy: 'rrf-rerank',
        policyAnswerChain: 'simplified',
        rerankEnabled: true,
        directAnswer,
        databasePath: ':memory:'
      },
      rerankClient: rerankWith(highForReturnWindow),
      embeddingClient,
      generate
    });
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/api/chat/stream',
        headers: { accept: 'text/event-stream' },
        payload: { question: '退货期限是多久？' }
      });
      const events = parseSse(response.body);
      const final = events.find((event) => event.type === 'final');
      expect(final?.response).toMatchObject({ mode: 'direct', source: { id: returnWindow.id } });
      expect(events.some((event) => event.type === 'stage' && event.stage === 'direct.answer')).toBe(true);
      expect(generate.generate).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('真实单候选达到单候选门槛时直答', async () => {
    const { tracer, records } = recording();
    const generate = generator();
    const trace = tracer.start({ route: 'chat' });
    const response = await answerChatQuestion('退货期限是多久？', {
      mode: 'deepseek',
      strategy: 'rrf-rerank',
      answerChain: 'simplified',
      rerankEnabled: true,
      rerankClient: rerankWith(() => 0.99),
      embeddingClient,
      directAnswer,
      generate,
      corpus: [returnWindow],
      trace
    });
    trace.end();

    expect(response).toMatchObject({ status: 'answered', mode: 'direct', source: { id: returnWindow.id } });
    expect(generate.generate).not.toHaveBeenCalled();
    expect(directReason(records)).toBe('direct_selected');
  });

  it('低分时不直答，继续走生成', async () => {
    const { records, tracer } = recording();
    const generate = generator();
    await askHttp('退货期限是多久？', rerankWith(() => 0.5), generate, tracer);

    expect(generate.generate).toHaveBeenCalledTimes(1);
    expect(directReason(records)).toBe('direct_top1_below');
  });

  it('近分时不直答，继续走生成', async () => {
    const { records, tracer } = recording();
    const generate = generator();
    await askHttp(
      '退货期限是多久？',
      rerankWith((document) => (document.includes('无理由退货申请') ? 0.99 : 0.5)),
      generate,
      tracer
    );

    expect(generate.generate).toHaveBeenCalledTimes(1);
    expect(directReason(records)).toBe('direct_competitor_too_high');
  });

  it('供应商漏分或只请求 Top 1 时不满足直答条件', () => {
    const collected = {
      route: { actualRoute: 'rrf-rerank' as const },
      rerank: { applied: true, scoresById: {}, requestedCount: 1, availableCount: 1 },
      hardFilteredCandidateIds: [returnWindow.id],
      allowedEntryIds: [returnWindow.id]
    };
    expect(decideDirectAnswer('退货期限是多久？', [returnWindow], collected, directAnswer).reason).toBe(
      'direct_scores_missing'
    );
    expect(
      decideDirectAnswer(
        '退货期限是多久？',
        [returnWindow],
        {
          ...collected,
          rerank: { ...collected.rerank, scoresById: { [returnWindow.id]: 0.99 }, availableCount: 5 }
        },
        directAnswer
      ).reason
    ).toBe('direct_not_full_scoring');
  });

  it('个案问法即使高分也不直答', async () => {
    const { records, tracer } = recording();
    const generate = generator();
    await askHttp('我收到货14天后还能退货嘛？', rerankWith(highForReturnWindow), generate, tracer);

    expect(generate.generate).toHaveBeenCalledTimes(1);
    expect(directReason(records)).not.toBe('direct_selected');
  });

  it('精排降级时不直答', async () => {
    const { records, tracer } = recording();
    const generate = generator();
    await askHttp('退货期限是多久？', rerankWith(highForReturnWindow, { throwError: true }), generate, tracer);

    expect(generate.generate).toHaveBeenCalledTimes(1);
    expect(directReason(records)).toBe('direct_rerank_degraded');
  });
});
