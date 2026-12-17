import { describe, expect, it } from 'vitest';
import {
  createSiliconFlowEmbeddings
} from '../src/server/faq/vector';
import { createSiliconFlowRerank } from '../src/server/faq/hybrid';
import { createDeepSeekClient } from '../src/server/deepseek/client';
import {
  enterWithRequestTiming,
  markBudgetDenied,
  recordUpstream,
  sanitizeAttributes,
  upstreamTimingAttributes,
  withTimingLabel,
  withUpstreamOperation,
  ALLOWED_ATTRIBUTE_KEYS
} from '../src/server/tracing';
import type { RequestTimingLog as Log } from '../src/server/tracing/timing';

/**
 * 分段延迟替身：fetch 在 headerDelay 后返回响应头，正文再等 bodyDelay 才到齐。
 * 这样 headersMs 与 completeMs 必然分离，能验证计时点不在同一处。
 */
function delayedResponse(
  payload: string,
  headerDelay: number,
  bodyDelay: number,
  signal?: AbortSignal
): Promise<Response> {
  const encoder = new TextEncoder();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('aborted', 'AbortError'));
      return;
    }
    const onAbort = () => reject(new DOMException('aborted', 'AbortError'));
    signal?.addEventListener('abort', onAbort, { once: true });
    setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          let settled = false;
          const onBodyAbort = () => {
            if (settled) return;
            settled = true;
            controller.error(new DOMException('aborted', 'AbortError'));
          };
          signal?.addEventListener('abort', onBodyAbort, { once: true });
          setTimeout(() => {
            if (settled) return;
            settled = true;
            signal?.removeEventListener('abort', onBodyAbort);
            controller.enqueue(encoder.encode(payload));
            controller.close();
          }, bodyDelay);
        }
      });
      resolve(new Response(body, { status: 200, headers: { 'content-type': 'application/json' } }));
    }, headerDelay);
  });
}

/** 在请求级计时作用域里执行，返回作用域日志供断言。 */
async function inTiming<T>(run: (log: Log) => Promise<T>): Promise<T> {
  const log = enterWithRequestTiming();
  return run(log);
}

describe('分段计时白名单校验', () => {
  it('只登记固定枚举与有限非负数，缺测与异常值都不补零', () => {
    for (const key of [
      'indexSource', 'encodeReason', 'queryEncodeReason', 'classifyResult',
      'rerankResult', 'generationResult', 'streamStatus',
      'documentEncodeCalls', 'documentEncodeHeadersMs', 'documentEncodeCompleteMs',
      'queryEncodeCalls', 'queryEncodeHeadersMs', 'queryEncodeCompleteMs',
      'classifyHeadersMs', 'classifyCompleteMs', 'rerankHeadersMs', 'rerankCompleteMs',
      'generationHeadersMs', 'generationFirstContentMs', 'generationCompleteMs', 'firstDeltaMs'
    ]) {
      expect(ALLOWED_ATTRIBUTE_KEYS.has(key)).toBe(true);
    }
    const clean = sanitizeAttributes({
      indexSource: 'snapshot',
      streamStatus: 'first_content',
      classifyResult: 'timeout',
      documentEncodeCalls: 0,
      queryEncodeHeadersMs: 12.345,
      generationCompleteMs: 88,
      firstDeltaMs: 9.5
    });
    expect(clean).toEqual({
      indexSource: 'snapshot',
      classifyResult: 'timeout',
      documentEncodeCalls: 0,
      queryEncodeHeadersMs: 12.345,
      generationCompleteMs: 88,
      firstDeltaMs: 9.5
    });
    // 非法枚举、负数、NaN、Infinity 与小数次数都丢弃，绝不写成 0。
    expect(sanitizeAttributes({
      indexSource: '手机 13812345678',
      streamStatus: 'sk-live-secret',
      classifyResult: 'whatever',
      documentEncodeHeadersMs: -1,
      queryEncodeCompleteMs: Number.NaN,
      generationCompleteMs: Number.POSITIVE_INFINITY,
      documentEncodeCalls: 1.5,
      queryEncodeCalls: -2
    })).toEqual({});
  });
});

