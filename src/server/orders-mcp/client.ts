import type { ZodType } from 'zod';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport, StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  DEFAULT_ORDER_TOOL_TIMEOUT_MS,
  MCP_TOKEN_HEADER,
  ORDER_DELEGATION_META_KEY,
  ORDER_TOOL_NAME,
  orderToolResultSchema,
  type OrderToolOrder
} from '../../shared/order-tool.js';
import { TRACE_HEADER, type RequestTrace } from '../tracing/index.js';
import type { DemoSessionRecord } from '../demo-session/repository.js';
import type { ReturnOperationBinding } from '../returns/submission-store.js';
import { signDelegation, signItemReadDelegation, signReturnDelegation } from './delegation.js';
import {
  ITEM_AFTER_SALES_TOOL_NAME,
  ITEM_ELIGIBILITY_TOOL_NAME,
  itemAfterSalesResultSchema,
  itemEligibilityResultSchema,
  type ItemAfterSalesResult,
  type ItemEligibilityResult,
  type ItemEligibilityTarget,
  type ItemReadScope,
  type ItemReadFailure,
  type OrderItemTarget
} from './item-read-tool.js';
import { RETURN_TOOL_NAME, returnToolResultSchema, type ReturnToolResult } from './return-tool.js';

export type OrderToolResult =
  | { status: 'ok'; order: OrderToolOrder }
  | { status: 'not_found' }
  | { status: 'error'; reason: 'timeout' | 'unavailable' | 'forbidden' | 'invalid_response' };

export interface OrderToolClient {
  getStatus: (input: {
    orderId: string;
    visitorId: string;
    traceId?: string;
  }) => Promise<OrderToolResult>;
  close: () => Promise<void>;
}

export interface OrderToolClientOptions {
  endpoint: string;
  /** 服务间身份；只存在于服务端配置。 */
  internalToken: string;
  /** 委托签名密钥；必须与 internalToken 不同，不提供回退。 */
  delegationSecret: string;
  timeoutMs?: number;
  now?: () => number;
  /** 测试可注入 fetch 以观察真实协议调用；生产沿用运行时 fetch。 */
  fetchImpl?: (input: string | URL, init?: RequestInit) => Promise<Response>;
}

function classifyFailure(error: unknown): 'timeout' | 'unavailable' {
  if (error instanceof Error) {
    const { code } = (error as Error & { code?: string });
    if (code === 'RequestTimeout' || /timeout|timed out|aborted/i.test(error.message)) {
      return 'timeout';
    }
  }
  return 'unavailable';
}

async function callShopCareTool(
  options: OrderToolClientOptions,
  input: {
    name: string;
    args: Record<string, string>;
    delegation: object;
    traceId?: string;
    itemRead?: true;
  }
): Promise<unknown> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_ORDER_TOOL_TIMEOUT_MS;
  const headers: Record<string, string> = {
    [MCP_TOKEN_HEADER]: options.internalToken,
    ...(input.traceId ? { [TRACE_HEADER]: input.traceId } : {})
  };
  const client = new Client({ name: 'shopcare-chat', version: '0.1.0' });
  const budget = input.itemRead ? {
    controller: new AbortController(),
    deadline: performance.now() + timeoutMs,
    reason: new DOMException('Order item request timed out', 'TimeoutError')
  } : undefined;
  function verifyDeadline() {
    if (!budget) return;
    if (performance.now() >= budget.deadline) budget.controller.abort(budget.reason);
    budget.controller.signal.throwIfAborted();
  }

  // 通知没有 SDK 请求定时器。所有 HTTP 阶段共用一个信号，并防止延迟处理重新发请求。
  const send = options.fetchImpl ?? fetch;
  const budgetedFetch: OrderToolClientOptions['fetchImpl'] = budget && (async (resource, init) => {
    verifyDeadline();
    const signal = init?.signal
      ? AbortSignal.any([budget.controller.signal, init.signal])
      : budget.controller.signal;
    signal.throwIfAborted();
    const response = await send(resource, { ...init, signal });
    verifyDeadline();
    return response;
  });
  const fetchImpl = budgetedFetch ?? options.fetchImpl;
  const transport = new StreamableHTTPClientTransport(new URL(options.endpoint), {
    requestInit: { headers },
    ...(fetchImpl ? { fetch: fetchImpl } : {})
  });
  const requestSignal = budget ? { signal: budget.controller.signal } : {};
  async function exchange(): Promise<unknown> {
    await client.connect(transport, { timeout: timeoutMs, ...requestSignal });
    verifyDeadline();
    const response = await client.callTool(
      {
        name: input.name,
        arguments: input.args,
        _meta: { [ORDER_DELEGATION_META_KEY]: input.delegation }
      },
      undefined,
      { timeout: timeoutMs, maxTotalTimeout: timeoutMs, ...requestSignal }
    );
    verifyDeadline();
    if (input.itemRead && response.isError === true) return undefined;
    // 优先消费结构化输出，兼容只返回文本 JSON 的同协议实现。
    if (response.structuredContent) return response.structuredContent;
    const content = response.content as unknown[] | undefined;
    const first = content?.[0];
    if (
      first && typeof first === 'object' && 'type' in first && first.type === 'text' &&
      'text' in first && typeof first.text === 'string'
    ) {
      try {
        const payload: unknown = JSON.parse(first.text);
        verifyDeadline();
        return payload;
      } catch {
        return undefined;
      }
    }
    return undefined;
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = budget && new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      budget.controller.abort(budget.reason);
      reject(budget.reason);
    }, Math.max(0, Math.ceil(budget.deadline - performance.now())));
  });
  try {
    return expired ? await Promise.race([exchange(), expired]) : await exchange();
  } finally {
    clearTimeout(timer);
    // 单次请求连接：失败也要关闭，避免 SSE 监听残留。
    await client.close().catch(() => undefined);
  }
}

