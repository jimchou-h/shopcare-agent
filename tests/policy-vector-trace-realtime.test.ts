import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/server/app';
import type { IntentClassifier } from '../src/server/chat/handoff';
import type { DeepSeekGenerator } from '../src/server/deepseek/client';
import { POLICY_INDEX } from '../src/server/faq/corpus';
import {
  buildPolicyVectorArtifact,
  readyPolicyVectorIndex,
  type PolicyVectorIndexLoad
} from '../src/server/faq/policy-vectors';
import { createSiliconFlowEmbeddings, type EmbeddingClient } from '../src/server/faq/vector';
import { createRecordingTracer, type TraceRecord, type TraceSpanRecord } from '../src/server/tracing';

const HEADERS = { host: 'eval.shopcare.test', origin: 'http://eval.shopcare.test' };
const DOUBLE_QUESTION = '退货验收无误后，多久发起退款？退款发起后多久到账？';

function answered(id: 'q1' | 'q2') {
  return id === 'q1'
    ? { id, status: 'answered' as const, faqId: 'faq-return-refund', evidenceQuote: '验收无误后 3 个工作日内发起退款', answer: '商家签收并验收无误后 3 个工作日内发起退款。' }
    : { id, status: 'answered' as const, faqId: 'faq-refund-timeline', evidenceQuote: '原支付渠道通常在 1–7 个工作日内退回', answer: '退款发起后，原支付渠道通常在 1–7 个工作日内退回。' };
}

/** 直接注入的计数客户端：没有内部采集点，只靠 withUpstreamCall 按调用点补记。 */
function countingEmbedding(calls: { count: number }): EmbeddingClient {
  return {
    model: 'counting',
    dimensions: 4,
    embed: async (inputs) => {
      calls.count += 1;
      return inputs.map(() => [1, 0, 0, 0]);
    }
  };
}

/** 本地响应的 fetch 替身：正式适配器在此自上报，fetch 次数即真实外呼数。 */
function localEmbeddingFetch(calls: { count: number }) {
  return (async (_url: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    calls.count += 1;
    const body = JSON.parse(String(init?.body ?? '{}')) as { input: string[] };
    const data = body.input.map((_text, index) => ({ index, embedding: [1, 0, 0, 0] }));
    return new Response(JSON.stringify({ data }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  }) as typeof fetch;
}

/** 用固定替身构造命中预计算文件的索引；构建本身不算本轮访客外呼。 */
async function snapshotIndex(): Promise<PolicyVectorIndexLoad> {
  const artifact = await buildPolicyVectorArtifact({
    index: POLICY_INDEX,
    client: countingEmbedding({ count: 0 }),
    outputPath: 'unused.json'
  });
  return { status: 'ready', value: readyPolicyVectorIndex(artifact, POLICY_INDEX) };
}

/** 走 /api/chat 的真实双问入口，返回逐问段的检索 Span。 */
async function doubleQuestion(
  embeddingClient: EmbeddingClient,
  index: PolicyVectorIndexLoad | undefined,
  records: TraceRecord[]
): Promise<TraceSpanRecord[]> {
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
    config: {
      chatMode: 'deepseek', deepseekApiKey: 'sk-server-test', policyAnswerChain: 'simplified',
      retrievalStrategy: 'vector', databasePath: ':memory:', traceMode: 'local'
    },
    policyPlanReplay: { enabled: true },
    handoffClassifier: classifier,
    generate,
    embeddingClient,
    ...(index ? { policyVectorIndex: index } : {}),
    tracer: createRecordingTracer({ sink: { record: (r) => records.push(r) } })
  });
  try {
    const response = await app.inject({
      method: 'POST', url: '/api/chat', headers: HEADERS,
      payload: { question: DOUBLE_QUESTION, policyResponseVersion: 2 }
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers['x-shopcare-trace-id']).toBeTruthy();
  } finally {
    await app.close();
  }
  const spans = records.flatMap((r) => r.spans ?? [])
    .filter((s) => s.name === 'retrieval.candidates')
    .filter((s) => typeof s.attributes.itemId === 'string');
  expect(spans).toHaveLength(2);
  return spans;
}

/** 逐问段逐类型核对，不用合计掩盖文档被记成问题或跨问段串计。 */
function expectCounts(
  spans: readonly TraceSpanRecord[],
  itemId: string,
  document: number,
  query: number
): void {
  const span = spans.find((s) => s.attributes.itemId === itemId);
  expect(span, `缺少问段 ${itemId} 的 retrieval.candidates`).toBeDefined();
  const attributes = span!.attributes;
  expect(Number(attributes.documentEncodeCalls ?? 0), `${itemId} 文档编码次数`).toBe(document);
  expect(Number(attributes.queryEncodeCalls ?? 0), `${itemId} 问题编码次数`).toBe(query);
}

describe('真实双问路径 Trace 逐问段编码类型（#135 / task 2.1）', () => {
  it('直接注入客户端·逐次编码：每个问段文档 1、问题 1，合计等于实际外呼', async () => {
    const calls = { count: 0 };
    const records: TraceRecord[] = [];
    const spans = await doubleQuestion(countingEmbedding(calls), undefined, records);

    expect(calls.count).toBe(4);
    expectCounts(spans, 'q1', 1, 1);
    expectCounts(spans, 'q2', 1, 1);
  });

  it('直接注入客户端·预计算命中：每个问段文档 0、问题 1', async () => {
    const calls = { count: 0 };
    const records: TraceRecord[] = [];
    const spans = await doubleQuestion(countingEmbedding(calls), await snapshotIndex(), records);

    expect(calls.count).toBe(2);
    expectCounts(spans, 'q1', 0, 1);
    expectCounts(spans, 'q2', 0, 1);
    expect(spans.every((s) => s.attributes.indexSource === 'snapshot')).toBe(true);
  });

  it('正式适配器接本地响应·逐次编码：每问段 1/1，且不因自上报重复计数', async () => {
    const calls = { count: 0 };
    const records: TraceRecord[] = [];
    const embedding = createSiliconFlowEmbeddings({
      apiKey: 'sk-server-test', model: 'counting', dimensions: 4, fetchImpl: localEmbeddingFetch(calls)
    });
    const spans = await doubleQuestion(embedding, undefined, records);

    expect(calls.count).toBe(4);
    expectCounts(spans, 'q1', 1, 1);
    expectCounts(spans, 'q2', 1, 1);
  });

  it('正式适配器接本地响应·预计算命中：每问段 0/1', async () => {
    const calls = { count: 0 };
    const records: TraceRecord[] = [];
    const embedding = createSiliconFlowEmbeddings({
      apiKey: 'sk-server-test', model: 'counting', dimensions: 4, fetchImpl: localEmbeddingFetch(calls)
    });
    const spans = await doubleQuestion(embedding, await snapshotIndex(), records);

    expect(calls.count).toBe(2);
    expectCounts(spans, 'q1', 0, 1);
    expectCounts(spans, 'q2', 0, 1);
  });
});
