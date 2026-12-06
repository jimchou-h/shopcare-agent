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

    const stage = events[0];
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
