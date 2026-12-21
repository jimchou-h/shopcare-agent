import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/server/app';
import {
  createDeepSeekClient,
  DEFAULT_MODEL,
  type DeepSeekGeneration,
  type DeepSeekGenerator,
  type EvidenceCandidate
} from '../src/server/deepseek/client';
import { FAQ_CORPUS } from '../src/server/faq/corpus';
import { createRecordingTracer, type TraceRecord } from '../src/server/tracing';
import { createLangfuseExporter } from '../src/server/tracing/langfuse';

const windowEntry = FAQ_CORPUS.find((entry) => entry.id === 'faq-exchange-window')!;
const candidate: EvidenceCandidate = {
  faqId: windowEntry.id,
  title: windowEntry.title,
  questionExamples: windowEntry.questions,
  excerpt: windowEntry.excerpt
};
const validGeneration = {
  status: 'answered' as const,
  faqId: windowEntry.id,
  evidenceQuote: '顾客自签收商品之日起 7 天内',
  answer: '签收后 7 天内可以申请换货。'
};

function completion(body: object, usage: object, model: unknown) {
  return {
    model,
    usage,
    choices: [{ message: { content: JSON.stringify(body) } }]
  };
}

function providerResponse(body: unknown, status = 200): Response {
  const response = { ok: status >= 200 && status < 300, status, json: async () => body };
  return response as Response;
}

function telemetryOf(result: DeepSeekGeneration) {
  return (result as { telemetry?: Record<string, unknown> }).telemetry;
}

/** 真机 Trace 的响应形状：deepseek-flash + 257/74 token。 */
const REAL_RESPONSE = completion(
  validGeneration,
  { prompt_tokens: 257, completion_tokens: 74 },
  'deepseek-flash'
);

describe('验收反馈 P1：真机模型名 deepseek-flash 进入遥测', () => {
  it('客户端接受 deepseek-flash 并记录真机用量', async () => {
    const client = createDeepSeekClient({
      apiKey: 'sk-server-secret',
      fetchImpl: vi.fn(async () => providerResponse(REAL_RESPONSE)) as unknown as typeof fetch,
      timeoutMs: 50
    });
    const result = await client.generate({ question: '换货期限？', candidates: [candidate] });
    expect(result).toMatchObject(validGeneration);
    expect(telemetryOf(result)).toEqual({
      model: 'deepseek-flash',
      inputTokens: 257,
      outputTokens: 74
    });
  });

  it('默认请求模型仍是 deepseek-chat，不受遥测白名单扩展影响', () => {
    expect(DEFAULT_MODEL).toBe('deepseek-chat');
  });

  it('真机响应形状经完整问答在本地 Trace 落模型与用量', async () => {
    const records: TraceRecord[] = [];
    const tracer = createRecordingTracer({ sink: { record: (record) => records.push(record) } });
    const generate: DeepSeekGenerator = { generate: async () => ({ ...validGeneration,
telemetry: telemetryOf(
      await createDeepSeekClient({
        apiKey: 'sk-server-secret',
        fetchImpl: vi.fn(async () => providerResponse(REAL_RESPONSE)) as unknown as typeof fetch,
        timeoutMs: 50
      }).generate({ question: '换货期限？', candidates: [candidate] })
    ) }) };
    const app = buildApp({
      config: { chatMode: 'deepseek', databasePath: ':memory:', deepseekApiKey: 'sk-test' },
      generate,
      tracer
    });
    const response = await app.inject({
      method: 'POST',
      url: '/api/chat',
      payload: { question: '换货期限是多久？' }
    });
    await app.close();

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ mode: 'generated' });
    const generation = records[0]!.spans.find((span) => span.name === 'generation.answer')!;
    expect(generation.attributes).toMatchObject({
      model: 'deepseek-flash',
      inputTokens: 257,
      outputTokens: 74,
      status: 'accepted'
    });
  });

  it('真机模型名与用量写入 Langfuse 原生 Generation 字段', async () => {
    const spans: Array<{ name: string; attributes: Record<string, unknown> }> = [];
    const exporterStub = {
      export(items: typeof spans, done: (result: { code: number }) => void) {
        spans.push(...items);
        done({ code: 0 });
      },
      shutdown: async () => {},
      forceFlush: async () => {}
    };
    const langfuse = createLangfuseExporter({
      publicKey: 'pk-lf-test',
      secretKey: 'sk-lf-test',
      baseUrl: 'http://127.0.0.1:9',
      exporter: exporterStub as never
    });
    const startedAt = Date.UTC(2026, 11, 3, 10, 0, 0);
    langfuse.sink.record({
      traceId: 'a'.repeat(32),
      route: 'chat',
      startedAt,
      durationMs: 100,
      attributes: { mode: 'generated' },
      spans: [
        {
          name: 'generation.answer',
          endedAt: startedAt + 90,
          durationMs: 40,
          attributes: {
            status: 'accepted',
            model: 'deepseek-flash',
            inputTokens: 257,
            outputTokens: 74
          }
        }
      ]
    });
    await langfuse.shutdown();

    const generation = spans.find((span) => span.name === 'shopcare.generation.answer')!;
    expect(generation.attributes['langfuse.observation.type']).toBe('generation');
    expect(generation.attributes['langfuse.observation.model.name']).toBe('deepseek-flash');
    expect(generation.attributes['langfuse.observation.usage_details']).toBe(
      JSON.stringify({ input: 257, output: 74 })
    );
  });
});

