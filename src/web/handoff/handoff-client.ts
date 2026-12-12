import { currentHandoffSchema, type handoffActionSchema } from '../../shared/handoff';
import type { z } from 'zod';

/** 以站内会话读取工单，401 代表当前标签页尚无有效会话。 */
export async function readCurrentHandoff(signal?: AbortSignal) {
  const response = await fetch('/api/handoff/current', { signal });
  if (response.status === 401) return { kind: 'session_required' } as const;
  if (!response.ok) throw new Error('读取工单失败');
  return { kind: 'ready', ticket: currentHandoffSchema.parse(await response.json()).ticket } as const;
}

export function submitHandoffAction(ticketId: string, action: z.infer<typeof handoffActionSchema>['action']) {
  return fetch(`/api/handoff/${encodeURIComponent(ticketId)}/actions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action })
  });
}
