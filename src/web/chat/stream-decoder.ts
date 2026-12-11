import {
  chatStreamEventSchema,
  type ChatStage,
  type ChatStageStatus,
  type ChatStreamEvent
} from '../../shared/chat-stream';

/** 页面展示的一段时间线：只含服务端实测的阶段与状态。 */
export interface TimelineEntry {
  sequence: number;
  stage: ChatStage;
  status: ChatStageStatus;
  durationMs?: number;
  label: string;
  /** 生成阶段发生确定性回退时标记，供流程面板显式展示。 */
  fallback?: boolean;
}

/** 一轮请求的可回看记录。浏览器测首字，服务端测总耗时。 */
export interface TurnProcess {
  traceId: string;
  stages: TimelineEntry[];
  /** 发出请求到首段可展示正文抵达的毫秒数。 */
  firstTokenMs?: number;
  /** 总耗时取终态 SSE 事件的 totalMs；未收到时保持为空。 */
  totalMs?: number;
  endedStatus?: 'completed' | 'cancelled' | 'disconnected' | 'failed';
}

/** 阶段标识到本地标签；未知阶段用稳定标识本身，不臆造中文名。 */
const STAGE_LABELS: Record<ChatStage, string> = {
  'chat.guardrail': '输入检查',
  'chat.handoff': '转人工识别',
  'chat.intent_route': '意图分流',
  'chat.policy_plan': '拆分政策问题',
  'chat.route': '能力路由',
  'retrieval.candidates': '政策召回',
  'retrieval.rerank': '候选重排',
  'shadow.decision': '意图判定',
  'evidence.selection': '证据筛选',
  'evidence.decision': '证据核验',
  'direct.answer': '已审核问法直答',
  'cache.lookup': '答案缓存',
  'generation.answer': '生成答复',
  'business.order_query': '订单查询',
  'business.exchange_confirm': '换货提交',
  'tool.orders_get_status': '订单工具'
};

/** 解析一段 SSE 文本为合法事件；非法事件直接丢弃，不让外部内容进入渲染。 */
export function decodeStreamEvents(chunk: string): ChatStreamEvent[] {
  const events: ChatStreamEvent[] = [];
  for (const block of chunk.split('\n\n')) {
    const data = block
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trimStart())
      .join('\n')
      .trim();
    if (!data) {
      continue;
    }
    try {
      const parsed = chatStreamEventSchema.safeParse(JSON.parse(data));
      if (parsed.success) {
        events.push(parsed.data);
      }
    } catch {
      // 非契约事件不进入页面。
    }
  }
  return events;
}

/** 累积事件的纯函数：同一轮按 sequence 去重，迟到事件不会覆盖已完成阶段。 */
export function mergeTurnProcess(
  current: TurnProcess | undefined,
  events: readonly ChatStreamEvent[],
  traceId: string
): TurnProcess {
  const process: TurnProcess = current ?? { traceId, stages: [] };
  for (const event of events) {
    if (event.type !== 'stage') {
      continue;
    }
    const existing = process.stages.find((entry) => entry.sequence === event.sequence);
    if (existing) {
      // 同一阶段的 running 先到、completed/failed 后到；终态覆盖进行中状态。
      existing.status = event.status;
      if (event.durationMs !== undefined) {
        existing.durationMs = event.durationMs;
      }
      continue;
    }
    process.stages.push({
      sequence: event.sequence,
      stage: event.stage,
      status: event.status,
      ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
      ...(event.attributes.fallback === true ? { fallback: true } : {}),
      label: STAGE_LABELS[event.stage] ?? String(event.stage)
    });
  }
  process.stages.sort((a, b) => a.sequence - b.sequence);
  return process;
}

/** 格式化实测耗时；没有数据时返回空串，避免把 0 当成真实值展示。 */
export function formatDuration(durationMs: number | undefined): string {
  if (durationMs === undefined || !Number.isFinite(durationMs)) {
    return '';
  }
  return durationMs < 1000 ? `${Math.round(durationMs)} ms` : `${(durationMs / 1000).toFixed(2)} s`;
}
