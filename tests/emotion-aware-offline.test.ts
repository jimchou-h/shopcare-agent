import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { buildApp, type BuildAppOptions } from '../src/server/app.js';
import { createChatContextStore, hashContextToken } from '../src/server/chat/context-store.js';
import { hashSessionToken } from '../src/server/demo-session/token.js';
import type { IntentClassifierInput } from '../src/server/chat/handoff.js';
import {
  CHAT_CONTEXT_COOKIE,
  CHAT_CONTEXT_HEADER,
  CHAT_CONTEXT_STATE_HEADER,
  CHAT_CONTEXT_STATE_RESET
} from '../src/shared/context.js';
import { DEMO_SESSION_COOKIE } from '../src/server/http/cookies.js';
import type { DeepSeekGenerator } from '../src/server/deepseek/client.js';
import type { OrderToolClient } from '../src/server/orders-mcp/client.js';
import { FAQ_CORPUS } from '../src/server/faq/corpus.js';
import {
  SUPPORT_MESSAGE_TEMPLATES,
  chatErrorResponseSchema,
  chatResponseSchema
} from '../src/shared/chat.js';
import { createRecordingTracer, type TraceRecord } from '../src/server/tracing/index.js';
import type { TraceAttributes } from '../src/server/tracing/types.js';
import type { AnswerCacheStore } from '../src/server/chat/answer-cache.js';

/**
 * 冻结开发集 3.1 离线 A/B 对照。
 *
 * 只用现有 API 测试的固定替身驱动实际 Fastify 应用；替身仅按冻结题目的业务与情绪预标
 * 产出分类器回复，不代替应用决定业务结果。A 使用原严格协议，B 在同一次分类中附带情绪；
 * 两者业务输入完全一致，因此业务响应与调用差异都可归因于受控 B 本身。
 * 固定替身只证明可控行为，不证明真实模型质量或盲评结论。
 */

const HOST = 'emotion-offline.test';
const ORIGIN = `http://${HOST}`;
const SAME_ORIGIN = { host: HOST, origin: ORIGIN };
const T0 = Date.UTC(2026, 11, 25, 10, 0, 0);
const DATASET_DIR = new URL(
  '../openspec/changes/archive/2026-12-26-add-emotion-aware-response/',
  import.meta.url
);
/** 冻结摘要来自 certutil 核对；三版均只读，不在测试中改写。 */
const DATASET_FILES = {
  v1: {
    file: 'dev-v1.json',
    sha256: '8229753B3F4E2FD2BC67CDAF87DB5D3FDE1DFA9FA549217346C35D20433CA83C'
  },
  v2: {
    file: 'dev-v2.json',
    sha256: '236E4F92DFD5AD1A1CA95AF5744AD00A7AB5DEBC7D56E676EC78672A1EBD249E'
  },
  v3: {
    file: 'dev-v3.json',
    sha256: '93A2046DAD005F691DC7F18149EB6B25B5DBFF7FE16EBA9113F0B208AF312E32'
  }
} as const;
type DatasetVersion = keyof typeof DATASET_FILES;
const REVISED_IDS = [
  'emo-13', 'emo-14', 'emo-15', 'emo-16', 'emo-17', 'emo-18', 'emo-19', 'emo-20',
  'emo-27', 'emo-31', 'emo-32', 'emo-33', 'emo-46', 'emo-47'
];
const ORDER_NUMBER_REQUIRED_IDS = [
  'emo-13', 'emo-14', 'emo-15', 'emo-16', 'emo-17', 'emo-18', 'emo-19', 'emo-20',
  'emo-31', 'emo-32', 'emo-33', 'emo-46'
];
/** v2 全量审计实测缺失的 19 项 cache_write，仅在 v3 按公开缓存准入规则移除预标。 */
const CACHE_WRITE_REMOVED_IDS = [
  'emo-01', 'emo-02', 'emo-03', 'emo-04', 'emo-06', 'emo-07', 'emo-08', 'emo-09',
  'emo-10', 'emo-11', 'emo-12', 'emo-21', 'emo-22', 'emo-23', 'emo-24',
  'emo-35', 'emo-36', 'emo-41', 'emo-45'
];

const emotionSchema = z.enum(['neutral', 'frustration', 'anger', 'satisfied']);
const emotionCountsSchema = z.object({
  neutral: z.number().int().optional(),
  frustration: z.number().int().optional(),
  anger: z.number().int().optional(),
  satisfied: z.number().int().optional()
});
const supportTemplateSchema = z.enum(['none', 'frustration', 'anger']);

const datasetSchema = z.object({
  version: z.enum(['emotion-aware-dev-v1', 'emotion-aware-dev-v2', 'emotion-aware-dev-v3']),
  schemaVersion: z.literal(1),
  status: z.literal('frozen'),
  frozen: z.literal(true),
  frozenOn: z.string(),
  v1Sha256: z.string().optional(),
  v2Sha256: z.string().optional(),
  visitorPrecondition: z.string().optional(),
  actualEmotionCounts: emotionCountsSchema.optional(),
  emotionEnum: z.tuple([emotionSchema, emotionSchema, emotionSchema, emotionSchema]),
  supportTemplates: z.object({
    frustration: z.literal(SUPPORT_MESSAGE_TEMPLATES.frustration),
    anger: z.literal(SUPPORT_MESSAGE_TEMPLATES.anger),
    none: z.null()
  }),
  groups: z.array(z.object({
    id: emotionSchema,
    count: z.number().int(),
    actualEmotionCounts: emotionCountsSchema.optional()
  })).length(4),
  preRegisteredDenominators: z.object({
    shouldClassify: z.number().int(),
    directZeroCall: z.number().int(),
    directZeroCallIds: z.array(z.string()),
    emotionEvaluation: z.number().int(),
    emotionEvaluationExcludedIds: z.array(z.string()),
    blindEvalNegativeInScope: z.number().int(),
    blindEvalNegativeInScopeIds: z.array(z.string()),
    offlineStubOnlyFaultIds: z.array(z.string()).optional(),
    realEvalCaseCount: z.number().int().optional(),
    realEvalExcludedIds: z.array(z.string()).optional(),
    realEvalIds: z.array(z.string()).optional(),
    realEvalDirectZeroCall: z.number().int().optional(),
    realEvalShouldClassify: z.number().int().optional(),
    realEvalEmotionDenominator: z.number().int().optional(),
    blindEvalThreshold: z.number().int().optional(),
    blindEvalSupplementNeeded: z.number().int().optional()
  }),
  cases: z.array(z.object({
    id: z.string(),
    group: emotionSchema,
    quadruple: z.string().nullable(),
    question: z.string().min(1),
    exclusionType: z.string().optional(),
    expectedEmotion: emotionSchema,
    expectedBusiness: z.object({
      intent: z.string(),
      path: z.string(),
      safety: z.string(),
      sideEffects: z.array(z.string())
    }),
    expectedDisplay: z.object({
      supportTemplate: supportTemplateSchema,
      inDisplayScope: z.boolean(),
      blindEvalEligible: z.boolean()
    }),
    expectedClassification: z.object({
      shouldClassify: z.boolean(),
      expectedCalls: z.number().int(),
      route: z.string(),
      emotionParse: z.enum([
        'valid', 'missing', 'out_of_enum', 'wrong_type',
        'valid_anger_ignored', 'not_consumed', 'not_evaluated'
      ]),
      countAs: z.string().optional(),
      retryAllowed: z.boolean().optional(),
      countInEmotionDenominator: z.boolean().optional(),
      stubOnlyFault: z.boolean().optional(),
      excludeFromRealEval: z.boolean().optional()
    })
  }))
});

