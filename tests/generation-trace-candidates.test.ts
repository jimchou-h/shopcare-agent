import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/server/app';
import type {
  DeepSeekGeneration,
  DeepSeekGenerator,
  EvidenceCandidate
} from '../src/server/deepseek/client';
import { FAQ_CORPUS } from '../src/server/faq/corpus';
import { createRecordingTracer, sanitizeAttributes, type TraceRecord } from '../src/server/tracing';
import type { ChatResponse } from '../src/shared/chat';

const returnWindow = FAQ_CORPUS.find((entry) => entry.id === 'faq-return-window');
const exchangeWindow = FAQ_CORPUS.find((entry) => entry.id === 'faq-exchange-window');
if (!returnWindow || !exchangeWindow) {
  throw new Error('测试语料缺少期限条目');
}

function generatorReturning(generation: DeepSeekGeneration | Error): DeepSeekGenerator {
  return {
    generate: vi.fn(async (_input: { question: string; candidates: readonly EvidenceCandidate[] }) => {
      if (generation instanceof Error) {
        throw generation;
      }
      return generation;
    })
  };
}

function modelInputIds(generate: DeepSeekGenerator): string[] {
  const calls = vi.mocked(generate.generate).mock.calls;
  return calls[0]?.[0].candidates.map((entry) => entry.faqId) ?? [];
}

