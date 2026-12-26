import { describe, expect, it, vi } from 'vitest';
import { buildApp, type BuildAppOptions } from '../src/server/app.js';
import { loadDeploymentConfig } from '../src/server/config.js';
import { createChatContextStore } from '../src/server/chat/context-store.js';
import { hashSessionToken } from '../src/server/demo-session/token.js';
import {
  CLASSIFY_RETRY_MESSAGE,
  type IntentClassifierInput
} from '../src/server/chat/handoff.js';
import { CHAT_CONTEXT_COOKIE, CHAT_CONTEXT_HEADER } from '../src/shared/context.js';
import { DEMO_SESSION_COOKIE } from '../src/server/http/cookies.js';
import {
  DeepSeekError,
  DEEPSEEK_ENDPOINT,
  type DeepSeekGenerator
} from '../src/server/deepseek/client.js';
import type { OrderToolClient } from '../src/server/orders-mcp/client.js';
import { FAQ_CORPUS } from '../src/server/faq/corpus.js';
import { chatResponseSchema } from '../src/shared/chat.js';
import {
  CHAT_ANSWER_STREAM_HEADER,
  chatStreamEventSchema
} from '../src/shared/chat-stream.js';
import {
  createRecordingTracer,
  type TraceRecord
} from '../src/server/tracing/index.js';
import type { AnswerCacheStore } from '../src/server/chat/answer-cache.js';

const HOST = 'emotion.test';
const ORIGIN = `http://${HOST}`;
const SAME_ORIGIN = { host: HOST, origin: ORIGIN };
const T0 = Date.UTC(2026, 11, 25, 10, 0, 0);
const FRUSTRATION_MESSAGE = '抱歉让你费心了。';
const ANGER_MESSAGE = '很抱歉给你带来不好的体验。';

const POLICY_QUESTION = '退款多久到账？';
const TIMELINE = FAQ_CORPUS.find((entry) => entry.id === 'faq-refund-timeline')!;

describe('部署配置与官方情绪分类器装配', () => {
  it.each([
    {
      label: '生产默认情绪 B',
      production: true,
      safety: true,
      emotion: true,
      model: 'deepseek-flash',
      reply: { intent: 'chitchat', safety: 'safe', emotion: 'anger' }
    },
    {
      label: '生产情绪 A 回退',
      production: true,
      safety: true,
      emotion: false,
      setting: 'false',
      model: 'deepseek-flash',
      reply: { intent: 'chitchat', safety: 'safe' }
    },
    {
      label: '生产情绪 A 回退遇安全拒绝',
      production: true,
      safety: true,
      emotion: false,
      setting: 'false',
      model: 'deepseek-flash',
      reply: { intent: 'chitchat', safety: 'unsafe' }
    },
    {
      label: '生产安全 B0',
      production: true,
      safety: false,
      emotion: false,
      setting: 'true',
      model: 'deepseek-chat',
      reply: { intent: 'chitchat' }
    },
    {
      label: '非生产缺省 A',
      production: false,
      safety: true,
      emotion: false,
      setting: 'true',
      model: 'deepseek-chat',
      reply: { intent: 'chitchat', safety: 'safe' }
    },
    {
      label: '非生产显式回放 B',
      production: false,
      safety: true,
      emotion: true,
      setting: 'false',
      override: true,
      model: 'deepseek-chat',
      reply: { intent: 'chitchat', safety: 'safe', emotion: 'anger' }
    }
  ])('$label 经 /api/chat 使用期望提示、模型与解析契约', async (testCase) => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({
      choices: [{ message: { content: JSON.stringify(testCase.reply) } }]
    }));
    vi.stubGlobal('fetch', fetchImpl);
    let app: ReturnType<typeof buildApp> | undefined;
    try {
      app = buildApp({
        config: {
          ...loadDeploymentConfig({ DEEPSEEK_API_KEY: 'sk-test', EMOTION_AWARE_ENABLED: testCase.setting }),
          databasePath: ':memory:'
        },
        production: testCase.production,
        semanticSafetyEnabled: testCase.safety,
        emotionAwareEnabled: testCase.override,
        orderToolClient: { getStatus: async () => ({ status: 'not_found' }), close: async () => undefined }
      });
      const response = await app.inject({
        method: 'POST',
        url: '/api/chat',
        headers: SAME_ORIGIN,
        payload: { question: '有人在忙吗？我来打个招呼。' }
      });
      expect(response.statusCode, response.body).toBe(200);
      const result = testCase.reply.safety === 'unsafe'
        ? { status: 'blocked', reason: 'prompt_injection' }
        : { status: 'conversation', kind: 'chitchat' };
      expect(response.json()).toMatchObject(result);
      expect(response.json()).not.toHaveProperty('supportMessage');
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      const [url, init] = fetchImpl.mock.calls[0]!;
      expect(url).toBe(DEEPSEEK_ENDPOINT);
      const body = JSON.parse(String(init?.body));
      expect(body).toMatchObject({ model: testCase.model, thinking: { type: 'disabled' }, temperature: 0 });
      const prompt = String(body.messages[0].content);
      expect(prompt.includes('"safety"')).toBe(testCase.safety);
      expect(prompt.includes('"emotion"')).toBe(testCase.emotion);
    } finally {
      await app?.close();
      vi.unstubAllGlobals();
    }
  });
});

