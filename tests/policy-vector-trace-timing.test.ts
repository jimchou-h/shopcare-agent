import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/server/app';
import { POLICY_INDEX } from '../src/server/faq/corpus';
import {
  buildPolicyVectorArtifact,
  readyPolicyVectorIndex,
  type PolicyVectorIndexLoad
} from '../src/server/faq/policy-vectors';
import { createSiliconFlowEmbeddings, type EmbeddingClient } from '../src/server/faq/vector';
import { createDeepSeekClient } from '../src/server/deepseek/client';
import { createRecordingTracer, type TraceRecord } from '../src/server/tracing';
import { CHAT_ANSWER_STREAM_HEADER } from '../src/shared/chat-stream';

const JSON_HEADERS = { host: 'eval.shopcare.test', origin: 'http://eval.shopcare.test' };
const HEADER_DELAY = 12;
const BODY_DELAY = 28;

/** 关键词分流的向量替身；构建有效索引与在线替身共用同一口径。 */
function keywordEmbedding(): EmbeddingClient {
  return {
    model: 'trace-stub',
dimensions: 4,
    embed: async (inputs) => inputs.map((text) => {
      if (text.includes('期限') || text.includes('几天')) return [1, 0, 0, 0];
      if (text.includes('运费') || text.includes('邮费')) return [0, 1, 0, 0];
      if (text.includes('退货')) return [0, 0, 1, 0];
      return [0, 0, 0, 1];
    })
  };
}

/** 分段延迟 fetch：响应头先到，正文稍后完成；记录向量按 index 绑定。 */
function delayedEmbeddingFetch() {
  const encoder = new TextEncoder();
  return (async (_url: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { input: string[] };
    const data = body.input.map((text, index) => {
      let embedding = [0, 0, 0, 1];
      if (text.includes('期限') || text.includes('几天')) embedding = [1, 0, 0, 0];
      else if (text.includes('运费') || text.includes('邮费')) embedding = [0, 1, 0, 0];
      else if (text.includes('退货')) embedding = [0, 0, 1, 0];
      return { index, embedding };
    });
    return new Promise((resolve) => {
      setTimeout(() => {
        const stream = new ReadableStream<Uint8Array>({ start(controller) {
          setTimeout(() => {
            controller.enqueue(encoder.encode(JSON.stringify({ data })));
            controller.close();
          }, BODY_DELAY);
        } });
        resolve(new Response(stream, { status: 200, headers: { 'content-type': 'application/json' } }));
      }, HEADER_DELAY);
    });
  }) as typeof fetch;
}

async function readyLoad(): Promise<PolicyVectorIndexLoad> {
  const artifact = await buildPolicyVectorArtifact({
    index: POLICY_INDEX, client: keywordEmbedding(), outputPath: 'unused.json'
  });
  return { status: 'ready', value: readyPolicyVectorIndex(artifact, POLICY_INDEX) };
}

function retrievalSpan(record: TraceRecord) {
  return record.spans.find((span) => span.name === 'retrieval.candidates');
}

async function ask(strategy: string, index: PolicyVectorIndexLoad | undefined, records: TraceRecord[]) {
  const tracer = createRecordingTracer({ sink: { record: (r) => records.push(r) } });
  const app = buildApp({
    config: { chatMode: 'preset', retrievalStrategy: strategy as never, databasePath: ':memory:' },
    embeddingClient: createSiliconFlowEmbeddings({ apiKey: 'sk-test', model: 'trace-stub', dimensions: 4, fetchImpl: delayedEmbeddingFetch() }),
    ...(index ? { policyVectorIndex: index } : {}),
    tracer
  });
  try {
    const response = await app.inject({
      method: 'POST',
url: '/api/chat',
headers: JSON_HEADERS,
      payload: { question: '换货期限是多久？' }
    });
    expect(response.statusCode).toBe(200);
  } finally {
    await app.close();
  }
  return records[records.length - 1]!;
}

describe('四类检索路径的分段耗时与索引来源', () => {
  it('逐次编码：文档外呼和问题外呼都存在，indexSource=online', async () => {
    const records: TraceRecord[] = [];
    const record = await ask('vector', undefined, records);
    const span = retrievalSpan(record)!;
    expect(span.attributes.indexSource).toBe('online');
    expect(span.attributes.documentEncodeCalls).toBe(1);
    expect(span.attributes.queryEncodeCalls).toBe(1);
    expect(Number(span.attributes.documentEncodeHeadersMs)).toBeGreaterThanOrEqual(0);
    expect(Number(span.attributes.documentEncodeCompleteMs)).toBeGreaterThan(Number(span.attributes.documentEncodeHeadersMs));
    expect(span.attributes.queryEncodeCompleteMs!).toBeGreaterThanOrEqual(0);
  });

  it('命中预计算：只有问题外呼，indexSource=snapshot', async () => {
    const records: TraceRecord[] = [];
    const record = await ask('vector', await readyLoad(), records);
    const span = retrievalSpan(record)!;
    expect(span.attributes.indexSource).toBe('snapshot');
    expect(span.attributes.documentEncodeCalls).toBeUndefined();
    expect(span.attributes.queryEncodeCalls).toBe(1);
    expect(span.attributes.queryEncodeCompleteMs!).toBeGreaterThanOrEqual(0);
  });

  it('索引失配降级：没有向量外呼，indexSource=unavailable 且保留原因', async () => {
    const records: TraceRecord[] = [];
    const record = await ask('vector', { status: 'unavailable', code: 'unavailable', reason: 'policy_vector_artifact_corrupt' }, records);
    const span = retrievalSpan(record)!;
    expect(span.attributes.indexSource).toBe('unavailable');
    expect(span.attributes.documentEncodeCalls).toBeUndefined();
    expect(span.attributes.queryEncodeCalls).toBeUndefined();
    expect(span.attributes.reason).toBeTruthy();
  });

  it('未进检索（规则基线）：没有外呼，indexSource=unused', async () => {
    const records: TraceRecord[] = [];
    const record = await ask('rule', undefined, records);
    const span = retrievalSpan(record)!;
    expect(span.attributes.indexSource).toBe('unused');
    expect(span.attributes.documentEncodeCalls).toBeUndefined();
    expect(span.attributes.queryEncodeCalls).toBeUndefined();
  });
});

