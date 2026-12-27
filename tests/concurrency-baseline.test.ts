import type { FastifyInstance } from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/server/app';
import type { IntentClassifierInput } from '../src/server/chat/handoff';
import type { DeepSeekGenerator } from '../src/server/deepseek/client';
import type { ChatResponse } from '../src/shared/chat';
import { CHAT_CONTEXT_HEADER, CHAT_CONTEXT_STATE_HEADER } from '../src/shared/context';

/**
 * 并发焦点基线：把 1.1 阶段实测、重构前后一致的行为固定为可复跑测试。
 *
 * 场景：先问 L1 建立焦点，再发「那 Pro 呢」并在其分类阶段设闸暂停；暂停期间插入一个空白问题。
 * 放行分类后追问配件，观察焦点是否切到 L1 Pro：
 * - 无插入、或插入 JSON 空白 → 配件回答 L1 Pro（磁吸充电线），Pro 焦点写入。
 * - 插入 SSE 空白 → 配件回答 L1（USB-C 充电线），Pro 焦点未写入。
 * 这是记忆读取时机差异（SSE 在写首帧前先解析上下文、JSON 在校验请求体后才解析）导致的既有行为，
 * 两版一致，重构保持原样，不以本测试「修正」它。
 */
const HOST = 'eval.shopcare.test';
const SAME_ORIGIN = { host: HOST, origin: `http://${HOST}` };

type Inject = Awaited<ReturnType<FastifyInstance['inject']>>;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

function gatedApp(gate: Promise<void>, paused: () => void, now?: () => number) {
  let gated = false;
  const classify = vi.fn(async (input: IntentClassifierInput) => {
    if (!gated && String(input.question).includes('Pro')) {
      gated = true;
      paused();
      await gate;
    }
    return 'product_qa' as const;
  });
  const generate: DeepSeekGenerator = {
    generate: vi.fn(async () => ({ status: 'insufficient_evidence' as const })),
    streamPolicy: vi.fn(async () => undefined)
  };
  const app = buildApp({
    config: {
      chatMode: 'deepseek',
      deepseekApiKey: 'sk-server-test',
      policyAnswerChain: 'simplified',
      retrievalStrategy: 'rrf-rerank'
    },
    handoffClassifier: { classify: classify as never },
    generate,
    ...(now ? { now } : {})
  });
  return { app, classify };
}

interface IssuedContext {
  contextId: string;
  headers: Record<string, string>;
}

async function issueContext(app: FastifyInstance): Promise<IssuedContext> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/chat/context',
    headers: SAME_ORIGIN,
    payload: {}
  });
  const { contextId } = response.json<{ contextId: string }>();
  const raw = response.headers['set-cookie'];
  const first = Array.isArray(raw) ? raw[0] : raw;
  const cookie: string = first ? String(first).split(';')[0]! : '';
  return { contextId, headers: { ...SAME_ORIGIN, cookie, [CHAT_CONTEXT_HEADER]: contextId } };
}

function ask(app: FastifyInstance, question: string, headers: Record<string, string>): Promise<Inject> {
  return app.inject({ method: 'POST', url: '/api/chat', headers, payload: { question } });
}

function askSse(app: FastifyInstance, question: string, headers: Record<string, string>): Promise<Inject> {
  return app.inject({
    method: 'POST',
    url: '/api/chat/stream',
    headers: { ...headers, accept: 'text/event-stream' },
    payload: { question }
  });
}

function eventsOf(response: Inject): Array<{ type: string; response?: ChatResponse; error?: { status: string } }> {
  return response.body
    .split('\n')
    .filter((line) => line.startsWith('data: '))
    .map((line) => JSON.parse(line.slice(6)) as { type: string; response?: ChatResponse; error?: { status: string } });
}

function answerOf(response: Inject, entry: 'json' | 'sse'): ChatResponse | undefined {
  if (entry === 'json') return response.json<ChatResponse>();
  return eventsOf(response).find((event) => event.type === 'final')?.response;
}

/** 配件回答落在哪款：以来源 productId 判定，正文型号只作一致性佐证。 */
function focusOf(answer: ChatResponse | undefined): 'l1-pro' | 'l1' | 'unknown' {
  if (answer?.status !== 'answered') return 'unknown';
  if (answer.source.productId === 'l1-pro') return 'l1-pro';
  if (answer.source.productId === 'l1') return 'l1';
  return 'unknown';
}

