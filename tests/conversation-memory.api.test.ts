import assert from 'node:assert/strict';
import type { FastifyInstance } from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/server/app';
import type { IntentClassifierInput } from '../src/server/chat/handoff';
import type { DeepSeekGenerator } from '../src/server/deepseek/client';
import { createSqliteDemoRepository, type DemoRepository } from '../src/server/demo-session/repository';
import { hashSessionToken } from '../src/server/demo-session/token';
import type { ProductCatalog } from '../src/server/products/catalog';
import type { ChatResponse } from '../src/shared/chat';
import { CHAT_CONTEXT_HEADER, CHAT_CONTEXT_STATE_HEADER } from '../src/shared/context';
import type { DemoSessionResponse } from '../src/shared/orders';
import type { PurchaseAction, PurchaseLookupAction, PurchaseQueryResponse } from '../src/shared/purchases';
import { createRecordingTracer, type SupportTracer, type TraceRecord } from '../src/server/tracing/index';
import { tempCatalog, type CatalogFixture } from './helpers/product-catalog';

const HOST = 'eval.shopcare.test';
const ORIGIN = `http://${HOST}`;
const SAME_ORIGIN = { host: HOST, origin: ORIGIN };

/** 已发布目录 `2026-12-15.1` 的 L1 固定模板，与单轮商品问答逐字一致。 */
const L1_TEMPLATE = `L1 的公开资料（目录版本 2026-12-15.1）

规格
型号：L1
类型：入耳式蓝牙耳机
单次续航：6 小时
充电盒总续航：24 小时
连接：蓝牙 5.3

原装配件：充电盒 1 个、USB-C 充电线 1 根、硅胶耳塞 3 副（S/M/L）、说明书 1 份。`;

const L1_PRO_TEMPLATE = `L1 Pro 的公开资料（目录版本 2026-12-15.1）

规格
型号：L1 Pro
类型：入耳式蓝牙耳机
单次续航：8 小时
充电盒总续航：32 小时
连接：蓝牙 5.4
降噪：主动降噪

原装配件：充电盒 1 个、磁吸充电线 1 根、记忆海绵耳塞 3 副（S/M/L）、便携收纳袋 1 个、说明书 1 份。`;

type Inject = Awaited<ReturnType<FastifyInstance['inject']>>;

interface MemoryApp {
  app: FastifyInstance;
  classify: ReturnType<typeof vi.fn>;
  generate: ReturnType<typeof vi.fn>;
  streamPolicy: ReturnType<typeof vi.fn>;
}

/** 商品单问零生成替身：回指轮同样不该调用回答生成。 */
function zeroGenerate(): DeepSeekGenerator {
  return {
    generate: vi.fn(async () => ({ status: 'insufficient_evidence' as const })),
    streamPolicy: vi.fn(async () => undefined)
  };
}

function memoryApp(options: {
  classify?: (input: IntentClassifierInput) => Promise<unknown>;
  catalog?: ProductCatalog;
  rateLimit?: { limit?: number; windowMs?: number };
  now?: () => number;
  tracer?: SupportTracer;
  repository?: DemoRepository;
} = {}): MemoryApp {
  const classify = vi.fn(options.classify ?? (async () => 'product_qa' as const));
  const generator = zeroGenerate() as {
    generate: ReturnType<typeof vi.fn>;
    streamPolicy: ReturnType<typeof vi.fn>;
  };
  const app = buildApp({
    config: {
      chatMode: 'deepseek',
      deepseekApiKey: 'sk-server-test',
      policyAnswerChain: 'simplified',
      retrievalStrategy: 'rrf-rerank'
    },
    handoffClassifier: { classify: classify as never },
    generate: generator,
    ...(options.catalog ? { productCatalog: options.catalog } : {}),
    ...(options.rateLimit ? { rateLimit: options.rateLimit } : {}),
    ...(options.now ? { now: options.now } : {}),
    ...(options.tracer ? { tracer: options.tracer } : {}),
    ...(options.repository ? { repository: options.repository } : {})
  });
  return { app, classify, generate: generator.generate, streamPolicy: generator.streamPolicy };
}

/** `set-cookie` 里首个键值对；没有下发 Cookie 时返回 undefined。 */
function cookieOf(response: Inject): string | undefined {
  const raw = response.headers['set-cookie'];
  const first = Array.isArray(raw) ? raw[0] : raw;
  return first ? first.split(';')[0] : undefined;
}

function setCookieOf(response: Inject): string {
  const raw = response.headers['set-cookie'];
  const first = Array.isArray(raw) ? raw[0] : raw;
  return String(first ?? '');
}

interface IssuedContext {
  contextId: string;
  /** 拼好的 Cookie 头片段：不含演示会话 Cookie。 */
  cookie: string;
}

async function issueContext(app: FastifyInstance, cookie?: string): Promise<IssuedContext> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/chat/context',
    headers: { ...SAME_ORIGIN, ...(cookie ? { cookie } : {}) },
    payload: {}
  });
  expect(response.statusCode).toBe(201);
  const body = response.json<{ contextId: string }>();
  expect(typeof body.contextId).toBe('string');
  const issued = cookieOf(response);
  return { contextId: body.contextId, cookie: issued ?? cookie ?? '' };
}

async function ask(
  app: FastifyInstance,
  question: string,
  where: { handle?: string; cookie?: string; contextId?: string } = {}
): Promise<Inject> {
  const handle = where.handle ?? where.contextId;
  return app.inject({
    method: 'POST',
    url: '/api/chat',
    headers: {
      ...SAME_ORIGIN,
      ...(where.cookie ? { cookie: where.cookie } : {}),
      ...(handle ? { [CHAT_CONTEXT_HEADER]: handle } : {})
    },
    payload: { question }
  });
}

interface StreamEvent {
  type: string;
  stage?: string;
  attributes?: Record<string, unknown>;
  response?: ChatResponse;
  error?: { status: string; message: string };
}

function eventsOf(body: string): StreamEvent[] {
  return body
    .split('\n')
    .filter((line) => line.startsWith('data: '))
    .map((line) => JSON.parse(line.slice(6)) as StreamEvent);
}

async function askSse(
  app: FastifyInstance,
  question: string,
  where: { handle?: string; cookie?: string; contextId?: string } = {}
): Promise<Inject> {
  const handle = where.handle ?? where.contextId;
  return app.inject({
    method: 'POST',
    url: '/api/chat/stream',
    headers: {
      ...SAME_ORIGIN,
      accept: 'text/event-stream',
      ...(where.cookie ? { cookie: where.cookie } : {}),
      ...(handle ? { [CHAT_CONTEXT_HEADER]: handle } : {})
    },
    payload: { question }
  });
}

function finalResponseOf(response: Inject): ChatResponse | undefined {
  return eventsOf(response.body).find((event) => event.type === 'final')?.response;
}

/** 清除入口：句柄只放请求头，URL 固定且不带任何凭证。 */
async function clearContext(
  app: FastifyInstance,
  where: { handle?: string; cookie?: string } = {}
): Promise<Inject> {
  return app.inject({
    method: 'DELETE',
    url: '/api/chat/context',
    headers: {
      ...SAME_ORIGIN,
      ...(where.cookie ? { cookie: where.cookie } : {}),
      ...(where.handle ? { [CHAT_CONTEXT_HEADER]: where.handle } : {})
    }
  });
}

/** 领取示例订单，返回 `shopcare_demo_session=...` 片段。 */
async function claimSession(app: FastifyInstance): Promise<string> {
  const response = await app.inject({ method: 'POST', url: '/api/demo/session', headers: SAME_ORIGIN, payload: {} });
  expect(response.statusCode).toBe(200);
  const demo = cookieOf(response);
  expect(demo).toBeDefined();
  expect(response.json<DemoSessionResponse>().order.orderId).toMatch(/^SC-/u);
  return demo!;
}