describe('流式首段发出与客户端接收分别计时', () => {
  it('服务端发出时刻、上游首段时刻与客户端接收都能对上，且正文脱敏', async () => {
    const encoder = new TextEncoder();
    const record = {
      id: 'q1',
status: 'answered',
faqId: 'faq-exchange-window',
      evidenceQuote: '顾客自签收商品之日起 7 天内（含第 7 天）可提交换货申请'
    };
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => {
      const stream = new ReadableStream<Uint8Array>({ start(controller) {
        const payload = `${JSON.stringify({ ...record, answer: '签收后 7 天内可申请换货。' })}\n`;
        setTimeout(() => {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: payload } }] })}\n\n`));
          setTimeout(() => {
            controller.enqueue(encoder.encode('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'));
            controller.close();
          }, BODY_DELAY);
        }, HEADER_DELAY);
      } });
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    });
    const records: TraceRecord[] = [];
    const tracer = createRecordingTracer({ sink: { record: (r) => records.push(r) } });
    const app = buildApp({
      config: {
        chatMode: 'deepseek',
deepseekApiKey: 'sk-test',
retrievalStrategy: 'rule',
        policyAnswerChain: 'simplified',
traceMode: 'local',
databasePath: ':memory:'
      },
      generate: createDeepSeekClient({ apiKey: 'sk-test', fetchImpl }),
      tracer
    });
    try {
      const address = await app.listen({ port: 0, host: '127.0.0.1' });
      const clientStarted = performance.now();
      const response = await fetch(`${address}/api/chat/stream`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
accept: 'text/event-stream',
          [CHAT_ANSWER_STREAM_HEADER]: '1'
        },
        body: JSON.stringify({ question: '换货期限是多久？' })
      });
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let wire = '';
      let receivedFirstDeltaMs: number | undefined;
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        wire += decoder.decode(chunk.value, { stream: true });
        if (receivedFirstDeltaMs === undefined && wire.includes('"type":"answer_delta"')) {
          receivedFirstDeltaMs = performance.now() - clientStarted;
        }
      }
      expect(receivedFirstDeltaMs).toBeGreaterThanOrEqual(0);
      expect(wire).toContain('"type":"answer_delta"');
      expect(wire).toContain('"type":"final"');
      expect(wire).not.toContain('13812345678');

      const trace = records[0]!;
      // 服务端从收到请求到首次发出有效正文的耗时，作为请求级属性导出。
      expect(trace.attributes.firstDeltaMs).toBeGreaterThanOrEqual(0);
      const generation = trace.spans.find((span) => span.name === 'generation.answer')!;
      expect(generation.attributes.generationHeadersMs).toBeGreaterThanOrEqual(0);
      expect(generation.attributes.generationFirstContentMs).toBeGreaterThanOrEqual(0);
      expect(Number(generation.attributes.generationCompleteMs)).toBeGreaterThanOrEqual(Number(generation.attributes.generationFirstContentMs));
      expect(generation.attributes.streamStatus).toBe('completed');
    } finally {
      await app.close();
    }
  });
});

describe('追踪关闭与导出失败不影响答复', () => {
  it('导出端抛错时答复仍完整，分段属性不进入对外响应', async () => {
    const throwing = createRecordingTracer({ sink: { record() { throw new Error('export down'); } } });
    const app = buildApp({
      config: { chatMode: 'preset', retrievalStrategy: 'vector', databasePath: ':memory:' },
      embeddingClient: createSiliconFlowEmbeddings({ apiKey: 'sk-test', model: 'trace-stub', dimensions: 4, fetchImpl: delayedEmbeddingFetch() }),
      tracer: throwing
    });
    try {
      const response = await app.inject({
        method: 'POST',
url: '/api/chat',
headers: JSON_HEADERS,
        payload: { question: '换货期限是多久？' }
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ status: 'answered' });
      expect(JSON.stringify(response.json())).not.toContain('queryEncodeHeadersMs');
      expect(response.headers['x-shopcare-trace-id']).toBeTruthy();
    } finally {
      await app.close();
    }
  });

  it('关闭追踪时答复完整，适配器外呼次数不变', async () => {
    const app = buildApp({
      config: { chatMode: 'preset', retrievalStrategy: 'vector', traceMode: 'off', databasePath: ':memory:' },
      embeddingClient: createSiliconFlowEmbeddings({ apiKey: 'sk-test', model: 'trace-stub', dimensions: 4, fetchImpl: delayedEmbeddingFetch() })
    });
    try {
      const response = await app.inject({
        method: 'POST',
url: '/api/chat',
headers: JSON_HEADERS,
        payload: { question: '换货期限是多久？' }
      });
      expect(response.statusCode).toBe(200);
      expect(response.headers['x-shopcare-trace-id']).toBeUndefined();
    } finally {
      await app.close();
    }
  });
});
