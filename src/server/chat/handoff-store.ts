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
    active(visitorId: string) {
      const row = open.get(visitorId);
      return row ? publicTicket(row) : null;
    },
    find(visitorId: string, id: string) {
      const row = byId.get(visitorId, id);
      return row ? publicTicket(row) : null;
    },
    /** 迁移与重试都在事务内检查归属和前置状态，时间点只写入一次。 */
    act(visitorId: string, id: string, action: 'claim' | 'close' | 'withdraw', now: number) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const row = byId.get(visitorId, id);
        if (!row) {
          db.exec('COMMIT');
          return { outcome: 'not_found' as const };
        }
        const state = String(row.state);
        const repeat = action === 'claim' ? state === 'in_progress' : state === 'closed' && row.close_reason === (action === 'close' ? 'demo_completed' : 'visitor_withdrew');
        if (!repeat) {
          const allowed = action === 'claim' ? state === 'waiting' : action === 'close' ? state === 'in_progress' : state === 'waiting' || state === 'in_progress';
          if (!allowed) {
            db.exec('COMMIT');
            return { outcome: 'conflict' as const };
          }
          if (action === 'claim') {
            db.prepare("UPDATE handoff_tickets SET state = 'in_progress', claimed_at = ? WHERE visitor_id = ? AND ticket_id = ? AND state = 'waiting'").run(now, visitorId, id);
          } else if (action === 'close') {
            db.prepare("UPDATE handoff_tickets SET state = 'closed', close_reason = 'demo_completed', closed_at = ? WHERE visitor_id = ? AND ticket_id = ? AND state = 'in_progress'").run(now, visitorId, id);
          } else {
            db.prepare("UPDATE handoff_tickets SET state = 'closed', close_reason = 'visitor_withdrew', closed_at = ? WHERE visitor_id = ? AND ticket_id = ? AND state IN ('waiting', 'in_progress')").run(now, visitorId, id);
          }
        }
        const ticket = publicTicket(byId.get(visitorId, id)!);
        db.exec('COMMIT');
        return { outcome: 'ok' as const, ticket };
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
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
