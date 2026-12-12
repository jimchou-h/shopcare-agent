import { useCallback, useEffect, useState } from 'react';
import { handoffEventSchema, type HandoffConversation, type HandoffMessage, type HandoffTicket } from '../../shared/handoff';
import { readHandoffConversation } from './handoff-client';

const ticketStateOrder: Record<HandoffTicket['state'], number> = { waiting: 0, in_progress: 1, closed: 2 };
const emptyMessages: readonly HandoffMessage[] = [];
type CurrentConversation =
  | { kind: 'ready'; conversation: HandoffConversation; closeConfirmed: boolean }
  | { kind: 'session_required' };

function latestTicket(current: HandoffTicket, result: HandoffTicket) {
  return ticketStateOrder[result.state] >= ticketStateOrder[current.state] ? result : current;
}

function mergeMessage(conversation: HandoffConversation, message: HandoffMessage) {
  if (conversation.ticket?.ticketId !== message.ticketId ||
    conversation.messages.some((saved) => saved.messageId === message.messageId)) return conversation;
  const messages = [...conversation.messages, message].sort((left, right) => left.sequence - right.sequence);
  return { ...conversation, messages };
}

function parseEvent(payload: string) {
  try {
    return handoffEventSchema.safeParse(JSON.parse(payload)).data;
  } catch {
    return undefined;
  }
}

/** 订阅属于当前有效会话的工单。加载快照后订阅，浏览器以 Last-Event-ID 接续普通断线。 */
export function useHandoffConversation() {
  const [current, setCurrent] = useState<CurrentConversation | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);
  const [refreshVersion, setRefreshVersion] = useState(0);
  const refresh = useCallback(() => setRefreshVersion((previous) => previous + 1), []);

  useEffect(() => {
    const controller = new AbortController();
    let source: EventSource | undefined;

    async function connect() {
      try {
        const result = await readHandoffConversation(controller.signal);
        if (controller.signal.aborted) return;
        setCurrent(result.kind === 'ready'
          ? { ...result, closeConfirmed: result.conversation.ticket?.state === 'closed' }
          : result);
        setLoadFailed(false);
        setReconnecting(false);
        if (result.kind === 'session_required') return;

        let cursor = result.conversation.cursor;
        const subscription = new EventSource(`/api/handoff/events?cursor=${cursor}`);
        source = subscription;
        subscription.addEventListener('open', () => {
          if (!controller.signal.aborted) setReconnecting(false);
        });
        subscription.addEventListener('error', () => {
          if (controller.signal.aborted) return;
          if (subscription.readyState === subscription.CLOSED) {
            // EventSource 不暴露失败响应状态，刷新前先移除可能已经失效的快照。
            setCurrent(null);
            setReconnecting(false);
            setLoadFailed(true);
          } else {
            setReconnecting(true);
          }
        });
        subscription.addEventListener('message', (message: MessageEvent<string>) => {
          if (controller.signal.aborted) return;
          const event = parseEvent(message.data);
          if (!event) return;
          if (event.type === 'terminal' || event.type === 'reset') {
            subscription.close();
            if (event.type === 'terminal') {
              setCurrent({ kind: 'session_required' });
              setReconnecting(false);
            } else {
              refresh();
            }
            return;
          }
          if (event.sequence <= cursor) return;
          cursor = event.sequence;
          if (event.type === 'message') {
            acceptMessage(event.message);
            return;
          }
          setCurrent((value) => {
            if (value?.kind !== 'ready') return value;
            const previous = value.conversation.ticket;
            const sameTicket = previous?.ticketId === event.ticket.ticketId;
            const ticket = sameTicket ? latestTicket(previous, event.ticket) : event.ticket;
            const messages = sameTicket ? value.conversation.messages : [];
            return {
              kind: 'ready', conversation: { ...value.conversation, ticket, messages },
              closeConfirmed: event.ticket.state === 'closed' || (sameTicket && value.closeConfirmed)
            };
          });
        });
      } catch {
        if (!controller.signal.aborted) setLoadFailed(true);
      }
    }

    void connect();
    return () => {
      controller.abort();
      source?.close();
    };
  }, [refresh, refreshVersion]);

  /** HTTP 回执单独更新本工单，较晚到达的回执不能覆盖 SSE 的较新状态。 */
  function applyTicketAction(ticket: HandoffTicket) {
    setCurrent((value) => {
      if (value?.kind !== 'ready' || value.conversation.ticket?.ticketId !== ticket.ticketId) return value;
      const next = latestTicket(value.conversation.ticket, ticket);
      return { ...value, conversation: { ...value.conversation, ticket: next } };
    });
  }

  /** 本端的写入响应与对端的 SSE 事件共用合并入口，且始终显示服务端正文。 */
  function acceptMessage(message: HandoffMessage) {
    setCurrent((value) => {
      if (value?.kind !== 'ready') return value;
      const conversation = mergeMessage(value.conversation, message);
      return conversation === value.conversation ? value : { ...value, conversation };
    });
  }

  return {
    ticket: current?.kind === 'ready' ? current.conversation.ticket : null,
    messages: current?.kind === 'ready' ? current.conversation.messages : emptyMessages,
    // HTTP 动作可以先锁住输入。只有有序事件或快照能确认结束提示前的消息已读到。
    closeConfirmed: current?.kind === 'ready' && current.closeConfirmed,
    sessionRequired: current?.kind === 'session_required',
    loading: !current && !loadFailed,
    loadFailed,
    reconnecting,
    refresh,
    applyTicketAction,
    acceptMessage
  };
}
