import type { FastifyInstance } from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/server/app';
import type { AnswerCacheStore } from '../src/server/chat/answer-cache';
import type { IntentClassifierInput } from '../src/server/chat/handoff';
import type { DeepSeekGeneration, DeepSeekGenerator } from '../src/server/deepseek/client';
import type { ChatResponse } from '../src/shared/chat';
import { CHAT_CONTEXT_HEADER, CHAT_CONTEXT_STATE_HEADER } from '../src/shared/context';

const HOST = 'eval.shopcare.test';
const SAME_ORIGIN = { host: HOST, origin: `http://${HOST}` };

const L1_JOINT_QUESTION = '它的 USB-C 充电线丢了，还能申请无理由退货吗？';
const FOLLOW_UP_QUESTION = '它的充电线丢了还能退吗？';
const RETURN_WINDOW_QUESTION = '退货期限是多久？';

type Classify = (input: IntentClassifierInput | string) => Promise<unknown>;

const questionOf = (input: IntentClassifierInput | string): string =>
  typeof input === 'string' ? input : input.question;

interface GenerationCall {
  question: string;
  candidateIds: string[];
}

/** 联合问答生成替身：按偏好条款作答，并记录实际入模问句与候选。 */
function generationStub(preferredIds: readonly string[] = ['faq-return-condition']) {
  const calls: GenerationCall[] = [];
  const generate = vi.fn(
    async (input: {
      question: string;
      candidates: readonly { faqId: string; excerpt: string }[];
    }): Promise<DeepSeekGeneration> => {
      calls.push({
        question: input.question,
        candidateIds: input.candidates.map((candidate) => candidate.faqId)
      });
      const policy =
        input.candidates.find((candidate) => preferredIds.includes(candidate.faqId)) ??
        input.candidates.find((candidate) => candidate.faqId.startsWith('faq-'));
      if (!policy) return { status: 'insufficient_evidence' };
      return {
        status: 'answered',
        faqId: policy.faqId,
        evidenceQuote: policy.excerpt,
        answer: policy.excerpt
      };
    }
  );
  return { generator: { generate } as DeepSeekGenerator, calls };
}

function memoryStore() {
  const map = new Map<string, string>();
  const store: AnswerCacheStore = {
    get: vi.fn(async (key: string) => map.get(key)),
    set: vi.fn(async (key: string, value: string, _ttlMs: number) => {
      map.set(key, value);
    })
  };
  return { store, map };
}

interface JointAppOptions {
  classify: Classify;
  generate: DeepSeekGenerator;
  cache?: boolean;
  direct?: boolean;
  store?: AnswerCacheStore;
}

function jointApp(options: JointAppOptions) {
  return buildApp({
    config: {
      chatMode: 'deepseek',
      deepseekApiKey: 'sk-server-test',
      policyAnswerChain: 'simplified',
      retrievalStrategy: 'rrf-rerank',
      ...(options.direct
        ? { directAnswer: { enabled: true }, policyPreclassificationEnabled: true }
        : {}),
      ...(options.cache
        ? {
            answerCache: {
              enabled: true,
              url: 'redis://test',
              ttlMs: 600_000,
              timeoutMs: 50,
              namespace: 'test'
            }
          }
        : {})
    },
    handoffClassifier: { classify: options.classify as never },
    generate: options.generate,
    ...(options.cache && options.store ? { answerCacheStore: options.store } : {})
  });
}

interface IssuedContext {
  contextId: string;
  cookie: string;
}

function cookieOf(response: {
  headers: Record<string, string | string[] | number | undefined>;
}): string | undefined {
  const raw = response.headers['set-cookie'];
  const first = Array.isArray(raw) ? raw[0] : raw;
  return first ? String(first).split(';')[0] : undefined;
}

async function issueContext(app: FastifyInstance): Promise<IssuedContext> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/chat/context',
    headers: SAME_ORIGIN,
    payload: {}
  });
  expect(response.statusCode).toBe(201);
  return {
    contextId: response.json<{ contextId: string }>().contextId,
    cookie: cookieOf(response) ?? ''
  };
}