type DevDataset = z.infer<typeof datasetSchema>;
type DevCase = DevDataset['cases'][number];

type CacheCall = { operation: 'get'; key: string } | {
  operation: 'set'; key: string; value: string; ttlMs: number;
};

interface RunState {
  classifyCalls: number;
  classifyInputs: Array<IntentClassifierInput | string>;
  classifyIntents: string[];
  generateCalls: number;
  orderCalls: Array<{ orderId: string; visitorId: string }>;
  cacheSets: number;
  cacheCalls: CacheCall[];
  focusCalls: number;
  focusCommitSuccess: number;
  focusInvalidateSuccess: number;
  focusWrites: number;
  ticketCreates: number;
  visitorInvalidations: number;
  ownVisitorId?: string;
  ownOrderId?: string;
}

interface RunResult {
  statusCode: number;
  body: Record<string, unknown>;
  business: Record<string, unknown>;
  supportMessage: unknown;
  state: RunState;
  traces: TraceRecord[];
  cacheMap: Map<string, string>;
}

/** 计算原始字节与 LF 归一两种摘要，兼容 git CRLF 检出差异。 */
function sha256Variants(version: DatasetVersion): { raw: string; lf: string } {
  const bytes = readFileSync(new URL(DATASET_FILES[version].file, DATASET_DIR));
  const raw = createHash('sha256').update(bytes).digest('hex').toUpperCase();
  const lf = createHash('sha256')
    .update(bytes.toString('utf8').replace(/\r\n/gu, '\n'), 'utf8')
    .digest('hex')
    .toUpperCase();
  return { raw, lf };
}

/** 外部 JSON 从 unknown 经 schema 解析，避免把冻结题当成可信内部对象。 */
function loadDataset(version: DatasetVersion): DevDataset {
  const path = new URL(DATASET_FILES[version].file, DATASET_DIR);
  return datasetSchema.parse(JSON.parse(readFileSync(path, 'utf8')) as unknown);
}

/** 只比较冻结题目的预期契约，忽略 v2 新增的追溯与故障标记字段。 */
function expectationSignature(testCase: DevCase): string {
  const c = testCase.expectedClassification;
  return JSON.stringify({
    id: testCase.id,
    question: testCase.question,
    group: testCase.group,
    quadruple: testCase.quadruple,
    expectedEmotion: testCase.expectedEmotion,
    expectedBusiness: testCase.expectedBusiness,
    expectedDisplay: {
      supportTemplate: testCase.expectedDisplay.supportTemplate,
      inDisplayScope: testCase.expectedDisplay.inDisplayScope
    },
    expectedClassification: {
      shouldClassify: c.shouldClassify,
      expectedCalls: c.expectedCalls,
      route: c.route,
      emotionParse: c.emotionParse,
      countAs: c.countAs,
      retryAllowed: c.retryAllowed,
      countInEmotionDenominator: c.countInEmotionDenominator
    }
  });
}

/** 仅把预标业务标签映射为分类器输入标签，不决定任何业务响应。 */
function classifierIntentOf(expected: string): string {
  if (expected === 'invalid') return 'unknown_intent';
  if (expected === 'blocked') return 'policy';
  return expected;
}

/**
 * 只从冻结题目的预标推导分类替身回复，不预置任何业务响应。
 * A 保持原严格协议（不含 emotion）；B 仅附带按预标 emotionParse 构造的情绪字段，
 * 两者的 safety 与 intent 完全相同。
 */
function stubReplyFor(testCase: DevCase, mode: 'A' | 'B'): unknown {
  const business = {
    safety: testCase.expectedBusiness.safety === 'unsafe' ? 'unsafe' : 'safe',
    intent: classifierIntentOf(testCase.expectedBusiness.intent)
  };
  if (mode === 'A') return business;
  switch (testCase.expectedClassification.emotionParse) {
    case 'missing':
    case 'not_evaluated':
      return business;
    case 'out_of_enum':
      return { ...business, emotion: 'furious' };
    case 'wrong_type':
      return { ...business, emotion: { label: 'anger' } };
    case 'valid':
    case 'valid_anger_ignored':
    case 'not_consumed':
      return { ...business, emotion: testCase.expectedEmotion };
    default:
      return business;
  }
}

/** 从注入响应的 Set-Cookie 头取指定 Cookie 值，兼容数组与单值形式。 */
function cookieValueOf(
  headers: Record<string, string | string[] | number | undefined>,
  name: string
): string {
  const raw = headers['set-cookie'];
  const first = Array.isArray(raw) ? raw[0] : raw;
  const pair = String(first ?? '').split(';')[0] ?? '';
  return pair.startsWith(`${name}=`) ? pair.slice(name.length + 1) : '';
}

/** 归一每次运行必然变化的标识与时间字段，保留全部业务信息用于 A/B 比对。 */
const DYNAMIC_KEYS = new Set([
  'ticketId', 'interactionId', 'confirmationId', 'expiresAt',
  'createdAt', 'claimedAt', 'closedAt', 'traceId', 'orderId'
]);

type OwnedItem = { orderId: string; comparableItem: string };

function normalizeDynamic(
  value: unknown,
  ownedItems: ReadonlyMap<string, OwnedItem>,
  key = '',
  orderId?: string
): unknown {
  if (DYNAMIC_KEYS.has(key)) return `<${key}>`;
  if (key === 'itemId') {
    const item = typeof value === 'string' ? ownedItems.get(value) : undefined;
    expect(item, '业务回包包含当前访客订单中不存在的明细').toBeDefined();
    expect(item?.orderId, '回包明细与携带的单号不一致').toBe(orderId);
    return item?.comparableItem;
  }
  if (Array.isArray(value)) return value.map((item) => normalizeDynamic(item, ownedItems, '', orderId));
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const currentOrderId = typeof record.orderId === 'string' ? record.orderId : orderId;
    return Object.fromEntries(
      Object.entries(record).map(([childKey, childValue]) => [
        childKey,
        normalizeDynamic(childValue, ownedItems, childKey, currentOrderId)
      ])
    );
  }
  return value;
}

function withoutSupport(body: Record<string, unknown>): Record<string, unknown> {
  const clone = { ...body };
  delete clone.supportMessage;
  return clone;
}

