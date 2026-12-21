import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/server/app';
import {
  createDeepSeekClient,
  type DeepSeekGeneration,
  type EvidenceCandidate
} from '../src/server/deepseek/client';
import { FAQ_CORPUS } from '../src/server/faq/corpus';
import {
  createRecordingTracer,
  sanitizeAttributes,
  type TraceRecord
} from '../src/server/tracing';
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

function completion(body: object, usage?: object, model?: string) {
  return {
    ...(model !== undefined ? { model } : {}),
    ...(usage !== undefined ? { usage } : {}),
    choices: [{ message: { content: JSON.stringify(body) } }]
  };
}

function providerResponse(body: unknown, status = 200): Response {
  const response = { ok: status >= 200 && status < 300, status, json: async () => body };
  return response as Response;
}

function createClient(fetchImpl: typeof fetch) {
  return createDeepSeekClient({ apiKey: 'sk-server-secret', fetchImpl, timeoutMs: 50 });
}

function telemetryOf(result: DeepSeekGeneration) {
  return (result as { telemetry?: Record<string, unknown> }).telemetry;
}

describe('refine-support-tracing 2.1：DeepSeek 遥测解析', () => {
  it('解析供应商返回的模型名与输入输出 token 数', async () => {
    const client = createClient(
      vi.fn(async () =>
        providerResponse(
          completion(validGeneration, { prompt_tokens: 128, completion_tokens: 32 }, 'deepseek-chat')
        )) as unknown as typeof fetch
    );
    const result = await client.generate({ question: '换货期限？', candidates: [candidate] });
    expect(result).toMatchObject(validGeneration);
    expect(telemetryOf(result)).toEqual({
      model: 'deepseek-chat',
      inputTokens: 128,
      outputTokens: 32
    });
  });

  it('零值合法，仍记录用量', async () => {
    const client = createClient(
      vi.fn(async () =>
        providerResponse(completion(validGeneration, { prompt_tokens: 0, completion_tokens: 0 }, 'deepseek-chat'))) as unknown as typeof fetch
    );
    expect(telemetryOf(await client.generate({ question: '换货期限？', candidates: [candidate] }))).toEqual({
      model: 'deepseek-chat',
      inputTokens: 0,
      outputTokens: 0
    });
  });

  it.each([
    { label: '负数', usage: { prompt_tokens: -1, completion_tokens: 5 } },
    { label: '非整数', usage: { prompt_tokens: 1.5, completion_tokens: 5 } },
    { label: '缺一项', usage: { prompt_tokens: 10 } },
    { label: '无法解析', usage: { prompt_tokens: 'ten', completion_tokens: 5 } },
    { label: 'NaN', usage: { prompt_tokens: Number.NaN, completion_tokens: 5 } },
    { label: '超出安全整数', usage: { prompt_tokens: Number.MAX_SAFE_INTEGER + 1, completion_tokens: 5 } },
    { label: '字符串数字', usage: { prompt_tokens: '128', completion_tokens: '32' } },
    { label: 'usage 为数组', usage: [128, 32] }
  ])('用量$label时不记录虚构计数', async ({ usage }) => {
    const client = createClient(
      vi.fn(async () => providerResponse(completion(validGeneration, usage, 'deepseek-chat'))) as unknown as typeof fetch
    );
    expect(telemetryOf(await client.generate({ question: '换货期限？', candidates: [candidate] }))?.inputTokens)
      .toBeUndefined();
  });

  it.each([
    { label: '超长', model: 'm'.repeat(200) },
    { label: '非法格式', model: 'sk-live 密钥 secret' },
    { label: '非白名单', model: 'gpt-4o' }
  ])('模型名$label时不记录', async ({ model }) => {
    const client = createClient(
      vi.fn(async () =>
        providerResponse(completion(validGeneration, { prompt_tokens: 1, completion_tokens: 1 }, model))) as unknown as typeof fetch
    );
    expect(telemetryOf(await client.generate({ question: '换货期限？', candidates: [candidate] }))?.model)
      .toBeUndefined();
  });

  it('用量与模型非法时业务按原契约完成', async () => {
    const client = createClient(
      vi.fn(async () => providerResponse(completion(validGeneration, { prompt_tokens: -1 }, 'gpt-4o'))) as unknown as typeof fetch
    );
    expect(await client.generate({ question: '换货期限？', candidates: [candidate] })).toMatchObject(validGeneration);
  });
});