/**
 * 设闸期间的插入场景，返回放行后追问配件的焦点归属。
 * `insert` 为 undefined 表示不插入；否则按插入入口发一条空白问题。
 */
async function slowProFocus(insert: 'json' | 'sse' | undefined): Promise<'l1-pro' | 'l1' | 'unknown'> {
  const gate = deferred<undefined>();
  const paused = deferred<undefined>();
  const { app } = gatedApp(gate.promise, () => paused.resolve(undefined));
  try {
    const context = await issueContext(app);
    expect(answerOf(await ask(app, 'L1 的续航多久？', context.headers), 'json')?.status).toBe('answered');

    const slow = ask(app, '那 Pro 呢', context.headers);
    await paused.promise;
    if (insert) {
      const inserted = insert === 'json'
        ? await ask(app, '   ', context.headers)
        : await askSse(app, '   ', context.headers);
      // 空白问题经 schema trim 后不合法，两个入口都拒绝；SSE 错误帧带 invalid_request。
      expect(inserted.statusCode).toBe(400);
      if (insert === 'json') {
        expect(inserted.json<ChatResponse>().status).toBe('invalid_request');
      } else {
        expect(eventsOf(inserted).find((event) => event.type === 'error')?.error?.status).toBe('invalid_request');
      }
    }
    gate.resolve(undefined);
    await slow;

    const follow = answerOf(await ask(app, '它的配件呢', context.headers), 'json');
    return focusOf(follow);
  } finally {
    await app.close();
  }
}

describe('并发焦点基线：慢分类期间的空白插入', () => {
  it('无插入：放行后 Pro 焦点写入，配件回答 L1 Pro', async () => {
    expect(await slowProFocus(undefined)).toBe('l1-pro');
  });

  it('插入 JSON 空白：Pro 焦点仍写入，配件回答 L1 Pro', async () => {
    expect(await slowProFocus('json')).toBe('l1-pro');
  });

  it('插入 SSE 空白：Pro 焦点未写入，配件回答 L1（既有差异）', async () => {
    expect(await slowProFocus('sse')).toBe('l1');
  });

  it('真实句柄闲置过期后空白请求：两端都 invalid_request，仅 SSE 写 reset 头', async () => {
    for (const entry of ['json', 'sse'] as const) {
      // 可控时钟：签发时 t0，随后推进到 TTL 之后，句柄因闲置过期。
      let current = 1_700_000_000_000;
      const { app } = gatedApp(Promise.resolve(), () => undefined, () => current);
      try {
        const context = await issueContext(app);
        current += 31 * 60 * 1000; // CHAT_CONTEXT_TTL_MS 为 30 分钟，越过即过期。

        const response = entry === 'json'
          ? await ask(app, '   ', context.headers)
          : await askSse(app, '   ', context.headers);
        expect(response.statusCode).toBe(400);
        // 空白请求经 schema trim 后不合法：JSON 返回错误体，SSE 返回错误帧，内容一致。
        if (entry === 'json') {
          expect(response.json<ChatResponse>().status).toBe('invalid_request');
          // JSON 先校验请求体再解析上下文，过期句柄不占用代次、不写 reset 头。
          expect(response.headers[CHAT_CONTEXT_STATE_HEADER]).toBeUndefined();
        } else {
          expect(eventsOf(response).find((event) => event.type === 'error')?.error?.status).toBe(
            'invalid_request'
          );
          // SSE 在写首帧前先解析上下文，过期句柄立即写 reset 头。
          expect(response.headers[CHAT_CONTEXT_STATE_HEADER]).toBe('reset');
        }

        // 过期后按无记忆处理：完整型号仍可独立回答，来源 productId 是该型号，而非沿用旧焦点。
        const recover = answerOf(await ask(app, 'L1 的续航多久？', context.headers), 'json');
        expect(recover?.status).toBe('answered');
        if (recover?.status === 'answered') {
          expect(recover.source.productId).toBe('l1');
        }
      } finally {
        await app.close();
      }
    }
  });
});