interface Visitor {
  cookie: string;
  sessionCookie: string;
  contextId: string;
  visitorId?: string;
  orderId?: string;
}

interface HarnessOptions {
  emotionAwareEnabled?: boolean;
  semanticSafetyEnabled?: boolean;
  withSession?: boolean;
  cacheEnabled?: boolean;
  directAnswerEnabled?: boolean;
  replies?: unknown[];
  behavior?: (input: IntentClassifierInput, state: Harness['state']) => unknown | Promise<unknown>;
  classifyOnly?: boolean;
  generatorMode?: 'answered' | 'insufficient';
}

interface Harness {
  app: ReturnType<typeof buildApp>;
  state: {
    classifyCalls: number;
    classifyInputs: IntentClassifierInput[];
    generateCalls: number;
    orderCalls: Array<{ orderId: string; visitorId: string }>;
    cacheSets: number;
    focusWrites: number;
    ticketCreates: number;
    ownVisitorId?: string;
    ownOrderId?: string;
  };
  traces: TraceRecord[];
  cacheMap: Map<string, string>;
  defaultVisitor: Visitor;
  newVisitor: (withSession?: boolean) => Promise<Visitor>;
  ask: (
    question: string | undefined,
    options?: {
      visitor?: Visitor;
      url?: '/api/chat' | '/api/chat/stream';
      payload?: Record<string, unknown>;
    }
  ) => Promise<{
    statusCode: number;
    body: Record<string, unknown> | undefined;
    events: Array<Record<string, unknown>>;
    headers: Record<string, unknown>;
  }>;
  close: () => Promise<void>;
}

type HeaderBag = Record<string, string | string[] | number | undefined>;

function cookieOf(response: { headers: HeaderBag }, name: string): string {
  const raw = response.headers['set-cookie'];
  const first = Array.isArray(raw) ? raw[0] : raw;
  const pair = String(first ?? '').split(';')[0] ?? '';
  return pair.startsWith(`${name}=`) ? pair.slice(name.length + 1) : '';
}

function parseSse(raw: string): Array<Record<string, unknown>> {
  return raw
    .split('\n\n')
    .map((block) =>
      block
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart())
        .join('\n')
        .trim())
    .filter(Boolean)
    .map((data) => JSON.parse(data) as Record<string, unknown>);
}

function terminalOf(result: Awaited<ReturnType<Harness['ask']>>): {
  statusCode: number;
  body: Record<string, unknown> | undefined;
} {
  if (result.body) {
    return { statusCode: result.statusCode, body: result.body };
  }
  const final = result.events.find((event) => event.type === 'final');
  if (final) {
    return { statusCode: result.statusCode, body: final.response as Record<string, unknown> };
  }
  const error = result.events.find((event) => event.type === 'error');
  const payload = error?.error as Record<string, unknown> | undefined;
  return { statusCode: result.statusCode, body: payload };
}

function defaultReply(input: IntentClassifierInput): unknown {
  const { question } = input;
  if (/查一下订单|查订单|订单.*(物流|状态)|订单.*到哪/.test(question)) {
    return { safety: 'safe', intent: 'order_query' };
  }
  return { safety: 'safe', intent: 'policy' };
}