describe('refine-support-tracing 2.1：本地 Trace 允许字段与脱敏', () => {
  it('模型与用量进入白名单，非法值与非安全整数被丢弃', () => {
    const clean = sanitizeAttributes({
      model: 'deepseek-chat',
      inputTokens: 128,
      outputTokens: 0
    });
    expect(clean).toEqual({ model: 'deepseek-chat', inputTokens: 128, outputTokens: 0 });

    const dirty = sanitizeAttributes({
      model: 'gpt-4o sk-live-secret 带空格',
      inputTokens: -1,
      outputTokens: 1.5,
      question: '顾客问句不应进入'
    });
    expect(dirty.model).toBeUndefined();
    expect(dirty.inputTokens).toBeUndefined();
    expect(dirty.outputTokens).toBeUndefined();
    expect(dirty.question).toBeUndefined();
  });
});

interface CapturedSpan {
  name: string;
  attributes: Record<string, unknown>;
}

function capture() {
  const spans: CapturedSpan[] = [];
  const exporterStub = {
    export(items: CapturedSpan[], done: (result: { code: number }) => void) {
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
  return { spans, langfuse };
}

describe('refine-support-tracing 2.1：回答生成观测与导出映射', () => {
  function generationWithTelemetry(status: 'answered' | 'rejected'): DeepSeekGeneration {
    const generation = {
      ...validGeneration,
      ...(status === 'rejected' ? { evidenceQuote: '与候选不符的伪造引文' } : {}),
      telemetry: { model: 'deepseek-chat', inputTokens: 128, outputTokens: 32 }
    };
    return generation as DeepSeekGeneration;
  }

  async function runChat(generation: DeepSeekGeneration) {
    const { records, tracer } = (() => {
      const captured: TraceRecord[] = [];
      return {
        records: captured,
        tracer: createRecordingTracer({ sink: { record: (record) => captured.push(record) } })
      };
    })();
    const app = buildApp({
      config: { chatMode: 'deepseek', databasePath: ':memory:', deepseekApiKey: 'sk-test' },
      generate: { generate: async () => generation },
      tracer
    });
    const response = await app.inject({
      method: 'POST',
      url: '/api/chat',
      payload: { question: '换货期限是多久？' }
    });
    await app.close();
    return { records, response };
  }

  it('接受时本地生成阶段记录真实模型与用量', async () => {
    const { records } = await runChat(generationWithTelemetry('answered'));
    const generation = records[0]!.spans.find((span) => span.name === 'generation.answer')!;
    expect(generation.attributes).toMatchObject({
      model: 'deepseek-chat',
      inputTokens: 128,
      outputTokens: 32,
      status: 'accepted'
    });
  });

  it('证据拒绝后回退时仍只有一条生成观测且带真实用量', async () => {
    const { records } = await runChat(generationWithTelemetry('rejected'));
    const generations = records[0]!.spans.filter((span) => span.name === 'generation.answer');
    expect(generations).toHaveLength(1);
    expect(generations[0]!.attributes).toMatchObject({
      model: 'deepseek-chat',
      inputTokens: 128,
      outputTokens: 32,
      status: 'rejected'
    });
    // 业务仍按回退契约返回，不展示伪造引文。
    expect(records[0]!.attributes.mode).toBe('fallback');
  });

  it('预置模式不产生模型用量', async () => {
    const records: TraceRecord[] = [];
    const tracer = createRecordingTracer({ sink: { record: (record) => records.push(record) } });
    const app = buildApp({ config: { chatMode: 'preset', databasePath: ':memory:' }, tracer });
    await app.inject({ method: 'POST', url: '/api/chat', payload: { question: '换货期限是多久？' } });
    await app.close();
    expect(records[0]!.spans.some((span) => span.name === 'generation.answer')).toBe(false);
    for (const span of records[0]!.spans) {
      expect(span.attributes.model).toBeUndefined();
      expect(span.attributes.inputTokens).toBeUndefined();
    }
  });

  it('导出把真实调用映射为 GENERATION 并写入原生模型与用量字段，且不含正文', async () => {
    const { spans, langfuse } = capture();
    langfuse.sink.record({
      traceId: 'e'.repeat(32),
      route: 'chat',
      startedAt: Date.UTC(2026, 11, 3, 10, 0, 0),
      durationMs: 100,
      attributes: { mode: 'generated' },
      spans: [
        {
          name: 'generation.answer',
          endedAt: Date.UTC(2026, 11, 3, 10, 0, 0) + 90,
          durationMs: 40,
          attributes: {
            status: 'accepted',
            model: 'deepseek-chat',
            inputTokens: 128,
            outputTokens: 32
          }
        }
      ]
    });
    await langfuse.shutdown();

    const generation = spans.find((span) => span.name === 'shopcare.generation.answer')!;
    // 官方只接受小写的 generation；大写写法会被 Langfuse 判定为未识别而退化成普通 Span。
    expect(generation.attributes['langfuse.observation.type']).toBe('generation');
    expect(generation.attributes['langfuse.observation.model.name']).toBe('deepseek-chat');
    expect(generation.attributes['langfuse.observation.usage_details']).toBe(
      JSON.stringify({ input: 128, output: 32 })
    );
    // 带 shopcare. 前缀的业务字段仍共存，供本地与导出对照。
    expect(generation.attributes['shopcare.model']).toBe('deepseek-chat');
    expect(generation.attributes['shopcare.inputTokens']).toBe(128);
    // 导出属性里没有问句、正文或凭证。
    // 只读 attributes 做检查：ReadableSpan 含处理器循环引用，不能整体序列化。
    const serialized = JSON.stringify(spans.map((item) => item.attributes));
    expect(serialized).not.toContain('换货期限');
    expect(serialized).not.toContain('sk-live');
    expect(serialized).not.toContain('签收后 7 天内');
  });

  it('证据拒绝回退的导出同样带上用量，且不含问句、提示词与正文', async () => {
    const { spans, langfuse } = capture();
    langfuse.sink.record({
      traceId: 'g'.repeat(32),
      route: 'chat',
      startedAt: Date.UTC(2026, 11, 3, 10, 0, 0),
      durationMs: 100,
      attributes: { mode: 'fallback' },
      spans: [
        {
          name: 'generation.answer',
          endedAt: Date.UTC(2026, 11, 3, 10, 0, 0) + 90,
          durationMs: 40,
          attributes: {
            status: 'rejected',
            fallback: true,
            model: 'deepseek-chat',
            inputTokens: 128,
            outputTokens: 32
          }
        }
      ]
    });
    await langfuse.shutdown();

    const generation = spans.find((span) => span.name === 'shopcare.generation.answer')!;
    expect(generation.attributes['langfuse.observation.type']).toBe('generation');
    expect(generation.attributes['langfuse.observation.model.name']).toBe('deepseek-chat');
    expect(generation.attributes['langfuse.observation.usage_details']).toBe(
      JSON.stringify({ input: 128, output: 32 })
    );
    // 保留生成结论与业务回退结果，但问句、提示词、模型输出正文都不进入导出。
    expect(generation.attributes['shopcare.status']).toBe('rejected');
    expect(generation.attributes['shopcare.fallback']).toBe(true);
    const serialized = JSON.stringify(spans.map((item) => item.attributes));
    expect(serialized).not.toContain('换货期限');
    expect(serialized).not.toContain('7 天内');
    expect(serialized).not.toContain('你是售后政策助手');
    expect(serialized).not.toContain('sk-live');
  });

  it('上游失败路径无用量时仍映射为 generation，其它阶段保持普通 Span', async () => {
    const { spans, langfuse } = capture();
    langfuse.sink.record({
      traceId: 'f'.repeat(32),
      route: 'chat',
      startedAt: Date.UTC(2026, 11, 3, 10, 0, 0),
      durationMs: 100,
      attributes: { mode: 'fallback' },
      spans: [
        {
          name: 'generation.answer',
          endedAt: Date.UTC(2026, 11, 3, 10, 0, 0) + 30,
          durationMs: 10,
          attributes: { status: 'error', reason: 'timeout' }
        },
        {
          name: 'evidence.decision',
          endedAt: Date.UTC(2026, 11, 3, 10, 0, 0) + 60,
          durationMs: 5,
          attributes: { decision: 'accepted' }
        }
      ]
    });
    await langfuse.shutdown();

    const generation = spans.find((span) => span.name === 'shopcare.generation.answer')!;
    // 即使没有 model 属性，显式的合法 type 也能让 Langfuse 识别为 Generation。
    expect(generation.attributes['langfuse.observation.type']).toBe('generation');
    expect(generation.attributes['langfuse.observation.model.name']).toBeUndefined();
    expect(generation.attributes['langfuse.observation.usage_details']).toBeUndefined();

    const evidence = spans.find((span) => span.name === 'shopcare.evidence.decision')!;
    expect(evidence.attributes['langfuse.observation.type']).toBeUndefined();
  });
});
