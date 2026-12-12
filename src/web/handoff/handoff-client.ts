import { z } from 'zod';
import {
  handoffConversationSchema, handoffSendMessageResponseSchema,
  type HandoffSendMessage, type HandoffSender, type handoffActionSchema
} from '../../shared/handoff';

const messageConflictSchema = z.object({ reason: z.enum(['ticket_not_in_progress', 'client_message_conflict']) });

/** 读取当前工单、消息和同一事务中的 SSE 游标。 */
export async function readHandoffConversation(signal: AbortSignal) {
  const response = await fetch('/api/handoff/conversation', { signal });
  if (response.status === 401) return { kind: 'session_required' } as const;
  if (!response.ok) throw new Error('读取工单失败');
  return { kind: 'ready', conversation: handoffConversationSchema.parse(await response.json()) } as const;
}

export function submitHandoffAction(ticketId: string, action: z.infer<typeof handoffActionSchema>['action']) {
  return fetch(`/api/handoff/${encodeURIComponent(ticketId)}/actions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action })
  });
}

/** 发送角色由站内入口确定。成功只返回服务端持久化后的正文。 */
export async function submitHandoffMessage(sender: HandoffSender, ticketId: string, input: HandoffSendMessage) {
  const route = sender === 'agent' ? '/api/agent/handoff' : '/api/handoff';
  const response = await fetch(`${route}/${encodeURIComponent(ticketId)}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input)
  });
  if (response.status === 401 || response.status === 404) return { kind: 'ticket_not_in_progress' } as const;
  if (response.status === 409) return { kind: messageConflictSchema.parse(await response.json()).reason } as const;
  if (!response.ok) throw new Error('发送人工消息失败');
  return { kind: 'sent', message: handoffSendMessageResponseSchema.parse(await response.json()).message } as const;
}
