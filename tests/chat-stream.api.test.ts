import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/server/app';
import {
  createDeepSeekClient,
  type DeepSeekGeneration,
  type DeepSeekGenerator
} from '../src/server/deepseek/client';
import { FAQ_CORPUS } from '../src/server/faq/corpus';
import { CHAT_ANSWER_STREAM_HEADER, chatStreamEventSchema, type ChatStreamEvent } from '../src/shared/chat-stream';

const windowEntry = FAQ_CORPUS.find((entry) => entry.id === 'faq-exchange-window');
if (!windowEntry) {
  throw new Error('测试语料缺少换货期限条目');
}

const presetConfig = { chatMode: 'preset' as const };

function generatorReturning(generation: DeepSeekGeneration): DeepSeekGenerator {
  return {
    generate: vi.fn(async () => generation)
  };
}

async function stream(question: string, headers: Record<string, string> = {}, generate?: DeepSeekGenerator, url = '/api/chat') {
  const app = buildApp({
    config: generate
      ? {
          chatMode: 'deepseek' as const,
          deepseekApiKey: 'sk-server-test',
          retrievalStrategy: 'rrf-rerank' as const,
          policyAnswerChain: 'simplified' as const,
          traceMode: 'local' as const
        }
      : { ...presetConfig, traceMode: 'local' as const },
    ...(generate ? { generate } : {})
  });
  try {
    const response = await app.inject({
      method: 'POST',
      url,
      headers,
      payload: { question }
    });
    return response;
  } finally {
    await app.close();
  }
}

function parseEvents(body: string): ChatStreamEvent[] {
  return body
    .split('\n')
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trim())
    .filter(Boolean)
    .map((line) => {
      const parsed = chatStreamEventSchema.safeParse(JSON.parse(line));
      if (!parsed.success) {
        throw new Error(`事件不符合契约：${line}`);
      }
      return parsed.data;
    });
}

describe('POST /api/chat SSE 流', () => {
  it('默认仍返回 JSON，未协商时不返回事件流', async () => {
    const response = await stream('换货期限是多久？');
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('application/json');
    expect(response.json()).toMatchObject({ status: 'answered', mode: 'preset' });
  });

  it('协商后先收到阶段事件，再收到终态答复，且带 Trace ID', async () => {
    const response = await stream('换货期限是多久？', { accept: 'text/event-stream' }, undefined, '/api/chat/stream');
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('text/event-stream');

    const events = parseEvents(response.body);
    expect(events.length).toBeGreaterThan(1);
    expect(events[0]?.type).toBe('stage');
    expect(events.at(-1)?.type).toBe('final');
    const traceId = response.headers['x-shopcare-trace-id'];
    expect(typeof traceId).toBe('string');
    expect(events.every((event) => event.traceId === traceId)).toBe(true);

    // 政策问答不应混入查单阶段；能力路由先 running 后 completed，不出现倒序。
    const routeStages = events.filter(
      (event): event is Extract<ChatStreamEvent, { type: 'stage' }> =>
        event.type === 'stage' && event.stage === 'chat.route'
    );
    expect(routeStages.length).toBeGreaterThan(0);
    expect(routeStages[0]?.status).toBe('running');
    expect(routeStages.at(-1)?.status).toBe('completed');
    expect(events.some((event) => event.type === 'stage' && event.stage === 'business.order_query')).toBe(false);

    const stage = events.find((event) => event.type === 'stage' && event.status === 'completed') ?? events[0];
    if (stage?.type === 'stage') {
      expect(stage.durationMs).toBeGreaterThanOrEqual(0);
      expect(JSON.stringify(stage.attributes)).not.toContain('换货期限是多久？');
    }
  });

  it('模型生成链路的阶段与终态来自同一次请求', async () => {
    const generate = generatorReturning({
      status: 'answered',
      faqId: windowEntry.id,
      evidenceQuote: '顾客自签收商品之日起 7 天内（含第 7 天）可提交换货申请',
      answer: '签收后 7 天内（含第 7 天）可申请换货。'
    });
    const response = await stream('换货期限是多久？', { accept: 'text/event-stream' }, generate, '/api/chat/stream');
    const events = parseEvents(response.body);
    expect(events.some((event) => event.type === 'stage' && event.stage === 'generation.answer')).toBe(true);
    const finalEvent = events.at(-1);
    expect(finalEvent?.type).toBe('final');
    if (finalEvent?.type === 'final') {
      expect(finalEvent.response).toMatchObject({ status: 'answered', mode: 'generated' });
    }
    expect(generate.generate).toHaveBeenCalledTimes(1);
  });
});