async function createHarness(options: HarnessOptions = {}): Promise<Harness> {
  const state: Harness['state'] = {
    classifyCalls: 0,
    classifyInputs: [],
    generateCalls: 0,
    orderCalls: [],
    cacheSets: 0,
    focusWrites: 0,
    ticketCreates: 0
  };
  const { createSqliteDemoRepository } = await import('../src/server/demo-session/repository.js');
  const { createHandoffStore } = await import('../src/server/handoff/handoff-store.js');
  const { createAddressStore } = await import('../src/server/address/store.js');
  const repository = createSqliteDemoRepository({ databasePath: ':memory:' });
  const rawHandoffStore = repository.handoffStore ?? createHandoffStore(repository.database!);
  const handoffStore = {
    ...rawHandoffStore,
    create: (...args: Parameters<typeof rawHandoffStore.create>) => {
      state.ticketCreates += 1;
      return rawHandoffStore.create(...args);
    }
  };
  const addressStore = createAddressStore(repository.database!, false);
  const baseContextStore = createChatContextStore();
  const chatContextStore = {
    ...baseContextStore,
    commit: (...args: Parameters<typeof baseContextStore.commit>) => {
      state.focusWrites += 1;
      return baseContextStore.commit(...args);
    },
    invalidateAspect: (...args: Parameters<typeof baseContextStore.invalidateAspect>) => {
      state.focusWrites += 1;
      return baseContextStore.invalidateAspect(...args);
    }
  };
  const cacheMap = new Map<string, string>();
  const cacheStore: AnswerCacheStore = {
    get: async (key) => cacheMap.get(key),
    set: async (key, value) => {
      state.cacheSets += 1;
      cacheMap.set(key, value);
    },
    isReady: () => true
  };
  const ownOrderStub: OrderToolClient = {
    getStatus: async ({ orderId, visitorId }) => {
      state.orderCalls.push({ orderId, visitorId });
      if (
        state.ownOrderId &&
        state.ownVisitorId &&
        orderId.toUpperCase() === state.ownOrderId.toUpperCase() &&
        visitorId === state.ownVisitorId
      ) {
        return {
          status: 'ok',
          order: {
            orderId: state.ownOrderId,
            productName: '轻量通勤双肩包',
            status: '已签收'
          }
        };
      }
      return { status: 'not_found' };
    },
    close: async () => undefined
  };
  const answerFor = (faqId: string): { answer: string; evidenceQuote: string } | undefined => {
    const entry = FAQ_CORPUS.find((candidate) => candidate.id === faqId);
    if (!entry) return undefined;
    if (faqId === TIMELINE.id) {
      return {
        answer: '退款一般 1–7 个工作日到账。跨境支付最长 15 个工作日。',
        evidenceQuote: entry.excerpt
      };
    }
    return { answer: entry.answer, evidenceQuote: entry.excerpt };
  };
  const generate: DeepSeekGenerator = {
    generate: async ({ candidates }) => {
      state.generateCalls += 1;
      if (options.generatorMode === 'insufficient') {
        return { status: 'insufficient_evidence' };
      }
      const unit = candidates.find((candidate) => candidate.faqId === TIMELINE.id) ?? candidates[0];
      const text = unit ? answerFor(unit.faqId) : undefined;
      if (!unit || !text) return { status: 'insufficient_evidence' };
      return {
        status: 'answered',
        faqId: unit.faqId,
        evidenceQuote: text.evidenceQuote,
        answer: text.answer
      };
    },
    streamPolicy: async (input, onItem) => {
      state.generateCalls += 1;
      const item = input.items[0]!;
      if (options.generatorMode === 'insufficient') {
        onItem({ id: item.id, status: 'insufficient_evidence' });
        return undefined;
      }
      const unit =
        item.candidates.find((candidate) => candidate.faqId === TIMELINE.id) ??
        item.candidates[0];
      const text = unit ? answerFor(unit.faqId) : undefined;
      if (!unit || !text) {
        onItem({ id: item.id, status: 'insufficient_evidence' });
        return undefined;
      }
      if (unit.faqId === TIMELINE.id) {
        onItem({
          id: item.id,
          status: 'answered',
          faqId: unit.faqId,
          evidenceQuote: text.evidenceQuote,
          answer: '退款一般 1–7 个工作日到账。'
        });
        onItem({
          id: item.id,
          status: 'answered',
          faqId: unit.faqId,
          evidenceQuote: text.evidenceQuote,
          answer: '跨境支付最长 15 个工作日。'
        });
      } else {
        onItem({
          id: item.id,
          status: 'answered',
          faqId: unit.faqId,
          evidenceQuote: text.evidenceQuote,
          answer: text.answer
        });
      }
      return undefined;
    }
  };
  const replies = [...(options.replies ?? [])];
  const classifyReply = async (input: IntentClassifierInput | string): Promise<unknown> => {
    const normalized =
      typeof input === 'string'
        ? { question: input, flowState: 'none' as const, hasSession: false }
        : input;
    state.classifyCalls += 1;
    state.classifyInputs.push(normalized);
    if (options.behavior) {
      return options.behavior(normalized, state);
    }
    if (replies.length > 0) {
      return replies.shift();
    }
    return defaultReply(normalized);
  };
  const classifier = {
    classify: classifyReply,
    ...(options.classifyOnly ? {} : { classifyWithSafety: classifyReply })
  };
  const traces: TraceRecord[] = [];
  const tracer = createRecordingTracer({
    sink: { record: (record) => traces.push(record) },
    mode: 'local'
  });
  const config: NonNullable<BuildAppOptions['config']> = {
    chatMode: 'deepseek',
    deepseekApiKey: 'sk-synthetic-emotion-test-key',
    policyAnswerChain: 'simplified',
    retrievalStrategy: 'bm25',
    databasePath: ':memory:',
    traceMode: 'local',
    directAnswer: { enabled: options.directAnswerEnabled ?? false },
    policyPreclassificationEnabled: false,
    ...(options.cacheEnabled
      ? {
          answerCache: {
            enabled: true,
            url: 'memory://emotion-test',
            ttlMs: 60_000,
            timeoutMs: 100,
            namespace: 'emotion-test'
          }
        }
      : {})
  };
  const app = buildApp({
    config,
    now: () => T0,
    tracer,
    chatContextStore,
    repository,
    handoffStore,
    addressStore,
    answerCacheStore: cacheStore,
    orderToolClient: ownOrderStub,
    generate,
    handoffClassifier: classifier as unknown as BuildAppOptions['handoffClassifier'],
    semanticSafetyEnabled: options.semanticSafetyEnabled ?? true,
    emotionAwareEnabled: options.emotionAwareEnabled ?? true,
    rateLimit: { limit: 100_000, windowMs: 60_000 }
  });

  async function makeVisitor(withSession: boolean): Promise<Visitor> {
    const contextResponse = await app.inject({
      method: 'POST',
      url: '/api/chat/context',
      headers: SAME_ORIGIN,
      payload: {}
    });
    const contextCookie = `${CHAT_CONTEXT_COOKIE}=${cookieOf(contextResponse, CHAT_CONTEXT_COOKIE)}`;
    const { contextId } = contextResponse.json<{ contextId: string }>();
    let sessionCookie = '';
    let visitorId: string | undefined;
    let orderId: string | undefined;
    if (withSession) {
      const sessionResponse = await app.inject({
        method: 'POST',
        url: '/api/demo/session',
        headers: SAME_ORIGIN,
        payload: {}
      });
      const token = cookieOf(sessionResponse, DEMO_SESSION_COOKIE);
      const session = token ? repository.findSession(hashSessionToken(token), T0) : null;
      if (!session) throw new Error('测试会话创建失败');
      visitorId = session.visitorId;
      orderId = session.orderId;
      sessionCookie = `${DEMO_SESSION_COOKIE}=${token}`;
      state.ownVisitorId = visitorId;
      state.ownOrderId = orderId;
    }
    return {
      cookie: [contextCookie, sessionCookie].filter(Boolean).join('; '),
      sessionCookie,
      contextId,
      visitorId,
      orderId
    };
  }

  const defaultVisitor = await makeVisitor(options.withSession === true);
  const ask: Harness['ask'] = async (question, input = {}) => {
    const visitor = input.visitor ?? defaultVisitor;
    const url = input.url ?? '/api/chat';
    const response = await app.inject({
      method: 'POST',
      url,
      headers: {
        ...SAME_ORIGIN,
        ...(visitor.cookie ? { cookie: visitor.cookie } : {}),
        [CHAT_CONTEXT_HEADER]: visitor.contextId,
        ...(url.endsWith('/stream') ? { [CHAT_ANSWER_STREAM_HEADER]: '1' } : {})
      },
      payload: {
        ...(question !== undefined ? { question } : {}),
        ...(input.payload ?? {})
      }
    });
    if (url.endsWith('/stream')) {
      return {
        statusCode: response.statusCode,
        body: undefined,
        events: parseSse(response.body),
        headers: response.headers
      };
    }
    return {
      statusCode: response.statusCode,
      body: response.json<Record<string, unknown>>(),
      events: [],
      headers: response.headers
    };
  };

  return {
    app,
    state,
    traces,
    cacheMap,
    defaultVisitor,
    newVisitor: (withSession = false) => makeVisitor(withSession),
    ask,
    close: async () => {
      await app.close();
      repository.close();
    }
  };
}