async function shopperPage(app: FastifyInstance) {
  const session = await claimSession(app);
  const context = await issueContext(app, session);
  return { ...context, cookie: `${context.cookie}; ${session}`, session };
}

function purchaseLookupOf(response: ChatResponse | undefined): PurchaseLookupAction {
  expect(response).toMatchObject({ status: 'answered', purchaseAction: { type: 'purchase_lookup', actionId: expect.any(String) } });
  if (response?.status !== 'answered' || !response.purchaseAction) throw new Error('未签发商品动作');
  return response.purchaseAction;
}

function purchaseMatches(response: ChatResponse | undefined): Extract<PurchaseQueryResponse, { outcome: 'matches' }> {
  expect(response).toMatchObject({ status: 'purchase_query', outcome: 'matches' });
  if (response?.status !== 'purchase_query' || response.outcome !== 'matches') throw new Error('没有购买候选');
  return response;
}

function purchaseAction(
  app: FastifyInstance,
  page: IssuedContext,
  action: PurchaseAction & { skuId?: string },
  transport: 'json' | 'sse' = 'json'
): Promise<Inject> {
  return app.inject({
    method: 'POST',
    url: transport === 'json' ? '/api/chat' : '/api/chat/stream',
    headers: { ...SAME_ORIGIN, cookie: page.cookie, [CHAT_CONTEXT_HEADER]: page.contextId },
    payload: { action }
  });
}

function sessionDigest(session: string) {
  return hashSessionToken(session.slice(session.indexOf('=') + 1));
}

function purchaseSideEffects(repository: DemoRepository, session: string, now: number) {
  const db = repository.database!;
  return {
    pending: repository.findSession(sessionDigest(session), now)?.pendingOrderQuery,
    exchangeFlow: db.prepare('SELECT * FROM exchange_flows').all(),
    returnFlow: db.prepare('SELECT * FROM return_flows').all(),
    exchanges: db.prepare('SELECT COUNT(*) AS count FROM exchange_applications').get()?.count,
    returns: db.prepare('SELECT COUNT(*) AS count FROM return_applications').get()?.count
  };
}