describe('SSE 实时性', () => {
  it('两项引用同一答案时按完整句逐段发送，终态仍保留两项依据', async () => {
    const streamPolicy = vi.fn<NonNullable<DeepSeekGenerator['streamPolicy']>>(async (_, emit) => {
      for (const id of ['q1', 'q2'] as const) {
        emit({
          id,
status: 'answered',
faqId: 'faq-refund-timeline',
          evidenceQuote: '原支付渠道通常在 1–7 个工作日内退回',
          answer: '退款发起后，原支付渠道通常在 1–7 个工作日内退回。'
        });
        emit({
          id,
status: 'answered',
faqId: 'faq-refund-timeline',
          evidenceQuote: '跨境支付可能延长至 15 个工作日',
          answer: '跨境支付可能延长至 15 个工作日。'
        });
      }
      return undefined;
    });
    const app = buildApp({
      config: {
        chatMode: 'deepseek',
deepseekApiKey: 'test-key',
retrievalStrategy: 'rrf-rerank',
        policyAnswerChain: 'simplified'
      },
      policyPlanReplay: { enabled: true },
      generate: { streamPolicy, generate: vi.fn() },
      handoffClassifier: { classify: async () => ({
        intent: 'policy',
        policyPlan: { kind: 'multiple', items: ['退款到账时候是什么？', '退款能原路到账吗？'] }
      }) }
    });
    try {
      const response = await app.inject({
        method: 'POST',
url: '/api/chat/stream',
        headers: { accept: 'text/event-stream', [CHAT_ANSWER_STREAM_HEADER]: '1' },
        payload: { question: '退款到账时候是什么？退款能原路到账吗？', policyResponseVersion: 2 }
      });
      const events = parseEvents(response.body);
      const deltas = events.filter((event) => event.type === 'answer_delta');
      expect(deltas.map(({ text }) => text)).toEqual([
        '退款发起后，原支付渠道通常在 1–7 个工作日内退回。', '跨境支付可能延长至 15 个工作日。'
      ]);
      expect(events.at(-1)).toMatchObject({ type: 'final',
response: {
        status: 'multi_policy',
items: [
          { id: 'q1', status: 'answered', source: { id: 'faq-refund-timeline' } },
          { id: 'q2', status: 'answered', source: { id: 'faq-refund-timeline' } }
        ]
      } });
      expect(streamPolicy).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });

  it('模型连接未结束时已收到核验且脱敏的正文，伪引文对应的片段不发送', async () => {
    const encoder = new TextEncoder();
    let upstream!: ReadableStreamDefaultController<Uint8Array>;
    const upstreamBody = new ReadableStream<Uint8Array>({ start: (controller) => { upstream = controller; } });
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(upstreamBody, {
      headers: { 'content-type': 'text/event-stream' }
    }));
    const app = buildApp({
      config: {
        chatMode: 'deepseek',
deepseekApiKey: 'test-key',
        retrievalStrategy: 'rrf-rerank',
policyAnswerChain: 'simplified'
      },
      generate: createDeepSeekClient({ apiKey: 'test-key', fetchImpl })
    });
    const record = {
      id: 'q1',
status: 'answered',
faqId: windowEntry.id,
      evidenceQuote: '顾客自签收商品之日起 7 天内（含第 7 天）可提交换货申请'
    };
    const feed = (content: string) => upstream.enqueue(encoder.encode(`data: ${JSON.stringify({
      choices: [{ delta: { content }, finish_reason: null }]
    })}\r\n\r\n`));
    const controller = new AbortController();
    try {
      const address = await app.listen({ port: 0, host: '127.0.0.1' });
      const response = await fetch(`${address}/api/chat/stream`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json', accept: 'text/event-stream', [CHAT_ANSWER_STREAM_HEADER]: '1'
        },
        body: JSON.stringify({ question: '换货期限是多久？' }),
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(4500)])
      });
      feed(`${JSON.stringify({ ...record, evidenceQuote: '伪造引文', answer: '不应显示这段正文。' })}\n`);
      const first = `${JSON.stringify({ ...record, answer: '签收后 7 天内（含第 7 天）可申请换货。' })}\n`;
      feed(first.slice(0, 40));
      feed(first.slice(40));
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let wire = '';
      while (!wire.includes('"type":"answer_delta"')) {
        const chunk = await reader.read();
        if (chunk.done) throw new Error('连接结束前未收到正文');
        wire += decoder.decode(chunk.value, { stream: true });
      }
      expect(JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body))).toMatchObject({ stream: true });
      expect(parseEvents(wire).filter((event) => event.type === 'answer_delta')).toMatchObject([
        { text: '签收后 7 天内（含第 7 天）可申请换货。' }
      ]);
      expect(wire).not.toContain('"type":"final"');

      const privateRecord = `${JSON.stringify({ ...record, answer: '请勿公开手机号 13812345678，示例路88号。' })}\n`;
      const splitAt = privateRecord.indexOf('示例路') + 3;
      feed(privateRecord.slice(0, splitAt));
      feed(privateRecord.slice(splitAt));
      upstream.enqueue(encoder.encode('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'));
      upstream.close();
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        wire += decoder.decode(chunk.value, { stream: true });
      }
      expect(wire).not.toContain('不应显示这段正文');
      expect(wire).not.toContain('13812345678');
      expect(wire).not.toContain('示例路88号');
      const events = parseEvents(wire);
      expect(events.filter((event) => event.type === 'answer_delta')).toHaveLength(2);
      expect(events.at(-1)).toMatchObject({ type: 'final',
response: {
        status: 'answered',
answer: '签收后 7 天内（含第 7 天）可申请换货。请勿公开手机号 138****5678，[地址]。',
        source: { id: windowEntry.id }
      } });
    } finally {
      controller.abort();
      await app.close();
    }
  });

  it('阶段事件在业务完成前即可读到，不等到终态', async () => {
    const app = buildApp({
      config: {
        chatMode: 'deepseek' as const,
        deepseekApiKey: 'sk-server-test',
        retrievalStrategy: 'rrf-rerank' as const,
        policyAnswerChain: 'simplified' as const,
        traceMode: 'local' as const
      },
      generate: {
        generate: async () => {
          // 生成器阶段前已有其它阶段；这里延迟，检验阶段是否先于终态抵达。
          await new Promise((resolve) => setTimeout(resolve, 400));
          return {
            status: 'answered' as const,
            faqId: windowEntry.id,
            evidenceQuote: '顾客自签收商品之日起 7 天内（含第 7 天）可提交换货申请',
            answer: '签收后 7 天内可申请换货。'
          };
        }
      }
    });
    try {
      const address = await app.listen({ port: 0, host: '127.0.0.1' });
      const started = Date.now();
      const response = await fetch(`${address}/api/chat/stream`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
        body: JSON.stringify({ question: '换货期限是多久？' })
      });
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let firstStageAt: number | undefined;
      let finalAt: number | undefined;
      let sawFinal = false;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        if (buffer.includes('"type":"stage"') && firstStageAt === undefined) {
          firstStageAt = Date.now() - started;
        }
        if (buffer.includes('"type":"final"') && finalAt === undefined) {
          finalAt = Date.now() - started;
          sawFinal = true;
        }
      }

      expect(firstStageAt).toBeDefined();
      expect(sawFinal).toBe(true);
      // 相对终态比较：阶段必须早于生成器延迟结束后的终态，不用墙钟阈值赌机器负载。
      expect(finalAt!).toBeGreaterThanOrEqual(400);
      expect(firstStageAt!).toBeLessThan(finalAt! - 100);
    } finally {
      await app.close();
    }
  });
});


