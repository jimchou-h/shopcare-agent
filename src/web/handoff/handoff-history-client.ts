import {
  handoffHistorySchema, handoffMessageHistorySchema, type HandoffHistory, type HandoffMessageHistory
} from '../../shared/handoff';

type HistoryResult<Page> = { kind: 'ready'; page: Page } | { kind: 'session_required' };

/** 当前访客的已结束工单，按服务端提供的分页边界继续。 */
export async function readHandoffHistory(signal: AbortSignal, before?: string): Promise<HistoryResult<HandoffHistory>> {
  const query = before === undefined ? '' : `?before=${encodeURIComponent(before)}`;
  const response = await fetch(`/api/handoff/history${query}`, { signal });
  if (response.status === 401) return { kind: 'session_required' };
  if (!response.ok) throw new Error('读取工单历史失败');
  return { kind: 'ready', page: handoffHistorySchema.parse(await response.json()) };
}

/** 读取当前访客指定工单的已脱敏消息。未知工单与无权工单使用同一种读取失败。 */
export async function readHandoffMessageHistory(
  ticketId: string, signal: AbortSignal, before?: number
): Promise<HistoryResult<HandoffMessageHistory>> {
  const query = before === undefined ? '' : `?before=${before}`;
  const response = await fetch(`/api/handoff/${encodeURIComponent(ticketId)}/messages${query}`, { signal });
  if (response.status === 401) return { kind: 'session_required' };
  if (!response.ok) throw new Error('读取人工消息失败');
  return { kind: 'ready', page: handoffMessageHistorySchema.parse(await response.json()) };
}
