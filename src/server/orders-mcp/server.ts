import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { RequestHandlerExtra } from '@modelcontextprotocol/sdk/shared/protocol.js';
import type { ServerNotification, ServerRequest } from '@modelcontextprotocol/sdk/types.js';
import Fastify, { type FastifyInstance } from 'fastify';
import {
  MCP_TOKEN_HEADER,
  ORDER_DELEGATION_META_KEY,
  ORDER_TOOL_NAME,
  orderToolArgumentsSchema,
  orderToolResultSchema,
  type OrderToolResultCode
} from '../../shared/order-tool.js';
import { NOOP_REQUEST_TRACE, TRACE_HEADER, type SupportTracer } from '../tracing/index.js';
import { openDatabase } from '../db/database.js';
import { createReturnSubmissionStore } from '../returns/submission-store.js';
import { verifyDelegation, verifyItemReadDelegation, verifyReturnDelegation, verifyServiceToken } from './delegation.js';
import {
  ITEM_AFTER_SALES_TOOL_NAME,
  ITEM_ELIGIBILITY_TOOL_NAME,
  itemAfterSalesArgumentsSchema,
  itemAfterSalesOutputSchema,
  itemAfterSalesResultSchema,
  itemEligibilityArgumentsSchema,
  itemEligibilityOutputSchema,
  itemEligibilityResultSchema,
  screenItemEligibility,
  type ItemAfterSalesResult,
  type ItemEligibilityResult,
  type ItemReadScope,
  type OrderItemTarget
} from './item-read-tool.js';
import { RETURN_TOOL_NAME, returnToolArgumentsSchema, returnToolOutputSchema, type ReturnToolResult } from './return-tool.js';
import { createOrderLookup } from './store.js';

