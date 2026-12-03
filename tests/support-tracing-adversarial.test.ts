import { describe, expect, it } from 'vitest';
import { SpanStatusCode, type SpanStatus } from '@opentelemetry/api';
import { buildApp } from '../src/server/app';
import type { DeepSeekGenerator } from '../src/server/deepseek/client';
import { DeepSeekError } from '../src/server/deepseek/client';
import type { EmbeddingClient } from '../src/server/faq/vector';
import { EmbeddingError } from '../src/server/faq/vector';
import type { RerankClient } from '../src/server/faq/hybrid';
import {
  createRecordingTracer,
  sanitizeAttributes,
  type TraceRecord
} from '../src/server/tracing';
import { createLangfuseExporter } from '../src/server/tracing/langfuse';
import type { ChatResponse } from '../src/shared/chat';

function recording() {
  const records: TraceRecord[] = [];
  return {
    records,
    tracer: createRecordingTracer({ sink: { record: (record) => records.push(record) } })
  };
}

function ask(app: ReturnType<typeof buildApp>, question: string) {
  return app.inject({ method: 'POST', url: '/api/chat', payload: { question } });
}

function span(record: TraceRecord, name: string) {
  return record.spans.find((item) => item.name === name);
}

/** 捕获导出的 Span 名称与状态；状态是 OpenTelemetry 的独立字段，不能只看属性。 */
function captureExportedSpans() {
  const spans: Array<{ name: string; status: SpanStatus }> = [];
  return {
    spans,
    exporter: {
      export(
        items: Array<{ name: string; status: SpanStatus }>,
        done: (result: { code: number }) => void
      ) {
        spans.push(...items);
        done({ code: 0 });
      },
      shutdown: async () => {},
      forceFlush: async () => {}
    }
  };
}

const vectorFailing: EmbeddingClient = {
  model: 'failing',
  dimensions: 4,
  embed: async () => {
    throw new EmbeddingError('timeout');
  }
};

const generatorAnswering: DeepSeekGenerator = {
  async generate() {
    return {
      status: 'answered',
      faqId: 'faq-exchange-window',
      evidenceQuote: '顾客自签收商品之日起 7 天内（含第 7 天）可提交换货申请',
      answer: '签收后 7 天内可以申请换货。'
    };
  }
};