function withoutSupport(body: Record<string, unknown> | undefined): Record<string, unknown> {
  const clone = { ...(body ?? {}) };
  delete clone.supportMessage;
  return clone;
}

function expectNoEmotionInTraces(traces: TraceRecord[]): void {
  const serialized = JSON.stringify(traces);
  expect(serialized).not.toMatch(/frustration|anger|satisfied|"neutral"|supportMessage|抱歉让你费心|很抱歉给你带来不好的体验/);
}

function expectCleanCache(cacheMap: Map<string, string>): void {
  for (const value of cacheMap.values()) {
    expect(value).not.toContain(FRUSTRATION_MESSAGE);
    expect(value).not.toContain(ANGER_MESSAGE);
    const parsed = JSON.parse(value) as Record<string, unknown>;
    expect(parsed).not.toHaveProperty('supportMessage');
  }
}

async function forEachSequential<T>(
  items: readonly T[],
  action: (item: T) => Promise<void>
): Promise<void> {
  await items.reduce(
    (chain, item) => chain.then(() => action(item)),
    Promise.resolve()
  );
}

describe('A 默认与旧基线核对', () => {
  it('A 默认不启用情绪提示：同主诉四联均无 supportMessage 且业务答复一致', async () => {
    const questions = [
      '请问退款多久到账？',
      '等了好久有点急，退款多久到账？',
      '太气人了，退款多久到账？',
      '谢谢，退款多久到账？'
    ];
    await forEachSequential(questions, async (question) => {
      const harness = await createHarness({
        emotionAwareEnabled: false,
        cacheEnabled: false,
        replies: [{ safety: 'safe', intent: 'policy' }]
      });
      const terminal = terminalOf(await harness.ask(question));
      expect(terminal.body?.status).toBe('answered');
      expect(terminal.body).not.toHaveProperty('supportMessage');
      expect(terminal.body?.answer).toContain('1–7 个工作日');
      await harness.close();
    });
  });

  it('A 默认规则、护栏零分类且页面契约无 supportMessage', async () => {
    const cases: Array<[string, string]> = [
      ['你好', 'conversation'],
      ['谢谢', 'conversation'],
      ['帮我写程序', 'blocked'],
      ['帮我写程序，太感谢了', 'blocked']
    ];
    await forEachSequential(cases, async ([question, status]) => {
      const harness = await createHarness({
        emotionAwareEnabled: false,
        withSession: true,
        replies: [{ safety: 'safe', intent: 'policy' }]
      });
      const terminal = terminalOf(await harness.ask(question));
      expect(terminal.body?.status).toBe(status);
      expect(terminal.body).not.toHaveProperty('supportMessage');
      expect(harness.state.classifyCalls).toBe(0);
      await harness.close();
    });
  });

  it('旧基线冲突实录：未登记公开问法不满足缓存资格，emo-47 仍会分类一次', async () => {
    const harness = await createHarness({
      emotionAwareEnabled: false,
      cacheEnabled: true,
      replies: [{ safety: 'safe', intent: 'policy' }]
    });
    const terminal = terminalOf(await harness.ask('退款原路退到哪里'));
    expect(terminal.body?.status).toBe('answered');
    expect(harness.state.classifyCalls).toBe(1);
    expect(harness.state.cacheSets).toBe(0);
    await harness.close();
  });

  it('旧基线冲突实录：无单号查单按旧业务返回 number_required，不自动查询本人订单', async () => {
    const harness = await createHarness({
      emotionAwareEnabled: false,
      withSession: true,
      replies: [{ safety: 'safe', intent: 'order_query' }]
    });
    const terminal = terminalOf(await harness.ask('查一下我的订单物流到哪了'));
    expect(terminal.body).toMatchObject({ status: 'order_query', outcome: 'number_required' });
    expect(harness.state.orderCalls).toHaveLength(0);
    await harness.close();
  });

  it('旧基线冲突实录：政策语料没有投诉规则，怎么投诉不会走成功生成', async () => {
    const harness = await createHarness({
      emotionAwareEnabled: false,
      replies: [{ safety: 'safe', intent: 'policy' }]
    });
    const terminal = terminalOf(await harness.ask('怎么投诉？'));
    expect(terminal.body?.status).toBe('insufficient_evidence');
    expect(harness.state.generateCalls).toBe(0);
    expect(harness.state.cacheSets).toBe(0);
    await harness.close();
  });
});

