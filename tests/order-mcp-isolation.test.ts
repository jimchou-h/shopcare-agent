import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/server/app';
import { createOrderToolClient } from '../src/server/orders-mcp/client';
import { signDelegation } from '../src/server/orders-mcp/delegation';
import { buildOrdersMcpApp } from '../src/server/orders-mcp/server';
import { removeTempDir } from './support/temp';

const TOKEN = 'isolation-test-token';
const HOST = 'shopcare.test';
const VALID_VISITOR = `visitor_${'a'.repeat(24)}`;
const ATTACKER_VISITOR = `visitor_${'b'.repeat(24)}`;

function readCookie(response: { headers: Record<string, unknown> }): string {
  const raw = response.headers['set-cookie'];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (!value) {
    throw new Error('响应没有设置演示会话 Cookie');
  }
  return String(value).split(';')[0] ?? '';
}

async function rawToolCall(options: {
  port: number;
  orderId: string;
  headers?: Record<string, string>;
  delegation?: unknown;
}): Promise<{ resultCode?: string; order?: unknown; isError?: boolean }> {
  const client = new Client({ name: 'isolation-test', version: '0.1.0' });
  const transport = new StreamableHTTPClientTransport(
    new URL(`http://127.0.0.1:${options.port}/mcp`),
    { requestInit: { headers: options.headers ?? {} } }
  );
  try {
    await client.connect(transport);
    const response = (await client.callTool({
      name: 'orders_get_status',
      arguments: { orderId: options.orderId },
      ...(options.delegation !== undefined
        ? { _meta: { shopcareDelegation: options.delegation } }
        : {})
    })) as {
      structuredContent?: { resultCode?: string; order?: unknown };
      isError?: boolean;
    };
    return {
      resultCode: response.structuredContent?.resultCode,
      order: response.structuredContent?.order,
      isError: response.isError
    };
  } finally {
    await client.close().catch(() => undefined);
  }
}

describe('MCP 订单工具的会话隔离与委托边界', () => {
  let directory: string;
  let databasePath: string;
  let mcpApp: FastifyInstance;
  let chatApp: FastifyInstance;
  let port: number;
  let generate: { generate: ReturnType<typeof vi.fn> };

  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), 'shopcare-mcp-iso-'));
    databasePath = join(directory, 'shopcare.sqlite');
    mcpApp = buildOrdersMcpApp({ databasePath, internalToken: TOKEN, delegationSecret: TOKEN });
    await mcpApp.listen({ host: '127.0.0.1', port: 0 });
    const address = mcpApp.server.address();
    port = typeof address === 'object' && address ? address.port : 0;
    generate = { generate: vi.fn() };
    chatApp = buildApp({
      config: { chatMode: 'deepseek', deepseekApiKey: 'sk-test', databasePath },
      generate,
      orderToolClient: createOrderToolClient({
        endpoint: `http://127.0.0.1:${port}/mcp`,
        internalToken: TOKEN,
        delegationSecret: TOKEN
      })
    });
  });

  afterEach(async () => {
    await chatApp?.close();
    await mcpApp?.close();
    removeTempDir(directory);
  });

  async function claim(orderHeaders: Record<string, string> = {}) {
    const response = await chatApp.inject({
      method: 'POST',
      url: '/api/demo/session',
      headers: { host: HOST, origin: `http://${HOST}`, ...orderHeaders }
    });
    return {
      cookie: readCookie(response),
      orderId: response.json<{ order: { orderId: string } }>().order.orderId
    };
  }

  function ask(cookie: string, question: string) {
    return chatApp.inject({
      method: 'POST',
      url: '/api/chat',
      headers: { host: HOST, cookie },
      payload: { question }
    });
  }

  it('两个访客只能查到自己的订单，跨访客与不存在的单号结果一致', async () => {
    const first = await claim();
    const second = await claim();
    expect(first.orderId).not.toBe(second.orderId);

    const own = await ask(first.cookie, `查订单 ${first.orderId}`);
    expect(own.json()).toMatchObject({ outcome: 'found', order: { orderId: first.orderId } });

    const cross = await ask(first.cookie, `查订单 ${second.orderId}`);
    const missing = await ask(first.cookie, '查订单 SC-ZZZZZZZZZZZZ');
    expect(cross.json()).toEqual(missing.json());
    expect(cross.json()).toMatchObject({ outcome: 'not_found' });
    expect(generate.generate).not.toHaveBeenCalled();
  });

  it('工具拒绝无服务间身份、无委托、过期与签名被篡改的直接请求', async () => {
    const session = await claim();
    const now = Date.now();
    const valid = signDelegation({
      visitorId: VALID_VISITOR,
      orderId: session.orderId,
      secret: TOKEN,
      now
    });
    const auth = { 'x-shopcare-mcp-token': TOKEN };

    // 传输层就拒绝：连工具清单和 schema 都不能被无凭证的调用方枚举。
    await expect(
      rawToolCall({ port, orderId: session.orderId, delegation: valid })
    ).rejects.toThrow();

    const noDelegation = await rawToolCall({ port, orderId: session.orderId, headers: auth });
    expect(noDelegation.resultCode).toBe('invalid_delegation');
    expect(noDelegation.order).toBeUndefined();

    const expired = signDelegation({
      visitorId: VALID_VISITOR,
      orderId: session.orderId,
      secret: TOKEN,
      now: now - 120_000
    });
    const expiredResult = await rawToolCall({
      port,
      orderId: session.orderId,
      headers: auth,
      delegation: expired
    });
    expect(expiredResult.resultCode).toBe('invalid_delegation');

    const tampered = await rawToolCall({
      port,
      orderId: session.orderId,
      headers: auth,
      delegation: { ...valid, visitorId: ATTACKER_VISITOR }
    });
    expect(tampered.resultCode).toBe('invalid_delegation');
    expect(tampered.order).toBeUndefined();
  });

  it('委托绑定的订单必须与实际查询的订单一致', async () => {
    const first = await claim();
    const second = await claim();
    const delegation = signDelegation({
      visitorId: VALID_VISITOR,
      orderId: first.orderId,
      secret: TOKEN,
      now: Date.now()
    });

    const mismatched = await rawToolCall({
      port,
      orderId: second.orderId,
      headers: { 'x-shopcare-mcp-token': TOKEN },
      delegation
    });

    expect(mismatched.resultCode).toBe('invalid_delegation');
    expect(mismatched.order).toBeUndefined();
  });

  it('越权请求后订单与会话数据保持原样', async () => {
    const first = await claim();
    const second = await claim();
    const db = new DatabaseSync(databasePath);
    const before = db
      .prepare('SELECT order_id, status, visitor_id FROM demo_orders ORDER BY order_id')
      .all();
    const sessionsBefore = db.prepare('SELECT COUNT(*) AS count FROM demo_sessions').get();
    db.close();

    const cross = await ask(first.cookie, `查订单 ${second.orderId}`);
    expect(cross.json()).toMatchObject({ outcome: 'not_found' });

    const afterDb = new DatabaseSync(databasePath);
    const after = afterDb
      .prepare('SELECT order_id, status, visitor_id FROM demo_orders ORDER BY order_id')
      .all();
    const sessionsAfter = afterDb.prepare('SELECT COUNT(*) AS count FROM demo_sessions').get();
    afterDb.close();

    expect(after).toEqual(before);
    expect(sessionsAfter).toEqual(sessionsBefore);
  });
});
