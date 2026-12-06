import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/server/app';
import type { OrderToolClient } from '../src/server/orders-mcp/client';
import { createOrderToolClient } from '../src/server/orders-mcp/client';
import { buildOrdersMcpApp } from '../src/server/orders-mcp/server';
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

  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), 'shopcare-mcp-'));
    databasePath = join(directory, 'shopcare.sqlite');
    mcpApp = buildOrdersMcpApp({ databasePath, internalToken: TOKEN, delegationSecret: TOKEN });
    await mcpApp.listen({ host: '127.0.0.1', port: 0 });
    const address = mcpApp.server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    protocolCalls = 0;
    toolClient = createOrderToolClient({
      endpoint: `http://127.0.0.1:${port}/mcp`,
      internalToken: TOKEN,
      delegationSecret: TOKEN,
      fetchImpl: async (input, init) => {
        protocolCalls += 1;
        return fetch(input, init);
      }
    });
    generate = { generate: vi.fn() };
    chatApp = buildApp({
      config: { chatMode: 'deepseek', deepseekApiKey: 'sk-test', databasePath },
      orderToolClient: toolClient,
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
    const orderId = claimed.order.orderId;

    const response = await chatApp.inject({
      method: 'POST',
      url: '/api/chat',
      headers: { host: HOST, cookie },
      payload: { question: `查订单 ${orderId}` }
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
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
    const orderId = claim.json<{ order: { orderId: string } }>().order.orderId;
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
    expect(found.json()).toEqual({
      status: 'order_query',
      outcome: 'found',
      order: { orderId, productName: SEED_PRODUCT, status: '已签收' }
    });
    expect(protocolCalls).toBeGreaterThan(0);

    // 待补已结清：再单独提交单号不再被消费。
    const again = await chatApp.inject({ ...common, payload: { question: orderId } });
    expect(again.json()).toMatchObject({ outcome: 'query_hint' });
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

  it('工具和页面服务重建后原会话仍能经 MCP 查单', async () => {
    const claim = await chatApp.inject({
      method: 'POST',
      url: '/api/demo/session',
      headers: { host: HOST, origin: `http://${HOST}` }
    });
    const orderId = claim.json<{ order: { orderId: string } }>().order.orderId;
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
