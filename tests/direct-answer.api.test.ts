import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/server/app';
import {
  answerChatQuestion,
  decideDirectAnswer
} from '../src/server/policy/answer-question';
import type {
  DeepSeekGeneration,
  DeepSeekGenerator,
  EvidenceCandidate
} from '../src/server/deepseek/client';
import type { IntentClassifier } from '../src/server/chat/handoff';
import { FAQ_CORPUS, FAQ_CORPUS_VERSION } from '../src/server/faq/corpus';
import type { EmbeddingClient } from '../src/server/faq/vector';
import type { RerankClient, RerankResult } from '../src/server/faq/hybrid';
import {
  createRecordingTracer,
  type SupportTracer,
  type TraceRecord
} from '../src/server/tracing';
import type { ChatResponse } from '../src/shared/chat';

const returnWindow = FAQ_CORPUS.find((entry) => entry.id === 'faq-return-window')!;
const directAnswer = { enabled: true };

const embeddingClient: EmbeddingClient = {
  model: 'test-embedding',
  dimensions: 4,
  embed: vi.fn(async (inputs) => inputs.map(() => [1, 0, 0, 0]))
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

function rerankWith(score: (document: string) => number): RerankClient {
  return {
    model: 'test-reranker',
    rank: async (_query, documents) =>
      documents.map(
        (document, index): RerankResult => ({ index, relevance: score(document) })
      )
  };
}

function recording() {
  const records: TraceRecord[] = [];
  return { records, tracer: createRecordingTracer({ sink: { record: (r) => records.push(r) } }) };
}

function span(record: TraceRecord, name: string) {
  return record.spans.find((item) => item.name === name);
}

function findSpan(records: TraceRecord[], name: string) {
  return records.map((record) => span(record, name)).find((item) => item !== undefined);
}

function directReason(records: TraceRecord[]) {
  return findSpan(records, 'direct.answer')?.attributes.reason;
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

function buildTestApp(options: {
  generate: DeepSeekGenerator;
  rerankClient?: RerankClient;
  tracer?: SupportTracer;
  directAnswer?: { enabled: boolean } | null;
  classifier?: IntentClassifier;
}) {
  return buildApp({
    config: {
      chatMode: 'deepseek',
      deepseekApiKey: 'sk-test',
      retrievalStrategy: 'rrf-rerank',
      policyAnswerChain: 'simplified',
      rerankEnabled: true,
      directAnswer:
        options.directAnswer === null ? undefined : (options.directAnswer ?? { enabled: true }),
      databasePath: ':memory:'
    },
    rerankClient: options.rerankClient ?? rerankWith(() => 0.9),
    embeddingClient,
    generate: options.generate,
    ...(options.classifier ? { handoffClassifier: options.classifier } : {}),
    ...(options.tracer ? { tracer: options.tracer } : {})
  });
}

async function askHttp(
  question: string,
  options: {
    generate?: DeepSeekGenerator;
    rerankClient?: RerankClient;
    tracer?: SupportTracer;
    directAnswer?: { enabled: boolean } | null;
    classifier?: IntentClassifier;
  } = {}
) {
  const generate = options.generate ?? generator();
  const app = buildTestApp({ ...options, generate });
  try {
    const response = await app.inject({ method: 'POST', url: '/api/chat', payload: { question } });
    return { statusCode: response.statusCode, body: response.json() as ChatResponse, generate };
  } finally {
    await app.close();
  }
}

describe('已审核问法直答', () => {
  it('HTTP 命中时返回冻结答复与出处，检索、精排和生成调用为零', async () => {
    const { records, tracer } = recording();
    const generate = generator();
    const rerankClient: RerankClient = {
      model: 'test-reranker',
      rank: vi.fn(async () => [])
    };
    const { body } = await askHttp('退货期限是多久？', { generate, rerankClient, tracer });

    expect(body).toMatchObject({
      status: 'answered',
      mode: 'direct',
      answer: returnWindow.answer,
      source: { id: returnWindow.id, version: FAQ_CORPUS_VERSION }
    });
    expect(generate.generate).not.toHaveBeenCalled();
    expect(rerankClient.rank).not.toHaveBeenCalled();
    expect(embeddingClient.embed).not.toHaveBeenCalled();
    expect(findSpan(records, 'retrieval.candidates')).toBeUndefined();
    expect(directReason(records)).toBe('direct_selected');
    expect(findSpan(records, 'direct.answer')?.attributes.decision).toBe('direct');
  });

  it('SSE 与 HTTP 共用分流，命中时终态同样为零模型调用', async () => {
    const generate = generator();
    const app = buildTestApp({ generate });
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/api/chat/stream',
        headers: { accept: 'text/event-stream' },
        payload: { question: '退货期限是多久？' }
      });
      const events = parseSse(response.body);
      const final = events.find((event) => event.type === 'final');
      expect(final?.response).toMatchObject({
        mode: 'direct',
        source: { id: returnWindow.id }
      });
      expect(events.some((event) => event.type === 'stage' && event.stage === 'direct.answer')).toBe(true);
      expect(events.some((event) => event.type === 'stage' && event.stage === 'retrieval.candidates')).toBe(false);
      expect(generate.generate).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('句末标点、大小写与首尾空白差异仍命中', () => {
    const decision = decideDirectAnswer(' 退货期限是多久. ', [returnWindow], directAnswer);
    expect(decision).toMatchObject({ direct: true, reason: 'direct_selected' });
  });

  it('数字、个案和附加诉求被保留，不按相近问法直答', async () => {
    const { records, tracer } = recording();
    const generate = generator();
    await askHttp('我收到货14天后还能退货嘛？', { generate, tracer });
    expect(generate.generate).toHaveBeenCalledTimes(1);
    expect(directReason(records)).toBe('direct_not_matched');

    const appended = decideDirectAnswer(
      '退货期限是多久？顺便告诉我退款什么时候到账',
      FAQ_CORPUS,
      directAnswer
    );
    expect(appended.direct).toBe(false);
    expect(appended.reason).toBe('direct_not_matched');
  });

  it('政策背景下的转人工诉求先按交接意图处理', async () => {
    const { records, tracer } = recording();
    const generate = generator();
    const rerankClient: RerankClient = {
      model: 'test-reranker',
      rank: vi.fn(async () => [])
    };
    const classifier: IntentClassifier = {
      classify: vi.fn(async (): Promise<'handoff'> => 'handoff')
    };
    const { body } = await askHttp('退货期限我已经知道了，帮我转人工', {
      generate,
      rerankClient,
      tracer,
      classifier
    });

    expect(body.status).toBe('handoff');
    expect(body).toMatchObject({ outcome: 'session_required', message: expect.stringContaining('领取示例订单') });
    expect(generate.generate).not.toHaveBeenCalled();
    expect(rerankClient.rank).not.toHaveBeenCalled();
    expect(findSpan(records, 'retrieval.candidates')).toBeUndefined();
    expect(findSpan(records, 'chat.route')?.attributes.capability).toBe('handoff');
  });

  it('同主题高分也不改变直答判断，非冻结问法继续走生成', async () => {
    const { records, tracer } = recording();
    const generate = generator();
    await askHttp('无理由退货几天内有效？', {
      generate,
      rerankClient: rerankWith(() => 0.999),
      tracer
    });
    expect(generate.generate).toHaveBeenCalledTimes(1);
    expect(directReason(records)).toBe('direct_not_matched');
  });

  it('绑定条款通不过语料版本检查时不直答', async () => {
    const { records, tracer } = recording();
    const trace = tracer.start({ route: 'chat' });
    const generate = generator();
    const response = await answerChatQuestion('退货期限是多久？', {
      mode: 'deepseek',
      strategy: 'rrf-rerank',
      answerChain: 'simplified',
      rerankEnabled: true,
      rerankClient: rerankWith(() => 0.9),
      embeddingClient,
      generate,
      directAnswer,
      candidateEvidenceContext: { corpusVersion: '2020-01-01' },
      trace
    });
    trace.end();

    expect(response.status).toBe('insufficient_evidence');
    expect(directReason(records)).toBe('direct_clause_unavailable');
  });

  it('服务端关闭直答时继续走生成，用于对照评测', async () => {
    const { records, tracer } = recording();
    const generate = generator();
    await askHttp('退货期限是多久？', { generate, tracer, directAnswer: null });
    expect(generate.generate).toHaveBeenCalledTimes(1);
    expect(findSpan(records, 'direct.answer')).toBeUndefined();
    expect(decideDirectAnswer('退货期限是多久？', FAQ_CORPUS, undefined).reason).toBe(
      'direct_disabled'
    );
  });

  it('直接调用业务用例时也可关闭直答', async () => {
    const generate = generator();
    const response = await answerChatQuestion('退货期限是多久？', {
      mode: 'deepseek',
      strategy: 'rrf-rerank',
      answerChain: 'simplified',
      rerankEnabled: true,
      rerankClient: rerankWith(() => 0.9),
      embeddingClient,
      generate
    });
    expect(response.status).toBe('answered');
    expect(generate.generate).toHaveBeenCalledTimes(1);
  });
});
