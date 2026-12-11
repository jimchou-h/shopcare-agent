import { createHash, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { handoffTicketSchema, type HandoffTicket } from '../../shared/handoff.js';

function publicTicket(row: Record<string, unknown>): HandoffTicket {
  return handoffTicketSchema.parse({ ticketId: row.ticket_id, state: row.state, closeReason: row.close_reason,
    createdAt: row.created_at, claimedAt: row.claimed_at, closedAt: row.closed_at,
    flowKind: row.flow_kind, flowStep: row.flow_step });
}

/** 工单归属由服务端访客标识确定；公开结果不含内部绑定。 */
export function createHandoffStore(db: DatabaseSync) {
  const latest = db.prepare('SELECT * FROM handoff_tickets WHERE visitor_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1');
  const byId = db.prepare('SELECT * FROM handoff_tickets WHERE visitor_id = ? AND ticket_id = ?');
  const open = db.prepare("SELECT * FROM handoff_tickets WHERE visitor_id = ? AND state IN ('waiting', 'in_progress')");
  return {
    current(visitorId: string) {
      const row = latest.get(visitorId);
      return row ? publicTicket(row) : null;
    },
    find(visitorId: string, id: string) {
      const row = byId.get(visitorId, id);
      return row ? publicTicket(row) : null;
    },
    create(visitorId: string, orderId: string, now: number): HandoffTicket {
      db.exec('BEGIN IMMEDIATE');
      try {
        const existing = open.get(visitorId);
        if (existing) {
          const ticket = publicTicket(existing);
          db.exec('COMMIT');
          return ticket;
        }
        // 同事务读取原步骤，避免交接绑定并发变化后的流程。
        const exchange = db.prepare('SELECT order_id, step, interaction_id, confirmation_id FROM exchange_flows WHERE visitor_id = ?').get(visitorId);
        const address = exchange ? undefined : db.prepare('SELECT order_id, step, interaction_id, confirmation_id FROM address_flows WHERE visitor_id = ?').get(visitorId);
        const flow = exchange ?? address;
        const kind = exchange ? 'exchange' : address ? 'address' : null;
        const binding = flow ? createHash('sha256').update(JSON.stringify([visitorId, kind, flow.order_id, flow.step, flow.interaction_id, flow.confirmation_id])).digest('hex') : null;
        const id = `HT-${randomBytes(12).toString('hex')}`;
        db.prepare('INSERT INTO handoff_tickets (ticket_id, visitor_id, order_id, state, created_at, flow_kind, flow_step, flow_binding) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
          .run(id, visitorId, orderId, 'waiting', now, kind, flow ? String(flow.step) : null, binding);
        const ticket = publicTicket(byId.get(visitorId, id)!);
        db.exec('COMMIT');
        return ticket;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    }
  };
}
export type HandoffStore = ReturnType<typeof createHandoffStore>;
