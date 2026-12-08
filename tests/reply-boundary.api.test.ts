import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/server/app';
import type {
  DeepSeekGeneration,
  DeepSeekGenerator,
  EvidenceCandidate
} from '../src/server/deepseek/client';
import { FAQ_CORPUS } from '../src/server/faq/corpus';
import type { EmbeddingClient } from '../src/server/faq/vector';
import type { RerankClient } from '../src/server/faq/hybrid';
import {
  createRecordingTracer,
  type SupportTracer,
  type TraceRecord
} from '../src/server/tracing';
import type { ChatResponse } from '../src/shared/chat';

const windowEntry = FAQ_CORPUS.find((entry) => entry.id === 'faq-exchange-window')!;
const validGeneration: DeepSeekGeneration = {
  status: 'answered',
  faqId: windowEntry.id,
  evidenceQuote: windowEntry.excerpt,
  answer: windowEntry.answer
};

const config = {
  chatMode: 'deepseek' as const,
  deepseekApiKey: 'sk-test',
  retrievalStrategy: 'rrf-rerank' as const,
  policyAnswerChain: 'simplified' as const,
  rerankEnabled: true,
  databasePath: ':memory:'
};

const embeddingClient: EmbeddingClient = {
  model: 'test-embedding',
  dimensions: 4,
  embed: async (inputs) => inputs.map(() => [1, 0, 0, 0])
};
const rerankClient: RerankClient = {
  model: 'test-reranker',
  rank: async (_query, documents) => documents.map((_document, index) => ({ index, relevance: 0.9 - index * 0.01 }))
};

function generatorFor(generation: DeepSeekGeneration | Error): DeepSeekGenerator {
  return {
    generate: vi.fn(async (_input: { question: string; candidates: readonly EvidenceCandidate[] }) => {
      if (generation instanceof Error) {
        throw generation;
      }
      return generation;
    })
  };
}

function recording() {
  const records: TraceRecord[] = [];
  return { records, tracer: createRecordingTracer({ sink: { record: (r) => records.push(r) } }) };
}

function findSpan(records: TraceRecord[], name: string) {
  return records
    .map((record) => record.spans.find((item) => item.name === name))
    .find((item) => item !== undefined);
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

function buildTestApp(generate: DeepSeekGenerator, tracer?: SupportTracer) {
  return buildApp({
    config,
    generate,
    embeddingClient,
    rerankClient,
    ...(tracer ? { tracer } : {})
  });
}

async function askHttp(generation: DeepSeekGeneration | Error, tracer?: SupportTracer) {
  const generate = generatorFor(generation);
  const app = buildTestApp(generate, tracer);
  try {
    const response = await app.inject({
      method: 'POST',
      url: '/api/chat',
      payload: { question: '换货期限是多久？' }
    });
    return { statusCode: response.statusCode, body: response.json() as ChatResponse, generate };
  } finally {
    await app.close();
  }
}

async function askSse(generation: DeepSeekGeneration | Error) {
  const generate = generatorFor(generation);
  const app = buildTestApp(generate);
  try {
    const response = await app.inject({
      method: 'POST',
      url: '/api/chat/stream',
      headers: { accept: 'text/event-stream' },
      payload: { question: '换货期限是多久？' }
    });
    return { events: parseSse(response.body), generate };
  } finally {
    await app.close();
  }
}

describe('正式 C 的答复边界复验', () => {
  it('模型主动拒答给出依据不足提示，不复用预置答复', async () => {
    const { records, tracer } = recording();
    const { body, generate } = await askHttp(
      { status: 'insufficient_evidence' },
      tracer
    );
    expect(body.status).toBe('insufficient_evidence');
    if (body.status === 'insufficient_evidence') {
      expect(body.message).toContain('现有政策依据不足');
      expect(body.message).not.toContain(windowEntry.answer);
    }
    expect(generate.generate).toHaveBeenCalledTimes(1);
    expect(findSpan(records, 'generation.answer')?.attributes.generationReasonCode).toBe(
      'model_insufficient_evidence'
    );
  });

  it('政策未说明所问细节时返回固定说明', async () => {
    const { body } = await askHttp({
      status: 'insufficient_evidence',
      reason: 'policy_detail_not_specified'
    });
    expect(body.status).toBe('insufficient_evidence');
    if (body.status === 'insufficient_evidence') {
      expect(body.message).toContain('没有说明你问的这个细节');
    }
  });

  it('非法引文返回核验失败提示，不复用预置答复', async () => {
    const { records, tracer } = recording();
    const { body, generate } = await askHttp(
      {
        status: 'answered',
        faqId: 'faq-not-in-corpus',
        evidenceQuote: windowEntry.excerpt,
        answer: windowEntry.answer
      },
      tracer
    );
    expect(body.status).toBe('insufficient_evidence');
    if (body.status === 'insufficient_evidence') {
      expect(body.message).toContain('引用未能通过核验');
      expect(body.message).not.toContain(windowEntry.answer);
    }
    expect(generate.generate).toHaveBeenCalledTimes(1);
    const generation = findSpan(records, 'generation.answer');
    expect(generation?.attributes.generationReasonCode).toBe('citation_validation_failed');
    expect(generation?.attributes.validationProblem).toBe('unknown_candidate');
  });

  it('词面数字冲突只作诊断，合法引用仍正常作答', async () => {
    const { records, tracer } = recording();
    const { body } = await askHttp(
      {
        ...validGeneration,
        answer: '签收后 30 天内（含第 30 天）可申请换货。'
      },
      tracer
    );
    expect(body).toMatchObject({ status: 'answered', mode: 'generated' });
    expect(findSpan(records, 'generation.answer')?.attributes.validationDiagnostics).toContain(
      'fact_mismatch'
    );
  });

  it('出站正文脱敏后仍保留出处', async () => {
    const phone = '13800138000';
    const { body } = await askHttp({ ...validGeneration, answer: `联系 ${phone} 咨询。` });
    expect(body).toMatchObject({ status: 'answered', mode: 'generated' });
    if (body.status === 'answered') {
      expect(body.answer).not.toContain(phone);
      expect(body.source.id).toBe(windowEntry.id);
    }
  });

  it('上游故障在 HTTP 与 SSE 都返回可重试错误，且不发生回退', async () => {
    const { records, tracer } = recording();
    const http = await askHttp(new Error('upstream down'), tracer);
    expect(http.statusCode).toBe(502);
    expect(http.body).toMatchObject({ status: 'upstream_error', message: expect.stringContaining('稍后重试') });
    expect(findSpan(records, 'generation.answer')?.attributes.generationReasonCode).toBe(
      'upstream_error'
    );
    expect(findSpan(records, 'generation.answer')?.attributes.fallback).toBeUndefined();

    const sse = await askSse(new Error('upstream down'));
    expect(sse.events.at(-1)).toMatchObject({
      type: 'error',
      error: { status: 'upstream_error' }
    });
    expect(sse.generate.generate).toHaveBeenCalledTimes(1);
  });
});
