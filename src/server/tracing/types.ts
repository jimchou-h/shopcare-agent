/**
 * 追踪领域类型。
 *
 * 一条请求级 Trace 只承载诊断所需的结构化字段：阶段名、耗时和允许列表内的属性。
 * 顾客问句、回答正文、订单号、访客身份与凭证都不进入这里，调用方也不应把原始
 * 异常对象直接塞进属性——类型只接受标量与短字符串数组。
 */

/** 追踪运行模式；`off` 为默认，`local` 无需凭证，`langfuse` 需要受控配置。 */
export type TraceMode = 'off' | 'local' | 'langfuse';

/** 诊断 ID 响应头；浏览器只看到这一标识，看不到详细轨迹。 */
export const TRACE_HEADER = 'x-shopcare-trace-id';

/** 请求入口；业务差异由 span 与属性表达，不靠 trace 类型区分。 */
export type TraceRoute = 'chat' | 'exchange_confirm' | 'return_confirm' | 'mcp_tool' | 'handoff_action';

/**
 * 允许记录的执行阶段。
 *
 * 新增阶段时同步更新这里和 `attributes.ts` 的允许键，避免用自由字符串把
 * 未审查的字段带进导出。
 */
export type SpanName =
  | 'chat.guardrail'
  | 'chat.handoff'
  | 'handoff.action'
  | 'chat.intent_route'
  | 'chat.policy_plan'
  | 'chat.route'
  | 'retrieval.candidates'
  | 'retrieval.rerank'
  | 'shadow.decision'
  | 'evidence.selection'
  | 'evidence.decision'
  | 'direct.answer'
  | 'cache.lookup'
  | 'dependency.circuit'
  | 'generation.answer'
  | 'business.order_query'
  | 'business.exchange_confirm'
  | 'business.return_confirm'
  | 'tool.returns_submit'
  | 'tool.orders_get_status'
  | 'tool.orders_get_item_after_sales'
  | 'tool.orders_check_item_eligibility';

export type TraceValue = string | number | boolean | readonly string[];

export type TraceAttributes = Record<string, TraceValue>;

export interface TraceSpanRecord {
  name: SpanName;
  /** Span 结束时刻（epoch 毫秒）；开始时刻由 `startedAt - durationMs` 还原。 */
  endedAt: number;
  durationMs: number;
  attributes: TraceAttributes;
}

export interface TraceRecord {
  traceId: string;
  route: TraceRoute;
  /** 请求开始时刻（epoch 毫秒）。 */
  startedAt: number;
  durationMs: number;
  /** 请求级属性，例如能力分支与 HTTP 状态码。 */
  attributes: TraceAttributes;
  spans: TraceSpanRecord[];
}

/** 轨迹出口：本地 JSONL 或 OpenTelemetry/Langfuse 导出共用同一份记录。 */
export interface TraceSink {
  record: (record: TraceRecord) => void;
}

/**
 * 单次请求的追踪句柄。
 *
 * `addSpan` 记录已完成的阶段；调用方的计时逻辑保持不变，只把结果交给追踪。
 * 结束后再次写入会被忽略，避免异步回调晚到污染已导出的轨迹。
 */
export interface RequestTrace {
  readonly traceId: string;
  /** 关闭追踪时为 false；调用方据此跳过响应头等对外可见行为。 */
  readonly enabled: boolean;
  /** endedAt 可显式指定结束时刻，便于补记在业务分支之后才结算的阶段。 */
  addSpan: (
    name: SpanName,
    attributes: TraceAttributes,
    durationMs: number,
    endedAt?: number,
    status?: Exclude<SpanStatus, 'running'>
  ) => void;
  /** 阶段开始时只推送实时事件，不写入最终轨迹。 */
  startSpan: (name: SpanName, attributes: TraceAttributes) => void;
  setAttribute: (name: string, value: TraceValue) => void;
  end: () => void;
}

/** 阶段状态：开始、完成、失败与取消。 */
export type SpanStatus = 'running' | 'completed' | 'failed' | 'cancelled';

/** 阶段实时监听：只用于同源 SSE，不进入轨迹导出。 */
export type SpanListener = (
  name: SpanName,
  attributes: TraceAttributes,
  durationMs: number | undefined,
  status: SpanStatus
) => void;

export interface SupportTracer {
  readonly mode: TraceMode;
  /** traceId 由上游 HTTP 请求传播时传入；跨进程工具执行沿用同一个标识。 */
  start: (input: { route: TraceRoute; traceId?: string; onSpan?: SpanListener }) => RequestTrace;
  /** 关闭导出端并尽力刷新队列；失败不影响已经返回的业务结果。 */
  shutdown: () => Promise<void>;
}
