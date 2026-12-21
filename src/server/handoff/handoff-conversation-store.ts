import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  handoffMessageSchema,
  handoffTicketSchema,
  type HandoffConversation,
  type HandoffEvent,
  type HandoffMessageHistory,
  type HandoffSender,
  type HandoffSendMessage,
  type HandoffTicket
} from '../../shared/handoff.js';
import { redactPolicyText } from '../guardrails/redact.js';

const RECENT_MESSAGE_LIMIT = 50;
const EVENT_BATCH_SIZE = 100;

function publicMessage(row: Record<string, unknown>) {
  return handoffMessageSchema.parse({
    messageId: row.message_id,
    ticketId: row.ticket_id,
    sender: row.sender,
    text: row.text,
    sequence: row.sequence,
    sentAt: row.sent_at
  });
}

export function createHandoffConversationStore(
  db: DatabaseSync,
  tickets: {
    current: (visitorId: string) => HandoffTicket | null;
    find: (visitorId: string, ticketId: string) => HandoffTicket | null;
  }
) {
  const cursorQuery = db.prepare('SELECT COALESCE(MAX(sequence), 0) AS cursor FROM handoff_events WHERE visitor_id = ?');
  const recentMessages = db.prepare('SELECT * FROM handoff_messages WHERE ticket_id = ? ORDER BY sequence DESC LIMIT ?');
  const messagesBefore = db.prepare(`
    SELECT * FROM handoff_messages WHERE ticket_id = ? AND sequence < ? ORDER BY sequence DESC LIMIT ?
  `);
  const insertTicketEvent = db.prepare(`
    INSERT INTO handoff_events (visitor_id, sequence, ticket_id, ticket_snapshot) VALUES (?, ?, ?, ?)
  `);
  const findMessage = db.prepare('SELECT * FROM handoff_messages WHERE ticket_id = ? AND sender = ? AND client_message_id = ?');
  const insertMessage = db.prepare(`
    INSERT INTO handoff_messages (message_id, ticket_id, sender, client_message_id, text, sequence, sent_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  const insertMessageEvent = db.prepare(`
    INSERT INTO handoff_events (visitor_id, sequence, ticket_id, message_id) VALUES (?, ?, ?, ?)
  `);
  const readEvents = db.prepare(`
    SELECT e.sequence AS event_sequence, e.ticket_snapshot,
      m.message_id, m.ticket_id, m.sender, m.text, m.sequence, m.sent_at
    FROM handoff_events e LEFT JOIN handoff_messages m ON m.message_id = e.message_id
    WHERE e.visitor_id = ? AND e.sequence > ? ORDER BY e.sequence LIMIT ?
  `);
  const subscribers = new Map<string, Set<() => void>>();

  function cursor(visitorId: string): number {
    return Number(cursorQuery.get(visitorId)!.cursor);
  }

  function notify(visitorId: string): void {
    // 事务提交后只排队唤醒，订阅者的响应速度和失败不会改变写入结果。
    for (const wake of subscribers.get(visitorId) ?? []) queueMicrotask(wake);
  }

  return {
    cursor,
    notify,
    /** 消息查询始终先验证对应工单属于访客。游标前取一页，页内沿保存顺序返回。 */
    messageHistory(visitorId: string, ticketId: string, before?: number): HandoffMessageHistory | null {
      if (!tickets.find(visitorId, ticketId)) return null;
      const rows = before === undefined
        ? recentMessages.all(ticketId, RECENT_MESSAGE_LIMIT + 1)
        : messagesBefore.all(ticketId, before, RECENT_MESSAGE_LIMIT + 1);
      const messages = rows.slice(0, RECENT_MESSAGE_LIMIT).reverse().map(publicMessage);
      return {
        messages,
        nextCursor: rows.length > RECENT_MESSAGE_LIMIT ? messages[0]!.sequence : null
      };
    },
    /** 订阅用于唤醒，连接只从持久游标读取已提交事件。返回函数释放监听。 */
    subscribe(visitorId: string, listener: () => void): () => void {
      const listeners = subscribers.get(visitorId) ?? new Set<() => void>();
      listeners.add(listener);
      subscribers.set(visitorId, listeners);
      return () => {
        if (listeners.delete(listener) && listeners.size === 0) subscribers.delete(visitorId);
      };
    },
    eventsAfter(visitorId: string, after: number): Array<Extract<HandoffEvent, { sequence: number }>> {
      return readEvents.all(visitorId, after, EVENT_BATCH_SIZE).map((row) => {
        const sequence = Number(row.event_sequence);
        if (typeof row.ticket_snapshot === 'string') {
          return { type: 'ticket', sequence, ticket: handoffTicketSchema.parse(JSON.parse(row.ticket_snapshot)) };
        }
        return { type: 'message', sequence, message: publicMessage(row) };
      });
    },
    /** 调用方已持有写事务，避免工单迁移成功却无法向连接补发。 */
    recordTicket(visitorId: string, ticket: HandoffTicket): void {
      insertTicketEvent.run(visitorId, cursor(visitorId) + 1, ticket.ticketId, JSON.stringify(ticket));
    },
    /** 同时校验归属、重复发送及接单状态，消息和可重放事件一起写入。 */
    send(visitorId: string, ticketId: string, sender: HandoffSender, input: HandoffSendMessage, sentAt: number) {
      const text = redactPolicyText(input.text);
      db.exec('BEGIN IMMEDIATE');
      try {
        const ticket = tickets.find(visitorId, ticketId);
        if (!ticket) {
          db.exec('COMMIT');
          return { outcome: 'not_found' as const };
        }

        // 即使已经结束，允许重试已落盘的原请求。原文不入库，等价性根据脱敏文本判断。
        const existing = findMessage.get(ticketId, sender, input.clientMessageId);
        if (existing) {
          const message = publicMessage(existing);
          db.exec('COMMIT');
          return message.text === text
            ? { outcome: 'ok' as const, message }
            : { outcome: 'client_message_conflict' as const };
        }
        if (ticket.state !== 'in_progress') {
          db.exec('COMMIT');
          return { outcome: 'ticket_not_in_progress' as const };
        }

        const sequence = cursor(visitorId) + 1;
        const messageId = randomUUID();
        insertMessage.run(messageId, ticketId, sender, input.clientMessageId, text, sequence, sentAt);
        insertMessageEvent.run(visitorId, sequence, ticketId, messageId);
        db.exec('COMMIT');
        notify(visitorId);
        return { outcome: 'ok' as const, message: { messageId, ticketId, sender, text, sequence, sentAt } };
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    /** 工单、消息和游标来自同一个 SQLite 读视图。 */
    snapshot(visitorId: string): HandoffConversation {
      db.exec('BEGIN');
      try {
        const ticket = tickets.current(visitorId);
        const messages = ticket
          ? recentMessages.all(ticket.ticketId, RECENT_MESSAGE_LIMIT).reverse().map(publicMessage)
          : [];
        const eventCursor = cursor(visitorId);
        db.exec('COMMIT');
        return { ticket, messages, cursor: eventCursor };
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    }
  };
}