function span(record: TraceRecord, name: string) {
  return record.spans.find((item) => item.name === name);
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

async function askSse(question: string, generate: DeepSeekGenerator) {
  const app = buildApp({
    config: {
      chatMode: 'deepseek',
      deepseekApiKey: 'sk-test',
      retrievalStrategy: 'rrf-rerank',
      policyAnswerChain: 'simplified',
      databasePath: ':memory:'
    },
    generate
  });
  try {
    const response = await app.inject({
      method: 'POST',
      url: '/api/chat/stream',
      headers: { accept: 'text/event-stream' },
      payload: { question }
    });
    return parseSse(response.body);
  } finally {
    await app.close();
  }
}

async function run(question: string, generation: DeepSeekGeneration | Error) {
  const records: TraceRecord[] = [];
  const tracer = createRecordingTracer({ sink: { record: (record) => records.push(record) } });
  const generate = generatorReturning(generation);
  const app = buildApp({
    config: {
      chatMode: 'deepseek',
      deepseekApiKey: 'sk-test',
      retrievalStrategy: 'rrf-rerank',
      policyAnswerChain: 'simplified',
      databasePath: ':memory:'
    },
    generate,
    tracer
  });
  try {
    const response = await app.inject({ method: 'POST', url: '/api/chat', payload: { question } });
    return { records, generate, body: response.json() as ChatResponse };
  } finally {
    await app.close();
  }
}

describe('生成阶段遥测：入模名单与固定原因码', () => {
  it('generation.answer 的入模 ID 与模型替身实际收到的名单一致且保序', async () => {
    const { records, generate } = await run('换货期限是多久？', {
      status: 'answered',
      faqId: exchangeWindow.id,
      evidenceQuote: '顾客自签收商品之日起 7 天内（含第 7 天）可提交换货申请',
      answer: '签收后 7 天内（含第 7 天）可申请换货。'
    });

    const received = modelInputIds(generate);
    expect(received.length).toBeGreaterThan(0);
    const generation = span(records[0]!, 'generation.answer');
    expect(generation?.attributes.modelInputCandidateIds).toEqual(received);
    expect(generation?.attributes.generationReasonCode).toBeUndefined();
    expect(generation?.attributes.validationProblem).toBeUndefined();

    // 检索候选和证据筛选仍各记各的阶段，不被入模名单覆盖。
    const retrievalIds = span(records[0]!, 'retrieval.candidates')?.attributes.candidateIds;
    const selectionIds = span(records[0]!, 'evidence.selection')?.attributes.candidateIds;
    expect(Array.isArray(retrievalIds)).toBe(true);
    expect(Array.isArray(selectionIds)).toBe(true);
    expect(retrievalIds).not.toEqual(received);
  });

  it('没有发起模型调用时不写 modelInputCandidateIds', async () => {
    const { records, generate } = await run('会员积分怎么兑换？', {
      status: 'answered',
      faqId: returnWindow.id,
      evidenceQuote: returnWindow.excerpt,
      answer: '不应展示'
    });

    expect(modelInputIds(generate)).toEqual([]);
    expect(span(records[0]!, 'generation.answer')?.attributes.modelInputCandidateIds).toBeUndefined();
  });

  it('模型主动报证据不足时记录 model_insufficient_evidence', async () => {
    const { records, body } = await run('我收到货14天后还能退货嘛？', {
      status: 'insufficient_evidence'
    });

    expect(body.status).toBe('insufficient_evidence');
    expect(span(records[0]!, 'generation.answer')?.attributes.generationReasonCode).toBe(
      'model_insufficient_evidence'
    );
  });

  it('政策未说明所问细节时记录 policy_detail_not_specified', async () => {
    const { records } = await run('我收到货14天后还能退货嘛？', {
      status: 'insufficient_evidence',
      reason: 'policy_detail_not_specified'
    });

    expect(span(records[0]!, 'generation.answer')?.attributes.generationReasonCode).toBe(
      'policy_detail_not_specified'
    );
  });

  it('服务端引用校验失败时记录 citation_validation_failed', async () => {
    const { records } = await run('换货期限是多久？', {
      status: 'answered',
      faqId: exchangeWindow.id,
      evidenceQuote: '这段引文不在政策原文中',
      answer: '签收后 7 天内（含第 7 天）可申请换货。'
    });

    const generation = span(records[0]!, 'generation.answer');
    expect(generation?.attributes.status).toBe('clarify');
    expect(generation?.attributes.generationReasonCode).toBe('citation_validation_failed');
    expect(generation?.attributes.validationProblem).toBe('quote_mismatch');
  });

  it('数字事实不一致只作诊断，不再触发引用校验失败', async () => {
    const { records, body } = await run('换货期限是多久？', {
      status: 'answered',
      faqId: exchangeWindow.id,
      evidenceQuote: '顾客自签收商品之日起 7 天内（含第 7 天）可提交换货申请',
      answer: '签收后 14 天内可申请换货。'
    });

    const generation = span(records[0]!, 'generation.answer');
    expect(body.status).toBe('answered');
    expect(generation?.attributes.generationReasonCode).toBeUndefined();
    expect(generation?.attributes.validationProblem).toBeUndefined();
    expect(generation?.attributes.validationDiagnostics).toContain('fact_mismatch');
  });

  it('上游异常时记录 upstream_error 与已发出的入模名单', async () => {
    const { records, generate } = await run(
      '我收到货14天后还能退货嘛？',
      new Error('upstream down')
    );

    const generation = span(records[0]!, 'generation.answer');
    expect(generation?.attributes.generationReasonCode).toBe('upstream_error');
    expect(generation?.attributes.modelInputCandidateIds).toEqual(modelInputIds(generate));
  });

  it('SSE 下词面冲突仍只作诊断，答复正常返回', async () => {
    const events = await askSse(
      '换货期限是多久？',
      generatorReturning({
        status: 'answered',
        faqId: exchangeWindow.id,
        evidenceQuote: '顾客自签收商品之日起 7 天内（含第 7 天）可提交换货申请',
        answer: '签收后 14 天内可申请换货。'
      })
    );
    const final = events.find((event) => event.type === 'final');
    const generation = events.find(
      (event) =>
        event.type === 'stage' &&
        event.stage === 'generation.answer' &&
        event.status === 'completed'
    );

    expect(final?.response.status).toBe('answered');
    expect(generation?.attributes.generationReasonCode).toBeUndefined();
    expect(generation?.attributes.validationDiagnostics).toContain('fact_mismatch');
  });

  it('SSE 下生成上游故障返回可重试错误事件', async () => {
    const events = await askSse('换货期限是多久？', generatorReturning(new Error('upstream down')));
    const error = events.find((event) => event.type === 'error');
    const generation = events
      .filter((event) => event.type === 'stage' && event.stage === 'generation.answer')
      .at(-1);

    expect(error?.error.status).toBe('upstream_error');
    expect(generation?.attributes.generationReasonCode).toBe('upstream_error');
    expect(events.some((event) => event.type === 'final')).toBe(false);
  });

  it('允许列表只放行固定原因码和条款 ID，不收自由文本', () => {
    expect(sanitizeAttributes({ generationReasonCode: 'model_insufficient_evidence' })).toEqual({
      generationReasonCode: 'model_insufficient_evidence'
    });
    expect(
      sanitizeAttributes({ generationReasonCode: '模型说 phone=13812345678' }).generationReasonCode
    ).toBeUndefined();
    expect(
      sanitizeAttributes({
        modelInputCandidateIds: ['faq-return-window', 'phone=13812345678']
      }).modelInputCandidateIds
    ).toEqual(['faq-return-window']);
    expect(sanitizeAttributes({ validationProblem: 'fact_mismatch' }).validationProblem).toBe(
      'fact_mismatch'
    );
    expect(
      sanitizeAttributes({ validationProblem: '正文包含 13812345678' }).validationProblem
    ).toBeUndefined();
    expect(
      sanitizeAttributes({ validationDiagnostics: ['fact_mismatch', '正文含 13812345678'] })
        .validationDiagnostics
    ).toEqual(['fact_mismatch']);
  });
});