describe('对抗性回归：追踪边界', () => {
  it('生成模式的向量降级记录实际路线与稳定原因', async () => {
    const { records, tracer } = recording();
    const app = buildApp({
      config: {
        chatMode: 'deepseek',
        retrievalStrategy: 'vector',
        databasePath: ':memory:',
        deepseekApiKey: 'sk-test'
      },
      generate: generatorAnswering,
      embeddingClient: vectorFailing,
      tracer
    });
    await ask(app, '换货期限是多久？');
    await app.close();

    const retrieval = span(records[0]!, 'retrieval.candidates');
    expect(retrieval).toBeDefined();
    expect(retrieval?.attributes.actualRoute).toBe('vector-fallback-bm25');
    expect(retrieval?.attributes.degraded).toBe(true);
    expect(retrieval?.attributes.reason).toBe('timeout');
    expect(retrieval?.attributes.candidateIds).toContain('faq-exchange-window');
    // 模型成功时同样有生成阶段。
    expect(span(records[0]!, 'generation.answer')?.attributes.status).toBe('accepted');
  });

  it('模型上游失败时记录错误阶段与原因，502 仍按原契约返回', async () => {
    const { records, tracer } = recording();
    const app = buildApp({
      config: { chatMode: 'deepseek', databasePath: ':memory:', deepseekApiKey: 'sk-test' },
      generate: {
        async generate() {
          throw new DeepSeekError('timeout');
        }
      },
      tracer
    });
    const response = await ask(app, '换货期限是多久？');
    await app.close();

    // 唯一命中时可以降级，本例模型失败但规则可答，返回 answered。
    expect(response.statusCode).toBe(200);
    const generation = span(records[0]!, 'generation.answer');
    expect(generation?.attributes.status).toBe('error');
    expect(generation?.attributes.reason).toBe('timeout');
    // 最终结果与证据判定保持一致：真的回答了才记 accepted。
    expect(span(records[0]!, 'evidence.decision')?.attributes.decision).toBe('accepted');
  });

  it('未处理异常返回 500 时，轨迹记录真实的 HTTP 状态而不是默认 200', async () => {
    const { records, tracer } = recording();
    const app = buildApp({
      config: { chatMode: 'deepseek', databasePath: ':memory:', deepseekApiKey: 'sk-test' },
      generate: {
        async generate() {
          throw new Error('unexpected bug');
        }
      },
      tracer
    });
    const response = await ask(app, '换货期限是多久？');
    await app.close();

    expect(response.statusCode).toBe(500);
    expect(records[0]!.attributes.httpStatus).toBe(500);
  });

  it('重排异常正文不会进入轨迹：只保留稳定原因码', async () => {
    const { records, tracer } = recording();
    const leakyRerank: RerankClient = {
      model: 'leaky',
      rank: async () => {
        throw new Error('upstream rejected query=换货期限是多久 phone=13812345678 order=SC-ABCDEFGHJKLM');
      }
    };
    const embedding: EmbeddingClient = {
      model: 'fake',
      dimensions: 4,
      embed: async (inputs) => inputs.map(() => [1, 0, 0, 0])
    };
    const app = buildApp({
      config: {
        chatMode: 'preset',
        retrievalStrategy: 'rrf-rerank',
        databasePath: ':memory:'
      },
      embeddingClient: embedding,
      rerankClient: leakyRerank,
      tracer
    });
    await ask(app, '换货期限是多久？');
    await app.close();

    const raw = JSON.stringify(records[0]);
    expect(raw).not.toContain('13812345678');
    expect(raw).not.toContain('SC-ABCDEFGHJKLM');
    expect(raw).not.toContain('upstream rejected');
    const rerank = span(records[0]!, 'retrieval.rerank');
    expect(rerank?.attributes.reason).toBe('upstream_error');
    expect(span(records[0]!, 'retrieval.candidates')?.attributes.reason).toBe('upstream_error');

    // 允许列表本身也不会放行任意异常正文。
    expect(sanitizeAttributes({ reason: 'failed for phone=13812345678' }).reason).toBe(
      'upstream_error'
    );
    expect(sanitizeAttributes({ reason: 'rerank_http_503' }).reason).toBe('rerank_http_503');
    // 名次数组逐项过滤：混进数组的自由文本同样不会透传。
    expect(
      sanitizeAttributes({ candidateIds: ['faq-exchange-window', '13812345678'] }).candidateIds
    ).toEqual(['faq-exchange-window']);
    // 办理标识格式固定，任意字符串不能冒充。
    expect(sanitizeAttributes({ flowId: 'flow_abc123' }).flowId).toBe('flow_abc123');
    expect(sanitizeAttributes({ flowId: 'phone=13812345678' }).flowId).toBeUndefined();
    // 名次字段只接受数组，单个字符串同样不能绕过逐项校验。
    expect(
      sanitizeAttributes({ candidateIds: 'phone=13812345678' }).candidateIds
    ).toBeUndefined();
  });

  it('模型自报的 faqId 不进入轨迹，只记录校验通过的条款', async () => {
    const { records, tracer } = recording();
    const app = buildApp({
      config: { chatMode: 'deepseek', databasePath: ':memory:', deepseekApiKey: 'sk-test' },
      generate: {
        async generate() {
          return {
            status: 'answered',
            faqId: 'SC-ABCDEFGHJKLM',
            evidenceQuote: '7 天内可申请',
            answer: '7 天内可以申请换货。'
          };
        }
      },
      tracer
    });
    await ask(app, '换货期限是多久？');
    await app.close();

    const raw = JSON.stringify(records[0]);
    expect(raw).not.toContain('SC-ABCDEFGHJKLM');
    const generation = span(records[0]!, 'generation.answer');
    expect(generation?.attributes.status).toBe('rejected');
    expect(generation?.attributes.evidenceId).toBeUndefined();
  });

  it('生成模式证据为空但由规则作答时，证据判定与最终结果一致', async () => {
    const { records, tracer } = recording();
    const app = buildApp({
      config: {
        chatMode: 'deepseek',
        retrievalStrategy: 'rrf',
        databasePath: ':memory:',
        deepseekApiKey: 'sk-test'
      },
      generate: generatorAnswering,
      tracer
    });
    const response = await ask(app, '换货期限是多久？');
    await app.close();

    const body = response.json<ChatResponse>();
    expect(body.status).toBe('answered');
    if (body.status !== 'answered') {
      return;
    }
    const evidence = span(records[0]!, 'evidence.decision');
    expect(evidence?.attributes.decision).toBe('accepted');
    expect(evidence?.attributes.evidenceId).toBe(body.source.id);
  });

  it('查单请求带上当前办理的关联标识', async () => {
    const { records, tracer } = recording();
    const app = buildApp({
      config: { chatMode: 'preset', databasePath: ':memory:' },
      tracer
    });
    const claim = await app.inject({
      method: 'POST',
      url: '/api/demo/session',
      payload: {}
    });
    const rawCookie = claim.headers['set-cookie'];
    const cookie = (Array.isArray(rawCookie) ? rawCookie[0] : rawCookie)!.split(';')[0]!;

    const start = await app.inject({
      method: 'POST',
      url: '/api/chat',
      headers: { cookie },
      payload: { question: '我想换货' }
    });
    const flowId = records.find(
      (record) => record.traceId === start.headers['x-shopcare-trace-id']
    )?.attributes.flowId;
    expect(flowId).toBeTruthy();

    const order = await app.inject({
      method: 'POST',
      url: '/api/chat',
      headers: { cookie },
      payload: { question: '查订单 SC-ABCDEFGHJKLM' }
    });
    const orderRecord = records.find(
      (record) => record.traceId === order.headers['x-shopcare-trace-id']
    );
    expect(orderRecord?.attributes.capability).toBe('order_query');
    // 查单与进行中的办理属于同一条服务路径，带同一个服务端关联标识。
    expect(orderRecord?.attributes.flowId).toBe(flowId);
    expect(JSON.stringify(orderRecord)).not.toContain('SC-ABCDEFGHJKLM');

    await app.close();
  });

  it('Langfuse 导出的 Trace ID 与响应头诊断 ID 一致', async () => {    const exported: Array<{ spanContext(): { traceId: string }; name: string }> = [];
    const exporter = {
      export(spans: Array<{ spanContext(): { traceId: string }; name: string }>, done: (result: { code: number }) => void) {
        exported.push(...spans);
        done({ code: 0 });
      },
      shutdown: async () => {},
      forceFlush: async () => {}
    };
    const langfuse = createLangfuseExporter({
      publicKey: 'pk-lf-test',
      secretKey: 'sk-lf-test',
      baseUrl: 'http://127.0.0.1:9',
      exporter: exporter as never
    });
    const tracer = createRecordingTracer({ sink: langfuse.sink });
    const app = buildApp({
      config: { chatMode: 'preset', databasePath: ':memory:' },
      tracer
    });
    const response = await ask(app, '换货期限是多久？');
    await app.close();
    await langfuse.shutdown();

    const traceId = response.headers['x-shopcare-trace-id'];
    expect(typeof traceId).toBe('string');
    expect(exported.length).toBeGreaterThanOrEqual(4);
    expect(exported.every((item) => item.spanContext().traceId === traceId)).toBe(true);
    const names = exported.map((item) => item.name);
    expect(names).toContain('shopcare.request');
    expect(names).toContain('shopcare.evidence.decision');
  });

  it('导出 502 请求时，请求与失败阶段都标记为 Error', async () => {
    const { spans, exporter } = captureExportedSpans();
    const langfuse = createLangfuseExporter({
      publicKey: 'pk-lf-test',
      secretKey: 'sk-lf-test',
      baseUrl: 'http://127.0.0.1:9',
      exporter: exporter as never
    });
    const tracer = createRecordingTracer({ sink: langfuse.sink });
    const app = buildApp({
      config: { chatMode: 'deepseek', databasePath: ':memory:', deepseekApiKey: 'sk-test' },
      generate: {
        async generate() {
          throw new DeepSeekError('quota');
        }
      },
      tracer
    });

    // 没有可降级的唯一依据，上游失败直接返回 502。
    const response = await ask(app, '换货最晚什么时候能办？');
    expect(response.statusCode).toBe(502);
    await app.close();
    await langfuse.shutdown();

    const root = spans.find((item) => item.name === 'shopcare.request');
    expect(root?.status.code).toBe(SpanStatusCode.ERROR);
    expect(root?.status.message).toBe('http_502');
    const generation = spans.find((item) => item.name === 'shopcare.generation.answer');
    expect(generation?.status.code).toBe(SpanStatusCode.ERROR);
    // 状态消息来自已裁剪的稳定码，不会带出异常正文。
    expect(generation?.status.message).toBe('quota');
  });

  it('上游失败但整轮成功降级时，子 Span 报错而请求 Span 成功', async () => {
    const { spans, exporter } = captureExportedSpans();
    const langfuse = createLangfuseExporter({
      publicKey: 'pk-lf-test',
      secretKey: 'sk-lf-test',
      baseUrl: 'http://127.0.0.1:9',
      exporter: exporter as never
    });
    const tracer = createRecordingTracer({ sink: langfuse.sink });
    const app = buildApp({
      config: { chatMode: 'deepseek', databasePath: ':memory:', deepseekApiKey: 'sk-test' },
      generate: {
        async generate() {
          throw new DeepSeekError('timeout');
        }
      },
      tracer
    });

    // 唯一命中期限条款，模型超时后复用预置结论，整轮仍是 200。
    const response = await ask(app, '换货期限是多久？');
    expect(response.statusCode).toBe(200);
    await app.close();
    await langfuse.shutdown();

    expect(spans.find((item) => item.name === 'shopcare.request')?.status.code).toBe(
      SpanStatusCode.OK
    );
    const generation = spans.find((item) => item.name === 'shopcare.generation.answer');
    expect(generation?.status.code).toBe(SpanStatusCode.ERROR);
    expect(generation?.status.message).toBe('timeout');
    // 降级产出可用答案，证据判定仍是正常结论而不是错误。
    expect(spans.find((item) => item.name === 'shopcare.evidence.decision')?.status.code).toBe(
      SpanStatusCode.OK
    );
  });

  it('确认阶段存储故障标记为 Error，消息使用 unavailable', async () => {
    const { spans, exporter } = captureExportedSpans();
    const langfuse = createLangfuseExporter({
      publicKey: 'pk-lf-test',
      secretKey: 'sk-lf-test',
      baseUrl: 'http://127.0.0.1:9',
      exporter: exporter as never
    });
    const startedAt = Date.now() - 10;
    // 直接喂一条确认失败的记录，避免为导出映射再搭一套故障仓储。
    langfuse.sink.record({
      traceId: 'a'.repeat(32),
      route: 'exchange_confirm',
      startedAt,
      durationMs: 10,
      attributes: { capability: 'confirm', httpStatus: 503 },
      spans: [
        {
          name: 'business.exchange_confirm',
          endedAt: startedAt + 10,
          durationMs: 10,
          attributes: { outcome: 'unavailable' }
        }
      ]
    });
    await langfuse.shutdown();

    const root = spans.find((item) => item.name === 'shopcare.request');
    expect(root?.status.code).toBe(SpanStatusCode.ERROR);
    expect(root?.status.message).toBe('http_503');
    const confirmSpan = spans.find((item) => item.name === 'shopcare.business.exchange_confirm');
    expect(confirmSpan?.status.code).toBe(SpanStatusCode.ERROR);
    // 没有 reason 时用状态本身，排障时能直接看出是存储不可用。
    expect(confirmSpan?.status.message).toBe('unavailable');
  });
});