describe('商品咨询后的本人购买查询', () => {
  it('L1 Pro 的真实商品动作只返回本人的近期明细，点击不调用模型', async () => {
    const { app, classify, generate, streamPolicy } = memoryApp();
    try {
      const page = await shopperPage(app);
      const answer = await ask(app, 'L1 Pro 的续航多久？', page);
      const action = purchaseLookupOf(answer.json<ChatResponse>());

      classify.mockClear();
      const response = await app.inject({
        method: 'POST',
        url: '/api/chat',
        headers: { ...SAME_ORIGIN, cookie: page.cookie, [CHAT_CONTEXT_HEADER]: page.contextId },
        payload: { action }
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        status: 'purchase_query',
        outcome: 'matches',
        interactionId: expect.any(String),
        records: [{
          orderId: expect.stringMatching(/^SC-/u),
          status: '已签收',
          item: { skuId: 'l1-pro', lineNumber: 2 }
        }]
      });
      expect(classify).not.toHaveBeenCalled();
      expect(generate).not.toHaveBeenCalled();
      expect(streamPolicy).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it.each(['json', 'sse'] as const)('%s 分开列出近期同款两行和历史购买，读取保留待补状态', async (transport) => {
    const now = Date.UTC(2026, 11, 27);
    const repository = createSqliteDemoRepository({ databasePath: ':memory:' });
    const { app, classify, generate } = memoryApp({ repository, now: () => now });
    try {
      const page = await shopperPage(app);
      expect((await ask(app, '查订单', page)).json()).toMatchObject({ outcome: 'number_required' });
      const before = purchaseSideEffects(repository, page.session, now);
      expect(before).toMatchObject({
        pending: true,
        exchangeFlow: [],
        returnFlow: [],
        exchanges: 0,
        returns: 0
      });

      const { visitorId } = repository.findSession(sessionDigest(page.session), now)!;
      const [recent, historical] = repository.listPurchases(visitorId, 'l1');
      assert.ok(recent && historical);
      repository.database!.prepare(
        'INSERT INTO demo_order_items (order_id, item_id, sku_id, product_name, line_number) VALUES (?, ?, ?, ?, ?)'
      ).run(recent.orderId, 'extra-l1', 'l1', 'L1 蓝牙耳机', 3);
      const response = transport === 'json' ? (await ask(app, 'L1 的续航多久？', page)).json<ChatResponse>()
        : finalResponseOf(await askSse(app, 'L1 的续航多久？', page));
      const action = purchaseLookupOf(response);
      const calls = classify.mock.calls.length;
      const bought = await purchaseAction(app, page, action, transport);
      const result = transport === 'json' ? bought.json<ChatResponse>() : finalResponseOf(bought);
      const rows = purchaseMatches(result).records.map(
        ({ orderId, signedAt, item }) => [orderId, signedAt, item.lineNumber]
      );
      expect(rows).toEqual([
        [recent.orderId, now, 1],
        [recent.orderId, now, 3],
        [historical.orderId, now - 14 * 86400_000, 1]
      ]);
      expect(purchaseSideEffects(repository, page.session, now)).toEqual(before);
      expect(classify).toHaveBeenCalledTimes(calls);
      expect(generate).not.toHaveBeenCalled();

      const detail = await askSse(app, recent.orderId, page);
      expect(finalResponseOf(detail)).toMatchObject({
        status: 'order_query',
        outcome: 'found',
        order: { orderId: recent.orderId },
        purchaseInteractionId: expect.any(String)
      });
      expect(eventsOf(detail.body).map((event) => event.stage)).toContain('business.order_query');
      expect(purchaseSideEffects(repository, page.session, now).pending).toBe(false);
    } finally {
      await app.close();
      repository.close();
    }
  });

  it('某款只有另一位访客购买时，本站 JSON/SSE 仍一致返回无记录', async () => {
    const now = Date.UTC(2026, 11, 27);
    const repository = createSqliteDemoRepository({ databasePath: ':memory:' });
    const fixture = tempCatalog({
      products: [{ skuId: 'n0-earbuds', name: 'N0 耳机', model: 'N0', category: '耳机' }],
      specs: [{ skuId: 'n0-earbuds', key: 'runtime', label: '续航', value: '9 小时' }]
    });
    const { app, classify, streamPolicy } = memoryApp({
      repository,
      catalog: fixture.catalog,
      now: () => now
    });
    try {
      const a = await shopperPage(app);
      const b = await shopperPage(app);
      const bOrder = repository.findSession(sessionDigest(b.session), now)!.orderId;
      repository.database!.prepare('UPDATE demo_order_items SET sku_id = ? WHERE order_id = ?').run('n0-earbuds', bOrder);
      const aOffer = purchaseLookupOf((await ask(app, 'N0 的续航多久？', a)).json<ChatResponse>());
      const bOffer = purchaseLookupOf(finalResponseOf(await askSse(app, 'N0 的续航多久？', b)));
      const calls = classify.mock.calls.length;
      const empty = (await purchaseAction(app, a, aOffer)).json();
      expect(empty).toMatchObject({ status: 'purchase_query', outcome: 'no_matches', message: expect.stringContaining('按单号') });
      expect(empty).not.toHaveProperty('records');
      expect(finalResponseOf(await purchaseAction(app, a, aOffer, 'sse'))).toEqual(empty);
      expect(purchaseMatches((await purchaseAction(app, b, bOffer)).json<ChatResponse>()).records)
        .toMatchObject([{ orderId: bOrder }]);
      expect(classify).toHaveBeenCalledTimes(calls);
      expect(streamPolicy).not.toHaveBeenCalled();
    } finally {
      await app.close();
      repository.close();
      fixture.cleanup();
    }
  });

  it('同一会话的另一页、另一访客和串换行均被拒绝，本人真实卡仍可查询', async () => {
    const now = Date.UTC(2026, 11, 27);
    const repository = createSqliteDemoRepository({ databasePath: ':memory:' });
    const traces: TraceRecord[] = [];
    const tracer = createRecordingTracer({ sink: { record: (row) => traces.push(row) } });
    const { app, classify, generate } = memoryApp({ repository, tracer, now: () => now });
    try {
      const a = await shopperPage(app);
      const a2 = await issueContext(app, a.cookie);
      const b = await shopperPage(app);
      const offerA = purchaseLookupOf((await ask(app, 'L1 的续航多久？', a)).json<ChatResponse>());
      const offerA2 = purchaseLookupOf((await ask(app, 'L1 Pro 的续航多久？', a2)).json<ChatResponse>());
      const offerB = purchaseLookupOf((await ask(app, 'L1 的续航多久？', b)).json<ChatResponse>());
      const listA = purchaseMatches((await purchaseAction(app, a, offerA)).json<ChatResponse>());
      const listA2 = purchaseMatches(finalResponseOf(await purchaseAction(app, a2, offerA2, 'sse')));
      const listB = purchaseMatches((await purchaseAction(app, b, offerB)).json<ChatResponse>());
      const [recent, historical] = listA.records;
      const [otherProduct] = listA2.records;
      const [otherVisitor] = listB.records;
      assert.ok(recent && historical && otherProduct && otherVisitor);
      const selection = {
        type: 'purchase_select' as const,
        operation: 'return' as const,
        interactionId: listA.interactionId,
        orderId: recent.orderId,
        itemId: recent.item.itemId
      };
      const before = purchaseSideEffects(repository, a.session, now);
      const count = classify.mock.calls.length;
      const fake = await purchaseAction(app, a, { ...selection, interactionId: 'invalid' });
      expect(fake.statusCode).toBe(400);
      expect(fake.json()).toEqual({ status: 'invalid_request', message: '这张购买卡已不可用，请重新查询商品或订单。' });
      const attempts = [
        await purchaseAction(app, a2, selection),
        await purchaseAction(app, b, selection),
        await purchaseAction(app, { contextId: a.contextId, cookie: `${a.cookie.split(';')[0]}; ${b.session}` }, selection),
        await purchaseAction(app, a, { ...selection, orderId: historical.orderId }),
        await purchaseAction(app, a, { ...selection, itemId: otherProduct.item.itemId }),
        await purchaseAction(app, a, {
          ...selection, orderId: otherVisitor.orderId, itemId: otherVisitor.item.itemId
        }),
        await purchaseAction(app, a, { ...offerA, skuId: 'l1-pro' })
      ];
      for (const attempt of attempts) {
        expect(attempt.statusCode).toBe(fake.statusCode);
        expect(attempt.json()).toEqual(fake.json());
      }
      const sse = await purchaseAction(app, a2, selection, 'sse');
      expect(eventsOf(sse.body).at(-1)).toMatchObject({ type: 'error', error: fake.json() });
      expect(purchaseSideEffects(repository, a.session, now)).toEqual(before);
      expect(classify).toHaveBeenCalledTimes(count);
      expect(generate).not.toHaveBeenCalled();
      expect(purchaseMatches((await purchaseAction(app, a, offerA)).json<ChatResponse>()).records)
        .toEqual(listA.records);
      expect(purchaseMatches((await purchaseAction(app, a2, offerA2)).json<ChatResponse>()).records)
        .toEqual(listA2.records);

      await ask(app, `L1 的配件有哪些，单号是 ${recent.orderId}`, a);
      const publicData = JSON.stringify({
        traces,
        classifications: classify.mock.calls,
        stages: eventsOf(sse.body)
      });
      const privateFields = [
        a.contextId, a.session, offerA.actionId,
        selection.interactionId, selection.itemId, selection.orderId
      ];
      for (const value of privateFields) {
        expect(publicData).not.toContain(value);
      }
    } finally {
      await app.close();
      repository.close();
    }
  });

  it('同页开始切款后旧动作立即失效，迟到结果无法签发；清除只影响本页', async () => {
    let entered!: () => void;
    let unblock!: () => void;
    const enteredClassification = new Promise<void>((resolve) => { entered = resolve; });
    const classificationGate = new Promise<void>((resolve) => { unblock = resolve; });
    const { app } = memoryApp({
      classify: async ({ question }) => {
        if (question.includes('Pro')) {
          entered();
          await classificationGate;
        }
        return 'product_qa';
      }
    });
    try {
      const page = await shopperPage(app);
      const sameBrowser = await issueContext(app, page.cookie);
      const prior = purchaseLookupOf((await ask(app, 'L1 的续航多久？', page)).json<ChatResponse>());
      const other = purchaseLookupOf((await ask(app, 'L1 的续航多久？', sameBrowser)).json<ChatResponse>());
      const pending = askSse(app, 'L1 Pro 的续航多久？', page);
      await enteredClassification;
      expect((await purchaseAction(app, page, prior)).statusCode).toBe(400);
      const cleared = await clearContext(app, { handle: page.contextId, cookie: page.cookie });
      expect(cleared.statusCode).toBe(204);
      unblock();
      expect(finalResponseOf(await pending)).toMatchObject({ status: 'answered' });
      expect(finalResponseOf(await pending)).not.toHaveProperty('purchaseAction');
      expect((await purchaseAction(app, page, prior)).statusCode).toBe(400);
      const otherRead = await purchaseAction(app, sameBrowser, other);
      expect(purchaseMatches(otherRead.json<ChatResponse>()).records).toHaveLength(2);
    } finally {
      unblock();
      await app.close();
    }
  });

  it('旧焦点过期、目录换版和会话到期都拒绝旧候选', async () => {
    let now = Date.UTC(2026, 11, 27);
    const repository = createSqliteDemoRepository({ databasePath: ':memory:', ttlMs: 45 * 60_000 });
    const fixture = tempCatalog(backpackFixture());
    const { app } = memoryApp({ repository, catalog: fixture.catalog, now: () => now });
    try {
      const page = await shopperPage(app);
      const issueLookup = async (where = page) =>
        purchaseLookupOf((await ask(app, '轻量通勤双肩包的容量是多少？', where)).json<ChatResponse>());
      const first = await issueLookup();
      expect((await purchaseAction(app, page, first)).statusCode).toBe(200);
      fixture.catalog.fingerprint = 'new-public-version';
      expect((await purchaseAction(app, page, first)).statusCode).toBe(400);

      const afterCatalogChange = await issueLookup();
      expect((await purchaseAction(app, page, afterCatalogChange)).statusCode).toBe(200);
      now += 30 * 60_000;
      expect((await purchaseAction(app, page, afterCatalogChange)).statusCode).toBe(400);
      const replacement = { ...await issueContext(app, page.cookie), session: page.session };
      const beforeSessionExpiry = await issueLookup(replacement);
      expect((await purchaseAction(app, replacement, beforeSessionExpiry)).statusCode).toBe(200);
      now += 15 * 60_000;
      const expired = await purchaseAction(app, replacement, beforeSessionExpiry);
      expect(expired.statusCode).toBe(400);
      expect(expired.json()).toEqual({ status: 'invalid_request', message: '这张购买卡已不可用，请重新查询商品或订单。' });
    } finally {
      await app.close();
      repository.close();
      fixture.cleanup();
    }
  });

  it('历史明细返回超期，同一候选卡可另选近期明细；插问另一款不改绑', async () => {
    const now = Date.UTC(2026, 11, 27);
    const repository = createSqliteDemoRepository({ databasePath: ':memory:' });
    const { app, classify, generate } = memoryApp({ repository, now: () => now });
    try {
      const page = await shopperPage(app);
      const offer = purchaseLookupOf((await ask(app, 'L1 的续航多久？', page)).json<ChatResponse>());
      const list = purchaseMatches(finalResponseOf(await purchaseAction(app, page, offer, 'sse')));
      const [recent, historical] = list.records;
      assert.ok(recent && historical);
      const select = (record: typeof recent) => ({
        type: 'purchase_select' as const,
        operation: 'return' as const,
        interactionId: list.interactionId,
        orderId: record.orderId,
        itemId: record.item.itemId
      });
      const calls = classify.mock.calls.length;
      const initial = purchaseSideEffects(repository, page.session, now);
      expect((await purchaseAction(app, page, select(historical))).json())
        .toMatchObject({ status: 'return_flow', outcome: 'ineligible', reason: 'overdue' });
      expect(purchaseSideEffects(repository, page.session, now)).toEqual(initial);
      const started = finalResponseOf(await purchaseAction(app, page, select(recent), 'sse'));
      expect(started).toMatchObject({ status: 'return_flow', outcome: 'step', step: 'reason', orderId: recent.orderId });
      expect(classify).toHaveBeenCalledTimes(calls);
      const bound = purchaseSideEffects(repository, page.session, now);
      const boundItem = { order_id: recent.orderId, item_id: recent.item.itemId };
      expect(bound.returnFlow).toMatchObject([boundItem]);

      const anotherOffer = purchaseLookupOf((await ask(app, 'L1 Pro 的续航多久？', page)).json<ChatResponse>());
      const anotherReply = await purchaseAction(app, page, anotherOffer);
      const anotherList = purchaseMatches(anotherReply.json<ChatResponse>());
      const [differentItem] = anotherList.records;
      assert.ok(differentItem);
      const differentTarget = {
        type: 'purchase_select' as const,
        interactionId: anotherList.interactionId,
        orderId: differentItem.orderId,
        itemId: differentItem.item.itemId
      };
      const unsupported = (await purchaseAction(app, page, { ...differentTarget, operation: 'exchange' })).json();
      expect(unsupported).toMatchObject({ status: 'after_sales_switch', outcome: 'choose_item' });
      expect(unsupported).not.toHaveProperty('proposalId');
      expect(purchaseSideEffects(repository, page.session, now)).toEqual(bound);

      const proposal = (await purchaseAction(app, page, { ...differentTarget, operation: 'return' })).json();
      expect(proposal).toMatchObject({
        status: 'after_sales_switch',
        outcome: 'proposal',
        sourceFlow: { operation: 'return', orderId: recent.orderId, item: recent.item },
        targetFlow: { operation: 'return', orderId: differentItem.orderId, item: differentItem.item }
      });
      expect(purchaseSideEffects(repository, page.session, now)).toEqual(bound);
      expect(generate).not.toHaveBeenCalled();
    } finally {
      await app.close();
      repository.close();
    }
  });

  it('从完整订单卡可在同单两个明细中明确选择换货', async () => {
    const now = Date.UTC(2026, 11, 27);
    const repository = createSqliteDemoRepository({ databasePath: ':memory:' });
    const { app, classify } = memoryApp({ repository, now: () => now });
    try {
      const page = await shopperPage(app);
      const offer = purchaseLookupOf((await ask(app, 'L1 Pro 的续航多久？', page)).json<ChatResponse>());
      const list = purchaseMatches((await purchaseAction(app, page, offer)).json<ChatResponse>());
      const [pro] = list.records;
      assert.ok(pro);
      const detail = finalResponseOf(await askSse(app, `查订单 ${pro.orderId}`, page));
      expect(detail).toMatchObject({
        status: 'order_query',
        outcome: 'found',
        purchaseInteractionId: expect.any(String),
        order: { items: [{ skuId: 'l1' }, { skuId: 'l1-pro' }] }
      });
      if (detail?.status !== 'order_query' || detail.outcome !== 'found' || !detail.purchaseInteractionId) {
        throw new Error('查单未附本人明细操作');
      }
      const before = purchaseSideEffects(repository, page.session, now);
      const calls = classify.mock.calls.length;
      const selected = (await purchaseAction(app, page, {
        type: 'purchase_select',
        operation: 'exchange',
        interactionId: detail.purchaseInteractionId,
        orderId: pro.orderId,
        itemId: pro.item.itemId
      })).json<ChatResponse>();
      expect(selected).toMatchObject({ status: 'exchange_flow', outcome: 'step', step: 'reason', orderId: pro.orderId });
      const after = purchaseSideEffects(repository, page.session, now);
      const boundItem = { order_id: pro.orderId, item_id: pro.item.itemId };
      expect(after.exchangeFlow).toMatchObject([boundItem]);
      expect({ ...after, exchangeFlow: [] }).toEqual(before);
      expect(classify).toHaveBeenCalledTimes(calls);
    } finally {
      await app.close();
      repository.close();
    }
  });
});

/** 未声明家族与变体的背包：家族字段留空时同款回指仍要可用。 */
function backpackFixture(): CatalogFixture {
  return {
    version: '2026-12-14.1',
    products: [
      { skuId: 'commuter-backpack', name: '轻量通勤双肩包', model: '轻量通勤双肩包', category: '箱包' }
    ],
    specs: [
      { skuId: 'commuter-backpack', key: 'model', label: '型号', value: '轻量通勤双肩包', order: 1 },
      { skuId: 'commuter-backpack', key: 'capacity', label: '容量', value: '18', unit: '升', order: 2 }
    ],
    accessories: [
      { skuId: 'commuter-backpack', key: 'rain-cover', name: '防雨罩', quantity: 1, unit: '个', order: 1 }
    ]
  };
}

describe('POST /api/chat/context：同页短期咨询句柄', () => {
  it('签发页句柄并下发 HttpOnly 同站 Cookie，响应禁止缓存', async () => {
    const { app } = memoryApp();
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/api/chat/context',
        headers: SAME_ORIGIN,
        payload: {}
      });
      expect(response.statusCode).toBe(201);
      const body = response.json<{ contextId: string }>();
      // 32 字节随机数按 base64url 编码后为 43 个字符；页面只持有不透明句柄。
      expect(body.contextId).toMatch(/^[A-Za-z0-9_-]{43}$/u);
      expect(body).not.toHaveProperty('order');
      expect(body).not.toHaveProperty('visitorId');

      const cookie = setCookieOf(response);
      expect(cookie).toContain('shopcare_chat_context=');
      expect(cookie).toContain('HttpOnly');
      expect(cookie).toContain('SameSite=Lax');
      // 会话 Cookie 不写 Max-Age：有效期由服务端每页 30 分钟空闲失效统一决定，
      // 浏览器不能按签发时刻提前丢弃仍在用的归属凭证。
      expect(cookie).not.toContain('Max-Age');
      // 只是咨询隔离凭证，不得夹带业务会话 Cookie。
      expect(cookie).not.toContain('shopcare_demo_session');
      expect(response.headers['cache-control']).toBe('no-store');
    } finally {
      await app.close();
    }
  });

  it('外部来源被拒，限流与聊天入口互相独立', async () => {
    const { app } = memoryApp({ rateLimit: { limit: 2, windowMs: 60_000 } });
    try {
      const foreign = await app.inject({
        method: 'POST',
        url: '/api/chat/context',
        headers: { host: HOST, origin: 'http://evil.test' },
        payload: {}
      });
      expect(foreign.statusCode).toBe(403);
      expect(foreign.json()).toMatchObject({ status: 'forbidden' });

      // 额度只有 2：外部来源那次已占一次，本入口再签发一次即用尽。
      await issueContext(app);
      const limited = await app.inject({
        method: 'POST',
        url: '/api/chat/context',
        headers: SAME_ORIGIN,
        payload: {}
      });
      expect(limited.statusCode).toBe(429);
      expect(limited.json()).toMatchObject({ status: 'rate_limited' });
      expect(limited.headers['set-cookie']).toBeUndefined();

      // 聊天入口有独立窗口：初始化限流不影响完整问题继续作答。
      const chat = await ask(app, 'L1 的续航多久？');
      expect(chat.statusCode).toBe(200);
      expect(chat.json<ChatResponse>().status).toBe('answered');
    } finally {
      await app.close();
    }
  });
});

