import { ZodError, type ZodType } from 'zod';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport, StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ErrorCode, McpError, isInitializedNotification } from '@modelcontextprotocol/sdk/types.js';
import {
  DEFAULT_ORDER_TOOL_TIMEOUT_MS,
  MCP_TOKEN_HEADER,
  ORDER_DELEGATION_META_KEY,
  ORDER_TOOL_NAME,
  orderDelegationSchema,
  orderToolResultSchema,
  type OrderToolOrder
} from '../../shared/order-tool.js';
import {
  executeWithServiceCircuit,
  isServiceConnectionError,
  serviceCircuitHttpSettlement,
  type ServiceCircuits,
  type ServiceCircuitSettlement
} from '../service-circuit.js';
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
    signal?: AbortSignal;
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
  /** 仅可信读取调用消耗许可；同一应用实例传入同一注册表。 */
  serviceCircuits?: ServiceCircuits;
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

type OrderReadOperation = 'order_status' | 'order_item_after_sales' | 'order_item_eligibility';

interface ToolRequest {
  name: string;
  args: Record<string, string>;
  delegation: object;
  traceId?: string;
  itemRead?: true;
  signal?: AbortSignal;
}

interface ReadTransport {
  outboundCount: number;
  deadlineReached: boolean;
  invalidProtocol: boolean;
  disconnected: boolean;
}

function isReadTransportFailure(error: unknown): boolean {
  // MCP 初始化通知另有单次超时，本地总预算和调用方取消由读取边界核对。
  return (error instanceof DOMException && error.name === 'TimeoutError') || isServiceConnectionError(error);
}

function classifyReadFailure(
  error: unknown, signal: AbortSignal | undefined, read: ReadTransport
): ServiceCircuitSettlement {
  if (signal?.aborted || read.outboundCount === 0) return 'neutral';
  if (read.disconnected) return 'failure';
  if (read.deadlineReached) return 'neutral';
  if (error instanceof StreamableHTTPError && error.code !== undefined) {
    return error.code === 408 ? 'failure' : serviceCircuitHttpSettlement(error.code);
  }
  if (isReadTransportFailure(error)) return 'failure';
  // SDK 等待已发出的 RPC 超时和上游 TCP 超时不同。已知协议错误造成的超时不能归责为传输失败。
  const rpcTimedOut = error instanceof McpError && error.code === ErrorCode.RequestTimeout;
  if (rpcTimedOut && !read.invalidProtocol) return 'failure';
  return 'neutral';
}

/* eslint-disable no-param-reassign -- SDK 阶段回调共享本次读取的传输观测。 */
function observeReadStream(
  response: Response, signal: AbortSignal | undefined, read: ReadTransport
): Response {
  if (!response.ok || !response.body ||
      !response.headers.get('content-type')?.toLowerCase().startsWith('text/event-stream')) return response;

  // SDK 会把 SSE 的读取错误拼成字符串；在响应体边界保留明确的连接中断，仍交由 SDK 消费协议。
  const reader = response.body.getReader();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const chunk = await reader.read();
        if (chunk.done) {
          reader.releaseLock();
          controller.close();
        } else {
          controller.enqueue(chunk.value);
        }
      } catch (error) {
        if (!signal?.aborted && isReadTransportFailure(error)) read.disconnected = true;
        reader.releaseLock();
        controller.error(error);
      }
    },
    cancel(reason) { return reader.cancel(reason); }
  }, { highWaterMark: 0 });
  return new Response(body, {
    status: response.status, statusText: response.statusText, headers: response.headers
  });
}