describe('验收反馈闭环：真机响应贯通到本地与 Langfuse', () => {
  it('真机响应经完整问答后，导出原生字段显示 deepseek-flash 与 257/74', async () => {
    const records: TraceRecord[] = [];
    const tracer = createRecordingTracer({ sink: { record: (record) => records.push(record) } });
    const generate = createDeepSeekClient({
      apiKey: 'sk-server-secret',
      fetchImpl: vi.fn(async () => providerResponse(REAL_RESPONSE)) as unknown as typeof fetch,
      timeoutMs: 50
    });
    const app = buildApp({
      config: { chatMode: 'deepseek', databasePath: ':memory:', deepseekApiKey: 'sk-test' },
      generate,
      tracer
    });
    const response = await app.inject({
      method: 'POST',
      url: '/api/chat',
      payload: { question: '换货期限是多久？' }
    });
    await app.close();

    // 本地轨迹拿到真机模型名与用量。
    const generation = records[0]!.spans.find((span) => span.name === 'generation.answer')!;
    expect(generation.attributes).toMatchObject({
      model: 'deepseek-flash',
      inputTokens: 257,
      outputTokens: 74
    });

    // 同一份记录再经真实导出映射，核对 Langfuse 原生字段（真机 Trace 里原本为空的那一项）。
    const spans: Array<{ name: string; attributes: Record<string, unknown> }> = [];
    const exporterStub = {
      export(items: typeof spans, done: (result: { code: number }) => void) {
        spans.push(...items);
        done({ code: 0 });
      },
      shutdown: async () => {},
      forceFlush: async () => {}
    };
    const langfuse = createLangfuseExporter({
      publicKey: 'pk-lf-test',
      secretKey: 'sk-lf-test',
      baseUrl: 'http://127.0.0.1:9',
      exporter: exporterStub as never
    });
    for (const record of records) {
      langfuse.sink.record(record);
    }
    await langfuse.shutdown();

    expect(response.statusCode).toBe(200);
    const exported = spans.find((span) => span.name === 'shopcare.generation.answer')!;
    expect(exported.attributes['langfuse.observation.type']).toBe('generation');
    expect(exported.attributes['langfuse.observation.model.name']).toBe('deepseek-flash');
    expect(exported.attributes['langfuse.observation.usage_details']).toBe(
      JSON.stringify({ input: 257, output: 74 })
    );
  });
});

describe('验收反馈 P2：非法模型元数据不降级有效回答', () => {
  it('model 为数字时业务按原契约完成，用量仍记录、模型字段省略', async () => {
    const client = createDeepSeekClient({
      apiKey: 'sk-server-secret',
      fetchImpl: vi.fn(async () =>
        providerResponse(completion(validGeneration, { prompt_tokens: 257, completion_tokens: 74 }, 12345))) as unknown as typeof fetch,
      timeoutMs: 50
    });
    const result = await client.generate({ question: '换货期限？', candidates: [candidate] });
    expect(result).toMatchObject(validGeneration);
    expect(telemetryOf(result)).toEqual({ inputTokens: 257, outputTokens: 74 });
    expect(telemetryOf(result)?.model).toBeUndefined();
  });

  it('端到端：数字 model 的响应仍返回 generated，不降级为 fallback', async () => {
    const records: TraceRecord[] = [];
    const tracer = createRecordingTracer({ sink: { record: (record) => records.push(record) } });
    const generate = createDeepSeekClient({
      apiKey: 'sk-server-secret',
      fetchImpl: vi.fn(async () =>
        providerResponse(completion(validGeneration, { prompt_tokens: 257, completion_tokens: 74 }, 12345))) as unknown as typeof fetch,
      timeoutMs: 50
    });
    const app = buildApp({
      config: { chatMode: 'deepseek', databasePath: ':memory:', deepseekApiKey: 'sk-test' },
      generate,
      tracer
    });
    const response = await app.inject({
      method: 'POST',
      url: '/api/chat',
      payload: { question: '换货期限是多久？' }
    });
    await app.close();

    const body = response.json<{ status: string; mode?: string; answer: string }>();
    expect(response.statusCode).toBe(200);
    expect(body.status).toBe('answered');
    expect(body.mode).toBe('generated');
    expect(body.answer).toBe(validGeneration.answer);

    const generation = records[0]!.spans.find((span) => span.name === 'generation.answer')!;
    expect(generation.attributes.status).toBe('accepted');
    expect(generation.attributes.model).toBeUndefined();
    expect(generation.attributes).toMatchObject({ inputTokens: 257, outputTokens: 74 });
    expect(records[0]!.attributes.mode).toBe('generated');
  });

  it.each([
    { label: '数组', model: ['deepseek-chat'] },
    { label: '对象', model: { name: 'deepseek-chat' } },
    { label: '布尔', model: true },
    { label: 'null', model: null }
  ])('model 为$label时同样不降级', async ({ model }) => {
    const client = createDeepSeekClient({
      apiKey: 'sk-server-secret',
      fetchImpl: vi.fn(async () =>
        providerResponse(completion(validGeneration, { prompt_tokens: 257, completion_tokens: 74 }, model))) as unknown as typeof fetch,
      timeoutMs: 50
    });
    expect(await client.generate({ question: '换货期限？', candidates: [candidate] })).toMatchObject(validGeneration);
  });
});