/**
 * 建立聊天服务侧的订单工具客户端。
 *
 * 每次查单都新建一次 MCP 连接并完成委托查询；调用方拿到的只有稳定结果码，
 * 不会接触工具参数 schema 之外的访客身份、凭证或订单原始数据。
 */
export function createOrderToolClient(options: OrderToolClientOptions): OrderToolClient {
  const now = options.now ?? Date.now;

  return {
    async getStatus(input) {
      const delegation = signDelegation({
        visitorId: input.visitorId,
        orderId: input.orderId,
        secret: options.delegationSecret,
        now: now()
      });
      try {
        const candidate = await callShopCareTool(options, {
          name: ORDER_TOOL_NAME, args: { orderId: input.orderId }, delegation, traceId: input.traceId
        });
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
      }
    },
    async close() {
      // 每次调用都已自行关闭连接，这里保留接口供装配层统一释放。
    }
  };
}

export interface ReturnToolClient {
  /** 写调用按既有授权签发短期委托。网络或解析失败时只报告结果未知。 */
  submit: (binding: ReturnOperationBinding, traceId?: string) => Promise<ReturnToolResult>;
}

export function createReturnToolClient(options: OrderToolClientOptions): ReturnToolClient {
  const now = options.now ?? Date.now;
  return {
    async submit(binding, traceId) {
      try {
        const candidate = await callShopCareTool(options, {
          name: RETURN_TOOL_NAME,
          args: { operationId: binding.operationId },
          delegation: signReturnDelegation(binding, { secret: options.delegationSecret, now: now() }),
          traceId
        });
        const parsed = returnToolResultSchema.safeParse(candidate);
        return parsed.success ? parsed.data : { resultCode: 'unavailable' };
      } catch {
        return { resultCode: 'unavailable' };
      }
    }
  };
}

interface ItemReadInput extends OrderItemTarget {
  session: Pick<DemoSessionRecord, 'visitorId' | 'expiresAt'>;
  trace?: RequestTrace;
}

/**
 * 构造可信服务的明细读取客户端。调用者须先从服务端取得有效会话与明确选中的目标明细。
 * 查询仅报告当前事实；委托与返回值均不能作为办理或写入授权。
 */
export function createOrderItemToolClient(options: OrderToolClientOptions) {
  const now = options.now ?? Date.now;

  async function requestItem<T extends ItemAfterSalesResult | ItemEligibilityResult>(
    input: ItemReadInput, scope: ItemReadScope, schema: ZodType<T>
  ): Promise<T | ItemReadFailure> {
    try {
      const { orderId, itemId } = input;
      const target = { orderId, itemId };
      const signing = { secret: options.delegationSecret, now: now() };
      const delegation = signItemReadDelegation(target, input.session, signing, scope);
      if (!delegation) return { resultCode: 'invalid_delegation' };
      const args = scope.operation ? { ...target, operation: scope.operation } : target;
      const candidate = await callShopCareTool(options, {
        name: scope.name, args, delegation, traceId: input.trace?.traceId, itemRead: true
      });
      const parsed = schema.safeParse(candidate);
      if (!parsed.success) return { resultCode: 'unavailable' };
      const result = parsed.data;
      if ('orderId' in result && (result.orderId !== orderId || result.itemId !== itemId)) {
        return { resultCode: 'unavailable' };
      }
      if ('operation' in result && result.operation !== scope.operation) return { resultCode: 'unavailable' };
      return result;
    } catch (error) {
      return error instanceof StreamableHTTPError && (error.code === 401 || error.code === 403)
        ? { resultCode: 'forbidden' }
        : { resultCode: 'unavailable' };
    }
  }

  async function readItem<T extends ItemAfterSalesResult | ItemEligibilityResult>(
    input: ItemReadInput, scope: ItemReadScope, schema: ZodType<T>
  ): Promise<T | ItemReadFailure> {
    const started = performance.now();
    const result = await requestItem(input, scope, schema);
    input.trace?.addSpan(`tool.${scope.name}`, { toolName: scope.name, resultCode: result.resultCode }, performance.now() - started);
    return result;
  }

  return {
    getItemAfterSales(input: ItemReadInput): Promise<ItemAfterSalesResult> {
      return readItem(input, { name: ITEM_AFTER_SALES_TOOL_NAME }, itemAfterSalesResultSchema);
    },
    checkItemEligibility(input: ItemReadInput & ItemEligibilityTarget) {
      const scope = { name: ITEM_ELIGIBILITY_TOOL_NAME, operation: input.operation } as const;
      return readItem(input, scope, itemEligibilityResultSchema);
    }
  };
}