describe('对抗性回归：取值约束与阶段耗时', () => {
  it('原因码只接受登记值，前缀相似的拼写不会被放行', () => {
    expect(sanitizeAttributes({ reason: 'rerank_zhangsan' }).reason).toBe('upstream_error');
    expect(sanitizeAttributes({ reason: 'embedding_sk_live_secret' }).reason).toBe(
      'upstream_error'
    );
    expect(sanitizeAttributes({ reason: `rerank_${'a'.repeat(2000)}` }).reason).toBe(
      'upstream_error'
    );
    // 合法的向量失败枚举不能被误伤。
    expect(sanitizeAttributes({ reason: 'dimension_mismatch' }).reason).toBe(
      'dimension_mismatch'
    );
    expect(sanitizeAttributes({ reason: 'rerank_http_503' }).reason).toBe('rerank_http_503');
  });

  it('枚举与引用字段拒绝自由文本，避免未来调用方把上游文案带进来', () => {
    const sanitized = sanitizeAttributes({
      status: 'phone=13812345678',
      outcome: 'order SC-ABCDEFGHJKLM',
      reasonCode: '换货期限是多久',
      evidenceId: 'SC-ABCDEFGHJKLM',
      capability: 'order_query'
    });
    expect(sanitized).toEqual({ capability: 'order_query' });

    expect(
      sanitizeAttributes({ status: 'insufficient_evidence', outcome: 'already_submitted' })
    ).toEqual({ status: 'insufficient_evidence', outcome: 'already_submitted' });
    expect(sanitizeAttributes({ evidenceId: 'faq-exchange-window' }).evidenceId).toBe(
      'faq-exchange-window'
    );
    expect(sanitizeAttributes({ evidenceId: 'faq-<script>' }).evidenceId).toBeUndefined();
  });

  it('rrf-rerank 缺重排适配器时，预置与生成模式给出同一条降级路线', async () => {
    const embedding: EmbeddingClient = {
      model: 'fake',
      dimensions: 4,
      embed: async (inputs) =>
        inputs.map((text) =>
          text.includes('换货') && text.includes('期限') ? [1, 0, 0, 0] : [0, 1, 0, 0]
        )
    };

    const preset = recording();
    const presetApp = buildApp({
      config: {
        chatMode: 'preset',
        retrievalStrategy: 'rrf-rerank',
        databasePath: ':memory:'
      },
      embeddingClient: embedding,
      tracer: preset.tracer
    });
    await ask(presetApp, '换货期限是多久？');
    await presetApp.close();

    const generated = recording();
    const generatedApp = buildApp({
      config: {
        chatMode: 'deepseek',
        retrievalStrategy: 'rrf-rerank',
        databasePath: ':memory:',
        deepseekApiKey: 'sk-test'
      },
      embeddingClient: embedding,
      generate: generatorAnswering,
      tracer: generated.tracer
    });
    await ask(generatedApp, '换货期限是多久？');
    await generatedApp.close();

    const presetRoute = span(preset.records[0]!, 'retrieval.candidates');
    const generatedRoute = span(generated.records[0]!, 'retrieval.candidates');
    expect(presetRoute?.attributes.actualRoute).toBe('rrf-rerank-fallback-rrf');
    expect(generatedRoute?.attributes.actualRoute).toBe('rrf-rerank-fallback-rrf');
    expect(generatedRoute?.attributes.degraded).toBe(true);
    expect(generatedRoute?.attributes.reason).toBe('重排服务不可用');
  });

  it('证据判定耗时只算校验，不把模型生成时间算进去', async () => {
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const { records, tracer } = recording();
    const slowRerank: RerankClient = {
      model: 'slow',
      rank: async (_query, documents) => {
        await sleep(40);
        return documents.map((_document, index) => ({ index, relevance: documents.length - index }));
      }
    };
    const slowGenerator: DeepSeekGenerator = {
      async generate() {
        await sleep(40);
        return {
          status: 'answered',
          faqId: 'faq-exchange-window',
          evidenceQuote: '顾客自签收商品之日起 7 天内（含第 7 天）可提交换货申请',
          answer: '签收后 7 天内可以申请换货。'
        };
      }
    };
    const embedding: EmbeddingClient = {
      model: 'fake',
      dimensions: 4,
      embed: async (inputs) =>
        inputs.map((text) =>
          text.includes('换货') && text.includes('期限') ? [1, 0, 0, 0] : [0, 1, 0, 0]
        )
    };
    const app = buildApp({
      config: {
        chatMode: 'deepseek',
        retrievalStrategy: 'rrf-rerank',
        databasePath: ':memory:',
        deepseekApiKey: 'sk-test'
      },
      embeddingClient: embedding,
      rerankClient: slowRerank,
      generate: slowGenerator,
      tracer
    });
    await ask(app, '换货期限是多久？');
    await app.close();

    const generation = span(records[0]!, 'generation.answer');
    const evidence = span(records[0]!, 'evidence.decision');
    const rerank = span(records[0]!, 'retrieval.rerank');
    const retrieval = span(records[0]!, 'retrieval.candidates');
    expect(generation!.durationMs).toBeGreaterThanOrEqual(35);
    expect(rerank!.durationMs).toBeGreaterThanOrEqual(35);
    // 证据判定只是门禁与校验，远小于生成与重排。
    expect(evidence!.durationMs).toBeLessThan(20);
    // 召回在融合处结算，不把重排算进去。
    expect(retrieval!.durationMs).toBeLessThan(rerank!.durationMs);
    // 四段互不重叠：相加应接近请求总耗时，而不是成倍放大。
    const total =
      retrieval!.durationMs + rerank!.durationMs + generation!.durationMs + evidence!.durationMs;
    expect(total).toBeLessThanOrEqual(records[0]!.durationMs + 15);
  });

  it('vector 策略缺适配器时仍如实结算 BM25 召回耗时', async () => {
    const { records, tracer } = recording();
    const app = buildApp({
      config: {
        chatMode: 'deepseek',
        retrievalStrategy: 'vector',
        databasePath: ':memory:',
        deepseekApiKey: 'sk-test'
      },
      generate: generatorAnswering,
      tracer
    });
    await ask(app, '换货期限是多久？');
    await app.close();

    const retrieval = span(records[0]!, 'retrieval.candidates');
    expect(retrieval?.attributes.reason).toBe('向量适配器未配置');
    // 实际执行了 BM25，就不能把召回阶段记成 0ms。
    expect(retrieval!.durationMs).toBeGreaterThan(0);
  });
});
