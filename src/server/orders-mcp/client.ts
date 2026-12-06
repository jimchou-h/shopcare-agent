import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  DEFAULT_ORDER_TOOL_TIMEOUT_MS,
  MCP_TOKEN_HEADER,
  ORDER_DELEGATION_META_KEY,
  ORDER_TOOL_NAME,
  orderToolResultSchema,
  type OrderToolOrder
} from '../../shared/order-tool.js';
import { TRACE_HEADER } from '../tracing/index.js';
import { signDelegation } from './delegation.js';

export type OrderToolResult =
  | { status: 'ok'; order: OrderToolOrder }
  | { status: 'not_found' }
  | { status: 'error'; reason: 'timeout' | 'unavailable' | 'forbidden' | 'invalid_response' };

export interface OrderToolClient {
  getStatus(input: {
    orderId: string;
    visitorId: string;
    traceId?: string;
  }): Promise<OrderToolResult>;
  close(): Promise<void>;
}

export interface OrderToolClientOptions {
  endpoint: string;
  /** 服务间身份；只存在于服务端配置。 */
  internalToken: string;
  /** 委托签名密钥；缺省回退到 internalToken 以兼容本地开发。 */
  delegationSecret?: string;
  timeoutMs?: number;
  now?: () => number;
  /** 测试可注入 fetch 以观察真实协议调用；生产沿用运行时 fetch。 */
  fetchImpl?: (input: string | URL, init?: RequestInit) => Promise<Response>;
}

function classifyFailure(error: unknown): 'timeout' | 'unavailable' {
  if (error instanceof Error) {
    const code = (error as Error & { code?: string }).code;
    if (code === 'RequestTimeout' || /timeout|timed out|aborted/i.test(error.message)) {
      return 'timeout';
    }
  }
  return 'unavailable';
}

/**
 * 建立聊天服务侧的订单工具客户端。
 *
 * 每次查单都新建一次 MCP 连接并完成委托查询；调用方拿到的只有稳定结果码，
 * 不会接触工具参数 schema 之外的访客身份、凭证或订单原始数据。
 */
export function createOrderToolClient(options: OrderToolClientOptions): OrderToolClient {
  const timeoutMs = options.timeoutMs ?? DEFAULT_ORDER_TOOL_TIMEOUT_MS;
  const now = options.now ?? Date.now;

  return {
    async getStatus(input) {
      const delegation = signDelegation({
        visitorId: input.visitorId,
        orderId: input.orderId,
        secret: options.delegationSecret ?? options.internalToken,
        now: now()
      });
      const headers: Record<string, string> = {
        [MCP_TOKEN_HEADER]: options.internalToken,
        ...(input.traceId ? { [TRACE_HEADER]: input.traceId } : {})
      };
      const client = new Client({ name: 'shopcare-chat', version: '0.1.0' });
      const transport = new StreamableHTTPClientTransport(new URL(options.endpoint), {
        requestInit: { headers },
        ...(options.fetchImpl ? { fetch: options.fetchImpl } : {})
      });

      try {
        await client.connect(transport, { timeout: timeoutMs });
        const response = await client.callTool(
          {
            name: ORDER_TOOL_NAME,
            arguments: { orderId: input.orderId },
            _meta: { [ORDER_DELEGATION_META_KEY]: delegation }
          },
          undefined,
          { timeout: timeoutMs, maxTotalTimeout: timeoutMs }
        );

        // 优先消费结构化输出；兼容只返回文本 JSON 的实现，避免版本差异造成假故障。
        let candidate: unknown = response.structuredContent;
        const contentList = response.content as unknown[] | undefined;
        const firstContent: unknown = contentList?.[0];
        if (
          !candidate &&
          firstContent &&
          typeof firstContent === 'object' &&
          'type' in firstContent &&
          firstContent.type === 'text' &&
          'text' in firstContent &&
          typeof firstContent.text === 'string'
        ) {
          try {
            candidate = JSON.parse(firstContent.text);
          } catch {
            candidate = undefined;
          }
        }
        const parsed = orderToolResultSchema.safeParse(candidate);
        if (!parsed.success) {
          return { status: 'error', reason: 'invalid_response' };
        }
        const result = parsed.data;
        if (result.resultCode === 'ok' && result.order) {
          return { status: 'ok', order: result.order };
        }
        if (result.resultCode === 'not_found') {
          return { status: 'not_found' };
        }
        if (result.resultCode === 'forbidden' || result.resultCode === 'invalid_delegation') {
          return { status: 'error', reason: 'forbidden' };
        }
        return { status: 'error', reason: 'invalid_response' };
      } catch (error) {
        return { status: 'error', reason: classifyFailure(error) };
      } finally {
        // 单次请求连接：失败也要关闭，避免 SSE 监听残留。
        await client.close().catch(() => undefined);
      }
    },
    async close() {
      // 每次调用都已自行关闭连接，这里保留接口供装配层统一释放。
    }
  };
}