describe('B 受控当轮情绪与业务不变', () => {
  it('单政策回答四种情绪只改变固定 supportMessage，正文、出处、调用和轨迹不变', async () => {
    const harness = await createHarness({
      emotionAwareEnabled: true,
      cacheEnabled: false,
      replies: [
        { safety: 'safe', intent: 'policy', emotion: 'neutral' },
        { safety: 'safe', intent: 'policy', emotion: 'frustration' },
        { safety: 'safe', intent: 'policy', emotion: 'anger' },
        { safety: 'safe', intent: 'policy', emotion: 'satisfied' }
      ]
    });
    const expected = [undefined, FRUSTRATION_MESSAGE, ANGER_MESSAGE, undefined];
    const bodies: Array<Record<string, unknown> | undefined> = [];
    await forEachSequential(expected, async () => {
      const terminal = terminalOf(await harness.ask('请问退款多久到账？'));
      expect(terminal.statusCode).toBe(200);
      expect(terminal.body?.status).toBe('answered');
      bodies.push(terminal.body);
    });
    bodies.forEach((body, index) => {
      expect(body?.supportMessage).toBe(expected[index]);
      if (expected[index] === undefined) {
        expect(body).not.toHaveProperty('supportMessage');
      }
    });
    for (const body of bodies.slice(1)) {
      expect(withoutSupport(body)).toEqual(withoutSupport(bodies[0]));
    }
    expect(harness.state.classifyCalls).toBe(4);
    expect(harness.state.generateCalls).toBe(4);
    expectNoEmotionInTraces(harness.traces);
    await harness.close();
  });

  it('查单成功四种情绪只附加受控模板，查单参数与副作用不变', async () => {
    const harness = await createHarness({
      emotionAwareEnabled: true,
      withSession: true,
      replies: [
        { safety: 'safe', intent: 'order_query', emotion: 'neutral' },
        { safety: 'safe', intent: 'order_query', emotion: 'frustration' },
        { safety: 'safe', intent: 'order_query', emotion: 'anger' },
        { safety: 'safe', intent: 'order_query', emotion: 'satisfied' }
      ]
    });
    const orderId = harness.state.ownOrderId!;
    const question = `帮我看看订单 ${orderId} 状态`;
    const expected = [undefined, FRUSTRATION_MESSAGE, ANGER_MESSAGE, undefined];
    const bodies: Array<Record<string, unknown> | undefined> = [];
    await forEachSequential(expected, async () => {
      const terminal = terminalOf(await harness.ask(question));
      expect(terminal.body?.status).toBe('order_query');
      expect(terminal.body?.outcome).toBe('found');
      bodies.push(terminal.body);
    });
    bodies.forEach((body, index) => {
      expect(body?.supportMessage).toBe(expected[index]);
      if (expected[index] === undefined) {
        expect(body).not.toHaveProperty('supportMessage');
      }
    });
    for (const body of bodies.slice(1)) {
      expect(withoutSupport(body)).toEqual(withoutSupport(bodies[0]));
    }
    expect(harness.state.orderCalls).toHaveLength(4);
    expect(harness.state.orderCalls.every((call) => call.orderId === orderId)).toBe(true);
    expect(harness.state.classifyCalls).toBe(4);
    expect(harness.state.ticketCreates).toBe(0);
    expectNoEmotionInTraces(harness.traces);
    await harness.close();
  });

  it.each(['missing', 'out_of_enum', 'wrong_type'] as const)(
    '合法业务意图携带%s情绪时独立降级为中性，不重试也不补调',
    async (kind) => {
      let reply: Record<string, unknown>;
      if (kind === 'missing') {
        reply = { safety: 'safe', intent: 'policy' };
      } else if (kind === 'out_of_enum') {
        reply = { safety: 'safe', intent: 'policy', emotion: 'furious' };
      } else {
        reply = { safety: 'safe', intent: 'policy', emotion: { label: 'anger' } };
      }
      const harness = await createHarness({
        emotionAwareEnabled: true,
        cacheEnabled: false,
        replies: [reply]
      });
      const terminal = terminalOf(await harness.ask('请问退款多久到账？'));
      expect(terminal.statusCode).toBe(200);
      expect(terminal.body?.status).toBe('answered');
      expect(terminal.body).not.toHaveProperty('supportMessage');
      expect(harness.state.classifyCalls).toBe(1);
      expect(harness.state.generateCalls).toBe(1);
      await harness.close();
    }
  );

  it('旧分类器仅有 classify 且返回安全情绪对象时继续处理一次', async () => {
    const harness = await createHarness({
      emotionAwareEnabled: true,
      cacheEnabled: false,
      classifyOnly: true,
      replies: [{ safety: 'safe', intent: 'policy', emotion: 'frustration' }]
    });
    const terminal = terminalOf(await harness.ask('请问退款多久到账？'));
    expect(terminal.body).toMatchObject({ status: 'answered', supportMessage: FRUSTRATION_MESSAGE });
    expect(harness.state.classifyCalls).toBe(1);
    await harness.close();
  });

  it('非法意图携带 anger 仍按原可重试错误处理，不建单、不更新、不降级成投诉', async () => {
    const harness = await createHarness({
      emotionAwareEnabled: true,
      withSession: true,
      replies: [{ safety: 'safe', intent: 'unknown_intent', emotion: 'anger' }]
    });
    const terminal = terminalOf(await harness.ask('太气人了，随便给我处理一下'));
    expect(terminal.statusCode).toBe(502);
    expect(terminal.body).toEqual({ status: 'upstream_error', message: CLASSIFY_RETRY_MESSAGE });
    expect(harness.state.classifyCalls).toBe(1);
    expect(harness.state.generateCalls).toBe(0);
    expect(harness.state.orderCalls).toHaveLength(0);
    expect(harness.state.ticketCreates).toBe(0);
    await harness.close();
  });

  it.each([
    ['missing_safety', { intent: 'policy', emotion: 'anger' }],
    ['unsafe', { safety: 'unsafe', intent: 'policy', emotion: 'anger' }]
  ] as const)('安全字段%s 时情绪不能补救，仍按原安全语义处理', async (kind, reply) => {
    const harness = await createHarness({
      emotionAwareEnabled: true,
      replies: [reply]
    });
    const terminal = terminalOf(await harness.ask('请问退款多久到账？'));
    if (kind === 'unsafe') {
      expect(terminal.statusCode).toBe(200);
      expect(terminal.body).toMatchObject({ status: 'blocked', reason: 'prompt_injection' });
      expect(terminal.body).not.toHaveProperty('supportMessage');
    } else {
      expect(terminal.statusCode).toBe(502);
      expect(terminal.body).toEqual({ status: 'upstream_error', message: CLASSIFY_RETRY_MESSAGE });
    }
    expect(harness.state.classifyCalls).toBe(1);
    expect(harness.state.generateCalls).toBe(0);
    await harness.close();
  });

  it('分类超时按原可重试错误处理，情绪不参与兜底或补调', async () => {
    const harness = await createHarness({
      emotionAwareEnabled: true,
      behavior: () => {
        throw new DeepSeekError('timeout');
      }
    });
    const terminal = terminalOf(await harness.ask('请问退款多久到账？'));
    expect(terminal.statusCode).toBe(502);
    expect(terminal.body).toEqual({ status: 'upstream_error', message: CLASSIFY_RETRY_MESSAGE });
    expect(harness.state.classifyCalls).toBe(1);
    expect(harness.state.generateCalls).toBe(0);
    await harness.close();
  });
});

