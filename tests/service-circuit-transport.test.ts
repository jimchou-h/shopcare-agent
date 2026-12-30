/* eslint-disable no-await-in-loop -- 每次请求结算后再验证下一笔是否出站。 */
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import { createModelBudget } from '../src/server/chat/model-budget.js';
import { requestDeepSeek } from '../src/server/deepseek/client.js';
import { createSiliconFlowRerank } from '../src/server/faq/hybrid.js';
import { createSiliconFlowEmbeddings } from '../src/server/faq/vector.js';
import { createOrderToolClient } from '../src/server/orders-mcp/client.js';
import { createServiceCircuits, withServiceRequestSignal, type ServiceCircuitEvent, type ServiceCircuits } from '../src/server/service-circuit.js';
import { enterWithRequestTiming, withTimingLabel, withUpstreamCall } from '../src/server/tracing/timing.js';

const apiKey = 'synthetic-model-key';
const query = '换货期限是多久？';

function embed(fetchImpl: typeof fetch, serviceCircuits: ServiceCircuits) {
  const client = createSiliconFlowEmbeddings({ apiKey, dimensions: 2, fetchImpl, serviceCircuits });
  return withUpstreamCall('query_embed', () => client.embed([query]));
}

function orderStatus(fetchImpl: typeof fetch, serviceCircuits: ServiceCircuits, signal?: AbortSignal) {
  const client = createOrderToolClient({
    endpoint: 'http://127.0.0.1:9/mcp',
    internalToken: 'synthetic-service-token',
    delegationSecret: 'synthetic-delegation-secret',
    fetchImpl,
    serviceCircuits
  });
  return client.getStatus({ orderId: 'SC-DEMO12345678', visitorId: 'visitor_000000000000000000000001', signal });
}

function connectionError(code: string, shape: 'direct' | 'cause') {
  const error = Object.assign(new Error('simulated transport error'), { code });
  return shape === 'direct' ? error : new TypeError('fetch failed', { cause: error });
}

function recoverOrder(_input: RequestInfo | URL, init?: RequestInit): Response {
  if (init?.method === 'GET') return new Response(null, { status: 405 });
  const request = JSON.parse(String(init?.body)) as { method: string; id?: number };
  if (request.id === undefined) return new Response(null, { status: 202 });
  const result = request.method === 'initialize'
    ? { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } }
    : { content: [], structuredContent: { resultCode: 'not_found' } };
  return Response.json({ jsonrpc: '2.0', id: request.id, result });
}

describe('AC1 Fetch/Node 故障归因', () => {
  describe.each(['direct', 'cause'] as const)('%s code', (shape) => {
    it.each(['ECONNRESET', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_SOCKET'])(
      '%s 使编码和查单都在第三次失败后打开，冷却后恢复',
      async (code) => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        let now = 0;
        const events: ServiceCircuitEvent[] = [];
        const circuits = createServiceCircuits({ now: () => now, onEvent: (event) => events.push(event) });
        const embeddingFetch = vi.fn<typeof fetch>(async () => { throw connectionError(code, shape); });
        const orderFetch = vi.fn<typeof fetch>(async () => { throw connectionError(code, shape); });
        try {
          for (let i = 0; i < 4; i += 1) {
            await expect(embed(embeddingFetch, circuits)).rejects.toThrow();
            await expect(orderStatus(orderFetch, circuits)).resolves.toMatchObject({ status: 'error' });
          }
          expect([embeddingFetch.mock.calls.length, orderFetch.mock.calls.length]).toEqual([3, 3]);
          for (const operation of ['query_embed', 'order_status']) {
            const attempts = events.filter((event) => event.operation === operation);
            expect(attempts.map(({ settlement, outboundCount }) => [settlement, outboundCount])).toEqual([
              ['failure', 1], ['failure', 1], ['failure', 1], ['short_circuit', 0]
            ]);
            expect(attempts[2]).toMatchObject({ transition: 'opened' });
          }

          now += 30_000;
          await vi.advanceTimersByTimeAsync(30_000);
          embeddingFetch.mockImplementation(async () => Response.json({ data: [{ index: 0, embedding: [1, 0] }] }));
          orderFetch.mockImplementation(async (input, init) => recoverOrder(input, init));
          await expect(embed(embeddingFetch, circuits)).resolves.toEqual([[1, 0]]);
          await expect(orderStatus(orderFetch, circuits)).resolves.toEqual({ status: 'not_found' });
          expect(events.slice(-2)).toEqual([
            expect.objectContaining({ operation: 'query_embed', settlement: 'success', transition: 'closed' }),
            expect.objectContaining({ operation: 'order_status', settlement: 'success', transition: 'closed' })
          ]);
        } finally {
          circuits.close();
          vi.useRealTimers();
        }
      }
    );
  });

  it.each(['unknown', 'auth', 'cancelled'] as const)('%s 四次中立且不短路', async (fault) => {
    const events: ServiceCircuitEvent[] = [];
    const circuits = createServiceCircuits({ now: () => 0, onEvent: (event) => events.push(event) });
    const attempt = async (run: (send: typeof fetch, signal: AbortSignal) => Promise<unknown>) => {
      const caller = new AbortController();
      const send: typeof fetch = async () => {
        if (fault === 'auth') return new Response(null, { status: 403 });
        if (fault === 'cancelled') caller.abort();
        throw connectionError(fault === 'cancelled' ? 'ECONNRESET' : 'UNKNOWN_CODE', 'cause');
      };
      await run(send, caller.signal).catch(() => undefined);
    };
    try {
      for (let i = 0; i < 4; i += 1) {
        await attempt((send, signal) => withServiceRequestSignal(signal, () => embed(send, circuits)));
        await attempt((send, signal) => orderStatus(send, circuits, signal));
      }
      expect(events).toHaveLength(8);
      expect(events.every((event) => event.settlement === (fault === 'auth' ? 'auth_rejected' : 'neutral') &&
        event.outboundCount === 1 && event.transition === undefined)).toBe(true);
    } finally {
      circuits.close();
    }
  });
});