describe('供应商适配器的响应头与完整耗时分离', () => {
  it('向量编码：headersMs 早于 completeMs，结果只记稳定枚举', async () => {
    const client = createSiliconFlowEmbeddings({
      apiKey: 'sk-test', model: 'stub', dimensions: 4,
      fetchImpl: async () => delayedResponse(
        JSON.stringify({ data: [{ index: 0, embedding: [1, 0, 0, 0] }] }), 30, 70
      )
    });
    await inTiming(async (log) => {
      // 与 vectorIndex/vectorRetrieve 真实采集点一致：调用前标记操作类型。
      const vectors = await withUpstreamOperation('document_embed', () => client.embed(['换货期限']));
      expect(vectors).toEqual([[1, 0, 0, 0]]);
      const event = log.events[0]!;
      expect(event.headersMs).toBeGreaterThanOrEqual(20);
      expect(event.completeMs!).toBeGreaterThan(event.headersMs! + 40);
      expect(event.result).toBe('ok');
    });
  });

  it('精排：headersMs 早于 completeMs', async () => {
    const client = createSiliconFlowRerank({
      apiKey: 'sk-test', model: 'stub',
      fetchImpl: async () => delayedResponse(
        JSON.stringify({ results: [{ index: 0, relevance_score: 1 }] }), 30, 70
      )
    });
    await inTiming(async (log) => {
      const ranked = await withUpstreamOperation('rerank', () => client.rank('问题', ['原文']));
      expect(ranked).toEqual([{ index: 0, relevance: 1 }]);
      const event = log.events[0]!;
      expect(event.headersMs).toBeGreaterThanOrEqual(20);
      expect(event.completeMs!).toBeGreaterThan(event.headersMs! + 40);
      expect(event.result).toBe('ok');
    });
  });

  it('生成：headersMs 早于 completeMs，超时记稳定原因', async () => {
    const client = createDeepSeekClient({
      apiKey: 'sk-test',
      fetchImpl: async () => delayedResponse(
        JSON.stringify({ choices: [{ message: { content: JSON.stringify({ status: 'insufficient_evidence' }) } }] }),
        30, 70
      )
    });
    await inTiming(async (log) => {
      const result = await client.generate({ question: '问题', candidates: [] });
      expect(result.status).toBe('insufficient_evidence');
      const event = log.events[0]!;
      expect(event.headersMs).toBeGreaterThanOrEqual(20);
      expect(event.completeMs!).toBeGreaterThan(event.headersMs! + 40);
      expect(event.result).toBe('ok');
    });

    const timeoutClient = createDeepSeekClient({
      apiKey: 'sk-test', timeoutMs: 60,
      fetchImpl: async (_url, init) => delayedResponse('{}', 10, 500, init?.signal ?? undefined)
    });
    await inTiming(async (log) => {
      await expect(timeoutClient.generate({ question: '问题', candidates: [] })).rejects.toMatchObject({ reason: 'timeout' });
      expect(log.events[0]!.result).toBe('timeout');
    });
  });
});

