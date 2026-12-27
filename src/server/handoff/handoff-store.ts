import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { handoffTicketSchema, type HandoffHistory, type HandoffTicket } from '../../shared/handoff.js';
import { evaluateExchangeEligibility, isWithinExchangeWindow } from '../exchange/eligibility.js';
import type { ChatResponse } from '../../shared/chat.js';
import { createHandoffConversationStore } from './handoff-conversation-store.js';

const HISTORY_PAGE_SIZE = 20;
type HandoffFlowKind = NonNullable<HandoffTicket['flowKind']>;

function flowBinding(
  visitorId: string, kind: HandoffFlowKind, flow: Record<string, unknown>, legacyBinding = false
): string {
  const binding = [visitorId, kind, flow.order_id, flow.step, flow.interaction_id, flow.confirmation_id];
  if (kind === 'return') binding.push(flow.manual_reason);
  if ((kind === 'exchange' || kind === 'return') && !legacyBinding) binding.push(flow.item_id);
  return createHash('sha256').update(JSON.stringify(binding)).digest('hex');
}

function flowKind(row: Record<string, unknown>): HandoffTicket['flowKind'] {
  if (row.return_bound === 1) return 'return';
  return row.flow_kind === 'exchange' || row.flow_kind === 'address' ? row.flow_kind : null;
}

function publicTicket(row: Record<string, unknown>): HandoffTicket {
  return handoffTicketSchema.parse({ ticketId: row.ticket_id,
state: row.state,
closeReason: row.close_reason,
    createdAt: row.created_at,
claimedAt: row.claimed_at,
closedAt: row.closed_at,
    flowKind: flowKind(row),
flowStep: row.flow_step });
}

