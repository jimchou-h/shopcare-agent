import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/server/app';
import type { OrderToolClient } from '../src/server/orders-mcp/client';
import { createOrderToolClient } from '../src/server/orders-mcp/client';
import { buildOrdersMcpApp } from '../src/server/orders-mcp/server';
import type { ChatResponse } from '../src/shared/chat';
import { CHAT_CONTEXT_HEADER } from '../src/shared/context';
import type { DemoSessionResponse } from '../src/shared/orders';
import { removeTempDir } from './support/temp';

const TOKEN = 'test-mcp-internal-token';
const HOST = 'shopcare.test';
const SEED_PRODUCT = '轻量通勤双肩包';

function readCookie(response: { headers: Record<string, unknown> }): string {
  const raw = response.headers['set-cookie'];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (!value) {
    throw new Error('响应没有设置演示会话 Cookie');
  }
  return String(value).split(';')[0] ?? '';
}

describe('订单工具经真实 MCP 查单', () => {
  let directory: string;
  let databasePath: string;
  let mcpApp: FastifyInstance;
  let chatApp: FastifyInstance;
  let toolClient: OrderToolClient;
  let generate: { generate: ReturnType<typeof vi.fn> };
  let protocolCalls: number;
  let failTool: boolean;

  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), 'shopcare-mcp-'));
    databasePath = join(directory, 'shopcare.sqlite');
    mcpApp = buildOrdersMcpApp({ databasePath, internalToken: TOKEN, delegationSecret: TOKEN });
    await mcpApp.listen({ host: '127.0.0.1', port: 0 });
    const address = mcpApp.server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    protocolCalls = 0;
    failTool = false;
    toolClient = createOrderToolClient({
      endpoint: `http://127.0.0.1:${port}/mcp`,
      internalToken: TOKEN,
      delegationSecret: TOKEN,
      fetchImpl: async (input, init) => {
        protocolCalls += 1;
        if (failTool) throw new Error('MCP fixture timeout');
        return fetch(input, init);
      }
    });
    generate = { generate: vi.fn() };
    chatApp = buildApp({
      config: { chatMode: 'deepseek', deepseekApiKey: 'sk-test', databasePath },
      orderToolClient: toolClient,
      handoffClassifier: { classify: async () => 'product_qa' },
      generate
    });
  });

  afterEach(async () => {
    await chatApp?.close();
    await toolClient?.close();
    await mcpApp?.close();
    removeTempDir(directory);
  });

  it('领取订单后经真实 MCP 工具返回原有消息结构，且模型调用为零', async () => {
    const claim = await chatApp.inject({
      method: 'POST',
      url: '/api/demo/session',
      headers: { host: HOST, origin: `http://${HOST}` }
    });
    expect(claim.statusCode).toBe(200);
    const claimed = claim.json<{ order: { orderId: string } }>();
    const cookie = readCookie(claim);
    const { orderId } = claimed.order;

    const response = await chatApp.inject({
      method: 'POST',
      url: '/api/chat',
      headers: { host: HOST, cookie },
      payload: { question: `查订单 ${orderId}` }
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      status: 'order_query',
      outcome: 'found',
      order: { orderId, productName: SEED_PRODUCT, status: '已签收' }
    });
    // 真实协议调用：一次查单至少有一次 MCP 消息往返，不是本地直读数据库。
    expect(protocolCalls).toBeGreaterThan(0);
    expect(generate.generate).not.toHaveBeenCalled();
  });

  it('先补单号再单独提交单号时经 MCP 完成查询并结束待补状态', async () => {
    const claim = await chatApp.inject({
      method: 'POST',
      url: '/api/demo/session',
      headers: { host: HOST, origin: `http://${HOST}` }
    });
    const { orderId } = claim.json<{ order: { orderId: string } }>().order;
    const cookie = readCookie(claim);
    const common = { method: 'POST' as const, url: '/api/chat', headers: { host: HOST, cookie } };

    const prompt = await chatApp.inject({ ...common, payload: { question: '查订单' } });
    expect(prompt.json()).toMatchObject({ outcome: 'number_required' });
    // 仅补单号的请求不触发工具调用。
    expect(protocolCalls).toBe(0);

    const found = await chatApp.inject({
      ...common,
      payload: { question: ` ${orderId.toLowerCase()} ` }
    });
    expect(found.json()).toMatchObject({
      status: 'order_query',
      outcome: 'found',
      order: { orderId, productName: SEED_PRODUCT, status: '已签收' }
    });
    expect(protocolCalls).toBeGreaterThan(0);

    // 待补已结清：再单独提交单号不再被消费。
    const again = await chatApp.inject({ ...common, payload: { question: orderId } });
    expect(again.json()).toMatchObject({ outcome: 'query_hint' });
  });

  it('购买候选不调用 MCP，原补单在 MCP 故障后重试并提供同单明细', async () => {
    const claim = await chatApp.inject({
      method: 'POST', url: '/api/demo/session', headers: { host: HOST, origin: `http://${HOST}` }
    });
    const sessionCookie = readCookie(claim);
    const context = await chatApp.inject({
      method: 'POST', url: '/api/chat/context', headers: { host: HOST, cookie: sessionCookie }, payload: {}
    });
    expect(context.statusCode).toBe(201);
    const common = {
      method: 'POST' as const,
      url: '/api/chat',
      headers: { host: HOST, cookie: `${sessionCookie}; ${readCookie(context)}`, [CHAT_CONTEXT_HEADER]: context.json().contextId }
    };
    expect((await chatApp.inject({ ...common, payload: { question: '查订单' } })).json())
      .toMatchObject({ outcome: 'number_required' });
    const answer = (await chatApp.inject({ ...common, payload: { question: 'L1 Pro 的续航多久？' } })).json<ChatResponse>();
    expect(answer.status).toBe('answered');
    if (answer.status !== 'answered' || !answer.purchaseAction) throw new Error('商品动作未签发');
    const lookup = await chatApp.inject({ ...common, payload: { action: answer.purchaseAction } });
    const candidate = lookup.json<ChatResponse>();
    expect(candidate).toMatchObject({ status: 'purchase_query', outcome: 'matches' });
    if (candidate.status !== 'purchase_query' || candidate.outcome !== 'matches') throw new Error('购买候选未返回');
    expect(candidate.records).toHaveLength(1);
    expect(protocolCalls).toBe(0);

    const [record] = candidate.records;
    assert.ok(record);
    const { orderId } = record;
    failTool = true;
    const failed = (await chatApp.inject({ ...common, payload: { question: orderId } })).json();
    expect(failed).toMatchObject({ outcome: 'tool_unavailable', message: expect.stringContaining('重试') });
    expect(failed).not.toHaveProperty('order');
    expect(protocolCalls).toBeGreaterThan(0);
    const failedCalls = protocolCalls;
    failTool = false;
    const recovered = (await chatApp.inject({ ...common, payload: { question: orderId } })).json();
    expect(recovered).toMatchObject({
      outcome: 'found',
      purchaseInteractionId: expect.any(String),
      order: { orderId, items: [{ skuId: 'l1' }, { skuId: 'l1-pro' }] }
    });
    expect(protocolCalls).toBeGreaterThan(failedCalls);
    expect((await chatApp.inject({ ...common, payload: { question: orderId } })).json())
      .toMatchObject({ outcome: 'query_hint' });
    expect(generate.generate).not.toHaveBeenCalled();
  });

  it('格式错误的单号被本地拒绝且不发起工具调用', async () => {
    const claim = await chatApp.inject({
      method: 'POST',
      url: '/api/demo/session',
      headers: { host: HOST, origin: `http://${HOST}` }
    });
    const cookie = readCookie(claim);

    const response = await chatApp.inject({
      method: 'POST',
      url: '/api/chat',
      headers: { host: HOST, cookie },
      payload: { question: '查订单 SC-BAD' }
    });

    expect(response.json()).toMatchObject({ outcome: 'invalid_number' });
    expect(protocolCalls).toBe(0);
  });

  it('真实 MCP 返回本人新旧购买明细，其他访客查同一单号与查无此单一致', async () => {
    const claim = () => chatApp.inject({
      method: 'POST',
      url: '/api/demo/session',
      headers: { host: HOST, origin: `http://${HOST}` }
    });
    const owner = await claim();
    const stranger = await claim();
    const { order } = owner.json<DemoSessionResponse>();
    expect(Object.keys(order).sort()).toEqual(['orderId', 'productName', 'status']);
    const db = new DatabaseSync(databasePath, { readOnly: true });
    let orders: Array<{ order_id: string }>;
    try {
      orders = db.prepare(`
        SELECT order_id FROM demo_orders
        WHERE visitor_id = (SELECT visitor_id FROM demo_orders WHERE order_id = ?)
        ORDER BY signed_at DESC, order_id = ? DESC
      `).all(order.orderId, order.orderId) as Array<{ order_id: string }>;
    } finally {
      db.close();
    }
    expect(orders).toHaveLength(3);
    const lookUp = (id: string, cookie: string) => chatApp.inject({
      method: 'POST',
      url: '/api/chat',
      headers: { host: HOST, cookie },
      payload: { question: `查订单 ${id}` }
    });
    const ownerCookie = readCookie(owner);
    const strangerCookie = readCookie(stranger);
    const missing = await lookUp('SC-XXXXXXXXXXXX', strangerCookie);
    const expectedSkuIds = [['commuter-backpack'], ['l1', 'l1-pro'], ['l1']];
    await Promise.all(orders.map(async ({ order_id: orderId }, index) => {
      const result = await lookUp(orderId, ownerCookie);
      expect(result.json()).toMatchObject({
        outcome: 'found',
        order: {
          orderId,
          items: expectedSkuIds[index]!.map((skuId, itemIndex) => ({
            itemId: expect.any(String), skuId, lineNumber: itemIndex + 1
          }))
        }
      });
      const foreign = await lookUp(orderId, strangerCookie);
      expect(foreign.statusCode).toBe(missing.statusCode);
      expect(foreign.json()).toEqual(missing.json());
    }));
    expect(protocolCalls).toBeGreaterThan(0);
    expect(generate.generate).not.toHaveBeenCalled();
  });

  it('工具和页面服务重建后原会话仍能经 MCP 查单', async () => {
    const claim = await chatApp.inject({
      method: 'POST',
      url: '/api/demo/session',
      headers: { host: HOST, origin: `http://${HOST}` }
    });
    const { orderId } = claim.json<{ order: { orderId: string } }>().order;
    const cookie = readCookie(claim);

    await chatApp.close();
    await toolClient.close();
    await mcpApp.close();

    mcpApp = buildOrdersMcpApp({ databasePath, internalToken: TOKEN, delegationSecret: TOKEN });
    await mcpApp.listen({ host: '127.0.0.1', port: 0 });
    const address = mcpApp.server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    toolClient = createOrderToolClient({
      endpoint: `http://127.0.0.1:${port}/mcp`,
      internalToken: TOKEN,
      delegationSecret: TOKEN,
      fetchImpl: async (input, init) => {
        protocolCalls += 1;
        return fetch(input, init);
      }
    });
    chatApp = buildApp({
      config: { chatMode: 'preset', databasePath },
      orderToolClient: toolClient
    });

    const response = await chatApp.inject({
      method: 'POST',
      url: '/api/chat',
      headers: { host: HOST, cookie },
      payload: { question: `查订单 ${orderId}` }
    });
    expect(response.json()).toMatchObject({ outcome: 'found', order: { orderId } });
  });
});