describe('流式生成的首段与终态', () => {
  function sseLine(content: string, finish: string | null = null): string {
    return `data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: finish }] })}\n\n`;
  }

  function sseClient(payload: string, signal?: AbortSignal) {
    const fetchImpl = async (): Promise<Response> => {
      const encoder = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({ start(controller) {
        setTimeout(() => {
          controller.enqueue(encoder.encode(payload));
          controller.close();
        }, 20);
      } });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    };
    return { client: createDeepSeekClient({ apiKey: 'sk-test', fetchImpl }), signal };
  }

  it('首段内容单独计时，空增量与仅终态都不产生 firstContentMs', async () => {
    const good = sseClient(
      sseLine('{"id":"q1","status":"answered","faqId":"faq-x","evidenceQuote":"x","answer":"答"}\n')
      + sseLine('', 'stop') + 'data: [DONE]\n\n'
    );
    await inTiming(async (log) => {
      const items: unknown[] = [];
      await good.client.streamPolicy!({ items: [{ id: 'q1', question: '问', candidates: [] }] }, (item) => items.push(item), new AbortController().signal);
      expect(items).toHaveLength(1);
      const event = log.events[0]!;
      expect(event.firstContentMs).toBeGreaterThanOrEqual(0);
      expect(event.completeMs).toBeGreaterThanOrEqual(event.firstContentMs!);
      expect(event.streamStatus).toBe('completed');
    });

    // 仅终态：只有 finish_reason，没有任何 content 增量（区别于空字符串增量）。
    const terminalFrame = `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`;
    const terminalOnly = sseClient(terminalFrame + 'data: [DONE]\n\n');
    await inTiming(async (log) => {
      await terminalOnly.client.streamPolicy!({ items: [{ id: 'q1', question: '问', candidates: [] }] }, () => {}, new AbortController().signal);
      const event = log.events[0]!;
      expect(event.firstContentMs).toBeUndefined();
      expect(event.streamStatus).toBe('terminal_only');
    });
  });

  it('取消时记 cancelled，首段与完整耗时缺失时不补零', async () => {
    const controller = new AbortController();
    // 正文迟迟不到；客户端外部取消后 fetch 因 signal 中止，正文从未读完。
    const client = createDeepSeekClient({
      apiKey: 'sk-test',
      fetchImpl: async (_url, init) => delayedResponse(sseLine('', null), 20, 5_000, init?.signal ?? undefined)
    });
    await inTiming(async (log) => {
      const pending = client.streamPolicy!(
        { items: [{ id: 'q1', question: '问', candidates: [] }] }, () => {}, controller.signal
      );
      setTimeout(() => controller.abort(), 60);
      await expect(pending).rejects.toMatchObject({ reason: 'unavailable' });
      const event = log.events[0]!;
      expect(event.streamStatus).toBe('cancelled');
      expect(event.firstContentMs).toBeUndefined();
      expect(event.headersMs).toBeGreaterThanOrEqual(0);
      expect(event.completeMs).toBeGreaterThanOrEqual(0);
    });
  });
});

