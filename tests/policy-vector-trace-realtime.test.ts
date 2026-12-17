import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/server/app';
import type { IntentClassifier } from '../src/server/chat/handoff';
import type { DeepSeekGenerator } from '../src/server/deepseek/client';
import type { EmbeddingClient } from '../src/server/faq/vector';
import { createRecordingTracer, type TraceRecord } from '../src/server/tracing';

function answered(id: 'q1' | 'q2') {
  return id === 'q1'
    ? { id, status: 'answered' as const, faqId: 'faq-return-refund', evidenceQuote: '验收无误后 3 个工作日内发起退款', answer: '商家签收并验收无误后 3 个工作日内发起退款。' }
    : { id, status: 'answered' as const, faqId: 'faq-refund-timeline', evidenceQuote: '原支付渠道通常在 1–7 个工作日内退回', answer: '退款发起后，原支付渠道通常在 1–7 个工作日内退回。' };
}

describe('真实双问路径 Trace 外呼计数（回归验收缺陷：曾实际 4 次、追踪 0 次）', () => {
  it('trace 记录的 queryEncodeCalls 合计等于实际 Embedding 调用数', async () => {
    let actualCalls = 0;
    const countingEmbedding: EmbeddingClient = {
      model: 'counting',
      dimensions: 4,
      embed: async (inputs) => {
        actualCalls += 1;
        return inputs.map(() => [1, 0, 0, 0]);
      }
    };
    const records: TraceRecord[] = [];
    const classifier: IntentClassifier = {
      classify: vi.fn(async () => ({
        intent: 'policy' as const,
        policyPlan: { kind: 'multiple', items: ['退货验收无误后，多久发起退款？', '退款发起后多久到账？'] }
      }))
    };
    const generate: DeepSeekGenerator = {
      generate: vi.fn(async () => ({ status: 'insufficient_evidence' as const })),
      generateMulti: vi.fn(async () => ({ items: [answered('q1'), answered('q2')] }))
    };
    const app = buildApp({
      config: { chatMode: 'deepseek', deepseekApiKey: 'sk-server-test', policyAnswerChain: 'simplified', retrievalStrategy: 'vector', databasePath: ':memory:' },
      policyPlanReplay: { enabled: true },
      handoffClassifier: classifier,
      generate,
      embeddingClient: countingEmbedding,
      tracer: createRecordingTracer({ sink: { record: (r) => records.push(r) } })
    });
    const response = await app.inject({
      method: 'POST',
      url: '/api/chat',
      headers: { host: 'eval.shopcare.test', origin: 'http://eval.shopcare.test' },
      payload: { question: '退货验收无误后，多久发起退款？退款发起后多久到账？', policyResponseVersion: 2 }
    });
    expect(response.statusCode).toBe(200);
    const actual = actualCalls;
    const recorded = records.flatMap((r) => r.spans ?? [])
      .filter((s) => s.name === 'retrieval.candidates')
      .reduce((sum, s) => sum + Number((s.attributes as Record<string, unknown>).queryEncodeCalls ?? 0), 0);
    // eslint-disable-next-line no-console
    console.log(JSON.stringify({ actualCalls: actual, recordedQueryCalls: recorded,
      spans: records.flatMap((r) => r.spans ?? []).filter((s) => s.name === 'retrieval.candidates').map((s) => s.attributes) }));
    expect(recorded).toBe(actual);
  });
});