async function callShopCareTool(
  options: OrderToolClientOptions,
  input: ToolRequest,
  read?: ReadTransport
): Promise<unknown> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_ORDER_TOOL_TIMEOUT_MS;
  const headers: Record<string, string> = {
    [MCP_TOKEN_HEADER]: options.internalToken,
    ...(input.traceId ? { [TRACE_HEADER]: input.traceId } : {})
  };
  const client = new Client({ name: 'shopcare-chat', version: '0.1.0' });
  if (read) {
    client.onerror = (error) => {
      if (error instanceof SyntaxError || error instanceof ZodError) read.invalidProtocol = true;
    };
  }
  const budget = input.itemRead ? {
    controller: new AbortController(),
    deadline: performance.now() + timeoutMs,
    reason: new DOMException('Order item request timed out', 'TimeoutError')
  } : undefined;
  function expireBudget() {
    if (!budget) return;
    if (read) read.deadlineReached = true;
    budget.controller.abort(budget.reason);
  }
  function verifyDeadline() {
    if (!budget) return;
    if (performance.now() >= budget.deadline) expireBudget();
    budget.controller.signal.throwIfAborted();
  }

  const callerSignal = input.signal && budget
    ? AbortSignal.any([input.signal, budget.controller.signal])
    : input.signal ?? budget?.controller.signal;
  let notificationController: AbortController | undefined;
  let notificationTimer: ReturnType<typeof setTimeout> | undefined;
  function boundInitializationNotification(signal?: AbortSignal, init?: RequestInit) {
    if (!options.serviceCircuits || !read || budget || init?.method !== 'POST' ||
        typeof init.body !== 'string' || !isInitializedNotification(JSON.parse(init.body))) return signal;
    // SDK 的请求时限只覆盖有请求 ID 的 RPC。初始化通知沿用同一配置时限，避免长期占用探测许可。
    if (!notificationController) {
      const controller = new AbortController();
      notificationController = controller;
      notificationTimer = setTimeout(() => {
        controller.abort(new DOMException('Order initialization notification timed out', 'TimeoutError'));
      }, timeoutMs);
    }
    const notificationSignal = notificationController.signal;
    return signal ? AbortSignal.any([signal, notificationSignal]) : notificationSignal;
  }
  // 读取在传输前记录真实发起的 HTTP 阶段，短路不会创建客户端、连接或定时器。
  const send = options.fetchImpl ?? fetch;
  const fetchImpl: OrderToolClientOptions['fetchImpl'] = read || callerSignal
    ? async (resource, init) => {
        verifyDeadline();
        const signal = init?.signal && callerSignal
          ? AbortSignal.any([init.signal, callerSignal])
          : init?.signal ?? callerSignal;
        const responseSignal = boundInitializationNotification(signal, init);
        responseSignal?.throwIfAborted();
        if (read) read.outboundCount++;
        const response = await send(resource, { ...init, signal: responseSignal });
        verifyDeadline();
        // 可选的 GET 监听不决定请求成功与否。只观察 RPC 响应流的连接错误。
        return read && init?.method === 'POST' ? observeReadStream(response, signal, read) : response;
      }
    : options.fetchImpl;
  const transport = new StreamableHTTPClientTransport(new URL(options.endpoint), {
    requestInit: { headers },
    ...(fetchImpl ? { fetch: fetchImpl } : {})
  });
  const requestSignal = callerSignal ? { signal: callerSignal } : {};
  async function exchange(): Promise<unknown> {
    try {
      await client.connect(transport, { timeout: timeoutMs, ...requestSignal });
    } finally {
      clearTimeout(notificationTimer);
    }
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
    if (read && response.isError === true) return undefined;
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
      expireBudget();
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
/* eslint-enable no-param-reassign */

interface SettledRead<T> {
  result: T;
  settlement: ServiceCircuitSettlement;
}

async function executeToolRead<T>(
  options: OrderToolClientOptions,
  operation: OrderReadOperation,
  input: ToolRequest,
  parse: (candidate: unknown) => SettledRead<T>,
  fallback: (error: unknown) => T
): Promise<T> {
  try {
    return await executeWithServiceCircuit(options.serviceCircuits, operation, async (attempt) => {
      const read: ReadTransport = {
        outboundCount: 0, deadlineReached: false, invalidProtocol: false, disconnected: false
      };
      let settlement: ServiceCircuitSettlement = 'neutral';
      try {
        const parsed = parse(await callShopCareTool(options, input, read));
        if (input.signal?.aborted) return fallback(input.signal.reason);
        settlement = parsed.settlement;
        return parsed.result;
      } catch (error) {
        settlement = classifyReadFailure(error, input.signal, read);
        return fallback(error);
      } finally {
        attempt.settle(settlement, read.outboundCount);
      }
    });
  } catch (error) {
    return fallback(error);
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
      if (input.signal?.aborted) return { status: 'error', reason: 'unavailable' };
      const delegation = signDelegation({
        visitorId: input.visitorId,
        orderId: input.orderId,
        secret: options.delegationSecret,
        now: now()
      });
      if (!orderDelegationSchema.safeParse(delegation).success || !options.delegationSecret) {
        return { status: 'error', reason: 'forbidden' };
      }
      return executeToolRead<OrderToolResult>(options, 'order_status', {
        name: ORDER_TOOL_NAME,
        args: { orderId: input.orderId },
        delegation,
        traceId: input.traceId,
        signal: input.signal
      }, (candidate) => {
        const invalidResponse: SettledRead<OrderToolResult> = {
          result: { status: 'error', reason: 'invalid_response' }, settlement: 'neutral'
        };
        const parsed = orderToolResultSchema.safeParse(candidate);
        if (!parsed.success) return invalidResponse;
        const result = parsed.data;
        if (result.resultCode === 'ok') {
          return result.order?.orderId === input.orderId
            ? { result: { status: 'ok', order: result.order }, settlement: 'success' }
            : invalidResponse;
        }
        if (result.resultCode === 'not_found') {
          return { result: { status: 'not_found' }, settlement: result.order ? 'neutral' : 'success' };
        }
        return {
          result: { status: 'error', reason: 'forbidden' },
          settlement: result.resultCode === 'forbidden' && !result.order ? 'auth_rejected' : 'neutral'
        };
      }, (error) => ({ status: 'error', reason: classifyFailure(error) }));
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
  signal?: AbortSignal;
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
      if (input.signal?.aborted) return { resultCode: 'unavailable' };
      const args = scope.operation ? { ...target, operation: scope.operation } : target;
      const operation = scope.name === ITEM_AFTER_SALES_TOOL_NAME
        ? 'order_item_after_sales' : 'order_item_eligibility';
      return await executeToolRead<T | ItemReadFailure>(options, operation, {
        name: scope.name,
        args,
        delegation,
        traceId: input.trace?.traceId,
        itemRead: true,
        signal: input.signal
      }, (candidate) => {
        const invalidResponse: SettledRead<ItemReadFailure> = {
          result: { resultCode: 'unavailable' }, settlement: 'neutral'
        };
        const parsed = schema.safeParse(candidate);
        if (!parsed.success) return invalidResponse;
        const result = parsed.data;
        if ('orderId' in result && (result.orderId !== orderId || result.itemId !== itemId)) {
          return invalidResponse;
        }
        if ('operation' in result && result.operation !== scope.operation) return invalidResponse;
        if (result.resultCode === 'unavailable' || result.resultCode === 'invalid_delegation') {
          return { result, settlement: 'neutral' };
        }
        return { result, settlement: result.resultCode === 'forbidden' ? 'auth_rejected' : 'success' };
      }, (error) => ({
        resultCode: error instanceof StreamableHTTPError &&
          (error.code === 401 || error.code === 403)
          ? 'forbidden'
          : 'unavailable'
      }));
    } catch {
      return { resultCode: 'unavailable' };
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
