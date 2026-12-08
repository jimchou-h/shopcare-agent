import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/server/app';
import type {
  DeepSeekGeneration,
  DeepSeekGenerator,
  EvidenceCandidate
} from '../src/server/deepseek/client';
import { FAQ_CORPUS } from '../src/server/faq/corpus';
import { chatStreamEventSchema, type ChatStreamEvent } from '../src/shared/chat-stream';

const windowEntry = FAQ_CORPUS.find((entry) => entry.id === 'faq-exchange-window');
if (!windowEntry) {
  throw new Error('测试语料缺少换货期限条目');
}

const presetConfig = { chatMode: 'preset' as const };

function generatorReturning(generation: DeepSeekGeneration): DeepSeekGenerator {
  return {
    generate: vi.fn(async (_input: { question: string; candidates: readonly EvidenceCandidate[] }) => generation)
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