/** SDK 的请求头可能是 Headers 或普通对象；两端都归一成单值字符串。 */
function readHeader(headers: unknown, name: string): string | undefined {
  if (!headers) {
    return undefined;
  }
  if (typeof (headers as Headers).get === 'function') {
    return (headers as Headers).get(name) ?? undefined;
  }
  const record = headers as Record<string, string | string[] | undefined>;
  const value = record[name] ?? record[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
}

export interface OrdersMcpServerOptions {
  databasePath: string;
  /** 服务间身份；缺失时所有 MCP 请求都在传输层拒绝。 */
  internalToken: string;
  /** 委托 HMAC 密钥；与服务间身份独立，缺失时所有工具调用拒绝。 */
  delegationSecret: string;
  /** 工具进程独立记录轨迹；Trace ID 由聊天服务经请求头传播。 */
  tracer?: SupportTracer;
  now?: () => number;
}

/**
 * 构造提供只读查单、明细售后查询和受委托退货提交的 MCP 服务。
 *
 * 传输使用无状态 Streamable HTTP：每次请求新建协议连接，Web 会话状态始终留在
 * SQLite，工具进程每次独立校验委托和授权。
 */
export function buildOrdersMcpApp(options: OrdersMcpServerOptions): FastifyInstance {
  const app = Fastify({ logger: false, bodyLimit: 16 * 1024 });
  const submissionDb = openDatabase(options.databasePath);
  const lookup = createOrderLookup({ databasePath: options.databasePath });
  const submission = createReturnSubmissionStore(submissionDb);
  const now = options.now ?? Date.now;

  function readItem(
    target: OrderItemTarget,
    scope: ItemReadScope,
    extra: RequestHandlerExtra<ServerRequest, ServerNotification>
  ) {
    const started = performance.now();
    const headers = extra.requestInfo?.headers;
    const trace = options.tracer?.start({ route: 'mcp_tool', traceId: readHeader(headers, TRACE_HEADER) })
      ?? NOOP_REQUEST_TRACE;
    const resultSchema = scope.name === ITEM_ELIGIBILITY_TOOL_NAME
      ? itemEligibilityResultSchema
      : itemAfterSalesResultSchema;
    const finish = (candidate: ItemAfterSalesResult | ItemEligibilityResult) => {
      const parsed = resultSchema.safeParse(candidate);
      // 协议载荷只发通过本工具严格分支校验的数据，异常投影统一降级为不可用。
      const result = parsed.success ? parsed.data : { resultCode: 'unavailable' };
      trace.addSpan(`tool.${scope.name}`, { toolName: scope.name, resultCode: result.resultCode }, performance.now() - started);
      trace.end();
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(result) }],
        structuredContent: result
      };
    };
    if (!verifyServiceToken(readHeader(headers, MCP_TOKEN_HEADER), options.internalToken)) {
      return finish({ resultCode: 'forbidden' });
    }
    const currentTime = now();
    const delegation = verifyItemReadDelegation(extra._meta?.[ORDER_DELEGATION_META_KEY], target, {
      secret: options.delegationSecret, now: currentTime
    }, scope);
    if (!delegation) return finish({ resultCode: 'invalid_delegation' });
    try {
      const snapshot = lookup.readItemSnapshot(delegation, currentTime);
      if ('resultCode' in snapshot) return finish(snapshot);
      const { orderId, itemId } = target;
      if (scope.name === ITEM_ELIGIBILITY_TOOL_NAME) {
        const selected = { orderId, itemId, operation: scope.operation };
        return finish(screenItemEligibility(selected, snapshot, currentTime));
      }
      return finish({
        resultCode: 'ok',
        orderId,
        itemId,
        status: snapshot.status,
        afterSales: snapshot.submittedOperation ? { operation: snapshot.submittedOperation, status: 'submitted' } : null
      });
    } catch {
      return finish({ resultCode: 'unavailable' });
    }
  }

  app.addHook('onClose', async () => {
    lookup.close();
    submissionDb.close();
  });

  app.get('/healthz', async () => ({ status: 'ok' }));

  // 传输层先校验服务间身份：没有凭证连工具清单和 schema 都不能枚举。
  app.addHook('onRequest', async (request, reply) => {
    const path = request.url.split('?')[0];
    if (
      path === '/mcp' &&
      !verifyServiceToken(readHeader(request.headers, MCP_TOKEN_HEADER), options.internalToken)
    ) {
      return reply.code(401).send({ status: 'unauthorized' });
    }
    return undefined;
  });

  app.route({
    method: ['GET', 'POST', 'DELETE'],
    url: '/mcp',
    handler: async (request, reply) => {
      // 交给 MCP SDK 直接接管原始响应流，避免 Fastify 再序列化一次协议消息。
      reply.hijack();
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      const server = new McpServer({ name: 'shopcare-orders', version: '0.1.0' });

      server.registerTool(
        ORDER_TOOL_NAME,
        {
          title: '查询订单状态',
          description: '按单号查询当前访客自己的订单摘要',
          inputSchema: { orderId: orderToolArgumentsSchema.shape.orderId },
          outputSchema: orderToolResultSchema
        },
        async (args, extra) => {
          const startedAt = performance.now();
          const headers = extra.requestInfo?.headers;
          const traceId = readHeader(headers, TRACE_HEADER);
          const trace =
            options.tracer?.start({
              route: 'mcp_tool',
              ...(traceId ? { traceId } : {})
            }) ?? NOOP_REQUEST_TRACE;
          const finish = (resultCode: OrderToolResultCode, order?: unknown) => {
            trace.addSpan(
              'tool.orders_get_status',
              { toolName: ORDER_TOOL_NAME, outcome: resultCode },
              performance.now() - startedAt
            );
            trace.end();
            const result = { resultCode, ...(order ? { order } : {}) };
            return {
              content: [{ type: 'text' as const, text: JSON.stringify(result) }],
              structuredContent: result
            };
          };

          // 服务间身份先于任何参数处理：私网位置不能代替凭证。
          if (!verifyServiceToken(readHeader(headers, MCP_TOKEN_HEADER), options.internalToken)) {
            return finish('forbidden');
          }

          const parsed = orderToolArgumentsSchema.safeParse(args);
          if (!parsed.success) {
            // 非法单号与越权使用同一个结果码，不回显校验细节。
            return finish('invalid_delegation');
          }

          const delegation = verifyDelegation(
            (extra._meta as Record<string, unknown> | undefined)?.[ORDER_DELEGATION_META_KEY],
            { secret: options.delegationSecret, orderId: parsed.data.orderId, now: now() }
          );
          if (!delegation.ok) {
            return finish('invalid_delegation');
          }

          // 双键查询：跨访客与不存在的订单对外都是 not_found。
          const order = lookup.findOrder(delegation.visitorId, parsed.data.orderId);
          return finish(order ? 'ok' : 'not_found', order);
        }
      );

      server.registerTool(
        RETURN_TOOL_NAME,
        {
          title: '提交已确认的退货',
          description: '提交当前访客已确认的退货操作',
          inputSchema: returnToolArgumentsSchema,
          outputSchema: returnToolOutputSchema
        },
        async (args, extra) => {
          const started = performance.now();
          const headers = extra.requestInfo?.headers;
          const traceId = readHeader(headers, TRACE_HEADER);
          const trace = options.tracer?.start({ route: 'mcp_tool', traceId }) ?? NOOP_REQUEST_TRACE;
          const finish = (result: ReturnToolResult) => {
            trace.addSpan('tool.returns_submit', { toolName: RETURN_TOOL_NAME, resultCode: result.resultCode }, performance.now() - started);
            trace.end();
            return {
              content: [{ type: 'text' as const, text: JSON.stringify(result) }],
              structuredContent: result
            };
          };
          if (!verifyServiceToken(readHeader(headers, MCP_TOKEN_HEADER), options.internalToken)) {
            return finish({ resultCode: 'forbidden' });
          }
          const currentTime = now();
          const delegation = verifyReturnDelegation(
            (extra._meta as Record<string, unknown> | undefined)?.[ORDER_DELEGATION_META_KEY],
            { secret: options.delegationSecret, operationId: args.operationId, now: currentTime }
          );
          if (!delegation) return finish({ resultCode: 'invalid_delegation' });
          try {
            return finish(submission.submit(delegation, now));
          } catch {
            return finish({ resultCode: 'unavailable' });
          }
        }
      );

      server.registerTool(
        ITEM_AFTER_SALES_TOOL_NAME,
        {
          title: '查询订单明细的售后状态',
          description: '读取当前访客所选明细的订单状态与已提交售后记录',
          inputSchema: itemAfterSalesArgumentsSchema,
          outputSchema: itemAfterSalesOutputSchema
        },
        (args, extra) => readItem(args, { name: ITEM_AFTER_SALES_TOOL_NAME }, extra)
      );

      server.registerTool(
        ITEM_ELIGIBILITY_TOOL_NAME,
        {
          title: '初筛订单明细的售后资格',
          description: '读取当前访客所选明细在指定办理类型下的已知阻塞',
          inputSchema: itemEligibilityArgumentsSchema,
          outputSchema: itemEligibilityOutputSchema
        },
        (args, extra) => {
          const scope = { name: ITEM_ELIGIBILITY_TOOL_NAME, operation: args.operation } as const;
          return readItem(args, scope, extra);
        }
      );

      await server.connect(transport);
      try {
        // Fastify 已解析请求体；把它交给 SDK，避免重复读取已消费的原始流。
        await transport.handleRequest(request.raw, reply.raw, request.body);
      } finally {
        await server.close();
      }
    }
  });

  return app;
}