async function ask(
  app: FastifyInstance,
  question: string,
  where: IssuedContext
): Promise<ChatResponse> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/chat',
    headers: {
      ...SAME_ORIGIN,
      cookie: where.cookie,
      [CHAT_CONTEXT_HEADER]: where.contextId
    },
    payload: { question }
  });
  expect(response.statusCode).toBe(200);
  expect(response.headers[CHAT_CONTEXT_STATE_HEADER]).toBeUndefined();
  return response.json<ChatResponse>();
}

async function askSse(
  app: FastifyInstance,
  question: string,
  where: IssuedContext
): Promise<{ events: { type: string; stage?: string; attributes?: Record<string, unknown>; response?: ChatResponse }[] }> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/chat/stream',
    headers: {
      ...SAME_ORIGIN,
      accept: 'text/event-stream',
      cookie: where.cookie,
      [CHAT_CONTEXT_HEADER]: where.contextId
    },
    payload: { question }
  });
  expect(response.statusCode).toBe(200);
  const events = response.body
    .split('\n')
    .filter((line) => line.startsWith('data: '))
    .map(
      (line) =>
        JSON.parse(line.slice(6)) as {
          type: string;
          stage?: string;
          attributes?: Record<string, unknown>;
          response?: ChatResponse;
        }
    );
  return { events };
}

function finalOf(events: { type: string; response?: ChatResponse }[]): ChatResponse | undefined {
  return events.find((event) => event.type === 'final')?.response;
}

function answeredOf(body: ChatResponse | undefined): Extract<ChatResponse, { status: 'answered' }> {
  if (body?.status !== 'answered') throw new Error(`期望 answered，实际 ${body?.status ?? '空响应'}`);
  return body;
}

