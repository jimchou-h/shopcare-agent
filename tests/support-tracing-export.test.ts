import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/server/app';
import { loadConfig } from '../src/server/config';
import { createRecordingTracer, createTracing, type TraceRecord } from '../src/server/tracing';
import {
  createLangfuseExporter,
  verifyLangfuseCredentials
} from '../src/server/tracing/langfuse';
import type { ChatResponse } from '../src/shared/chat';
import { CHAT_ANSWER_STREAM_HEADER } from '../src/shared/chat-stream';

function ask(app: ReturnType<typeof buildApp>, question: string) {
  return app.inject({ method: 'POST', url: '/api/chat', payload: { question } });
}

describe('追踪模式配置与导出边界', () => {
  it('langfuse 模式缺凭证时启动失败，错误只提变量名', () => {
    // 只给公钥：不得把已有公钥回显到异常信息里。
    let message = '';
    try {
      createTracing({ mode: 'langfuse', langfuse: { publicKey: 'pk-lf-should-not-leak' } });
    } catch (error) {
      message = String(error);
    }
    expect(message).toContain('LANGFUSE_SECRET_KEY');
    expect(message).not.toContain('pk-lf-should-not-leak');

    // 环境变量入口同样在启动期失败，而不是等到第一个请求。
    const langfuseEnv: NodeJS.ProcessEnv = { CHAT_MODE: 'preset', TRACE_MODE: 'langfuse' };
    expect(() => loadConfig(langfuseEnv)).toThrow(/LANGFUSE_PUBLIC_KEY/);

    // 拼错的模式直接报错，避免以为开了追踪却没有任何记录。
    const invalidEnv: NodeJS.ProcessEnv = { TRACE_MODE: 'always' };
    expect(() => loadConfig(invalidEnv)).toThrow(/TRACE_MODE/);
    // 本地模式不需要任何凭证。
    const localEnv: NodeJS.ProcessEnv = { TRACE_MODE: 'local' };
    expect(loadConfig(localEnv).traceMode).toBe('local');
    // 默认关闭。
    const emptyEnv: NodeJS.ProcessEnv = {};
    expect(loadConfig(emptyEnv).traceMode).toBeUndefined();
  });

  it('langfuse 模式与本地模式产出同一套阶段字段', async () => {
    const localRecords: TraceRecord[] = [];
    const local = createTracing({
      mode: 'local',
      sink: { record: (record) => localRecords.push(record) }
    });
    const localApp = buildApp({
      config: { chatMode: 'preset', databasePath: ':memory:' },
      tracer: local.tracer
    });
    await ask(localApp, '换货期限是多久？');
    await localApp.close();

    const exportedRecords: TraceRecord[] = [];
    const exported = createTracing({
      mode: 'langfuse',
      sink: { record: (record) => exportedRecords.push(record) }
    });
    expect(exported.tracer.mode).toBe('langfuse');
    const exportedApp = buildApp({
      config: { chatMode: 'preset', databasePath: ':memory:' },
      tracer: exported.tracer
    });
    const response = await ask(exportedApp, '换货期限是多久？');
    await exportedApp.close();

    expect(response.headers['x-shopcare-trace-id']).toBeTruthy();
    // 阶段名与关键属性一致，说明两个查看端读的是同一份记录。
    expect(exportedRecords[0]!.spans.map((span) => span.name)).toEqual(
      localRecords[0]!.spans.map((span) => span.name)
    );
    expect(exportedRecords[0]!.spans.find((span) => span.name === 'evidence.decision')?.attributes)
      .toEqual(localRecords[0]!.spans.find((span) => span.name === 'evidence.decision')?.attributes);
  });

  it('分段计时字段登记白名单后随导出透传，且不含问句、向量或凭证', async () => {
    const attributes: Array<Record<string, unknown>> = [];
    const exporterStub = {
      export(items: Array<{ attributes: Record<string, unknown> }>, done: (result: { code: number }) => void) {
        for (const item of items) attributes.push(item.attributes);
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
    const tracer = createRecordingTracer({ sink: langfuse.sink });
    // 直接喂一条含分段字段的记录，验证白名单放行与脱敏边界。
    const child = tracer.start({ route: 'chat', traceId: 'c'.repeat(32) });
    child.addSpan(
      'retrieval.candidates',
      {
        indexSource: 'remote',
        vectorBackend: 'milvus',
        vectorActualBackend: 'milvus',
        vectorBinding: 'pub_0123456789abcdef',
        vectorIndexType: 'FLAT',
        vectorResult: 'ok',
        vectorFailure: 'fingerprint_mismatch',
        vectorRecheckMs: 12.5,
        vectorSearchMs: 3.25,
        vectorEncodeCalls: 1,
        vectorSearchCalls: 1,
        documentEncodeCalls: 0,
        queryEncodeCalls: 1,
        queryEncodeHeadersMs: 12.5,
        queryEncodeCompleteMs: 40.25,
        candidateIds: ['faq-exchange-window'],
        // 下列字段不在白名单：不得进入导出。
        question: '换货期限是多久',
        vector: '[0.1,0.2]',
        filePath: '/mnt/vectors/index.json',
        apiKey: 'sk-live-secret',
        address: 'http://10.20.30.40:19530',
        sdkError: 'raw sdk failure reader-secret-123456'
      },
      40.25
    );
    child.end();
    await langfuse.shutdown();

    const flat = JSON.stringify(attributes);
    expect(flat).toContain('indexSource');
    expect(flat).toContain('remote');
    for (const key of [
      'queryEncodeHeadersMs',
      'queryEncodeCompleteMs',
      'vectorBackend',
      'vectorActualBackend',
      'vectorBinding',
      'vectorIndexType',
      'vectorResult',
      'vectorFailure',
      'vectorRecheckMs',
      'vectorSearchMs',
      'vectorEncodeCalls',
      'vectorSearchCalls'
    ]) {
      expect(flat).toContain(key);
    }
    expect(flat).not.toContain('换货期限是多久');
    expect(flat).not.toContain('0.1,0.2');
    expect(flat).not.toContain('/mnt/vectors');
    expect(flat).not.toContain('sk-live-secret');
    expect(flat).not.toContain('10.20.30.40');
    expect(flat).not.toContain('reader-secret-123456');
    expect(flat).not.toContain('raw sdk failure');
  });

  it('熔断 AC6：本地记录和假导出器按实际出站结算，短路没有供应商计时', async () => {
    const records: TraceRecord[] = [];
    const exported: Array<{ attributes: Record<string, unknown>; status: { code: number; message?: string } }> = [];
    const exporter = {
      export(spans: typeof exported, done: (result: { code: number }) => void) {
        exported.push(...spans.map(({ attributes, status }) => ({ attributes, status })));
        done({ code: 0 });
      },
      shutdown: async () => {},
      forceFlush: async () => {}
    };
    const langfuse = createLangfuseExporter({
      publicKey: 'pk-lf-fixture',
      secretKey: 'sk-lf-fixture',
      baseUrl: 'http://127.0.0.1:9',
      exporter: exporter as never
    });
    const provider = vi.fn<typeof fetch>(async (_url, request) => {
      if (provider.mock.calls.length === 1) return new Response(null, { status: 401 });
      if (provider.mock.calls.length <= 4) return new Response(null, { status: 503 });
      const { input } = JSON.parse(String(request?.body)) as { input: string[] };
      const embedding = Array.from({ length: 1024 }, (_value, index) => (index === 0 ? 1 : 0));
      return Response.json({ data: input.map((_text, index) => ({ index, embedding })) });
    });
    vi.stubGlobal('fetch', provider);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let elapsed = 0;
    const app = buildApp({
      config: {
        chatMode: 'preset',
        retrievalStrategy: 'rrf',
        databasePath: ':memory:',
        siliconFlowApiKey: 'test-private-upstream-marker'
      },
      serviceCircuit: { now: () => elapsed },
      tracer: createRecordingTracer({ sink: { record(record) { records.push(record); langfuse.sink.record(record); } } })
    });
    try {
      for (let i = 0; i < 5; i += 1) expect((await ask(app, '换货期限是多久？')).statusCode).toBe(200);
      await vi.advanceTimersByTimeAsync(30_000);
      elapsed = 30_000;
      const recovered = await app.inject({
        method: 'POST', url: '/api/chat/stream', payload: { question: '换货期限是多久？' }
      });
      expect(recovered.body).toContain('"type":"final"');
      expect(recovered.body).not.toContain('dependency.circuit');
    } finally {
      await app.close();
      vi.useRealTimers();
      vi.unstubAllGlobals();
      await langfuse.shutdown();
    }

    const events = records.flatMap((record) => record.spans.filter((span) => span.name === 'dependency.circuit'))
      .map((span) => span.attributes);
    expect(events.map((event) => event.circuitSettlement)).toEqual([
      'auth_rejected', 'failure', 'failure', 'failure', 'short_circuit', 'success', 'success'
    ]);
    expect(events.map((event) => event.circuitTransition)).toEqual([
      undefined, undefined, undefined, 'opened', undefined, 'closed', undefined
    ]);
    expect(events.reduce((sum, event) => sum + Number(event.circuitOutboundCount), 0)).toBe(provider.mock.calls.length);
    expect(events[4]).toMatchObject({ circuitOperation: 'document_embed', circuitState: 'open', circuitOutboundCount: 0 });
    expect(events[5]).toMatchObject({ circuitOperation: 'document_embed', circuitState: 'half_open', circuitOutboundCount: 1 });
    const refused = records[4]?.spans.find((span) => span.name === 'retrieval.candidates');
    expect(refused?.attributes).not.toHaveProperty('documentEncodeCalls');
    expect(refused?.attributes).not.toHaveProperty('documentEncodeCompleteMs');
    const circuitExports = exported.filter(({ attributes }) => 'shopcare.circuitOperation' in attributes);
    expect(circuitExports.map(({ attributes }) => Object.fromEntries(Object.entries(attributes)
      .filter(([key]) => key.startsWith('shopcare.circuit')).map(([key, value]) => [key.slice(9), value])))).toEqual(events);
    expect(circuitExports[0]?.status.message).toBe('upstream_auth');
    expect(JSON.stringify({ records, exported })).not.toMatch(/换货期限是多久|test-private-upstream-marker|pk-lf-fixture|sk-lf-fixture/u);
  });

  it.each([
    ['JSON 熔断', '/api/chat', false],
    ['SSE 熔断', '/api/chat/stream', false],
    ['JSON 本地预算拒绝', '/api/chat', true],
    ['SSE 本地预算拒绝', '/api/chat/stream', true]
  ] as const)('AC6 %s：只把实际发出的三次调用导出为 Langfuse Generation', async (_label, url, budget) => {
    const records: TraceRecord[] = [];
    const exported: Array<{ name: string; attributes: Record<string, unknown> }> = [];
    const exporter = {
      export(spans: typeof exported, done: (result: { code: number }) => void) {
        exported.push(...spans.map(({ name, attributes }) => ({ name, attributes })));
        done({ code: 0 });
      },
      shutdown: async () => {},
      forceFlush: async () => {}
    };
    const langfuse = createLangfuseExporter({
      publicKey: 'pk-lf-fixture',
      secretKey: 'sk-lf-fixture',
      baseUrl: 'http://127.0.0.1:9',
      exporter: exporter as never
    });
    const provider = vi.fn<typeof fetch>(async () => new Response(null, { status: 503 }));
    if (budget) {
      const frame = JSON.stringify({
        model: 'deepseek-chat',
        usage: { prompt_tokens: 20, completion_tokens: 7 },
        choices: [{ delta: { content: '{"id":"q1","status":"insufficient_evidence"}\n' }, finish_reason: 'stop' }]
      });
      provider.mockResolvedValueOnce(new Response(`data: ${frame}\n\ndata: [DONE]\n\n`, {
        headers: { 'content-type': 'text/event-stream' }
      }));
    }
    vi.stubGlobal('fetch', provider);
    const app = buildApp({
      config: {
        chatMode: 'deepseek',
        policyAnswerChain: 'simplified',
        retrievalStrategy: 'bm25',
        databasePath: ':memory:',
        deepseekApiKey: 'synthetic-model-key',
        ...(budget ? { demoAccess: 'restricted', modelBudget: { maxConcurrent: 1, dailyCalls: 3 } } : {})
      },
      serviceCircuit: { now: () => 0 },
      handoffClassifier: { classify: async () => 'policy' },
      tracer: createRecordingTracer({ sink: { record(record) { records.push(record); langfuse.sink.record(record); } } })
    });
    try {
      for (let i = 0; i < 3; i += 1) {
        const response = await ask(app, '换货期限是多久？');
        expect(response.statusCode).toBe(budget && i === 0 ? 200 : 502);
      }
      const refused = await app.inject({
        method: 'POST',
        url,
        headers: { [CHAT_ANSWER_STREAM_HEADER]: '1' },
        payload: { question: '换货期限是多久？' }
      });
      if (url === '/api/chat/stream') {
        const errors = refused.body.split('\n')
          .filter((line) => line.startsWith('data: '))
          .map((line) => JSON.parse(line.slice(6)))
          .filter((event) => event.type === 'error');
        expect(errors).toEqual([expect.objectContaining({
          error: expect.objectContaining({ status: budget ? 'rate_limited' : 'upstream_error' })
        })]);
      } else {
        expect(refused.statusCode).toBe(budget ? 429 : 502);
        if (budget) expect(refused.json()).toMatchObject({ status: 'rate_limited' });
      }
      expect(provider).toHaveBeenCalledTimes(3);
    } finally {
      await app.close();
      vi.unstubAllGlobals();
      await langfuse.shutdown();
    }

    const generation = exported.filter((span) => span.name === 'shopcare.generation.answer');
    expect(generation.map((span) => span.attributes['langfuse.observation.type'])).toEqual([
      'generation', 'generation', 'generation', undefined
    ]);
    const last = records.at(-1)?.spans.find((span) => span.name === 'generation.answer');
    expect(last?.attributes).toMatchObject({ generationOutboundCalls: 0 });
    expect(generation.at(-1)?.attributes['shopcare.generationOutboundCalls']).toBe(0);
    expect(generation.slice(0, 3).map((span) => span.attributes['shopcare.generationOutboundCalls'])).toEqual([1, 1, 1]);
    for (const key of ['model', 'inputTokens', 'outputTokens', 'generationCompleteMs', 'modelInputCandidateIds']) {
      expect(last?.attributes).not.toHaveProperty(key);
      expect(generation.at(-1)?.attributes[`shopcare.${key}`]).toBeUndefined();
    }
    expect(generation.at(-1)?.attributes['langfuse.observation.model.name']).toBeUndefined();
    expect(generation.at(-1)?.attributes['langfuse.observation.usage_details']).toBeUndefined();
    if (budget) {
      expect(generation[0]?.attributes['langfuse.observation.model.name']).toBe('deepseek-chat');
      expect(generation[0]?.attributes['langfuse.observation.usage_details']).toBe('{"input":20,"output":7}');
    }
  });

  it('导出端报错时业务仍按原契约完成', async () => {
    // 模拟导出超时/队列故障：出口直接抛错，记录侧必须吞掉。
    const tracer = createRecordingTracer({
      sink: {
        record() {
          throw new Error('langfuse export timeout');
        }
      }
    });
    const app = buildApp({
      config: { chatMode: 'preset', databasePath: ':memory:' },
      tracer
    });

    const response = await ask(app, '换货期限是多久？');
    expect(response.statusCode).toBe(200);
    const body = response.json<ChatResponse>();
    expect(body.status).toBe('answered');
    // 诊断 ID 仍然下发，便于事后按 ID 查找（即使这次导出丢了）。
    expect(response.headers['x-shopcare-trace-id']).toBeTruthy();

    await app.close();
  });

  it('导出携带服务名、发布版本与部署环境', async () => {
    const spans: Array<{ resource: { attributes: Record<string, unknown> } }> = [];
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
      serviceVersion: '2026.12.3+abc1234',
      deploymentEnvironment: 'staging',
      exporter: exporterStub as never
    });
    const tracer = createRecordingTracer({ sink: langfuse.sink });
    const app = buildApp({
      config: { chatMode: 'preset', databasePath: ':memory:' },
      tracer
    });
    await ask(app, '换货期限是多久？');
    await app.close();
    await langfuse.shutdown();

    // Resource 是所有 Span 共享的，逐个核对可确保没有丢到某一批。
    expect(spans.length).toBeGreaterThan(0);
    for (const item of spans) {
      expect(item.resource.attributes['service.name']).toBe('shopcare-agent');
      expect(item.resource.attributes['service.version']).toBe('2026.12.3+abc1234');
      expect(item.resource.attributes['deployment.environment.name']).toBe('staging');
    }
  });

  it('导出失败时打一条脱敏告警，不包含凭证', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const exporterStub = {
      export(_spans: unknown, done: (result: { code: number; error?: Error }) => void) {
        // 与真实 OTLP 导出器一致：状态码在 error.code 上，message 不含数字。
        const error = Object.assign(new Error('OTLP export failed'), { code: 401 });
        done({ code: 1, error });
      },
      shutdown: async () => {},
      forceFlush: async () => {}
    };
    const langfuse = createLangfuseExporter({
      publicKey: 'pk-lf-should-not-leak',
      secretKey: 'sk-lf-should-not-leak',
      baseUrl: 'http://127.0.0.1:9',
      exporter: exporterStub as never
    });

    const startedAt = Date.now() - 5;
    langfuse.sink.record({
      traceId: 'b'.repeat(32),
      route: 'chat',
      startedAt,
      durationMs: 5,
      attributes: { capability: 'policy', httpStatus: 200 },
      spans: []
    });
    await langfuse.shutdown();

    expect(warn).toHaveBeenCalled();
    const text = warn.mock.calls.map((call) => call.join(' ')).join('\n');
    expect(text).toContain('Langfuse 导出失败');
    // 只带状态码，不把异常正文写进日志。
    expect(text).toContain('HTTP 401');
    expect(text).not.toContain('OTLP export failed');
    expect(text).not.toContain('pk-lf-should-not-leak');
    expect(text).not.toContain('sk-lf-should-not-leak');
    warn.mockRestore();
  });

  it('启动校验报告状态码且不回显 Key 或连接地址', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 401 })));

    await verifyLangfuseCredentials({
      publicKey: 'pk-lf-startup-secret',
      secretKey: 'sk-lf-startup-secret',
      baseUrl: 'https://private-user:private-password@us.cloud.langfuse.com/'
    });

    expect(warn).toHaveBeenCalledTimes(1);
    const text = String(warn.mock.calls[0]![0]);
    expect(text).toContain('HTTP 401');
    expect(text).toContain('LANGFUSE_BASE_URL');
    expect(text).not.toContain('us.cloud.langfuse.com');
    expect(text).not.toContain('private-password');
    expect(text).not.toContain('pk-lf-startup-secret');
    expect(text).not.toContain('sk-lf-startup-secret');

    // 凭证正确时不打扰启动日志。
    warn.mockClear();
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"data":[]}', { status: 200 })));
    await verifyLangfuseCredentials({
      publicKey: 'pk-lf-ok',
      secretKey: 'sk-lf-ok',
      baseUrl: 'https://us.cloud.langfuse.com'
    });
    expect(warn).not.toHaveBeenCalled();

    vi.unstubAllGlobals();
    warn.mockRestore();
  });
});