describe('并发问段隔离与聚合', () => {
  it('不同问段的事件按 label 隔离，聚合到对应 Span', () => {
    const log = enterWithRequestTiming();
    withTimingLabel('q1', () => {
      log.observe({ operation: 'query_embed', label: 'q1', headersMs: 5, completeMs: 20, result: 'ok' });
    });
    withTimingLabel('q2', () => {
      log.observe({ operation: 'query_embed', label: 'q2', headersMs: 8, completeMs: 40, result: 'ok' });
    });
    const q1 = upstreamTimingAttributes('retrieval.candidates', log, 'q1');
    const q2 = upstreamTimingAttributes('retrieval.candidates', log, 'q2');
    expect(q1.queryEncodeCompleteMs).toBe(20);
    expect(q2.queryEncodeCompleteMs).toBe(40);
    const all = upstreamTimingAttributes('retrieval.candidates', log);
    // 全局 Span 只收无标签事件；带问段的外呼由各自的 Span 统计，二者不得重叠。
    expect(all.queryEncodeCalls).toBeUndefined();
    expect(all.queryEncodeCompleteMs).toBeUndefined();
    expect(Number(q1.queryEncodeCalls) + Number(q2.queryEncodeCalls)).toBe(2);
  });

  it('双问并行各一次：问段 Span 只计本问段，合计等于实际外呼 2 次', () => {
    const log = enterWithRequestTiming();
    withTimingLabel('q1', () => {
      withUpstreamOperation('query_embed', () => {
        recordUpstream({ headersMs: 5, completeMs: 20, result: 'ok' });
      });
      withUpstreamOperation('document_embed', () => {
        recordUpstream({ headersMs: 4, completeMs: 15, result: 'ok' });
      });
    });
    withTimingLabel('q2', () => {
      withUpstreamOperation('query_embed', () => {
        recordUpstream({ headersMs: 8, completeMs: 40, result: 'ok' });
      });
      withUpstreamOperation('document_embed', () => {
        recordUpstream({ headersMs: 7, completeMs: 30, result: 'ok' });
      });
    });
    const q1 = upstreamTimingAttributes('retrieval.candidates', log, 'q1');
    const q2 = upstreamTimingAttributes('retrieval.candidates', log, 'q2');
    const global = upstreamTimingAttributes('retrieval.candidates', log);
    expect(q1.queryEncodeCalls).toBe(1);
    expect(q2.queryEncodeCalls).toBe(1);
    expect(q1.documentEncodeCalls).toBe(1);
    expect(q2.documentEncodeCalls).toBe(1);
    expect(q1.queryEncodeCompleteMs).toBe(20);
    expect(q2.queryEncodeCompleteMs).toBe(40);
    // 问段各一次 + 全局无标签事件零次，Trace 合计与实际两次外呼一致。
    expect(Number(q1.queryEncodeCalls) + Number(q2.queryEncodeCalls) + Number(global.queryEncodeCalls ?? 0)).toBe(2);
  });

  it('全局一次外呼不被并发问段重复计入：合计修复前高于实际，修复后等于实际 2 次', () => {
    const log = enterWithRequestTiming();
    // 双问并行：q1 的外呼带有问段标识，另一问段的外呼落在全局作用域。
    withTimingLabel('q1', () => {
      withUpstreamOperation('query_embed', () => {
        recordUpstream({ headersMs: 6, completeMs: 22, result: 'ok' });
      });
    });
    withUpstreamOperation('query_embed', () => {
      recordUpstream({ headersMs: 7, completeMs: 26, result: 'ok' });
    });
    expect(log.events.filter((event) => event.operation === 'query_embed' && event.result === 'ok')).toHaveLength(2);

    const q1 = upstreamTimingAttributes('retrieval.candidates', log, 'q1');
    const global = upstreamTimingAttributes('retrieval.candidates', log);
    // 修复前 q1 与全局 Span 都把同一次全局外呼算进去，分别显示 2 次；
    // 验收中的「合计 3 次」即这类跨问段重复。修复后两类 Span 互斥，合计恰为实际 2 次。
    expect(q1.queryEncodeCalls).toBe(1);
    expect(q1.queryEncodeCompleteMs).toBe(22);
    expect(global.queryEncodeCalls).toBe(1);
    expect(Number(q1.queryEncodeCalls) + Number(global.queryEncodeCalls)).toBe(2);
  });

  it('缺测事件不带耗时字段，聚合也不补零', () => {
    const log = enterWithRequestTiming();
    log.observe({ operation: 'document_embed', result: 'auth' });
    const attrs = upstreamTimingAttributes('retrieval.candidates', log);
    expect(attrs.documentEncodeCalls).toBe(1);
    expect(attrs.documentEncodeHeadersMs).toBeUndefined();
    expect(attrs.documentEncodeCompleteMs).toBeUndefined();
    expect(attrs.encodeReason).toBe('auth');
  });

  it('预算拦截不计作已发出，单列为 budgetRejectedCalls', () => {
    const log = enterWithRequestTiming();
    markBudgetDenied();
    // 适配器在 fetch 被拦截后仍会在 finally 补记；改写为 budget_rejected 且清耗时。
    withUpstreamOperation('query_embed', () => {
      recordUpstream({ headersMs: 3, completeMs: 500, result: 'unavailable' });
    });
    const attrs = upstreamTimingAttributes('retrieval.candidates', log);
    expect(attrs.budgetRejectedCalls).toBe(1);
    expect(attrs.queryEncodeCalls).toBeUndefined();
    expect(attrs.queryEncodeHeadersMs).toBeUndefined();
    expect(attrs.queryEncodeCompleteMs).toBeUndefined();
    // 被拒原因仍是稳定枚举，不是适配器误报的 unavailable。
    expect(attrs.queryEncodeReason).toBe('budget_rejected');
  });

  it('白名单接收 budgetRejectedCalls 非负整数', () => {
    expect(sanitizeAttributes({ budgetRejectedCalls: 2 })).toEqual({ budgetRejectedCalls: 2 });
    expect(sanitizeAttributes({ budgetRejectedCalls: 1.5 })).toEqual({});
  });
});