/** 工单归属由服务端访客标识确定；公开结果不含内部绑定。 */
export function createHandoffStore(db: DatabaseSync) {
  const latest = db.prepare('SELECT * FROM handoff_tickets WHERE visitor_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1');
  const byId = db.prepare('SELECT * FROM handoff_tickets WHERE visitor_id = ? AND ticket_id = ?');
  const open = db.prepare("SELECT * FROM handoff_tickets WHERE visitor_id = ? AND state IN ('waiting', 'in_progress')");
  const returnFlow = db.prepare(`
    SELECT order_id, item_id, step, interaction_id, confirmation_id, manual_reason, paused_handoff_id
    FROM return_flows WHERE visitor_id = ?
  `);
  const pauseReturn = db.prepare('UPDATE return_flows SET paused_handoff_id = ? WHERE visitor_id = ?');
  const resumeReturn = db.prepare(`
    UPDATE return_flows SET paused_handoff_id = NULL, interaction_id = ?, updated_at = ?,
      confirmation_id = CASE
        WHEN confirmation_id IS NULL OR EXISTS (
          SELECT 1 FROM return_authorizations WHERE confirmation_id = return_flows.confirmation_id
        ) THEN confirmation_id
        ELSE ?
      END
    WHERE visitor_id = ? AND paused_handoff_id = ?
  `);
  const history = db.prepare(`
    SELECT * FROM handoff_tickets WHERE visitor_id = ? AND state = 'closed'
    ORDER BY created_at DESC, rowid DESC LIMIT ?
  `);
  const historyAnchor = db.prepare(`
    SELECT created_at, rowid AS ticket_order FROM handoff_tickets
    WHERE visitor_id = ? AND ticket_id = ? AND state = 'closed'
  `);
  const historyBefore = db.prepare(`
    SELECT * FROM handoff_tickets WHERE visitor_id = ? AND state = 'closed'
    AND (created_at, rowid) < (?, ?)
    ORDER BY created_at DESC, rowid DESC LIMIT ?
  `);
  function current(visitorId: string) {
    const row = open.get(visitorId) ?? latest.get(visitorId);
    return row ? publicTicket(row) : null;
  }
  function find(visitorId: string, id: string) {
    const row = byId.get(visitorId, id);
    return row ? publicTicket(row) : null;
  }
  const conversation = createHandoffConversationStore(db, { current, find });
  return {
    current,
    find,
    /** 用工单编号定位分页边界。同一创建时刻按数据库写入顺序排列。 */
    history(visitorId: string, before?: string): HandoffHistory | null {
      const anchor = before === undefined ? undefined : historyAnchor.get(visitorId, before);
      if (before !== undefined && !anchor) return null;
      const rows = anchor
        ? historyBefore.all(visitorId, anchor.created_at!, anchor.ticket_order!, HISTORY_PAGE_SIZE + 1)
        : history.all(visitorId, HISTORY_PAGE_SIZE + 1);
      const tickets = rows.slice(0, HISTORY_PAGE_SIZE).map(publicTicket);
      return {
        tickets,
        nextCursor: rows.length > HISTORY_PAGE_SIZE ? tickets[HISTORY_PAGE_SIZE - 1]!.ticketId : null
      };
    },
    messageHistory: conversation.messageHistory,
    sendMessage: conversation.send,
    snapshot: conversation.snapshot,
    eventCursor: conversation.cursor,
    eventsAfter: conversation.eventsAfter,
    subscribe: conversation.subscribe,
    active(visitorId: string) {
      const row = open.get(visitorId);
      return row ? publicTicket(row) : null;
    },
    /** 同一写事务核对绑定并投影恢复结果，防止旧工单推进已替换的流程。 */
    resume(visitorId: string, id: string, now: number, project: (kind: HandoffFlowKind, db: DatabaseSync) => ChatResponse | null) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const ticket = byId.get(visitorId, id);
        if (!ticket) {
          db.exec('COMMIT');
          return { outcome: 'not_found' as const };
        }
        if (ticket.state !== 'closed' || open.get(visitorId)) {
          db.exec('COMMIT');
          return { outcome: 'conflict' as const };
        }
        const kind = flowKind(ticket);
        if (kind === 'return') {
          const flow = returnFlow.get(visitorId);
          const hasPriorBinding = flow?.item_id === 'legacy' &&
            flowBinding(visitorId, kind, flow, true) === ticket.flow_binding;
          if (!flow || flow.paused_handoff_id !== id ||
              (flowBinding(visitorId, kind, flow) !== ticket.flow_binding && !hasPriorBinding)) {
            db.exec('COMMIT');
            return { outcome: 'chat_only' as const };
          }
          // 旧按钮失效。已经授权但尚无结果的提交继续使用原操作编号与确认。
          resumeReturn.run(randomUUID(), now, randomUUID(), visitorId, id);
          const response = project(kind, db);
          if (response?.status !== 'return_flow' || response.outcome === 'notice' || response.outcome === 'session_required') {
            db.exec('ROLLBACK');
            return { outcome: 'needs_review' as const };
          }
          db.exec('COMMIT');
          return { outcome: 'resumed' as const, response };
        }
        if (!kind) {
          db.exec('COMMIT');
          return { outcome: 'chat_only' as const };
        }
        const flow = db.prepare(`SELECT * FROM ${kind === 'exchange' ? 'exchange_flows' : 'address_flows'} WHERE visitor_id = ?`).get(visitorId);
        const hasPriorBinding = kind === 'exchange' && flow?.item_id === 'legacy' &&
          flowBinding(visitorId, kind, flow, true) === ticket.flow_binding;
        if (
          !flow || (flowBinding(visitorId, kind, flow) !== ticket.flow_binding && !hasPriorBinding)
        ) {
          db.exec('COMMIT');
          return { outcome: 'chat_only' as const };
        }
        const completed = kind === 'exchange'
          ? db.prepare(`
              SELECT 1 FROM exchange_applications WHERE visitor_id = ? AND order_id = ? AND item_id = ?
            `)
            .get(visitorId, String(flow.order_id), String(flow.item_id))
          : db.prepare('SELECT 1 FROM address_changes WHERE visitor_id = ? AND order_id = ?').get(visitorId, String(flow.order_id));
        if (completed) {
          db.exec('COMMIT');
          return { outcome: 'chat_only' as const };
        }
        const order = kind === 'address'
          ? db.prepare('SELECT status FROM shipping_orders WHERE order_id = ? AND visitor_id = ?').get(String(flow.order_id), visitorId)
          : db.prepare(`
              SELECT o.signed_at FROM demo_orders o JOIN demo_order_items i USING (order_id)
              WHERE o.order_id = ? AND o.visitor_id = ? AND i.item_id = ? AND o.status = '已签收'
            `).get(String(flow.order_id), visitorId, String(flow.item_id));
        const eligible = kind === 'address'
          ? order?.status === '待发货'
          : Boolean(order && order.signed_at !== null && isWithinExchangeWindow(Number(order.signed_at), now));
        if (!eligible) {
          db.exec('COMMIT');
          return { outcome: 'needs_review' as const };
        }
        if (flow.step === 'confirmation' && !(kind === 'exchange' && flow.needs_review === 1)) {
          const summary = db.prepare(`SELECT * FROM ${kind === 'exchange' ? 'exchange_summaries' : 'address_summaries'} WHERE confirmation_id = ? AND visitor_id = ?`).get(String(flow.confirmation_id), visitorId);
          let valid = Boolean(
            summary && summary.order_id === flow.order_id && summary.consumed_at === null &&
            summary.superseded_at === null &&
            Number(summary.expires_at) === Number(flow.expires_at) && Number(summary.expires_at) > now
          );
          if (valid && kind === 'exchange' && summary && order) {
            valid = summary.item_id === flow.item_id && evaluateExchangeEligibility({
              signedAt: order.signed_at === null ? null : Number(order.signed_at),
              now,
              declaration: {
                itemIntact: Boolean(summary.item_intact),
                accessoriesComplete: Boolean(summary.accessories_complete),
                originalPackaging: Boolean(summary.original_packaging),
                giftComplete: Boolean(summary.gift_complete)
              }
            }).eligible;
          }
          if (!valid) {
            db.exec('COMMIT');
            return { outcome: 'needs_review' as const };
          }
        }
        const response = project(kind, db);
        if (!response || (response.status !== 'exchange_flow' && response.status !== 'address_flow') || (response.outcome !== 'step' && response.outcome !== 'summary')) {
          // 恢复入口可能轮换按钮标识；投影失败时撤销该副作用。
          db.exec('ROLLBACK');
          return { outcome: 'needs_review' as const };
        }
        db.exec('COMMIT');
        return { outcome: 'resumed' as const, response };
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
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
          const waiting = state === 'waiting';
          const inProgress = state === 'in_progress';
          const allowed = (action !== 'close' && waiting) || (action !== 'claim' && inProgress);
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
        if (!repeat) conversation.recordTicket(visitorId, ticket);
        db.exec('COMMIT');
        if (!repeat) conversation.notify(visitorId);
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
        const exchange = db.prepare('SELECT order_id, item_id, step, interaction_id, confirmation_id FROM exchange_flows WHERE visitor_id = ?').get(visitorId);
        const address = exchange ? undefined : db.prepare('SELECT order_id, step, interaction_id, confirmation_id FROM address_flows WHERE visitor_id = ?').get(visitorId);
        const returnDraft = exchange || address ? undefined : returnFlow.get(visitorId);
        const returned = returnDraft;
        const flow = exchange ?? address ?? returned;
        let kind: 'exchange' | 'address' | 'return' | null = null;
        if (exchange) kind = 'exchange';
        else if (address) kind = 'address';
        else if (returned) kind = 'return';
        const binding = flow && kind ? flowBinding(visitorId, kind, flow) : null;
        const id = `HT-${randomBytes(12).toString('hex')}`;
        // 先冻结草稿再写入待接单工单，整笔写入和 MCP 首次提交按锁顺序生效。
        if (returned) pauseReturn.run(id, visitorId);
        db.prepare('INSERT INTO handoff_tickets (ticket_id, visitor_id, order_id, state, created_at, flow_kind, flow_step, flow_binding, return_bound) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(id, visitorId, returned ? String(returned.order_id) : orderId, 'waiting', now, kind === 'return' ? null : kind,
            flow ? String(flow.step) : null, binding, kind === 'return' ? 1 : 0);
        const ticket = publicTicket(byId.get(visitorId, id)!);
        conversation.recordTicket(visitorId, ticket);
        db.exec('COMMIT');
        conversation.notify(visitorId);
        return ticket;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    }
  };
}
export type HandoffStore = ReturnType<typeof createHandoffStore>;