describe('JSON 连续两轮：同款回指', () => {
  it('L1 续航之后问「它的配件有哪些」沿用 L1：零生成、每轮一次分类', async () => {
    const { app, classify, generate } = memoryApp();
    try {
      const context = await issueContext(app);

      const first = await ask(app, 'L1 的续航多久？', context);
      expect(first.statusCode).toBe(200);
      expect(first.headers[CHAT_CONTEXT_STATE_HEADER]).toBeUndefined();
      const firstBody = first.json<ChatResponse>();
      expect(firstBody.status).toBe('answered');
      if (firstBody.status !== 'answered') return;
      expect(firstBody.answer).toBe(L1_TEMPLATE);
      expect(firstBody.sources?.map((source) => source.id)).toEqual([
        'product:l1:spec',
        'product:l1:accessories'
      ]);
      // 咨询上下文不签发业务会话，也不会创建订单。
      expect(first.headers['set-cookie']).toBeUndefined();

      const second = await ask(app, '它的配件有哪些', context);
      expect(second.statusCode).toBe(200);
      expect(second.headers[CHAT_CONTEXT_STATE_HEADER]).toBeUndefined();
      const secondBody = second.json<ChatResponse>();
      expect(secondBody.status).toBe('answered');
      if (secondBody.status !== 'answered') return;
      expect(secondBody.answer).toBe(firstBody.answer);
      expect(secondBody.source).toMatchObject({ kind: 'product', id: 'product:l1:spec', productId: 'l1' });
      expect(secondBody.sources?.map((source) => source.id)).toEqual([
        'product:l1:spec',
        'product:l1:accessories'
      ]);
      expect(secondBody.answer).not.toContain('磁吸充电线');
      expect(second.headers['set-cookie']).toBeUndefined();

      expect(generate).not.toHaveBeenCalled();
      expect(classify).toHaveBeenCalledTimes(2);
    } finally {
      await app.close();
    }
  });

  it('未带句柄时「它的配件有哪些」只要求补充型号', async () => {
    const { app, generate } = memoryApp();
    try {
      // 先建立焦点，但下一轮不带句柄：按无记忆处理，不能借用别人的焦点。
      const context = await issueContext(app);
      await ask(app, 'L1 的续航多久？', context);

      const response = await ask(app, '它的配件有哪些');
      expect(response.statusCode).toBe(200);
      expect(response.headers[CHAT_CONTEXT_STATE_HEADER]).toBeUndefined();
      const body = response.json<ChatResponse>();
      expect(body.status).toBe('insufficient_evidence');
      if (body.status !== 'insufficient_evidence') return;
      expect(body.message).toMatch(/具体型号/u);
      expect(body).not.toHaveProperty('answer');
      expect(generate).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('新对象未指明或未收录时澄清，并清除可沿用的旧焦点', async () => {
    const { app } = memoryApp();
    try {
      const context = await issueContext(app);
      await ask(app, 'L1 的续航多久？', context);

      // 「另一款耳机」没有给出型号，也不是明确回指：澄清并丢掉 L1 焦点。
      const other = await ask(app, '另一款耳机的配件呢', context);
      expect(other.statusCode).toBe(200);
      const otherBody = other.json<ChatResponse>();
      expect(otherBody.status).toBe('insufficient_evidence');
      if (otherBody.status !== 'insufficient_evidence') return;
      expect(otherBody.message).toMatch(/具体型号/u);

      const afterwards = await ask(app, '它的配件呢', context);
      const afterwardsBody = afterwards.json<ChatResponse>();
      expect(afterwardsBody.status).toBe('insufficient_evidence');
      if (afterwardsBody.status !== 'insufficient_evidence') return;
      expect(afterwardsBody.message).toMatch(/具体型号/u);

      // 未收录型号同样澄清，且不会回跳到之前确认过的 L1。
      const first = await ask(app, 'L1 的续航多久？', context);
      expect(first.json<ChatResponse>().status).toBe('answered');
      const unknown = await ask(app, 'X9 的配件呢', context);
      const unknownBody = unknown.json<ChatResponse>();
      expect(unknownBody.status).toBe('insufficient_evidence');
      if (unknownBody.status !== 'insufficient_evidence') return;
      expect(unknownBody.message).toMatch(/具体型号/u);

      const fallback = await ask(app, '它的配件呢', context);
      expect(fallback.json<ChatResponse>().status).toBe('insufficient_evidence');
    } finally {
      await app.close();
    }
  });
});

describe('句柄校验：不可用即按无记忆处理', () => {
  it('未知句柄或缺 Cookie 时提示重置，完整问题仍可回答', async () => {
    const { app } = memoryApp();
    try {
      const context = await issueContext(app);

      const forged = await ask(app, 'L1 的续航多久？', { handle: 'x'.repeat(43), cookie: context.cookie });
      expect(forged.statusCode).toBe(200);
      expect(forged.headers[CHAT_CONTEXT_STATE_HEADER]).toBe('reset');
      const forgedBody = forged.json<ChatResponse>();
      expect(forgedBody.status).toBe('answered');
      if (forgedBody.status !== 'answered') return;
      expect(forgedBody.answer).toBe(L1_TEMPLATE);

      // 句柄存在但浏览器 Cookie 缺失：归属无法核验，同样按无记忆处理。
      const noCookie = await ask(app, '它的配件有哪些', { handle: context.contextId });
      expect(noCookie.headers[CHAT_CONTEXT_STATE_HEADER]).toBe('reset');
      const noCookieBody = noCookie.json<ChatResponse>();
      expect(noCookieBody.status).toBe('insufficient_evidence');
      if (noCookieBody.status !== 'insufficient_evidence') return;
      expect(noCookieBody.message).toMatch(/具体型号/u);
    } finally {
      await app.close();
    }
  });

  it('跨访客：B 拿着 A 的句柄读不到 A 的焦点，A 自己仍可续问', async () => {
    const { app } = memoryApp();
    try {
      const aSession = await claimSession(app);
      const aContext = await issueContext(app, aSession);
      const aCookie = `${aContext.cookie}; ${aSession}`;
      const aFirst = await ask(app, 'L1 的续航多久？', { handle: aContext.contextId, cookie: aCookie });
      expect(aFirst.json<ChatResponse>().status).toBe('answered');

      const bSession = await claimSession(app);
      // B 即使连 A 的页 Cookie 一起带上，访客绑定不符也不能读到 A 的焦点。
      const stolen = await ask(app, '它的配件有哪些', {
        handle: aContext.contextId,
        cookie: `${aContext.cookie}; ${bSession}`
      });
      expect(stolen.statusCode).toBe(200);
      expect(stolen.headers[CHAT_CONTEXT_STATE_HEADER]).toBe('reset');
      const stolenBody = stolen.json<ChatResponse>();
      expect(stolenBody.status).toBe('insufficient_evidence');
      if (stolenBody.status !== 'insufficient_evidence') return;
      expect(stolenBody.message).toMatch(/具体型号/u);

      // A 的原会话不受影响。
      const aSecond = await ask(app, '它的配件有哪些', { handle: aContext.contextId, cookie: aCookie });
      expect(aSecond.headers[CHAT_CONTEXT_STATE_HEADER]).toBeUndefined();
      const aSecondBody = aSecond.json<ChatResponse>();
      expect(aSecondBody.status).toBe('answered');
      if (aSecondBody.status !== 'answered') return;
      expect(aSecondBody.answer).toBe(L1_TEMPLATE);
    } finally {
      await app.close();
    }
  });

  it('同一浏览器 Cookie 下两个页句柄各有自己的焦点', async () => {
    const { app } = memoryApp();
    try {
      const first = await issueContext(app);
      // 第二个页面复用同一浏览器 Cookie，但拿到新的句柄。
      const second = await issueContext(app, first.cookie);
      expect(second.cookie).toBe(first.cookie);
      expect(second.contextId).not.toBe(first.contextId);

      await ask(app, 'L1 的续航多久？', { handle: first.contextId, cookie: first.cookie });
      await ask(app, 'L1 Pro 的续航多久？', { handle: second.contextId, cookie: first.cookie });

      const firstFollowUp = await ask(app, '它的配件有哪些', {
        handle: first.contextId,
        cookie: first.cookie
      });
      const firstBody = firstFollowUp.json<ChatResponse>();
      expect(firstBody.status).toBe('answered');
      if (firstBody.status !== 'answered') return;
      expect(firstBody.answer).toBe(L1_TEMPLATE);
      expect(firstBody.answer).not.toContain('磁吸充电线');

      const secondFollowUp = await ask(app, '它的配件有哪些', {
        handle: second.contextId,
        cookie: first.cookie
      });
      const secondBody = secondFollowUp.json<ChatResponse>();
      expect(secondBody.status).toBe('answered');
      if (secondBody.status !== 'answered') return;
      expect(secondBody.answer).toBe(L1_PRO_TEMPLATE);
    } finally {
      await app.close();
    }
  });

  it('目录里未声明家族的背包也能回指', async () => {
    const temp = tempCatalog(backpackFixture());
    const { app } = memoryApp({ catalog: temp.catalog });
    try {
      const context = await issueContext(app);
      const first = await ask(app, '轻量通勤双肩包的容量是多少？', context);
      expect(first.json<ChatResponse>().status).toBe('answered');

      const followUp = await ask(app, '它的配件有哪些', context);
      const body = followUp.json<ChatResponse>();
      expect(body.status).toBe('answered');
      if (body.status !== 'answered') return;
      expect(body.answer).toContain('防雨罩 1 个');
      expect(body.source).toMatchObject({
        kind: 'product',
        id: 'product:commuter-backpack:spec',
        productId: 'commuter-backpack'
      });
    } finally {
      await app.close();
      temp.cleanup();
    }
  });
});

describe('SSE 与分类提示', () => {
  it('SSE 连续两轮终态与 JSON 一致，伪造句柄时首帧前给出重置响应头', async () => {
    const { app, generate } = memoryApp();
    try {
      const context = await issueContext(app);
      const first = await askSse(app, 'L1 的续航多久？', context);
      expect(first.statusCode).toBe(200);
      const firstFinal = finalResponseOf(first);
      expect(firstFinal?.status).toBe('answered');
      if (firstFinal?.status !== 'answered') return;
      expect(firstFinal.answer).toBe(L1_TEMPLATE);

      const second = await askSse(app, '它的配件有哪些', context);
      const secondFinal = finalResponseOf(second);
      expect(secondFinal?.status).toBe('answered');
      if (secondFinal?.status !== 'answered') return;
      expect(secondFinal.answer).toBe(L1_TEMPLATE);

      // 追踪只额外暴露固定枚举，不携带问句、句柄或 Cookie。
      const stages = eventsOf(second.body).filter((event) => event.type === 'stage');
      const productStage = stages
        .filter(
          (event) =>
            event.stage === 'chat.route' &&
            event.attributes?.capability === 'product_qa' &&
            event.attributes?.memoryDecision !== undefined
        )
        .at(-1);
      expect(productStage?.attributes?.memoryDecision).toBe('reuse');
      expect(JSON.stringify(stages)).not.toContain(context.contextId);

      const forged = await askSse(app, 'L1 的续航多久？', { handle: 'y'.repeat(43), cookie: context.cookie });
      // 响应头在首帧前写入，页面据此丢弃旧句柄；本轮仍按完整问题作答。
      expect(forged.headers[CHAT_CONTEXT_STATE_HEADER]).toBe('reset');
      const forgedFinal = finalResponseOf(forged);
      expect(forgedFinal?.status).toBe('answered');
      if (forgedFinal?.status !== 'answered') return;
      expect(forgedFinal.answer).toBe(L1_TEMPLATE);
      expect(generate).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('第二轮分类提示只含咨询类型与公开型号，不含历史或上轮答复', async () => {
    const { app, classify } = memoryApp();
    try {
      const context = await issueContext(app);
      await ask(app, 'L1 的续航多久？', context);
      const followUp = await ask(app, '它的配件有哪些', context);
      expect(followUp.json<ChatResponse>().status).toBe('answered');

      expect(classify).toHaveBeenCalledTimes(2);
      const second = classify.mock.calls[1]?.[0] as IntentClassifierInput;
      expect(second.question).toBe('它的配件有哪些');
      expect(second.contextHint).toEqual({ kind: 'product', model: 'L1' });
      const serialized = JSON.stringify(second);
      expect(serialized).not.toContain('单次续航');
      expect(serialized).not.toContain('L1 Pro');
      expect(serialized).not.toContain(context.contextId);
      // 分类器输入不携带句柄或 Cookie 摘要。
      expect(Object.keys(second).sort()).toEqual(['contextHint', 'flowState', 'hasSession', 'question']);
    } finally {
      await app.close();
    }
  });

  it('分类失败仍返回可重试错误，不凭记忆代答且保留原焦点', async () => {
    let failNext = false;
    const { app } = memoryApp({
      classify: (async () => {
        if (failNext) {
          failNext = false;
          throw new Error('timeout');
        }
        return 'product_qa';
      }) as unknown as (input: IntentClassifierInput) => Promise<unknown>
    });
    try {
      const context = await issueContext(app);
      await ask(app, 'L1 的续航多久？', context);

      failNext = true;
      const failed = await ask(app, '它的配件有哪些', context);
      expect(failed.statusCode).toBe(502);
      const body = failed.json<ChatResponse>();
      expect(body).toMatchObject({ status: 'upstream_error' });
      expect(body).not.toHaveProperty('answer');
      expect(String((body as { message?: string }).message)).toMatch(/稍后重试/u);

      // 上游失败不是澄清：原焦点仍在，下一轮可继续回指。
      const recovered = await ask(app, '它的配件有哪些', context);
      expect(recovered.statusCode).toBe(200);
      expect(recovered.headers[CHAT_CONTEXT_STATE_HEADER]).toBeUndefined();
      const recoveredBody = recovered.json<ChatResponse>();
      expect(recoveredBody.status).toBe('answered');
      if (recoveredBody.status !== 'answered') return;
      expect(recoveredBody.answer).toBe(L1_TEMPLATE);
    } finally {
      await app.close();
    }
  });

  it('合法分类澄清清除可沿用的旧焦点，不把所有错误都当成澄清', async () => {
    const { app } = memoryApp({
      classify: vi.fn(async (input: IntentClassifierInput) =>
        (input.question.includes('不知道') ? 'clarify' : 'product_qa')) as unknown as (input: IntentClassifierInput) => Promise<unknown>
    });
    try {
      const context = await issueContext(app);
      expect((await ask(app, 'L1 的续航多久？', context)).json<ChatResponse>().status).toBe('answered');

      const clarified = await ask(app, '我还不知道该怎么办', context);
      const clarifiedBody = clarified.json<ChatResponse>();
      expect(clarifiedBody.status).toBe('insufficient_evidence');
      if (clarifiedBody.status !== 'insufficient_evidence') return;
      // 澄清文案保持原样，只清掉可自动沿用的对象。
      expect(clarifiedBody.message).not.toMatch(/L1/u);

      const followUp = await ask(app, '它的配件有哪些', context);
      expect(followUp.headers[CHAT_CONTEXT_STATE_HEADER]).toBeUndefined();
      const body = followUp.json<ChatResponse>();
      expect(body.status).toBe('insufficient_evidence');
      if (body.status !== 'insufficient_evidence') return;
      expect(body.message).toMatch(/具体型号/u);
    } finally {
      await app.close();
    }
  });
});

/** 两种入口共用同一组多轮脚本：JSON 取响应体，SSE 取 final 事件。 */
async function converse(
  app: FastifyInstance,
  entry: 'json' | 'sse',
  questions: readonly string[],
  where: { contextId: string; cookie: string }
): Promise<ChatResponse[]> {
  const bodies: ChatResponse[] = [];
  for (const question of questions) {
    if (entry === 'json') {
      bodies.push((await ask(app, question, where)).json<ChatResponse>());
      continue;
    }
    const final = finalResponseOf(await askSse(app, question, where));
    if (!final) throw new Error(`SSE 缺少终态：${question}`);
    bodies.push(final);
  }
  return bodies;
}

/** 断言本轮为 answered 并收窄类型；其余终态直接报错便于定位。 */
function answeredOf(body: ChatResponse | undefined): Extract<ChatResponse, { status: 'answered' }> {
  if (body?.status !== 'answered') throw new Error(`期望 answered，实际 ${body?.status ?? '空响应'}`);
  return body;
}

describe('家族变体切换：那 Pro 呢', () => {
  for (const entry of ['json', 'sse'] as const) {
    it(`${entry}：L1 → 那 Pro 呢 → 它的配件呢 切到 L1 Pro，纠正为 L1 后恢复 USB-C`, async () => {
      const { app, classify, generate } = memoryApp();
      try {
        const context = await issueContext(app);
        const [first, switched, followUp, corrected, afterCorrect] = await converse(
          app,
          entry,
          ['L1 的续航多久？', '那 Pro 呢', '它的配件呢', '刚才说错了，是 L1', '它的配件有哪些'],
          context
        );

        const l1 = answeredOf(first);
        expect(l1.answer).toBe(L1_TEMPLATE);
        expect(l1.answer).toContain('单次续航：6 小时');

        // 简称只在 L1 家族内解析：命中唯一变体后切到真实 SKU l1-pro。
        const pro = answeredOf(switched);
        expect(pro.answer).toBe(L1_PRO_TEMPLATE);
        expect(pro.answer).toContain('单次续航：8 小时');
        expect(pro.answer).toContain('磁吸充电线');
        expect(pro.source).toMatchObject({
          kind: 'product',
          id: 'product:l1-pro:spec',
          productId: 'l1-pro'
        });
        expect(pro.sources?.map((source) => source.id)).toEqual([
          'product:l1-pro:spec',
          'product:l1-pro:accessories'
        ]);

        // 切换成功后焦点已是 L1 Pro，代词回指继续指向它。
        expect(answeredOf(followUp).answer).toBe(L1_PRO_TEMPLATE);

        // 明确纠正由完整型号分支直接覆盖，不继承 Pro 的条件。
        const back = answeredOf(corrected);
        expect(back.answer).toBe(L1_TEMPLATE);
        expect(back.source).toMatchObject({ productId: 'l1' });

        const l1Again = answeredOf(afterCorrect);
        expect(l1Again.answer).toBe(L1_TEMPLATE);
        expect(l1Again.answer).toContain('USB-C 充电线');
        expect(l1Again.answer).not.toContain('磁吸充电线');

        // 每轮只分类一次，商品单问全程零生成。
        expect(classify).toHaveBeenCalledTimes(5);
        expect(generate).not.toHaveBeenCalled();
      } finally {
        await app.close();
      }
    });
  }

  it('SSE 轨迹把换款记为 variant、回指记为 reuse、纠正记为 current', async () => {
    const { app } = memoryApp();
    try {
      const context = await issueContext(app);
      await askSse(app, 'L1 的续航多久？', context);
      const switched = await askSse(app, '那 Pro 呢', context);
      const followUp = await askSse(app, '它的配件呢', context);
      const corrected = await askSse(app, '刚才说错了，是 L1', context);

      const decisions = [switched, followUp, corrected].map(
        (response) =>
          eventsOf(response.body)
            .filter(
              (event) =>
                event.type === 'stage' &&
                event.stage === 'chat.route' &&
                event.attributes?.capability === 'product_qa' &&
                event.attributes?.memoryDecision !== undefined
            )
            .at(-1)?.attributes?.memoryDecision
      );
      expect(decisions).toEqual(['variant', 'reuse', 'current']);
      // 轨迹只带固定枚举，不含问句或页句柄。
      expect(JSON.stringify(eventsOf(switched.body))).not.toContain(context.contextId);
    } finally {
      await app.close();
    }
  });

  it('没有有效焦点时「那 Pro 呢」只要求补充型号', async () => {
    const { app, generate } = memoryApp();
    try {
      const context = await issueContext(app);
      const body = (await ask(app, '那 Pro 呢', context)).json<ChatResponse>();
      expect(body.status).toBe('insufficient_evidence');
      if (body.status !== 'insufficient_evidence') return;
      expect(body.message).toMatch(/具体型号/u);
      expect(body).not.toHaveProperty('answer');
      expect(generate).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('家族内没有的变体澄清且不回退旧款', async () => {
    const { app } = memoryApp();
    try {
      const context = await issueContext(app);
      expect((await ask(app, 'L1 的续航多久？', context)).json<ChatResponse>().status).toBe('answered');

      const unknown = (await ask(app, '那 Max 呢', context)).json<ChatResponse>();
      expect(unknown.status).toBe('insufficient_evidence');
      if (unknown.status !== 'insufficient_evidence') return;
      expect(unknown.message).toMatch(/具体型号/u);
      expect(unknown).not.toHaveProperty('answer');

      // 澄清轮已清除可沿用的旧焦点：下一轮回指不再跳回 L1。
      expect((await ask(app, '它的配件呢', context)).json<ChatResponse>().status).toBe(
        'insufficient_evidence'
      );
    } finally {
      await app.close();
    }
  });
});

describe('DELETE /api/chat/context：顾客主动清除', () => {
  it('清除后旧句柄不再沿用原商品，完整型号可建立新焦点', async () => {
    const { app, generate } = memoryApp();
    try {
      const context = await issueContext(app);
      expect((await ask(app, 'L1 的续航多久？', context)).json<ChatResponse>().status).toBe('answered');

      const cleared = await clearContext(app, { handle: context.contextId, cookie: context.cookie });
      expect(cleared.statusCode).toBe(204);
      expect(cleared.body).toBe('');
      // 清除入口不下发任何 Cookie，也不返回旧句柄。
      expect(cleared.headers['set-cookie']).toBeUndefined();
      expect(cleared.headers['cache-control']).toBe('no-store');

      const stale = await ask(app, '它的配件有哪些', context);
      expect(stale.headers[CHAT_CONTEXT_STATE_HEADER]).toBe('reset');
      const staleBody = stale.json<ChatResponse>();
      expect(staleBody.status).toBe('insufficient_evidence');
      if (staleBody.status !== 'insufficient_evidence') return;
      expect(staleBody.message).toMatch(/具体型号/u);
      expect(staleBody).not.toHaveProperty('answer');

      // 同浏览器 Cookie 重新申请句柄后可建立新焦点，不会跳回清除前的 L1。
      const next = await issueContext(app, context.cookie);
      expect(next.contextId).not.toBe(context.contextId);
      const fresh = await ask(app, 'L1 Pro 的续航多久？', {
        handle: next.contextId,
        cookie: next.cookie
      });
      const freshBody = fresh.json<ChatResponse>();
      expect(freshBody.status).toBe('answered');
      if (freshBody.status !== 'answered') return;
      expect(freshBody.answer).toBe(L1_PRO_TEMPLATE);

      const followUp = await ask(app, '它的配件有哪些', {
        handle: next.contextId,
        cookie: next.cookie
      });
      const followUpBody = followUp.json<ChatResponse>();
      expect(followUpBody.status).toBe('answered');
      if (followUpBody.status !== 'answered') return;
      expect(followUpBody.answer).toBe(L1_PRO_TEMPLATE);
      expect(generate).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('外部来源被拒，无句柄或重复清除都幂等返回 204', async () => {
    const { app } = memoryApp();
    try {
      const context = await issueContext(app);

      const foreign = await app.inject({
        method: 'DELETE',
        url: '/api/chat/context',
        headers: {
          host: HOST,
          origin: 'http://evil.test',
          cookie: context.cookie,
          [CHAT_CONTEXT_HEADER]: context.contextId
        }
      });
      expect(foreign.statusCode).toBe(403);
      expect(foreign.json()).toMatchObject({ status: 'forbidden' });

      // 没有句柄：没有可作废的记录，但入口仍按幂等成功处理。
      const anonymous = await clearContext(app);
      expect(anonymous.statusCode).toBe(204);
      expect(anonymous.body).toBe('');

      // 畸形句柄按「不存在」处理，不借响应暴露句柄是否有效。
      const malformed = await clearContext(app, { handle: 'x'.repeat(200), cookie: context.cookie });
      expect(malformed.statusCode).toBe(204);

      expect((await clearContext(app, { handle: context.contextId, cookie: context.cookie })).statusCode).toBe(204);
      expect((await clearContext(app, { handle: context.contextId, cookie: context.cookie })).statusCode).toBe(204);
    } finally {
      await app.close();
    }
  });

  it('清除只作用当前访客，业务会话与已领订单保持可用', async () => {
    const { app } = memoryApp();
    try {
      const claim = await app.inject({
        method: 'POST',
        url: '/api/demo/session',
        headers: SAME_ORIGIN,
        payload: {}
      });
      expect(claim.statusCode).toBe(200);
      const demo = cookieOf(claim)!;
      const { orderId } = claim.json<DemoSessionResponse>().order;

      const context = await issueContext(app, demo);
      const cookie = `${context.cookie}; ${demo}`;
      expect((await ask(app, 'L1 的续航多久？', { handle: context.contextId, cookie })).json<ChatResponse>().status)
        .toBe('answered');

      expect((await clearContext(app, { handle: context.contextId, cookie })).statusCode).toBe(204);

      // 清除咨询焦点不删除演示会话、订单或办理记录：原 Cookie 仍可查单。
      const order = await ask(app, `查订单 ${orderId}`, { cookie });
      expect(order.statusCode).toBe(200);
      expect(order.json()).toMatchObject({
        status: 'order_query',
        outcome: 'found',
        order: { orderId }
      });

      // 跨访客清除同样返回 204，但不会清掉原访客的焦点。
      const aSession = demo;
      const aContext = await issueContext(app, aSession);
      const aCookie = `${aContext.cookie}; ${aSession}`;
      expect((await ask(app, 'L1 的续航多久？', { handle: aContext.contextId, cookie: aCookie })).json<ChatResponse>().status)
        .toBe('answered');
      const bSession = await claimSession(app);
      expect(
        (await clearContext(app, { handle: aContext.contextId, cookie: `${aContext.cookie}; ${bSession}` }))
          .statusCode
      ).toBe(204);

      const aStill = await ask(app, '它的配件有哪些', { handle: aContext.contextId, cookie: aCookie });
      expect(aStill.headers[CHAT_CONTEXT_STATE_HEADER]).toBeUndefined();
      const aStillBody = aStill.json<ChatResponse>();
      expect(aStillBody.status).toBe('answered');
      if (aStillBody.status !== 'answered') return;
      expect(aStillBody.answer).toBe(L1_TEMPLATE);
    } finally {
      await app.close();
    }
  });

  it('29 分 59 秒仍沿用，30 分钟整要求补充型号', async () => {
    const start = Date.UTC(2026, 11, 15, 9, 0, 0);
    for (const offsetMs of [29 * 60_000 + 59_000, 30 * 60_000]) {
      let now = start;
      const { app } = memoryApp({ now: () => now });
      try {
        const context = await issueContext(app);
        expect((await ask(app, 'L1 的续航多久？', context)).json<ChatResponse>().status).toBe('answered');

        now = start + offsetMs;
        const followUp = await ask(app, '它的配件有哪些', context);
        const body = followUp.json<ChatResponse>();
        if (offsetMs < 30 * 60_000) {
          expect(followUp.headers[CHAT_CONTEXT_STATE_HEADER]).toBeUndefined();
          expect(body.status).toBe('answered');
          if (body.status !== 'answered') return;
          expect(body.answer).toBe(L1_TEMPLATE);
        } else {
          expect(followUp.headers[CHAT_CONTEXT_STATE_HEADER]).toBe('reset');
          expect(body.status).toBe('insufficient_evidence');
          if (body.status !== 'insufficient_evidence') return;
          expect(body.message).toMatch(/具体型号/u);
        }
      } finally {
        await app.close();
      }
    }
  });

  it('签发后跨过 30 分钟仍按最近一次有效咨询计时', async () => {
    const start = Date.UTC(2026, 11, 15, 9, 0, 0);
    let now = start;
    const { app } = memoryApp({ now: () => now });
    try {
      const context = await issueContext(app);
      // 距签发 20 分钟时才发生第一次有效咨询：空闲期从这一轮重新计时。
      now = start + 20 * 60_000;
      expect((await ask(app, 'L1 的续航多久？', context)).json<ChatResponse>().status).toBe('answered');

      // 距签发已 40 分钟，但距最近一次有效咨询只有 20 分钟：仍应沿用。
      now = start + 40 * 60_000;
      const followUp = await ask(app, '它的配件有哪些', context);
      expect(followUp.headers[CHAT_CONTEXT_STATE_HEADER]).toBeUndefined();
      const body = followUp.json<ChatResponse>();
      expect(body.status).toBe('answered');
      if (body.status !== 'answered') return;
      expect(body.answer).toBe(L1_TEMPLATE);

      // 距最近一次有效咨询满 31 分钟：超过服务端空闲期，要求重新说明型号。
      now = start + 71 * 60_000;
      const expired = await ask(app, '它的配件有哪些', context);
      expect(expired.headers[CHAT_CONTEXT_STATE_HEADER]).toBe('reset');
      expect(expired.json<ChatResponse>().status).toBe('insufficient_evidence');
    } finally {
      await app.close();
    }
  });

  it('服务重启后旧句柄不可沿用', async () => {
    const before = memoryApp();
    const context = await issueContext(before.app);
    try {
      expect((await ask(before.app, 'L1 的续航多久？', context)).json<ChatResponse>().status).toBe('answered');

      // 进程内存储：新实例不认识旧句柄，按无记忆处理。
      const restarted = memoryApp();
      try {
        const followUp = await ask(restarted.app, '它的配件有哪些', context);
        expect(followUp.headers[CHAT_CONTEXT_STATE_HEADER]).toBe('reset');
        expect(followUp.json<ChatResponse>().status).toBe('insufficient_evidence');
      } finally {
        await restarted.app.close();
      }
    } finally {
      await before.app.close();
    }
  });

  it('清除结果只以固定枚举进入轨迹，不含句柄或 Cookie', async () => {
    const records: TraceRecord[] = [];
    const tracer = createRecordingTracer({ sink: { record: (row) => records.push(row) } });
    const { app } = memoryApp({ tracer });
    try {
      const context = await issueContext(app);
      await ask(app, 'L1 的续航多久？', context);
      expect((await clearContext(app, { handle: context.contextId, cookie: context.cookie })).statusCode).toBe(204);

      const stale = await ask(app, '它的配件有哪些', context);
      expect(stale.headers[CHAT_CONTEXT_STATE_HEADER]).toBe('reset');
      const record = records.at(-1);
      expect(record?.attributes.memoryDecision).toBe('reset');
      expect(JSON.stringify(record)).not.toContain(context.contextId);
      expect(JSON.stringify(record)).not.toContain(context.cookie);
    } finally {
      await app.close();
    }
  });
});