const paidCalls = [
  ['generation', (fetchImpl: typeof fetch, serviceCircuits: ServiceCircuits) =>
    requestDeepSeek({ apiKey, operation: 'generation', timeoutMs: 1_000, fetchImpl, serviceCircuits },
      {}, async () => ({ value: 'ok', valid: true }))],
  ['query_embed', embed],
  ['rerank', (fetchImpl: typeof fetch, serviceCircuits: ServiceCircuits) =>
    withUpstreamCall('rerank', () =>
      createSiliconFlowRerank({ apiKey, fetchImpl, serviceCircuits }).rank(query, ['换货须知']))]
] as const;

describe.each(paidCalls)('AC6 %s 预算来源', (operation, call) => {
  it('真实预算拒绝即使文案变化仍为零出站且保留已有失败历史', async () => {
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE model_daily_usage (day TEXT PRIMARY KEY, calls INTEGER NOT NULL)');
    const budget = createModelBudget(db, { maxConcurrent: 1, dailyCalls: 2 });
    const events: ServiceCircuitEvent[] = [];
    const circuits = createServiceCircuits({ now: () => 0, onEvent: (event) => events.push(event) });
    const send = vi.fn<typeof fetch>(async () => new Response(null, { status: 503 }));
    const budgetedFetch = budget.wrapFetch(send);
    const fetchImpl: typeof fetch = async (input, init) => {
      try {
        return await budgetedFetch(input, init);
      } catch (error) {
        if (error instanceof Error) error.message = 'synthetic alternate budget diagnostic';
        throw error;
      }
    };
    try {
      await budget.run(async () => {
        for (let i = 0; i < 6; i += 1) {
          await expect(call(fetchImpl, circuits)).rejects.toThrow();
        }
        expect(budget.denied()).toBe(true);
      });
      expect(send).toHaveBeenCalledTimes(2);
      expect(events.map(({ settlement, outboundCount }) => [settlement, outboundCount])).toEqual([
        ['failure', 1], ['failure', 1], ...Array.from({ length: 4 }, () => ['neutral', 0])
      ]);
      expect(db.prepare('SELECT calls FROM model_daily_usage').get()).toMatchObject({ calls: 2 });

      await expect(call(send, circuits)).rejects.toThrow();
      await expect(call(send, circuits)).rejects.toThrow();
      expect(send).toHaveBeenCalledTimes(3);
      expect(events.slice(-2)).toEqual([
        expect.objectContaining({ settlement: 'failure', transition: 'opened', outboundCount: 1 }),
        expect.objectContaining({ settlement: 'short_circuit', outboundCount: 0 })
      ]);
    } finally {
      circuits.close();
      db.close();
    }
  });

  it('同名普通 Error 仍记录一次真实传输，未知原因保持中立', async () => {
    const events: ServiceCircuitEvent[] = [];
    const circuits = createServiceCircuits({ onEvent: (event) => events.push(event) });
    const send = vi.fn<typeof fetch>(async () => { throw new Error('model_budget_exhausted'); });
    try {
      await expect(call(send, circuits)).rejects.toThrow();
      expect(send).toHaveBeenCalledTimes(1);
      expect(events).toEqual([expect.objectContaining({ settlement: 'neutral', outboundCount: 1 })]);
    } finally {
      circuits.close();
    }
  });

  it('同一轮并发拒绝各自保留预算归因且没有上游耗时', async () => {
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE model_daily_usage (day TEXT PRIMARY KEY, calls INTEGER NOT NULL)');
    const budget = createModelBudget(db, { maxConcurrent: 1, dailyCalls: 1 });
    const send = vi.fn<typeof fetch>(async () => new Response(null, { status: 503 }));
    const events: ServiceCircuitEvent[] = [];
    const circuits = createServiceCircuits({ now: () => 0, onEvent: (event) => events.push(event) });
    const fetchImpl = budget.wrapFetch(send);
    const invoke = async (): Promise<unknown> => call(fetchImpl, circuits);
    try {
      await expect(budget.run(invoke)).rejects.toThrow();
      const log = enterWithRequestTiming();
      const labels = ['first', 'second'];
      await budget.run(async () => {
        const results = await Promise.allSettled(labels.map((label) => withTimingLabel(label, invoke)));
        expect(results.map(({ status }) => status)).toEqual(['rejected', 'rejected']);
      });
      expect(send).toHaveBeenCalledTimes(1);
      expect(events.slice(1)).toEqual(Array.from({ length: 2 }, () =>
        expect.objectContaining({ settlement: 'neutral', outboundCount: 0 })));
      for (const label of labels) {
        expect(log.of(operation, label)).toEqual([{ operation, label, result: 'budget_rejected' }]);
      }
    } finally {
      circuits.close();
      db.close();
    }
  });
});