describe('SSE 阶段状态', () => {
  it('生成阶段先发 running，再发 completed，且进行中不带耗时', async () => {
    const app = buildApp({
      config: {
        chatMode: 'deepseek' as const,
        deepseekApiKey: 'sk-server-test',
        retrievalStrategy: 'rrf-rerank' as const,
        policyAnswerChain: 'simplified' as const,
        traceMode: 'local' as const
      },
      generate: {
        generate: async () => {
          await new Promise((resolve) => setTimeout(resolve, 120));
          return {
            status: 'answered' as const,
            faqId: windowEntry.id,
            evidenceQuote: '顾客自签收商品之日起 7 天内（含第 7 天）可提交换货申请',
            answer: '签收后 7 天内可申请换货。'
          };
        }
      }
    });
    try {
      const address = await app.listen({ port: 0, host: '127.0.0.1' });
      const response = await fetch(`${address}/api/chat/stream`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
        body: JSON.stringify({ question: '换货期限是多久？' })
      });
      const events = parseEvents(await response.text());
      const runningIndex = events.findIndex(
        (event) => event.type === 'stage' && event.stage === 'generation.answer' && event.status === 'running'
      );
      const completedIndex = events.findIndex(
        (event) => event.type === 'stage' && event.stage === 'generation.answer' && event.status === 'completed'
      );
      expect(runningIndex).toBeGreaterThanOrEqual(0);
      expect(completedIndex).toBeGreaterThan(runningIndex);
      const running = events[runningIndex];
      const completed = events[completedIndex];
      if (running?.type === 'stage') {
        expect(running.durationMs).toBeUndefined();
      }
      if (running?.type === 'stage' && completed?.type === 'stage') {
        // 同一次阶段执行共用序号，前端据此更新同一行而不是新增一行。
        expect(running.sequence).toBe(completed.sequence);
      }
    } finally {
      await app.close();
    }
  });
});