describe('商品与政策联合追问：沿用已确认型号', () => {
  it('L1 之后问「它的 USB-C 充电线丢了…」沿用 L1，政策只检索原问', async () => {
    const classify = vi.fn(async (input: IntentClassifierInput | string) =>
      questionOf(input).includes('充电线') ? 'product_policy_qa' : 'product_qa'
    );
    const stub = generationStub();
    const app = jointApp({ classify, generate: stub.generator });
    try {
      const context = await issueContext(app);
      expect((await ask(app, 'L1 的续航多久？', context)).status).toBe('answered');

      const body = answeredOf(await ask(app, L1_JOINT_QUESTION, context));
      // 商品事实来自上一轮 L1：本轮原问里没有型号，却拿到了同一 SKU 的规格与配件。
      expect(body.answer).toContain('L1的规格：');
      expect(body.answer).toContain('USB-C 充电线');
      expect(body.answer).not.toContain('磁吸充电线');
      const sources = body.sources ?? [body.source];
      expect(sources.filter((source) => source.kind === 'product').map((source) => source.id)).toEqual([
        'product:l1:spec',
        'product:l1:accessories'
      ]);
      expect(sources.some((source) => (source.kind ?? 'faq') === 'faq')).toBe(true);

      // 最多一次联合生成，检索与生成都只用本轮脱敏原问，不拼接历史或改写句。
      expect(stub.calls).toHaveLength(1);
      expect(stub.calls[0]?.question).toBe(L1_JOINT_QUESTION);
      expect(stub.calls[0]?.candidateIds).toEqual(
        expect.arrayContaining(['product:l1:spec', 'product:l1:accessories'])
      );

      // 分类仍只返回原标签，提示只带已核实的类型与公开型号。
      expect(classify).toHaveBeenCalledTimes(2);
      expect(classify.mock.calls[1]?.[0]).toMatchObject({
        question: L1_JOINT_QUESTION,
        contextHint: { kind: 'product', model: 'L1' }
      });

      // 联合焦点保留 SKU：下一轮商品单问无需再说型号。
      const followUp = answeredOf(await ask(app, '它的配件呢', context));
      expect(followUp.answer).toContain('L1 的公开资料');
      expect(followUp.answer).toContain('USB-C 充电线');
      expect(stub.calls).toHaveLength(1);
    } finally {
      await app.close();
    }
  });

  it('L1 Pro 的联合追问只带本型号配件，不互相借用', async () => {
    const classify = vi.fn(async (input: IntentClassifierInput | string) =>
      questionOf(input).includes('充电线') ? 'product_policy_qa' : 'product_qa'
    );
    const app = jointApp({ classify, generate: generationStub().generator });
    try {
      const context = await issueContext(app);
      expect((await ask(app, 'L1 Pro 的续航多久？', context)).status).toBe('answered');

      const body = answeredOf(await ask(app, FOLLOW_UP_QUESTION, context));
      expect(body.answer).toContain('L1 Pro的规格：');
      expect(body.answer).toContain('磁吸充电线');
      expect(body.answer).not.toContain('USB-C 充电线');
      expect(body.source).toMatchObject({ kind: 'product', productId: 'l1-pro' });
    } finally {
      await app.close();
    }
  });

  it('政策侧没有可核验结论时保留商品事实与缺项说明，焦点仍可继续回指', async () => {
    const classify = vi.fn(async (input: IntentClassifierInput | string) =>
      questionOf(input).includes('充电线') ? 'product_policy_qa' : 'product_qa'
    );
    const refuse = vi.fn(async (): Promise<DeepSeekGeneration> => ({ status: 'insufficient_evidence' }));
    const app = jointApp({ classify, generate: { generate: refuse } });
    try {
      const context = await issueContext(app);
      expect((await ask(app, 'L1 的续航多久？', context)).status).toBe('answered');

      const body = answeredOf(await ask(app, FOLLOW_UP_QUESTION, context));
      expect(body.answer).toContain('L1的规格：');
      expect(body.answer).toMatch(/关于政策条件/u);
      const sources = body.sources ?? [body.source];
      expect(sources.every((source) => source.kind === 'product')).toBe(true);

      // 商品对象已确定，政策侧缺口不清除可沿用的 SKU。
      const followUp = answeredOf(await ask(app, '它的配件呢', context));
      expect(followUp.answer).toContain('L1 的公开资料');
    } finally {
      await app.close();
    }
  });
});

