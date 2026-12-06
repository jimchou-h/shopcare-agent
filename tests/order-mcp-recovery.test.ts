import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/server/app';
import type { OrderToolClient } from '../src/server/orders-mcp/client';
import { createOrderToolClient } from '../src/server/orders-mcp/client';
import { buildOrdersMcpApp } from '../src/server/orders-mcp/server';
import { createRecordingTracer, TRACE_HEADER, type TraceRecord, type TraceSink } from '../src/server/tracing/index';
import { removeTempDir } from './support/temp';

const TOKEN = 'recovery-test-token';
const HOST = 'shopcare.test';

function collectSink(records: TraceRecord[]): TraceSink {
  return { record: (record) => records.push(record) };
}

function readCookie(response: { headers: Record<string, unknown> }): string {
  const raw = response.headers['set-cookie'];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (!value) {
    throw new Error('响应没有设置演示会话 Cookie');
  }
  return String(value).split(';')[0] ?? '';
}

describe('MCP 订单工具的故障恢复与跨进程 Trace', () => {
  let directory: string;
  let databasePath: string;
  let mcpApp: FastifyInstance;
  let chatApp: FastifyInstance;
  let endpoint: string;
  let activeClient: OrderToolClient;
  let httpTraces: TraceRecord[];
  let toolTraces: TraceRecord[];

  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), 'shopcare-mcp-rec-'));
    databasePath = join(directory, 'shopcare.sqlite');
    httpTraces = [];
    toolTraces = [];
    mcpApp = buildOrdersMcpApp({
      databasePath,
      internalToken: TOKEN,
      delegationSecret: TOKEN,
      tracer: createRecordingTracer({ sink: collectSink(toolTraces) })
    });
    await mcpApp.listen({ host: '127.0.0.1', port: 0 });
    const address = mcpApp.server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    endpoint = `http://127.0.0.1:${port}/mcp`;

    const healthy = createOrderToolClient({ endpoint, internalToken: TOKEN, delegationSecret: TOKEN });
    activeClient = healthy;
    const switching: OrderToolClient = {
      getStatus: (input) => activeClient.getStatus(input),
      close: async () => healthy.close()
    };
    chatApp = buildApp({
      config: { chatMode: 'preset', databasePath },
      orderToolClient: switching,
      tracer: createRecordingTracer({ sink: collectSink(httpTraces) })
    });
  });

  afterEach(async () => {
    await chatApp?.close();
    await mcpApp?.close();
    removeTempDir(directory);
  });

  async function claim() {
    const response = await chatApp.inject({
      method: 'POST',
      url: '/api/demo/session',
      headers: { host: HOST, origin: `http://${HOST}` }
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

  it('工具不可用时给出可重试提示并保留待补状态，恢复后同一会话查单成功', async () => {
    const session = await claim();
    activeClient = createOrderToolClient({
      endpoint: 'http://127.0.0.1:1/mcp',
      internalToken: TOKEN,
      delegationSecret: TOKEN,
      timeoutMs: 300
    });

    const prompt = await ask(session.cookie, '查订单');
    expect(prompt.json()).toMatchObject({ outcome: 'number_required' });

    const failed = await ask(session.cookie, session.orderId);
    expect(failed.json()).toEqual({
      status: 'order_query',
      outcome: 'tool_unavailable',
      message: '订单查询服务暂时不可用，请稍后重试。'
    });

    // 恢复后直接补单号仍走待补分支，不需要重新输入查单问法。
    activeClient = createOrderToolClient({ endpoint, internalToken: TOKEN, delegationSecret: TOKEN });
    const recovered = await ask(session.cookie, session.orderId);
    expect(recovered.json()).toMatchObject({
      outcome: 'found',
      order: { orderId: session.orderId }
    });
  });

  it('工具超时返回同一可重试结果，不影响下一轮查询', async () => {
    const session = await claim();
    activeClient = createOrderToolClient({
      endpoint,
      internalToken: TOKEN,
      delegationSecret: TOKEN,
      timeoutMs: 100,
      fetchImpl: async (input, init) => {
        await new Promise((resolve) => setTimeout(resolve, 400));
        return fetch(input, init);
      }
    });

    const timeout = await ask(session.cookie, `查订单 ${session.orderId}`);
    expect(timeout.json()).toMatchObject({ outcome: 'tool_unavailable' });

    activeClient = createOrderToolClient({ endpoint, internalToken: TOKEN, delegationSecret: TOKEN });
    const retried = await ask(session.cookie, `查订单 ${session.orderId}`);
    expect(retried.json()).toMatchObject({ outcome: 'found' });
  });

  it('无法验证的工具响应按可重试故障处理', async () => {
    const session = await claim();
    const invalidClient: OrderToolClient = {
      getStatus: async () => ({ status: 'error', reason: 'invalid_response' }),
      close: async () => undefined
    };
    activeClient = invalidClient;

    const response = await ask(session.cookie, `查订单 ${session.orderId}`);
    expect(response.json()).toMatchObject({ outcome: 'tool_unavailable' });
  });

  it('HTTP 与 MCP 共用同一 Trace ID，轨迹只保留允许字段', async () => {
    const session = await claim();
    const response = await ask(session.cookie, `查订单 ${session.orderId}`);
    expect(response.json()).toMatchObject({ outcome: 'found' });

    const traceId = response.headers[TRACE_HEADER];
    expect(typeof traceId).toBe('string');
    expect(String(traceId)).toMatch(/^[a-f0-9]{32}$/);

    const httpRecord = httpTraces.find((record) => record.traceId === traceId);
    const toolRecord = toolTraces.find((record) => record.traceId === traceId);
    expect(httpRecord).toBeDefined();
    expect(toolRecord).toBeDefined();

    const toolSpan = toolRecord!.spans.find((span) => span.name === 'tool.orders_get_status');
    expect(toolSpan).toBeDefined();
    expect(toolSpan!.attributes).toEqual({ toolName: 'orders_get_status', outcome: 'ok' });
    expect(typeof toolSpan!.durationMs).toBe('number');

    // 凭证、访客标识、订单号和原问句都不得出现在任何轨迹属性里。
    const serialized = JSON.stringify([...httpTraces, ...toolTraces]);
    for (const secret of [TOKEN, session.orderId, '查订单', 'visitor_']) {
      expect(serialized).not.toContain(secret);
    }
  });
});