describe('SSE 进度与遥测开关', () => {
  it('TRACE_MODE=off 时仍返回阶段事件，且不依赖导出器', async () => {
    const app = buildApp({ config: { chatMode: 'preset' } });
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/api/chat/stream',
        headers: { accept: 'text/event-stream' },
        payload: { question: '换货期限是多久？' }
      });
      expect(response.statusCode).toBe(200);
      const events = parseEvents(response.body);
      expect(events.some((event) => event.type === 'stage')).toBe(true);
      expect(events.at(-1)?.type).toBe('final');
      expect(typeof response.headers['x-shopcare-trace-id']).toBe('string');
    } finally {
      await app.close();
    }
  });
});


describe('SSE 回退可见性', () => {
  it('正文后上游掉线以一个错误结束，生成熔断由 JSON 与 SSE 共用', async () => {
    const question = '换货期限是多久？';
    const evidenceQuote = '顾客自签收商品之日起 7 天内（含第 7 天）可提交换货申请';
    const record = {
      id: 'q1',
      status: 'answered',
      faqId: windowEntry.id,
      evidenceQuote,
      answer: '签收后 7 天内（含第 7 天）可申请换货。'
    };
    const contentFrame = (item: unknown) => `data: ${JSON.stringify({
      choices: [{ delta: { content: `${JSON.stringify(item)}\n` }, finish_reason: null }]
    })}\n\n`;
    const headers = { 'content-type': 'text/event-stream' };
    const complete = (item: unknown) => new Response(
      `${contentFrame(item)}data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n`,
      { headers }
    );
    let sent = false;
    const disconnected = new Response(new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent) {
          controller.error(new TypeError('terminated', { cause: { code: 'UND_ERR_SOCKET' } }));
          return;
        }
        sent = true;
        controller.enqueue(new TextEncoder().encode(contentFrame(record)));
      }
    }, { highWaterMark: 0 }), { headers });
    let finishProbe!: (response: Response) => void;
    const heldProbe = new Promise<Response>((resolve) => { finishProbe = resolve; });
    let notifyProbe!: () => void;
    const probeStarted = new Promise<void>((resolve) => { notifyProbe = resolve; });
    const fetchProvider = vi.fn<typeof fetch>()
      .mockImplementation(async () => complete(record))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(disconnected)
      .mockImplementationOnce(async () => complete({ ...record, evidenceQuote: '合成伪引文' }))
      .mockResolvedValueOnce(new Response(null, { status: 429 }))
      .mockImplementationOnce(() => {
        notifyProbe();
        return heldProbe;
      });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.stubGlobal('fetch', fetchProvider);
    const app = buildApp({
      config: {
        chatMode: 'deepseek',
        deepseekApiKey: 'test-key',
        databasePath: ':memory:',
        policyAnswerChain: 'simplified'
      },
      serviceCircuit: { now: () => 0 },
      handoffClassifier: { classify: async () => 'policy' }
    });
    try {
      const ask = (streamed = false) => app.inject({
        method: 'POST',
        url: streamed ? '/api/chat/stream' : '/api/chat',
        headers: streamed ? { accept: 'text/event-stream', [CHAT_ANSWER_STREAM_HEADER]: '1' } : {},
        payload: { question }
      });
      expect((await ask()).statusCode).toBe(502);
      const events = parseEvents((await ask(true)).body);
      expect(events.filter((event) => event.type === 'answer_delta')).toMatchObject([{ text: record.answer }]);
      expect(events.filter((event) => event.type === 'final' || event.type === 'error')).toMatchObject([
        { type: 'error', error: { status: 'upstream_error' } }
      ]);
      expect(fetchProvider).toHaveBeenCalledTimes(2);
      expect((await ask()).json()).toMatchObject({ status: 'insufficient_evidence' });
      expect((await ask()).statusCode).toBe(502);
      expect((await ask()).statusCode).toBe(502);
      const short = parseEvents((await ask(true)).body);
      expect(short.at(-1)).toMatchObject({ type: 'error', error: { status: 'upstream_error' } });
      const failed = short.find((event) => event.type === 'stage' && event.stage === 'generation.answer' && event.status === 'failed');
      expect(failed).toMatchObject({ type: 'stage', attributes: { generationReasonCode: 'upstream_error' } });
      if (failed?.type === 'stage') {
        expect(failed.attributes.modelInputCandidateIds).toBeUndefined();
        expect(failed.attributes.generationCompleteMs).toBeUndefined();
      }
      expect(fetchProvider).toHaveBeenCalledTimes(4);

      await vi.advanceTimersByTimeAsync(30_000);
      const probe = ask();
      await probeStarted;
      const blocked = await Promise.all(Array.from({ length: 9 }, () => ask(true)));
      expect(blocked.every(({ body }) => parseEvents(body).at(-1)?.type === 'error')).toBe(true);
      expect(fetchProvider).toHaveBeenCalledTimes(5);
      finishProbe(complete({ id: 'q1', status: 'insufficient_evidence' }));
      expect((await probe).json()).toMatchObject({ status: 'insufficient_evidence' });
      expect(parseEvents((await ask(true)).body).at(-1)).toMatchObject({ type: 'final', response: { status: 'answered' } });
      expect(fetchProvider).toHaveBeenCalledTimes(6);
      for (const [, request] of fetchProvider.mock.calls) {
        const { messages } = JSON.parse(String(request?.body));
        const original = JSON.parse(messages[1].content).items[0];
        expect(original.question).toBe(question);
        expect(original.candidates).toEqual(expect.arrayContaining([expect.objectContaining({ faqId: windowEntry.id })]));
      }
    } finally {
      finishProbe(new Response(null, { status: 503 }));
      await app.close();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it('顾客取消半开 JSON 请求后，下一笔可经 SSE 重新探测', async () => {
    const fetchLocal = fetch;
    const question = '换货期限是多久？';
    const cancel = new AbortController();
    let notifyProbe!: () => void;
    const probeStarted = new Promise<void>((resolve) => { notifyProbe = resolve; });
    let notifyAbort!: () => void;
    const probeAborted = new Promise<void>((resolve) => { notifyAbort = resolve; });
    const fetchProvider = vi.fn<typeof fetch>()
      .mockImplementation(async () => new Response([
        `data: ${JSON.stringify({ choices: [{ delta: { content: '{"id":"q1","status":"insufficient_evidence"}\n' } }] })}`,
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}',
        'data: [DONE]', ''
      ].join('\n\n')))
      .mockImplementationOnce(async () => new Response(null, { status: 503 }))
      .mockImplementationOnce(async () => new Response(null, { status: 503 }))
      .mockImplementationOnce(async () => new Response(null, { status: 503 }))
      .mockImplementationOnce(async (_url, request) => new Promise<Response>((_resolve, reject) => {
        const signal = request!.signal!;
        signal.addEventListener('abort', () => {
          notifyAbort();
          reject(signal.reason);
        }, { once: true });
        notifyProbe();
      }));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.stubGlobal('fetch', fetchProvider);
    const app = buildApp({
      config: { chatMode: 'deepseek', deepseekApiKey: 'test-key', databasePath: ':memory:', policyAnswerChain: 'simplified' },
      serviceCircuit: { now: () => 0 },
      handoffClassifier: { classify: async () => 'policy' }
    });
    try {
      const ask = (url = '/api/chat') => app.inject({ method: 'POST', url, payload: { question } });
      const address = await app.listen({ port: 0, host: '127.0.0.1' });
      for (let index = 0; index < 3; index += 1) expect((await ask()).statusCode).toBe(502);
      await vi.advanceTimersByTimeAsync(30_000);
      const pending = fetchLocal(`${address}/api/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ question }),
        signal: cancel.signal
      });
      const aborted = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
      await probeStarted;
      cancel.abort();
      await aborted;
      await probeAborted;
      expect(parseEvents((await ask('/api/chat/stream')).body).at(-1)).toMatchObject({
        type: 'final', response: { status: 'insufficient_evidence' }
      });
      expect((await ask()).json()).toMatchObject({ status: 'insufficient_evidence' });
      expect(fetchProvider).toHaveBeenCalledTimes(6);
    } finally {
      cancel.abort();
      await app.close();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it('简化链路生成故障时返回可重试错误，生成阶段不带回退标记', async () => {
    const app = buildApp({
      config: {
        chatMode: 'deepseek' as const,
        deepseekApiKey: 'sk-server-test',
        retrievalStrategy: 'rrf-rerank' as const,
        policyAnswerChain: 'simplified' as const,
        traceMode: 'local' as const
      },
      generate: {
        generate: vi.fn(async () => {
          throw new Error('model unavailable');
        })
      }
    });
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/api/chat/stream',
        headers: { accept: 'text/event-stream' },
        payload: { question: '换货期限是多久？' }
      });
      expect(response.statusCode).toBe(502);
      const events = parseEvents(response.body);
      const generation = events.find(
        (event) => event.type === 'stage' && event.stage === 'generation.answer' && event.status === 'failed'
      );
      expect(generation).toBeDefined();
      if (generation?.type === 'stage') {
        expect(generation.attributes.fallback).toBeUndefined();
        expect(generation.attributes.generationReasonCode).toBe('upstream_error');
      }
      const last = events.at(-1);
      expect(last?.type).toBe('error');
      if (last?.type === 'error') {
        expect(last.error.status).toBe('upstream_error');
      }
    } finally {
      await app.close();
    }
  });
});