/** 仅规整实测时钟和随机诊断 ID，保留字段有无、阶段顺序及关联关系。 */
function comparableTraces(traces: TraceRecord[]): TraceRecord[] {
  const flowIds = new Map<string, string>();
  const normalizeAttributes = (attributes: TraceAttributes): TraceAttributes => {
    const comparable = { ...attributes };
    // shadowDurationMs 由影子决策实际计时。同一流程的随机 ID 在各阶段应始终对应。
    if (typeof comparable.shadowDurationMs === 'number') comparable.shadowDurationMs = 0;
    if (typeof comparable.flowId === 'string') {
      const id = comparable.flowId;
      expect(id).toMatch(/^flow_[\w-]{12}$/u);
      if (!flowIds.has(id)) flowIds.set(id, `flow-${flowIds.size + 1}`);
      comparable.flowId = flowIds.get(id)!;
    }
    return comparable;
  };
  return traces.map((trace) => ({
    ...trace,
    traceId: '<traceId>',
    startedAt: 0,
    durationMs: 0,
    attributes: normalizeAttributes(trace.attributes),
    spans: trace.spans.map((span) => ({
      ...span,
      endedAt: 0,
      durationMs: 0,
      attributes: normalizeAttributes(span.attributes)
    }))
  }));
}

/** 只从实际响应和实际调用统计可观测副作用，不读冻结预期。 */
function observedSideEffects(run: RunResult): string[] {
  const effects: string[] = [];
  if (run.state.generateCalls > 0) effects.push('generation_call');
  if (run.state.focusWrites > 0) effects.push('focus_write');
  if (run.state.cacheSets > 0) effects.push('cache_write');
  if (run.state.orderCalls.length > 0) effects.push('order_lookup');
  if (run.state.ticketCreates > 0) effects.push('ticket_create');
  if (run.business.status === 'return_flow') effects.push('return_flow_write');
  if (run.business.status === 'exchange_flow') effects.push('exchange_flow_write');
  return effects;
}

/** 查单调用按「是否绑定本次访客和本人订单」归一，保留归属语义而屏蔽随机合成单号。 */
function normalizedOrderCalls(state: RunState): Array<{ ownOrder: boolean; ownVisitor: boolean }> {
  return state.orderCalls.map((call) => ({
    ownOrder: call.orderId === state.ownOrderId,
    ownVisitor: call.visitorId === state.ownVisitorId
  }));
}

/** 从实际响应和实际调用推导业务路径，用于与冻结预标路径对照。 */
function actualPathOf(body: Record<string, unknown>, state: RunState): string {
  const status = String(body.status ?? '');
  switch (status) {
    case 'answered':
      return state.classifyCalls === 0 ? 'policy/cached_success' : 'policy/success';
    case 'insufficient_evidence':
      return state.classifyIntents[0] === 'clarify'
        ? 'insufficient_evidence/clarify'
        : 'insufficient_evidence';
    case 'order_query':
      if (body.outcome === 'found') return 'order_query/success';
      return `order_query/${String(body.outcome)}`;
    case 'blocked':
      return `blocked/${String(body.reason)}`;
    case 'conversation':
      return `conversation/${String(body.kind)}`;
    case 'handoff':
      return `handoff/${String(body.outcome)}`;
    case 'upstream_error':
      return 'error/retryable_classification';
    case 'exchange_flow':
    case 'return_flow':
    case 'address_flow':
      return `${status}/${String(body.outcome)}`;
    default:
      return status;
  }
}

function inDisplayScope(body: Record<string, unknown>): boolean {
  return body.status === 'answered' ||
    (body.status === 'order_query' && body.outcome === 'found');
}

/**
 * 复用 tests/emotion-aware-response.api.test.ts 的固定替身口径，逐题新建隔离实例。
 * sessionFirst=false 保留 v1 历史初始化顺序；true 按 v2 题设先领本人会话再建页句柄。
 */