describe('公共缓存与直答：独立问法不受焦点影响', () => {
  it('回指联合追问零公共缓存读写，也不走审核直答', async () => {
    const { store } = memoryStore();
    const classify = vi.fn(async (input: IntentClassifierInput | string) =>
      questionOf(input).includes('充电线') ? 'product_policy_qa' : 'product_qa'
    );
    const stub = generationStub();
    const app = jointApp({ classify, generate: stub.generator, cache: true, direct: true, store });
    try {
      const context = await issueContext(app);
      expect((await ask(app, 'L1 的续航多久？', context)).status).toBe('answered');

      expect((await ask(app, L1_JOINT_QUESTION, context)).status).toBe('answered');
      // 依赖焦点的问句既不能读公共缓存，也不能写公共缓存。
      expect(store.get).not.toHaveBeenCalled();
      expect(store.set).not.toHaveBeenCalled();
      expect(stub.calls).toHaveLength(1);
      // 仍走一次分类：审核直答没有接走这一轮。
      expect(classify).toHaveBeenCalledTimes(2);
    } finally {
      await app.close();
    }
  });

  it('未登记的独立政策问法成功后也切换焦点并清除旧 SKU', async () => {
    const { store } = memoryStore();
    const classify = vi.fn(async (input: IntentClassifierInput | string) => {
      const question = questionOf(input);
      if (question.includes('运费')) return 'policy';
      return 'product_qa';
    });
    const stub = generationStub(['faq-return-shipping']);
    const app = jointApp({ classify, generate: stub.generator, cache: true, store });
    try {
      const context = await issueContext(app);
      expect((await ask(app, 'L1 的续航多久？', context)).status).toBe('answered');

      // 未登记为公开问法：不读写公共缓存，也不被审核直答接走。
      const policy = await ask(
        app,
        '我另问一个问题，按一般退货政策，无理由退货寄回去的运费应当由哪一方出？',
        context
      );
      const body = answeredOf(policy);
      expect(body.source).toMatchObject({ id: 'faq-return-shipping' });
      expect(store.get).not.toHaveBeenCalled();
      expect(store.set).not.toHaveBeenCalled();

      // 成功回答政策后焦点已是政策主题：旧型号不再自动沿用。
      const after = await ask(app, '它的配件有哪些？', context);
      expect(after.status).toBe('insufficient_evidence');
      if (after.status !== 'insufficient_evidence') return;
      expect(after.message).toMatch(/具体型号/u);
      expect(after).not.toHaveProperty('answer');

      // SSE 入口共用同一提交边界：终态成功同样切断旧 SKU。
      const streamedContext = await issueContext(app);
      expect((await ask(app, 'L1 的续航多久？', streamedContext)).status).toBe('answered');
      const streamed = await askSse(app, '按一般退货政策，无理由退货寄回去的运费由谁承担？', streamedContext);
      expect(finalOf(streamed.events)?.status).toBe('answered');
      const streamedAfter = await ask(app, '它的配件有哪些？', streamedContext);
      expect(streamedAfter.status).toBe('insufficient_evidence');
    } finally {
      await app.close();
    }
  });

  it('有商品焦点时，登记问法仍按独立政策单问处理并在第二次暖命中', async () => {
    const { store } = memoryStore();
    const productQuestions = new Set(['L1 的续航多久？', '它的配件呢']);
    const classify = vi.fn(async (input: IntentClassifierInput | string) =>
      productQuestions.has(questionOf(input)) ? 'product_qa' : 'policy'
    );
    const stub = generationStub(['faq-return-window']);
    const app = jointApp({ classify, generate: stub.generator, cache: true, store });
    try {
      const context = await issueContext(app);
      expect((await ask(app, 'L1 的续航多久？', context)).status).toBe('answered');

      const cold = answeredOf(await ask(app, RETURN_WINDOW_QUESTION, context));
      expect(cold.source).toMatchObject({ id: 'faq-return-window' });
      expect(stub.calls).toHaveLength(1);
      expect(store.set).toHaveBeenCalledTimes(1);
      // 独立问法忽略旧焦点：分类输入不带商品提示，仍按政策处理。
      expect(classify.mock.calls[1]?.[0]).not.toHaveProperty('contextHint');

      const warm = await ask(app, RETURN_WINDOW_QUESTION, context);
      expect(warm).toEqual(cold);
      expect(stub.calls).toHaveLength(1);
      expect(vi.mocked(store.get).mock.calls.length).toBe(2);

      // 政策答复成功后焦点已是政策主题：旧型号不再可自动沿用。
      const after = await ask(app, '它的配件呢', context);
      expect(after.status).toBe('insufficient_evidence');
      if (after.status !== 'insufficient_evidence') return;
      expect(after.message).toMatch(/具体型号/u);
      expect(after).not.toHaveProperty('answer');
    } finally {
      await app.close();
    }
  });
});