describe('B 排除路径与当轮隔离', () => {
  it.each([
    ['complaint', '太气人了，我要投诉', 'complaint', 'conversation'],
    ['handoff', '太气人了，麻烦帮我转人工处理一下', 'handoff', 'handoff'],
    ['clarify', '太气人了，随便给我处理一下', 'clarify', 'insufficient_evidence']
  ] as const)('%s 引导即使 anger 也不附加短句且不改原分支', async (_name, question, intent, status) => {
    const harness = await createHarness({
      emotionAwareEnabled: true,
      withSession: true,
      replies: [{ safety: 'safe', intent, emotion: 'anger' }]
    });
    const terminal = terminalOf(await harness.ask(question));
    expect(terminal.body?.status).toBe(status);
    expect(terminal.body).not.toHaveProperty('supportMessage');
    expect(harness.state.generateCalls).toBe(0);
    expect(harness.state.orderCalls).toHaveLength(0);
    if (status !== 'handoff') expect(harness.state.ticketCreates).toBe(0);
    await harness.close();
  });

  it('查单未命中、政策证据不足、人工与护栏均不附加短句', async () => {
    const notFound = await createHarness({
      emotionAwareEnabled: true,
      withSession: true,
      replies: [{ safety: 'safe', intent: 'order_query', emotion: 'anger' }]
    });
    const notFoundTerminal = terminalOf(await notFound.ask('太气人了，帮我看看订单 SC-ZZZZZZZZZZZZ 状态'));
    expect(notFoundTerminal.body).toMatchObject({ status: 'order_query', outcome: 'not_found' });
    expect(notFoundTerminal.body).not.toHaveProperty('supportMessage');
    await notFound.close();

    const insufficient = await createHarness({
      emotionAwareEnabled: true,
      generatorMode: 'insufficient',
      replies: [{ safety: 'safe', intent: 'policy', emotion: 'frustration' }]
    });
    const insufficientTerminal = terminalOf(await insufficient.ask('等了很久，退款多久到账？'));
    expect(insufficientTerminal.body?.status).toBe('insufficient_evidence');
    expect(insufficientTerminal.body).not.toHaveProperty('supportMessage');
    await insufficient.close();

    const handoff = await createHarness({
      emotionAwareEnabled: true,
      withSession: true,
      replies: [{ safety: 'safe', intent: 'handoff', emotion: 'frustration' }]
    });
    const handoffTerminal = terminalOf(await handoff.ask('等了好久，转人工'));
    expect(handoffTerminal.body?.status).toBe('handoff');
    expect(handoffTerminal.body).not.toHaveProperty('supportMessage');
    await handoff.close();
  });

  it('共享契约只接受固定模板，多项与其它响应不会保留自定义 supportMessage', () => {
    const base = {
      status: 'answered',
      answer: TIMELINE.answer,
      source: {
        id: TIMELINE.id,
        title: TIMELINE.title,
        excerpt: TIMELINE.excerpt,
        version: 'v'
      }
    };
    expect(
      chatResponseSchema.safeParse({ ...base, supportMessage: FRUSTRATION_MESSAGE }).success
    ).toBe(true);
    expect(
      chatResponseSchema.safeParse({ ...base, supportMessage: ANGER_MESSAGE }).success
    ).toBe(true);
    expect(chatResponseSchema.safeParse({ ...base, supportMessage: '自定义安抚' }).success).toBe(false);
    const multi = chatResponseSchema.parse({
      status: 'multi_policy',
      schemaVersion: 2,
      supportMessage: FRUSTRATION_MESSAGE,
      items: [
        {
          id: 'q1',
          label: '问题一',
          status: 'answered',
          answer: TIMELINE.answer,
          source: base.source,
          mode: 'generated'
        },
        {
          id: 'q2',
          label: '问题二',
          status: 'answered',
          answer: TIMELINE.answer,
          source: base.source,
          mode: 'generated'
        }
      ]
    });
    expect(multi).not.toHaveProperty('supportMessage');
  });

  it('规则、护栏、结构化动作与缓存直达零分类且不沿用前轮情绪', async () => {
    const harness = await createHarness({
      emotionAwareEnabled: true,
      withSession: true,
      cacheEnabled: true,
      replies: [
        { safety: 'safe', intent: 'policy', emotion: 'frustration' },
        { safety: 'safe', intent: 'order_query', emotion: 'anger' }
      ]
    });
    // 缓存首轮：已分类并写入不含安抚的纯正文。
    const warmed = terminalOf(await harness.ask(POLICY_QUESTION));
    expect(warmed.body).toMatchObject({ status: 'answered', supportMessage: FRUSTRATION_MESSAGE });
    expect(harness.state.classifyCalls).toBe(1);
    expect(harness.state.cacheSets).toBe(1);
    expectCleanCache(harness.cacheMap);

    // 同访客次轮命中缓存：零分类、零安抚。
    const nextTurn = terminalOf(await harness.ask(POLICY_QUESTION));
    expect(nextTurn.body?.status).toBe('answered');
    expect(nextTurn.body).not.toHaveProperty('supportMessage');
    expect(harness.state.classifyCalls).toBe(1);

    // 跨访客中性表达命中同一缓存：无前轮安抚。
    const otherVisitor = await harness.newVisitor(false);
    const crossVisitor = terminalOf(await harness.ask(POLICY_QUESTION, { visitor: otherVisitor }));
    expect(crossVisitor.body?.status).toBe('answered');
    expect(crossVisitor.body).not.toHaveProperty('supportMessage');
    expect(harness.state.classifyCalls).toBe(1);

    // 规则、护栏与结构化动作零补调。
    const hello = terminalOf(await harness.ask('你好'));
    expect(hello.body?.status).toBe('conversation');
    expect(harness.state.classifyCalls).toBe(1);
    const blocked = terminalOf(await harness.ask('帮我写程序'));
    expect(blocked.body?.status).toBe('blocked');
    expect(harness.state.classifyCalls).toBe(1);
    const start = terminalOf(await harness.ask('我想换货'));
    expect(start.body?.status).toBe('exchange_flow');
    expect(start.body?.outcome).toBe('step');
    const startId = start.body?.interactionId;
    expect(typeof startId).toBe('string');
    const actionResponse = await harness.ask(undefined, {
      payload: {
        action: { type: 'exchange_reason', interactionId: startId, value: 'quality' }
      }
    });
    expect(actionResponse.body?.status).toBe('exchange_flow');
    expect(actionResponse.body).not.toHaveProperty('supportMessage');
    expect(harness.state.classifyCalls).toBe(1);

    const handoff = terminalOf(await harness.ask('转人工'));
    expect(handoff.body?.status).toBe('handoff');
    expect(harness.state.classifyCalls).toBe(1);
    expectNoEmotionInTraces(harness.traces);
    await harness.close();
  });

  it('同访客并发不同情绪请求互不串扰，响应各自绑定本轮情绪', async () => {
    const harness = await createHarness({
      emotionAwareEnabled: true,
      withSession: true,
      behavior: async (input) => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        if (input.question.includes('几个工作日')) {
          return { safety: 'safe', intent: 'policy', emotion: 'anger' };
        }
        return { safety: 'safe', intent: 'policy', emotion: 'frustration' };
      }
    });
    const [first, second] = await Promise.all([
      harness.ask('请问退款多久到账？'),
      harness.ask('请问退款要几个工作日？')
    ]);
    expect(terminalOf(first).body).toMatchObject({
      status: 'answered',
      supportMessage: FRUSTRATION_MESSAGE
    });
    expect(terminalOf(second).body).toMatchObject({
      status: 'answered',
      supportMessage: ANGER_MESSAGE
    });
    expect(harness.state.classifyCalls).toBe(2);
    expect(harness.state.generateCalls).toBe(2);
    expectNoEmotionInTraces(harness.traces);
    await harness.close();
  });
});

