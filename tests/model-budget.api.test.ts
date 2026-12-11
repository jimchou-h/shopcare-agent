import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CHAT_ANSWER_STREAM_HEADER } from '../src/shared/chat-stream';
import { removeTempDir } from './support/temp';
import { expect, it, vi } from 'vitest';
import { buildApp } from '../src/server/app';

const question = '签收后几天内可以申请换货？';
const clarification = () => Response.json({
  choices: [{ message: { content: JSON.stringify({ intent: 'clarify' }) } }]
});

it('公开问答耗尽供应商次数后保持零模型调用的业务分支', async () => {
  const providerFetch = vi.fn<typeof fetch>(async () => clarification());
  vi.stubGlobal('fetch', providerFetch);
  const app = buildApp({
    config: {
      chatMode: 'deepseek', deepseekApiKey: 'test-key', demoAccess: 'restricted',
      databasePath: ':memory:', modelBudget: { maxConcurrent: 1, dailyCalls: 1 }
    }
  });
  const ask = (input: string) => app.inject({ method: 'POST', url: '/api/chat', payload: { question: input } });
  try {
    expect((await ask(question)).statusCode).toBe(200);
    const limited = await ask(question);
    expect(limited.statusCode).toBe(429);
    expect(limited.json()).toMatchObject({ status: 'rate_limited' });
    expect((await ask('帮我转人工')).json()).toMatchObject({ status: 'handoff' });
    expect(providerFetch).toHaveBeenCalledTimes(1);
  } finally {
    await app.close();
    vi.unstubAllGlobals();
  }
});
it('并发额度由真实外部调用占用，供应商失败后释放', async () => {
  let acknowledgeStart!: () => void;
  const started = new Promise<void>((resolve) => { acknowledgeStart = resolve; });
  let releaseProvider!: () => void;
  const blocked = new Promise<void>((resolve) => { releaseProvider = resolve; });
  const providerFetch = vi.fn<typeof fetch>()
    .mockImplementationOnce(async () => {
      acknowledgeStart();
      await blocked;
      throw new Error('test upstream error');
    })
    .mockImplementation(async () => clarification());
  vi.stubGlobal('fetch', providerFetch);
  const app = buildApp({
    config: {
      chatMode: 'deepseek', deepseekApiKey: 'test-key', demoAccess: 'restricted',
      databasePath: ':memory:', modelBudget: { maxConcurrent: 1, dailyCalls: 10 }
    }
  });
  const ask = () => app.inject({ method: 'POST', url: '/api/chat', payload: { question } });
  const inFlight = Promise.resolve(ask());
  try {
    await started;
    expect((await ask()).statusCode).toBe(429);
    expect(providerFetch).toHaveBeenCalledTimes(1);
    releaseProvider();
    expect((await inFlight).statusCode).toBe(502);
    expect((await ask()).statusCode).toBe(200);
    expect(providerFetch).toHaveBeenCalledTimes(2);
  } finally {
    releaseProvider();
    await inFlight;
    await app.close();
    vi.unstubAllGlobals();
  }
});

it('日额度跨重启保留，SSE 显示同一错误码并在次日恢复', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'shopcare-model-budget-'));
  const databasePath = join(directory, 'demo.sqlite');
  let now = Date.UTC(2026, 11, 11, 8);
  const providerFetch = vi.fn<typeof fetch>(async () => clarification());
  vi.stubGlobal('fetch', providerFetch);
  const open = () => buildApp({
    config: {
      chatMode: 'deepseek', deepseekApiKey: 'test-key', demoAccess: 'restricted',
      databasePath, modelBudget: { maxConcurrent: 1, dailyCalls: 1 }
    },
    now: () => now
  });
  const ask = (app: ReturnType<typeof open>) => app.inject({
    method: 'POST', url: '/api/chat', payload: { question }
  });

  try {
    const first = open();
    try {
      expect((await ask(first)).statusCode).toBe(200);
    } finally {
      await first.close();
    }
    const rebuilt = open();
    try {
      const stream = await rebuilt.inject({
        method: 'POST', url: '/api/chat/stream',
        headers: { accept: 'text/event-stream', [CHAT_ANSWER_STREAM_HEADER]: '1' },
        payload: { question }
      });
      expect(stream.payload).toContain('"type":"error"');
      expect(stream.payload).toContain('"status":"rate_limited"');
      expect(providerFetch).toHaveBeenCalledTimes(1);
      now += 24 * 60 * 60_000;
      expect((await ask(rebuilt)).statusCode).toBe(200);
      expect(providerFetch).toHaveBeenCalledTimes(2);
    } finally {
      await rebuilt.close();
    }
  } finally {
    vi.unstubAllGlobals();
    removeTempDir(directory);
  }
});
it('取消正在生成的 SSE 后结束上游并释放付费并发', async () => {
  const localFetch = globalThis.fetch;
  let signalStarted!: () => void;
  const started = new Promise<void>((resolve) => { signalStarted = resolve; });
  let signalAborted!: () => void;
  const aborted = new Promise<void>((resolve) => { signalAborted = resolve; });
  const providerFetch = vi.fn<typeof fetch>()
    .mockImplementationOnce(async (_url, options) => {
      signalStarted();
      return new Promise<Response>((_resolve, reject) => {
        options?.signal?.addEventListener('abort', () => {
          signalAborted();
          reject(new DOMException('cancelled', 'AbortError'));
        }, { once: true });
      });
    })
    .mockImplementation(async () => new Response(null, { status: 503 }));
  vi.stubGlobal('fetch', providerFetch);
  const app = buildApp({
    config: {
      chatMode: 'deepseek', deepseekApiKey: 'test-key', demoAccess: 'restricted',
      databasePath: ':memory:', policyAnswerChain: 'simplified',
      modelBudget: { maxConcurrent: 1, dailyCalls: 5 }
    },
    handoffClassifier: { classify: async () => 'policy' }
  });
  const controller = new AbortController();
  try {
    const baseUrl = await app.listen({ port: 0, host: '127.0.0.1' });
    await localFetch(baseUrl + '/api/chat/stream', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream', [CHAT_ANSWER_STREAM_HEADER]: '1' },
      body: JSON.stringify({ question }),
      signal: controller.signal
    });
    await started;
    controller.abort();
    await aborted;
    await vi.waitFor(async () => {
      const result = await app.inject({ method: 'POST', url: '/api/chat', payload: { question } });
      expect(result.statusCode).toBe(502);
    });
    expect(providerFetch).toHaveBeenCalledTimes(2);
  } finally {
    controller.abort();
    await app.close();
    vi.unstubAllGlobals();
  }
});