describe('SSE 与轨迹', () => {
  it('SSE 取消后，生成完成的迟到换款结果不提交焦点', async () => {
    const LATE_SWITCH_QUESTION = 'L1 Pro 的充电线丢了，还能申请无理由退货吗？';
    let markClassified!: () => void;
    const classified = new Promise<void>((resolve) => {
      markClassified = resolve;
    });
    const classify = vi.fn(async (input: IntentClassifierInput | string) => {
      if (questionOf(input).includes('充电线')) {
        markClassified();
        return 'product_policy_qa';
      }
      return 'product_qa';
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const generate = {
      generate: vi.fn(
        async (input: { candidates: readonly { faqId: string; excerpt: string }[] }): Promise<DeepSeekGeneration> => {
          await gate;
          const policy =
            input.candidates.find((candidate) => candidate.faqId.startsWith('faq-')) ?? input.candidates[0];
          if (!policy) return { status: 'insufficient_evidence' };
          return { status: 'answered', faqId: policy.faqId, evidenceQuote: policy.excerpt, answer: policy.excerpt };
        }
      )
    };
    const app = jointApp({ classify, generate });
    // 取消需要真实连接：inject 无法在终态前断开。
    await app.listen({ port: 0, host: '127.0.0.1' });
    try {
      const address = app.server.address();
      if (!address || typeof address === 'string') throw new Error('缺少监听端口');
      const origin = `http://127.0.0.1:${address.port}`;
      const headers = {
        host: `127.0.0.1:${address.port}`,
        origin,
        'content-type': 'application/json'
      };
      const created = await fetch(`${origin}/api/chat/context`, {
        method: 'POST',
        headers,
        body: '{}'
      });
      expect(created.status).toBe(201);
      const contextId = (await created.json() as { contextId: string }).contextId;
      const rawCookie = created.headers.getSetCookie?.()[0] ?? created.headers.get('set-cookie') ?? '';
      const cookie = rawCookie.split(';')[0] ?? '';
      const withContext = { ...headers, cookie, [CHAT_CONTEXT_HEADER]: contextId };
      const askJson = async (question: string): Promise<ChatResponse> => {
        const response = await fetch(`${origin}/api/chat`, {
          method: 'POST',
          headers: withContext,
          body: JSON.stringify({ question })
        });
        return response.json() as Promise<ChatResponse>;
      };

      expect((await askJson('L1 的续航多久？')).status).toBe('answered');

      const controller = new AbortController();
      const sse = fetch(`${origin}/api/chat/stream`, {
        method: 'POST',
        headers: withContext,
        body: JSON.stringify({ question: LATE_SWITCH_QUESTION }),
        signal: controller.signal
      });
      sse.catch(() => undefined);
      // 等分类完成（说明本轮已进入联合分支）再断开，模拟「收到响应后关闭页面」。
      await Promise.race([classified, new Promise((resolve) => setTimeout(resolve, 3_000))]);
      controller.abort();
      // 先让服务端处理断开事件，再放行被挂起的生成：提交前应看到信号已中止。
      await new Promise((resolve) => setTimeout(resolve, 150));
      release();
      await new Promise((resolve) => setTimeout(resolve, 300));

      // 迟到的换款结果不能把焦点推到 L1 Pro。
      const followUp = answeredOf(await askJson('它的配件呢'));
      expect(followUp.answer).toContain('USB-C 充电线');
      expect(followUp.answer).not.toContain('磁吸充电线');
    } finally {
      await app.close();
    }
  });

  it('联合追问的终态与 JSON 一致，轨迹只记固定 memoryDecision', async () => {
    const classify = vi.fn(async (input: IntentClassifierInput | string) =>
      questionOf(input).includes('充电线') ? 'product_policy_qa' : 'product_qa'
    );
    const stub = generationStub();
    const app = jointApp({ classify, generate: stub.generator });
    try {
      const context = await issueContext(app);
      expect((await ask(app, 'L1 的续航多久？', context)).status).toBe('answered');

      const streamed = await askSse(app, L1_JOINT_QUESTION, context);
      const final = finalOf(streamed.events);
      expect(final?.status).toBe('answered');

      const stages = streamed.events.filter((event) => event.type === 'stage');
      const routeStage = stages
        .filter(
          (event) =>
            event.stage === 'chat.route' &&
            event.attributes?.capability === 'product_policy_qa' &&
            event.attributes?.memoryDecision !== undefined
        )
        .at(-1);
      expect(routeStage?.attributes?.memoryDecision).toBe('reuse');
      // 轨迹不携带页句柄或 Cookie。
      expect(JSON.stringify(stages)).not.toContain(context.contextId);
      expect(JSON.stringify(stages)).not.toContain(context.cookie);
    } finally {
      await app.close();
    }
  });
});