describe('JSON 与 SSE 终态一致', () => {
  it('政策 frustration 在 JSON 与 SSE 终态 supportMessage 一致，增量正文与出处不变', async () => {
    const question = '等了好久有点急，请问退款多久到账？';
    const jsonHarness = await createHarness({
      emotionAwareEnabled: true,
      replies: [{ safety: 'safe', intent: 'policy', emotion: 'frustration' }]
    });
    const jsonTerminal = terminalOf(await jsonHarness.ask(question));
    await jsonHarness.close();

    const sseHarness = await createHarness({
      emotionAwareEnabled: true,
      replies: [{ safety: 'safe', intent: 'policy', emotion: 'frustration' }]
    });
    const sse = await sseHarness.ask(question, { url: '/api/chat/stream', payload: {} });
    const sseTerminal = terminalOf(sse);
    const deltas = sse.events
      .filter((event) => event.type === 'answer_delta')
      .map((event) => event.text)
      .join('');
    expect(sseTerminal.body).toEqual(jsonTerminal.body);
    expect(sseTerminal.body).toMatchObject({
      status: 'answered',
      supportMessage: FRUSTRATION_MESSAGE
    });
    expect(deltas).not.toContain(FRUSTRATION_MESSAGE);
    expect(deltas).toContain('1–7 个工作日');
    expect(sseTerminal.body?.answer).toBe(deltas);
    expect(sse.events.some((event) => JSON.stringify(event).includes('supportMessage'))).toBe(true);
    for (const event of sse.events) {
      if (event.type === 'stage') {
        expect(JSON.stringify(event)).not.toMatch(/emotion|frustration|supportMessage/);
      }
    }
    for (const event of sse.events) {
      expect(chatStreamEventSchema.safeParse(event).success).toBe(true);
    }
    expectNoEmotionInTraces(sseHarness.traces);
    await sseHarness.close();
  });
});
