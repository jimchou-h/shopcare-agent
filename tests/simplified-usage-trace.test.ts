import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/server/app';
import type { ServerConfig } from '../src/server/config';
import type { DeepSeekGeneration } from '../src/server/deepseek/client';
import { FAQ_CORPUS } from '../src/server/faq/corpus';
import { createRecordingTracer, type TraceRecord } from '../src/server/tracing';

const windowEntry = FAQ_CORPUS.find((entry) => entry.id === 'faq-exchange-window')!;

const accepted: DeepSeekGeneration = {
  status: 'answered',
  faqId: windowEntry.id,
  evidenceQuote: '顾客自签收商品之日起 7 天内',
  answer: '签收后 7 天内可以申请换货。'
};

async function run(generation: DeepSeekGeneration) {
  const records: TraceRecord[] = [];
  const tracer = createRecordingTracer({ sink: { record: (record) => records.push(record) } });
  const appConfig: ServerConfig = {
    chatMode: 'deepseek',
    deepseekApiKey: 'sk-test',
    retrievalStrategy: 'rule',
    policyAnswerChain: 'simplified',
    databasePath: ':memory:'
  };
  const app = buildApp({
    config: appConfig,
    generate: { generate: async () => generation },
    tracer
  });
  await app.inject({
    method: 'POST',
    url: '/api/chat',
    payload: { question: '换货期限是多久？' }
  });
  await app.close();
  return records[0]!.spans.find((span) => span.name === 'generation.answer')!;
}

describe('简化版 C 的生成用量追踪', () => {
  it('实际入模调用的模型名与 token 写入 generation.answer', async () => {
    const span = await run({
      ...accepted,
      telemetry: { model: 'deepseek-chat', inputTokens: 257, outputTokens: 74 }
    });
    expect(span.attributes).toMatchObject({
      model: 'deepseek-chat',
      inputTokens: 257,
      outputTokens: 74,
      status: 'accepted'
    });
    expect(span.attributes.modelInputCandidateIds).toContain(windowEntry.id);
  });

  it('模型拒答也保留同一次调用的用量，不会只记业务结论', async () => {
    const span = await run({
      status: 'insufficient_evidence',
      reason: 'policy_detail_not_specified',
      telemetry: { model: 'deepseek-chat', inputTokens: 132, outputTokens: 18 }
    });
    expect(span.attributes).toMatchObject({
      model: 'deepseek-chat',
      inputTokens: 132,
      outputTokens: 18,
      status: 'clarify'
    });
  });

  it('供应商没有返回用量时不编造计数', async () => {
    const span = await run(accepted);
    expect(span.attributes.model).toBeUndefined();
    expect(span.attributes.inputTokens).toBeUndefined();
    expect(span.attributes.outputTokens).toBeUndefined();
  });
});