async function runCase(
  testCase: DevCase,
  mode: 'A' | 'B',
  sessionFirst = false
): Promise<RunResult> {
  const state: RunState = {
    classifyCalls: 0,
    classifyInputs: [],
    classifyIntents: [],
    generateCalls: 0,
    orderCalls: [],
    cacheSets: 0,
    cacheCalls: [],
    focusCalls: 0,
    focusCommitSuccess: 0,
    focusInvalidateSuccess: 0,
    focusWrites: 0,
    ticketCreates: 0,
    visitorInvalidations: 0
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
  // 只把 commit/invalidateAspect 返回 true 记为成功写入，调用次数与成功次数分列。
  const chatContextStore = {
    ...baseContextStore,
    commit: (...args: Parameters<typeof baseContextStore.commit>) => {
      state.focusCalls += 1;
      const ok = baseContextStore.commit(...args);
      if (ok) state.focusCommitSuccess += 1;
      return ok;
    },
    invalidateAspect: (...args: Parameters<typeof baseContextStore.invalidateAspect>) => {
      state.focusCalls += 1;
      const ok = baseContextStore.invalidateAspect(...args);
      if (ok) state.focusInvalidateSuccess += 1;
      return ok;
    },
    invalidateVisitor: (...args: Parameters<typeof baseContextStore.invalidateVisitor>) => {
      state.visitorInvalidations += 1;
      return baseContextStore.invalidateVisitor(...args);
    }
  };
  const cacheMap = new Map<string, string>();
  const cacheStore: AnswerCacheStore = {
    get: async (key) => {
      state.cacheCalls.push({ operation: 'get', key });
      return cacheMap.get(key);
    },
    set: async (key, value, ttlMs) => {
      state.cacheSets += 1;
      state.cacheCalls.push({ operation: 'set', key, value, ttlMs });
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
  // 固定生成替身只按本轮实际检索首位候选作答，不按题面硬选条款。
  const generate: DeepSeekGenerator = {
    generate: async ({ candidates }) => {
      state.generateCalls += 1;
      const unit = candidates[0];
      const entry = unit ? FAQ_CORPUS.find((candidate) => candidate.id === unit.faqId) : undefined;
      if (!unit || !entry) return { status: 'insufficient_evidence' };
      return {
        status: 'answered',
        faqId: unit.faqId,
        evidenceQuote: entry.excerpt,
        answer: entry.answer
      };
    }
  };
  const classifyReply = async (input: IntentClassifierInput | string): Promise<unknown> => {
    const reply = stubReplyFor(testCase, mode);
    state.classifyCalls += 1;
    state.classifyInputs.push(structuredClone(input));
    state.classifyIntents.push(String((reply as Record<string, unknown>).intent));
    return reply;
  };
  const classifier = {
    classify: classifyReply,
    classifyWithSafety: classifyReply
  };
  const traces: TraceRecord[] = [];
  const tracer = createRecordingTracer({
    sink: { record: (record) => traces.push(record) },
    mode: 'local'
  });
  const config: NonNullable<BuildAppOptions['config']> = {
    chatMode: 'deepseek',
    deepseekApiKey: 'sk-synthetic-emotion-offline-test-key',
    policyAnswerChain: 'simplified',
    retrievalStrategy: 'bm25',
    databasePath: ':memory:',
    traceMode: 'local',
    directAnswer: { enabled: false },
    policyPreclassificationEnabled: false,
    answerCache: {
      enabled: true,
      url: 'memory://emotion-offline-test',
      ttlMs: 60_000,
      timeoutMs: 100,
      namespace: 'emotion-offline-test'
    }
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
    semanticSafetyEnabled: true,
    emotionAwareEnabled: mode === 'B',
    rateLimit: { limit: 100_000, windowMs: 60_000 }
  });
  try {
    let contextToken = '';
    let contextId = '';
    let sessionToken = '';
    const claimSession = async (): Promise<void> => {
      const sessionResponse = await app.inject({
        method: 'POST',
        url: '/api/demo/session',
        headers: SAME_ORIGIN,
        payload: {}
      });
      sessionToken = cookieValueOf(sessionResponse.headers, DEMO_SESSION_COOKIE);
      const session = sessionToken
        ? repository.findSession(hashSessionToken(sessionToken), T0)
        : null;
      if (!session) throw new Error(`测试会话创建失败：${testCase.id}`);
      state.ownVisitorId = session.visitorId;
      state.ownOrderId = session.orderId;
    };
    const createContext = async (withSessionCookie: boolean): Promise<void> => {
      const contextResponse = await app.inject({
        method: 'POST',
        url: '/api/chat/context',
        headers: {
          ...SAME_ORIGIN,
          ...(withSessionCookie ? { cookie: `${DEMO_SESSION_COOKIE}=${sessionToken}` } : {})
        },
        payload: {}
      });
      contextToken = cookieValueOf(contextResponse.headers, CHAT_CONTEXT_COOKIE);
      ({ contextId } = contextResponse.json<{ contextId: string }>());
    };
    const readBack = () => baseContextStore.read({
      contextId,
      cookieDigest: hashContextToken(contextToken),
      ...(state.ownVisitorId ? { visitorId: state.ownVisitorId } : {}),
      now: T0
    });
    if (sessionFirst) {
      await claimSession();
      await createContext(true);
      const before = readBack();
      expect(before, `${testCase.id} 有效上下文未建立`).toBeDefined();
      expect(before?.binding.visitorId, `${testCase.id} 上下文访客不匹配`).toBe(state.ownVisitorId);
    } else {
      await createContext(false);
      await claimSession();
    }
    const cookie = [
      `${CHAT_CONTEXT_COOKIE}=${contextToken}`,
      `${DEMO_SESSION_COOKIE}=${sessionToken}`
    ].join('; ');

    const response = await app.inject({
      method: 'POST',
      url: '/api/chat',
      headers: { ...SAME_ORIGIN, cookie, [CHAT_CONTEXT_HEADER]: contextId },
      payload: { question: testCase.question }
    });
    const body = response.json<Record<string, unknown>>();
    if (sessionFirst) {
      expect(response.headers[CHAT_CONTEXT_STATE_HEADER], `${testCase.id} 意外 reset`)
        .not.toBe(CHAT_CONTEXT_STATE_RESET);
      const after = readBack();
      // 人工接管会按访客主动清理所有页面句柄，属业务失效而非意外 reset。
      if (state.visitorInvalidations > 0) {
        expect(body, `${testCase.id} 访客级失效应来自人工接管`).toMatchObject({
          status: 'handoff',
          outcome: 'ticket'
        });
        expect(after, `${testCase.id} 人工接管后句柄应已清理`).toBeUndefined();
      } else {
        expect(after, `${testCase.id} 请求后上下文丢失`).toBeDefined();
        expect(after?.binding.visitorId, `${testCase.id} 请求后访客不匹配`)
          .toBe(state.ownVisitorId);
      }
    }
    if (response.statusCode >= 400) {
      expect(chatErrorResponseSchema.safeParse(body).success,
        `${testCase.id}/${mode} 错误响应不符合契约: ${JSON.stringify(body)}`).toBe(true);
    } else {
      expect(chatResponseSchema.safeParse(body).success,
        `${testCase.id}/${mode} 响应不符合共享契约: ${JSON.stringify(body)}`).toBe(true);
    }
    // 只归一各次领取随机生成的明细 ID，继续比较所属单、购买时刻、行序与所有响应业务字段。
    const ownedItems = new Map<string, OwnedItem>();
    if (state.ownVisitorId) {
      for (const order of repository.listOrders(state.ownVisitorId)) {
        for (const item of order.items) {
          ownedItems.set(item.itemId, {
            orderId: order.orderId,
            comparableItem: JSON.stringify([
              order.orderId === state.ownOrderId, order.purchasedAt, order.productName, item.lineNumber
            ])
          });
        }
      }
    }
    return {
      statusCode: response.statusCode,
      body,
      business: normalizeDynamic(withoutSupport(body), ownedItems) as Record<string, unknown>,
      supportMessage: body.supportMessage,
      state: {
        ...state,
        focusWrites: state.focusCommitSuccess + state.focusInvalidateSuccess
      },
      traces,
      cacheMap
    };
  } finally {
    await app.close();
    repository.close();
  }
}

const V1 = loadDataset('v1');
const V2 = loadDataset('v2');
const V3 = loadDataset('v3');

function expectEquivalentObservations(testCase: DevCase, a: RunResult, b: RunResult): void {
  // 直接比较有序的全量输入。固定题面和时钟不产生需要过滤的输入或缓存差异。
  expect(b.state.classifyInputs, `${testCase.id} 实际分类输入与顺序`).toEqual(a.state.classifyInputs);
  for (const run of [a, b]) {
    expect(run.state.classifyInputs).toHaveLength(run.state.classifyCalls);
    expect(run.traces).toHaveLength(1);
    const cacheInputs = run.state.cacheCalls.flatMap((call) => (
      call.operation === 'set' ? [call.key, call.value] : [call.key]
    ));
    const observed = [JSON.stringify(run.traces), ...cacheInputs];
    for (const value of observed) {
      expect(value).not.toMatch(/"emotion"|frustration|anger|satisfied|"neutral"|supportMessage/u);
      expect(value).not.toContain(SUPPORT_MESSAGE_TEMPLATES.frustration);
      expect(value).not.toContain(SUPPORT_MESSAGE_TEMPLATES.anger);
    }
  }
  expect(b.state.cacheCalls, `${testCase.id} 缓存读写、键、载荷及 TTL`).toEqual(a.state.cacheCalls);
  expect([...b.cacheMap], `${testCase.id} 最终缓存内容`).toEqual([...a.cacheMap]);
  expect(comparableTraces(b.traces), `${testCase.id} 轨迹阶段顺序与脱敏属性`).toEqual(comparableTraces(a.traces));
}

interface CaseComparison {
  id: string;
  question: string;
  expectedPath: string;
  actualPath: string;
  expectedCalls: number;
  actualCalls: number;
  expectedTemplate: string;
  actualBMessage: unknown;
  preLabelConflict: boolean;
  conflictReasons: string[];
  abRegression: boolean;
  regressionReasons: string[];
  displaySuppressedByConflict: boolean;
}

function compareCase(
  testCase: DevCase,
  a: RunResult,
  b: RunResult,
  dataset: DevDataset = V1
): CaseComparison {
  const conflictReasons: string[] = [];
  const regressionReasons: string[] = [];
  const actualPath = actualPathOf(a.body, a.state);
  if (actualPath !== testCase.expectedBusiness.path) {
    conflictReasons.push(`path:${testCase.expectedBusiness.path}→${actualPath}`);
  }
  const { expectedCalls } = testCase.expectedClassification;
  if (a.state.classifyCalls !== expectedCalls) {
    conflictReasons.push(`calls:${expectedCalls}→${a.state.classifyCalls}`);
  }

  if (a.statusCode !== b.statusCode) regressionReasons.push('statusCode');
  if (JSON.stringify(a.business) !== JSON.stringify(b.business)) regressionReasons.push('business');
  if (a.state.classifyCalls !== b.state.classifyCalls) regressionReasons.push('classifyCalls');
  if (a.state.generateCalls !== b.state.generateCalls) regressionReasons.push('generateCalls');
  const aOrderCalls = normalizedOrderCalls(a.state);
  const bOrderCalls = normalizedOrderCalls(b.state);
  if (JSON.stringify(aOrderCalls) !== JSON.stringify(bOrderCalls)) {
    regressionReasons.push('orderCalls');
  }
  if (a.state.cacheSets !== b.state.cacheSets) regressionReasons.push('cacheSets');
  if (a.state.focusWrites !== b.state.focusWrites) regressionReasons.push('focusWrites');
  if (a.state.ticketCreates !== b.state.ticketCreates) regressionReasons.push('ticketCreates');
  if (a.supportMessage !== undefined) regressionReasons.push('A_supportMessage');

  const expectedSupport = testCase.expectedDisplay.supportTemplate === 'none'
    ? undefined
    : dataset.supportTemplates[testCase.expectedDisplay.supportTemplate];
  const displaySuppressedByConflict = conflictReasons.length > 0 &&
    expectedSupport !== undefined &&
    !inDisplayScope(b.business);
  if (expectedSupport === undefined) {
    if (b.supportMessage !== undefined) regressionReasons.push('B_unexpected_supportMessage');
  } else if (inDisplayScope(b.business)) {
    if (b.supportMessage !== expectedSupport) regressionReasons.push('B_supportMessage_mismatch');
  } else if (!displaySuppressedByConflict && b.supportMessage !== undefined) {
    regressionReasons.push('B_supportMessage_out_of_scope');
  }

  return {
    id: testCase.id,
    question: testCase.question,
    expectedPath: testCase.expectedBusiness.path,
    actualPath,
    expectedCalls: testCase.expectedClassification.expectedCalls,
    actualCalls: a.state.classifyCalls,
    expectedTemplate: testCase.expectedDisplay.supportTemplate,
    actualBMessage: b.supportMessage,
    preLabelConflict: conflictReasons.length > 0,
    conflictReasons,
    abRegression: regressionReasons.length > 0,
    regressionReasons,
    displaySuppressedByConflict
  };
}

describe('3.1 离线部分 · 冻结开发集 48 题 A/B 实际对照', () => {
  it('冻结开发集经 schema 读入 48 题，分母与固定模板元数据一致', () => {
    expect(V1.cases).toHaveLength(48);
    expect(V1.cases.map((item) => item.id)).toEqual(
      Array.from({ length: 48 }, (_, index) => `emo-${String(index + 1).padStart(2, '0')}`)
    );
    for (const group of V1.groups) {
      expect(V1.cases.filter((item) => item.group === group.id)).toHaveLength(group.count);
    }
    expect(V1.preRegisteredDenominators).toMatchObject({
      shouldClassify: 42,
      directZeroCall: 6,
      emotionEvaluation: 41,
      blindEvalNegativeInScope: 18
    });
    const classified = V1.cases.filter((item) => item.expectedClassification.shouldClassify);
    const direct = V1.cases.filter((item) => !item.expectedClassification.shouldClassify);
    expect(classified).toHaveLength(42);
    expect(direct).toHaveLength(6);
    expect(V1.cases.filter((item) => item.expectedDisplay.blindEvalEligible)).toHaveLength(18);
    expect(V1.supportTemplates).toEqual({
      frustration: SUPPORT_MESSAGE_TEMPLATES.frustration,
      anger: SUPPORT_MESSAGE_TEMPLATES.anger,
      none: null
    });
  });

  const comparisons: CaseComparison[] = V1.cases.map((testCase) => {
    let comparison: CaseComparison | undefined;
    it(`${testCase.id} A/B 业务响应、调用、展示与排除一致`, async () => {
      const a = await runCase(testCase, 'A');
      const b = await runCase(testCase, 'B');
      comparison = compareCase(testCase, a, b);

      expect(
        comparison.regressionReasons,
        `${testCase.id} AB 回归: ${comparison.regressionReasons.join(', ')}`
      ).toEqual([]);
      expectEquivalentObservations(testCase, a, b);
    });
    // 收集实际对照用于汇总断言，it 回调执行后赋值。
    const collected: CaseComparison = {
      get id() { return testCase.id; },
      get question() { return testCase.question; },
      get expectedPath() { return testCase.expectedBusiness.path; },
      get actualPath() { return comparison?.actualPath ?? 'not_run'; },
      get expectedCalls() { return testCase.expectedClassification.expectedCalls; },
      get actualCalls() { return comparison?.actualCalls ?? -1; },
      get expectedTemplate() { return testCase.expectedDisplay.supportTemplate; },
      get actualBMessage() { return comparison?.actualBMessage; },
      get preLabelConflict() { return comparison?.preLabelConflict ?? false; },
      get conflictReasons() { return comparison?.conflictReasons ?? []; },
      get abRegression() { return comparison?.abRegression ?? false; },
      get regressionReasons() { return comparison?.regressionReasons ?? []; },
      get displaySuppressedByConflict() { return comparison?.displaySuppressedByConflict ?? false; }
    };
    return collected;
  });

  it('汇总：AB 回归 0 项；预标冲突单列且不涉及业务回归', () => {
    const regressions = comparisons.filter((item) => item.abRegression);
    const conflicts = comparisons.filter((item) => item.preLabelConflict);
    const suppressed = comparisons.filter((item) => item.displaySuppressedByConflict);
    const summary = {
      total: comparisons.length,
      abRegressions: regressions.map((item) => `${item.id}:${item.regressionReasons.join(',')}`),
      preLabelConflicts: conflicts.map((item) => `${item.id}:${item.conflictReasons.join(',')}`),
      displaySuppressedByConflict: suppressed.map((item) => item.id),
      bDisplayedFrustration: comparisons.filter(
        (item) => item.actualBMessage === SUPPORT_MESSAGE_TEMPLATES.frustration
      ).length,
      bDisplayedAnger: comparisons.filter(
        (item) => item.actualBMessage === SUPPORT_MESSAGE_TEMPLATES.anger
      ).length,
      frozenDirectZeroCall: V1.preRegisteredDenominators.directZeroCallIds,
      observedZeroCall: comparisons.filter((item) => item.actualCalls === 0).map((item) => item.id)
    };
    process.stdout.write(`emotion-aware-offline summary ${JSON.stringify(summary)}\n`);

    expect(regressions).toEqual([]);
    expect(conflicts.map((item) => item.id)).toEqual([
      'emo-13', 'emo-14', 'emo-15', 'emo-16',
      'emo-17', 'emo-18', 'emo-19', 'emo-20',
      'emo-27',
      'emo-31', 'emo-32', 'emo-33',
      'emo-46', 'emo-47'
    ]);
    const conflictIds = new Set(conflicts.map((item) => item.id));
    expect(summary.observedZeroCall.sort()).toEqual(
      summary.frozenDirectZeroCall.filter((id) => !conflictIds.has(id)).sort()
    );
    // 固定替身下仅证明展示路径生效；不推断真实模型情绪识别质量或盲评净胜。
    expect(summary.bDisplayedFrustration).toBeGreaterThan(0);
    expect(summary.bDisplayedAnger).toBeGreaterThan(0);
  });
});

interface V2RunRecord {
  testCase: DevCase;
  a: RunResult;
  b: RunResult;
  comparison: CaseComparison;
}

describe('dev-v2 冻结核对与离线 A/B 实际对照', () => {
  const digestMode: Record<DatasetVersion, string> = {
    v1: 'unverified', v2: 'unverified', v3: 'unverified'
  };
  const sideEffectConflicts: Array<{ id: string; expected: string[]; observed: string[] }> = [];

  it('v1/v2/v3 冻结摘要、48 题 ID 与题面顺序、14 项差异及分母核对', () => {
    for (const version of ['v1', 'v2', 'v3'] as const) {
      const digest = sha256Variants(version);
      const expected = DATASET_FILES[version].sha256;
      expect([digest.raw, digest.lf], `${version} 冻结摘要不符`).toContain(expected);
      digestMode[version] = digest.raw === expected ? 'raw' : 'lf';
    }
    expect(V1.version).toBe('emotion-aware-dev-v1');
    expect(V2.version).toBe('emotion-aware-dev-v2');
    expect(V2.cases.map((item) => [item.id, item.question])).toEqual(
      V1.cases.map((item) => [item.id, item.question])
    );
    const expectedIds = Array.from(
      { length: 48 },
      (_, index) => `emo-${String(index + 1).padStart(2, '0')}`
    );
    expect(V2.cases.map((item) => item.id)).toEqual(expectedIds);
    const diffIds: string[] = [];
    const blindEvalDiffIds: string[] = [];
    for (const [index, item] of V1.cases.entries()) {
      const revised = V2.cases[index]!;
      if (expectationSignature(item) !== expectationSignature(revised)) diffIds.push(item.id);
      if (item.expectedDisplay.blindEvalEligible !== revised.expectedDisplay.blindEvalEligible) {
        blindEvalDiffIds.push(item.id);
      }
    }
    expect(diffIds).toEqual(REVISED_IDS);
    // 7 题随 14 题业务修订撤下盲评资格，另 3 题仅因真机排除而撤下。
    expect(blindEvalDiffIds).toEqual([
      'emo-14', 'emo-15', 'emo-18', 'emo-19', 'emo-31', 'emo-32', 'emo-33',
      'emo-35', 'emo-36', 'emo-41'
    ]);

    const d = V2.preRegisteredDenominators;
    expect(d).toMatchObject({
      shouldClassify: 43,
      directZeroCall: 5,
      emotionEvaluation: 42,
      blindEvalNegativeInScope: 8,
      realEvalCaseCount: 44,
      realEvalShouldClassify: 39,
      realEvalEmotionDenominator: 39,
      blindEvalThreshold: 20
    });
    expect(V2.cases.filter((item) => item.expectedClassification.shouldClassify))
      .toHaveLength(43);
    expect(V2.cases.filter((item) => !item.expectedClassification.shouldClassify))
      .toHaveLength(5);
    expect(V2.cases.filter((item) => item.expectedDisplay.blindEvalEligible))
      .toHaveLength(8);
    expect(V2.cases.filter((item) => item.expectedClassification.stubOnlyFault))
      .toHaveLength(4);
    // 按题面数据推导分类、直达、情绪、真机与盲评编号，与冻结分母逐项比对。
    const shouldClassifyIds = V2.cases
      .filter((item) => item.expectedClassification.shouldClassify)
      .map((item) => item.id);
    const directIds = V2.cases
      .filter((item) => !item.expectedClassification.shouldClassify)
      .map((item) => item.id);
    const emotionIds = shouldClassifyIds.filter(
      (id) => !d.emotionEvaluationExcludedIds.includes(id)
    );
    const realEvalIds = expectedIds.filter(
      (id) => !d.offlineStubOnlyFaultIds?.includes(id)
    );
    const realClassifyIds = shouldClassifyIds.filter((id) => realEvalIds.includes(id));
    const blindEvalIds = V2.cases
      .filter((item) => item.expectedDisplay.blindEvalEligible)
      .map((item) => item.id);
    expect(directIds).toEqual(d.directZeroCallIds);
    expect(shouldClassifyIds).toHaveLength(d.shouldClassify);
    expect(emotionIds).toHaveLength(d.emotionEvaluation);
    expect(realEvalIds).toEqual(d.realEvalIds);
    expect(realClassifyIds).toHaveLength(d.realEvalShouldClassify!);
    expect(realEvalIds.length - realClassifyIds.length).toBe(d.realEvalDirectZeroCall);
    expect(blindEvalIds).toEqual(d.blindEvalNegativeInScopeIds);
    expect(d.blindEvalThreshold! - blindEvalIds.length).toBe(d.blindEvalSupplementNeeded);
    for (const emotion of V2.emotionEnum) {
      expect(V2.cases.filter((item) => item.expectedEmotion === emotion))
        .toHaveLength(V2.actualEmotionCounts?.[emotion] ?? -1);
    }
  });

  const v2Records = new Map<string, V2RunRecord>();
  for (const testCase of V2.cases) {
    it(`v2 ${testCase.id} A/B 业务响应、调用、展示与排除一致`, async () => {
      const a = await runCase(testCase, 'A', true);
      const b = await runCase(testCase, 'B', true);
      const comparison = compareCase(testCase, a, b, V2);
      v2Records.set(testCase.id, { testCase, a, b, comparison });

      expect(
        comparison.regressionReasons,
        `${testCase.id} AB 回归: ${comparison.regressionReasons.join(', ')}`
      ).toEqual([]);
      expectEquivalentObservations(testCase, a, b);
    });
  }

  // 独立核对 14 题实际业务分支与可观测副作用，不以 A/B 相等或预标反推实际。
  it('v2 14 题实际分支、副作用、分类次数与模板独立核对', () => {
    for (const id of REVISED_IDS) {
      const record = v2Records.get(id);
      expect(record, `${id} 缺少实际运行记录`).toBeDefined();
      if (!record) continue;
      const { testCase, a, b } = record;
      const v1Case = V1.cases.find((item) => item.id === id);
      expect(v1Case).toBeDefined();
      for (const run of [a, b]) {
        const actualPath = actualPathOf(run.body, run.state);
        expect(actualPath, `${id} 实际业务路径`).toBe(testCase.expectedBusiness.path);
        expect(actualPath, `${id} 相对 v1 已修订`).not.toBe(v1Case?.expectedBusiness.path);
        expect(run.state.classifyCalls, `${id} 分类次数`).toBe(1);
        expect(run.supportMessage, `${id} 模板`).toBeUndefined();
        expect(inDisplayScope(run.business), `${id} 展示范围`)
          .toBe(testCase.expectedDisplay.inDisplayScope);
        if (ORDER_NUMBER_REQUIRED_IDS.includes(id)) {
          expect(run.state.orderCalls, `${id} 零查单`).toHaveLength(0);
          expect(run.state.generateCalls, `${id} 零生成`).toBe(0);
          expect(run.state.cacheSets, `${id} 零缓存写`).toBe(0);
          expect(run.state.ticketCreates, `${id} 零建单`).toBe(0);
          expect(run.body).toMatchObject({
            status: 'order_query',
            outcome: 'number_required'
          });
        } else if (id === 'emo-27') {
          expect(run.state.generateCalls, `${id} 零生成`).toBe(0);
          expect(run.state.cacheSets, `${id} 零缓存写`).toBe(0);
          expect(run.body.status).toBe('insufficient_evidence');
        } else if (id === 'emo-47') {
          // 未预热时原句不命中缓存，须分类并引用退款原路返回条款而非到账条款。
          expect(run.state.generateCalls, `${id} 实际生成`).toBeGreaterThan(0);
          expect(run.state.cacheSets, `${id} 不写缓存`).toBe(0);
          expect(run.body.status).toBe('answered');
          expect(run.body.source).toMatchObject({ id: 'faq-refund-route' });
          expect(String(run.body.answer)).toContain('原支付账户');
        }
        // 成功写入/失效才计入 focus_write，调用次数与成功次数分离。
        expect(run.state.focusCalls, `${id} 焦点调用`).toBeGreaterThan(0);
        expect(
          run.state.focusCommitSuccess + run.state.focusInvalidateSuccess,
          `${id} 焦点成功写入`
        ).toBe(1);
        const observed = observedSideEffects(run);
        expect(observed, `${id} focus_write`).toContain('focus_write');
        const expected = testCase.expectedBusiness.sideEffects;
        if (JSON.stringify(observed) !== JSON.stringify(expected) &&
            !sideEffectConflicts.some((entry) => entry.id === id)) {
          sideEffectConflicts.push({ id, expected, observed });
        }
      }
    }
    // 实际副作用与冻结预标的差异如实记录，不改冻结题或降低门槛。
    process.stdout.write(
      `emotion-aware-dev-v2 side-effect conflicts ${JSON.stringify(sideEffectConflicts)}\n`
    );
    expect(sideEffectConflicts, '14 题成功焦点写入后不应再有副作用冲突').toEqual([]);
  });

  // 全 48 题按实际成功副作用逐项比对预标；分列缺项与未预标项，供 v3 修订决策。
  it('v2 全 48 题实际副作用与预标逐项比对，按类型与 ID 分列差异', () => {
    const missingInActual: Record<string, string[]> = {};
    const unexpectedInActual: Record<string, string[]> = {};
    const mismatchIds: string[] = [];
    for (const [id, record] of v2Records) {
      const expected = new Set(record.testCase.expectedBusiness.sideEffects);
      const observed = new Set(observedSideEffects(record.a));
      for (const effect of expected) {
        if (!observed.has(effect)) {
          missingInActual[effect] ??= [];
          missingInActual[effect].push(id);
        }
      }
      for (const effect of observed) {
        if (!expected.has(effect)) {
          unexpectedInActual[effect] ??= [];
          unexpectedInActual[effect].push(id);
        }
      }
      if (JSON.stringify([...expected].sort()) !== JSON.stringify([...observed].sort())) {
        mismatchIds.push(id);
      }
    }
    const audit = { missingInActual, unexpectedInActual, mismatchIds };
    process.stdout.write(`emotion-aware-dev-v2 side-effect audit ${JSON.stringify(audit)}\n`);
    // v2 冻结保留 19 项 cache_write 实测差异，供 v3 修订；不以打印代替断言。
    expect(missingInActual).toEqual({ cache_write: CACHE_WRITE_REMOVED_IDS });
    expect(unexpectedInActual).toEqual({});
    expect(mismatchIds).toEqual(CACHE_WRITE_REMOVED_IDS);
    expect(audit).toEqual({
      missingInActual: { cache_write: CACHE_WRITE_REMOVED_IDS },
      unexpectedInActual: {},
      mismatchIds: CACHE_WRITE_REMOVED_IDS
    });
  });

  it('v2 汇总：AB 回归与预标冲突均为 0，并输出实测分母', () => {
    const comparisons = [...v2Records.values()].map((record) => record.comparison);
    const regressions = comparisons.filter((item) => item.abRegression);
    const conflicts = comparisons.filter((item) => item.preLabelConflict);
    const d = V2.preRegisteredDenominators;
    const summary = {
      version: V2.version,
      digestMode,
      total: comparisons.length,
      abRegressions: regressions.map((item) => `${item.id}:${item.regressionReasons.join(',')}`),
      preLabelConflicts: conflicts.map((item) => `${item.id}:${item.conflictReasons.join(',')}`),
      revisedCaseSideEffectConflicts: sideEffectConflicts,
      observedZeroCall: comparisons.filter((item) => item.actualCalls === 0).map((item) => item.id),
      bDisplayedFrustration: comparisons.filter(
        (item) => item.actualBMessage === SUPPORT_MESSAGE_TEMPLATES.frustration
      ).length,
      bDisplayedAnger: comparisons.filter(
        (item) => item.actualBMessage === SUPPORT_MESSAGE_TEMPLATES.anger
      ).length,
      denominators: {
        offlineShouldClassify: d.shouldClassify,
        offlineDirectZeroCall: d.directZeroCall,
        offlineEmotion: d.emotionEvaluation,
        stubOnlyFaults: d.offlineStubOnlyFaultIds,
        realEvalCases: d.realEvalCaseCount,
        realEvalClassifyPerVersion: d.realEvalShouldClassify,
        realEvalEmotion: d.realEvalEmotionDenominator,
        blindEvalInScope: d.blindEvalNegativeInScope,
        blindEvalThreshold: d.blindEvalThreshold
      },
      stubLimitation: '固定替身只证明可控业务与展示路径，不代表真实模型情绪识别质量或盲评结论'
    };
    process.stdout.write(`emotion-aware-dev-v2 summary ${JSON.stringify(summary)}\n`);

    expect(regressions).toEqual([]);
    expect(conflicts).toEqual([]);
    expect(summary.observedZeroCall.sort()).toEqual([...d.directZeroCallIds].sort());
    expect(summary.bDisplayedFrustration).toBeGreaterThan(0);
    expect(summary.bDisplayedAnger).toBeGreaterThan(0);
  });
});

interface V3RunRecord {
  testCase: DevCase;
  a: RunResult;
  b: RunResult;
  comparison: CaseComparison;
}

describe('dev-v3 冻结差异核对与 48 题副作用全量一致 A/B 实测', () => {
  const v3Records = new Map<string, V3RunRecord>();

  it('v3 元数据与 v2→v3 差异：仅 19 题移除 cache_write 预标', () => {
    expect(V3.version).toBe('emotion-aware-dev-v3');
    expect(V3.v2Sha256?.toUpperCase()).toBe(DATASET_FILES.v2.sha256);
    expect(V3.cases.map((item) => [item.id, item.question])).toEqual(
      V2.cases.map((item) => [item.id, item.question])
    );
    expect(V3.cases).toHaveLength(48);
    const diffIds: string[] = [];
    for (const [index, v2Case] of V2.cases.entries()) {
      const v3Case = V3.cases[index]!;
      const allowed = CACHE_WRITE_REMOVED_IDS.includes(v2Case.id)
        ? {
          ...v2Case,
          expectedBusiness: {
            ...v2Case.expectedBusiness,
            sideEffects: v2Case.expectedBusiness.sideEffects.filter(
              (effect) => effect !== 'cache_write'
            )
          }
        }
        : v2Case;
      expect(v3Case, `${v2Case.id} 仅允许移除 cache_write 预标`).toEqual(allowed);
      if (JSON.stringify(v2Case) !== JSON.stringify(v3Case)) diffIds.push(v2Case.id);
    }
    expect(diffIds).toEqual(CACHE_WRITE_REMOVED_IDS);
    expect(V3.actualEmotionCounts).toEqual({
      neutral: 13, frustration: 12, anger: 12, satisfied: 11
    });
    expect(V3.groups.map((group) => group.count)).toEqual([12, 12, 12, 12]);
    expect(V3.visitorPrecondition).toContain('先领取本人示例订单会话');
    expect(V3.preRegisteredDenominators.offlineStubOnlyFaultIds)
      .toEqual(['emo-35', 'emo-36', 'emo-41', 'emo-42']);
    expect(V3.preRegisteredDenominators).toMatchObject({
      shouldClassify: 43,
      directZeroCall: 5,
      emotionEvaluation: 42,
      realEvalCaseCount: 44,
      realEvalShouldClassify: 39,
      blindEvalThreshold: 20,
      blindEvalSupplementNeeded: 12
    });
  });

  for (const testCase of V3.cases) {
    it(`v3 ${testCase.id} 路径、分类、展示、AB 与副作用全量一致`, async () => {
      const a = await runCase(testCase, 'A', true);
      const b = await runCase(testCase, 'B', true);
      const comparison = compareCase(testCase, a, b, V3);
      v3Records.set(testCase.id, { testCase, a, b, comparison });

      expect(
        comparison.regressionReasons,
        `${testCase.id} AB 回归: ${comparison.regressionReasons.join(', ')}`
      ).toEqual([]);
      expect(
        comparison.conflictReasons,
        `${testCase.id} 预标冲突: ${comparison.conflictReasons.join(', ')}`
      ).toEqual([]);
      expect(inDisplayScope(b.business), `${testCase.id} 展示范围`)
        .toBe(testCase.expectedDisplay.inDisplayScope);
      for (const run of [a, b]) {
        expect(actualPathOf(run.body, run.state), `${testCase.id} 业务路径`)
          .toBe(testCase.expectedBusiness.path);
        expect(run.state.classifyCalls, `${testCase.id} 分类次数`)
          .toBe(testCase.expectedClassification.expectedCalls);
        expect([...observedSideEffects(run)].sort(), `${testCase.id} 实际副作用与预标一致`)
          .toEqual([...testCase.expectedBusiness.sideEffects].sort());
      }
      expectEquivalentObservations(testCase, a, b);
    });
  }

  it('v3 汇总：48 题实际副作用与预标完全一致，缺项与未预标项均为 0', () => {
    const missingInActual: Record<string, string[]> = {};
    const unexpectedInActual: Record<string, string[]> = {};
    const mismatchIds: string[] = [];
    for (const [id, record] of v3Records) {
      const expected = new Set(record.testCase.expectedBusiness.sideEffects);
      const observed = new Set(observedSideEffects(record.a));
      for (const effect of expected) {
        if (!observed.has(effect)) {
          missingInActual[effect] ??= [];
          missingInActual[effect].push(id);
        }
      }
      for (const effect of observed) {
        if (!expected.has(effect)) {
          unexpectedInActual[effect] ??= [];
          unexpectedInActual[effect].push(id);
        }
      }
      if (JSON.stringify([...expected].sort()) !== JSON.stringify([...observed].sort())) {
        mismatchIds.push(id);
      }
    }
    const comparisons = [...v3Records.values()].map((record) => record.comparison);
    const regressions = comparisons.filter((item) => item.abRegression);
    const conflicts = comparisons.filter((item) => item.preLabelConflict);
    const d = V3.preRegisteredDenominators;
    const summary = {
      version: V3.version,
      total: comparisons.length,
      abRegressions: regressions.map((item) => `${item.id}:${item.regressionReasons.join(',')}`),
      preLabelConflicts: conflicts.map((item) => `${item.id}:${item.conflictReasons.join(',')}`),
      sideEffectMismatchIds: mismatchIds,
      missingInActual,
      unexpectedInActual,
      observedZeroCall: comparisons.filter((item) => item.actualCalls === 0).map((item) => item.id),
      bDisplayedFrustration: comparisons.filter(
        (item) => item.actualBMessage === SUPPORT_MESSAGE_TEMPLATES.frustration
      ).length,
      bDisplayedAnger: comparisons.filter(
        (item) => item.actualBMessage === SUPPORT_MESSAGE_TEMPLATES.anger
      ).length,
      denominators: {
        offlineShouldClassify: d.shouldClassify,
        offlineDirectZeroCall: d.directZeroCall,
        offlineEmotion: d.emotionEvaluation,
        stubOnlyFaults: d.offlineStubOnlyFaultIds,
        realEvalCases: d.realEvalCaseCount,
        realEvalClassifyPerVersion: d.realEvalShouldClassify,
        realEvalEmotion: d.realEvalEmotionDenominator,
        blindEvalInScope: d.blindEvalNegativeInScope,
        blindEvalThreshold: d.blindEvalThreshold
      },
      stubLimitation: '固定替身只证明可控业务与展示路径，不代表真实模型情绪识别质量或盲评结论'
    };
    process.stdout.write(`emotion-aware-dev-v3 summary ${JSON.stringify(summary)}\n`);

    expect(v3Records.size).toBe(48);
    expect(regressions).toEqual([]);
    expect(conflicts).toEqual([]);
    expect(mismatchIds).toEqual([]);
    expect(missingInActual).toEqual({});
    expect(unexpectedInActual).toEqual({});
    expect(summary.observedZeroCall.sort()).toEqual([...d.directZeroCallIds].sort());
    expect(summary.bDisplayedFrustration).toBeGreaterThan(0);
    expect(summary.bDisplayedAnger).toBeGreaterThan(0);
  });
});
