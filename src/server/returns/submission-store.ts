import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import type { OrderItem } from '../../shared/orders.js';
import type { PurchaseTarget } from '../../shared/purchases.js';
import type { ReturnDelegation, ReturnToolResult } from '../orders-mcp/return-tool.js';
import { checkReturnOrder } from './eligibility.js';

export type ReturnOperationBinding = Pick<ReturnDelegation, 'visitorId' | 'orderId' | 'itemId' | 'operationId' | 'fingerprint'>;

interface ReturnReceipt {
  applicationId: string;
  orderId: string;
  item: OrderItem;
}

type AuthorizationResult =
  | { status: 'authorized'; binding: ReturnOperationBinding }
  | { status: 'rejected'; reason: 'session_required' | 'confirmation_unavailable' | 'handoff_active' };

type ReturnRecovery =
  | ({ status: 'submitted' } & ReturnReceipt)
  | { status: 'pending'; confirmationId: string; orderId: string; item: OrderItem }
  | { status: 'ineligible'; reason: NonNullable<ReturnType<typeof checkReturnOrder>> };

interface AuthorizationInput {
  tokenHash: string;
  confirmationId: string;
  now: () => number;
}

export interface ReturnSubmissionStore {
  /** 仅原有效会话可回读持久回执，申请期限和当前办理状态不影响只读结果。 */
  findReceipt: (tokenHash: string, now: number, applicationId: string) => ReturnReceipt | null;
  findReceiptForItem: (
    tokenHash: string, now: number, target: PurchaseTarget
  ) => ReturnReceipt | null;
  /** 当前草稿优先。只有没有进行中的办理时才查看最近完成的申请。 */
  recover: (tokenHash: string, now: number) => ReturnRecovery | null;
  authorize: (input: AuthorizationInput) => AuthorizationResult;
  /** 写锁内再次核对委托、授权、明细归属、资格及同明细冲突。 */
  submit: (delegation: ReturnDelegation, now: () => number) => ReturnToolResult;
}

type Row = Record<string, SQLOutputValue>;

function receiptFrom(row: Row | undefined): ReturnReceipt | null {
  if (!row) return null;
  return {
    applicationId: String(row.application_id),
    orderId: String(row.order_id),
    item: itemFrom(row)
  };
}

function itemFrom(row: Row): OrderItem {
  return {
    itemId: String(row.item_id),
    skuId: row.sku_id === null ? null : String(row.sku_id),
    productName: String(row.product_name),
    lineNumber: Number(row.line_number)
  };
}
function authorizationFingerprint(
  operationId: string, confirmationId: string, visitorId: string, orderId: string,
  tokenHash: string, expiresAt: number, itemId?: string
): string {
  const target = itemId === undefined ? [orderId] : [orderId, itemId];
  return createHash('sha256')
    .update(JSON.stringify([operationId, confirmationId, visitorId, ...target, tokenHash, 'no_reason', 'complete', expiresAt]))
    .digest('hex');
}

/** 待核实的授权只在持久终态出现后才解除，截止时间只控制首次写入权限。 */
export const liveReturnAuthorization = `EXISTS (
  SELECT 1 FROM return_authorizations w
  WHERE w.confirmation_id = f.confirmation_id AND w.visitor_id = f.visitor_id
    AND w.order_id = f.order_id AND w.item_id = f.item_id AND w.token_hash = f.token_hash
    AND w.revoked_at IS NULL
)`;

export function createReturnSubmissionStore(db: DatabaseSync): ReturnSubmissionStore {
  const activeSession = db.prepare('SELECT visitor_id FROM demo_sessions WHERE token_hash = ? AND expires_at > ?');
  const activeHandoff = db.prepare(`
    SELECT 1 FROM handoff_tickets WHERE visitor_id = ? AND state IN ('waiting', 'in_progress')
  `);
  const activeSummary = db.prepare(`
    SELECT f.order_id, f.item_id, f.expires_at, f.paused_handoff_id
    FROM return_flows f
    JOIN demo_orders o ON o.order_id = f.order_id AND o.visitor_id = f.visitor_id
    JOIN demo_order_items i ON i.order_id = f.order_id AND i.item_id = f.item_id
    WHERE f.confirmation_id = ? AND f.token_hash = ? AND f.visitor_id = ?
      AND f.step = 'confirmation' AND f.reason = 'no_reason' AND f.condition = 'complete' AND f.needs_review = 0
  `);
  const previousAuthorization = db.prepare(`
    SELECT operation_id, order_id, item_id, fingerprint, revoked_at FROM return_authorizations
    WHERE confirmation_id = ? AND token_hash = ? AND visitor_id = ?
  `);
  const insertAuthorization = db.prepare(`
    INSERT INTO return_authorizations
      (operation_id, confirmation_id, visitor_id, order_id, item_id, token_hash, reason, condition, expires_at, fingerprint)
    VALUES (?, ?, ?, ?, ?, ?, 'no_reason', 'complete', ?, ?)
  `);
  const boundAuthorization = db.prepare(`
    SELECT confirmation_id, item_id, token_hash, expires_at, revoked_at FROM return_authorizations
    WHERE operation_id = ? AND visitor_id = ? AND order_id = ? AND fingerprint = ?
  `);
  const applicationForOperation = db.prepare(`
    SELECT application_id FROM return_applications WHERE operation_id = ? AND visitor_id = ? AND order_id = ? AND item_id = ?
  `);
  const receipt = `
    SELECT a.application_id, a.order_id, a.item_id, i.sku_id, i.product_name, i.line_number
    FROM demo_sessions s
    JOIN return_authorizations w ON w.token_hash = s.token_hash AND w.visitor_id = s.visitor_id
    JOIN return_applications a ON a.operation_id = w.operation_id AND a.visitor_id = w.visitor_id
      AND a.order_id = w.order_id AND a.item_id = w.item_id
    JOIN demo_order_items i ON i.order_id = a.order_id AND i.item_id = a.item_id
    WHERE s.token_hash = ? AND s.expires_at > ?
  `;
  const receiptById = db.prepare(`${receipt} AND a.application_id = ?`);
  const receiptByItem = db.prepare(`${receipt} AND a.order_id = ? AND a.item_id = ?`);
  const latestReceipt = db.prepare(`${receipt} ORDER BY a.created_at DESC, a.rowid DESC LIMIT 1`);
  const currentFlow = db.prepare(`
    SELECT f.order_id, f.item_id, f.confirmation_id, f.expires_at, o.status, o.signed_at, i.sku_id, i.product_name, i.line_number,
      EXISTS (SELECT 1 FROM exchange_applications e WHERE e.order_id = f.order_id AND e.item_id = f.item_id) AS has_exchange,
      (${liveReturnAuthorization} AND f.token_hash = s.token_hash AND f.step = 'confirmation' AND f.paused_handoff_id IS NULL) AS pending
    FROM demo_sessions s
    JOIN return_flows f ON f.visitor_id = s.visitor_id
    JOIN demo_orders o ON o.order_id = f.order_id AND o.visitor_id = f.visitor_id
    LEFT JOIN demo_order_items i ON i.order_id = f.order_id AND i.item_id = f.item_id
    WHERE s.token_hash = ? AND s.expires_at > ?
  `);
  const applicationForItem = db.prepare('SELECT 1 FROM return_applications WHERE order_id = ? AND item_id = ?');
  const exchangeForItem = db.prepare('SELECT 1 FROM exchange_applications WHERE order_id = ? AND item_id = ?');
  const orderState = db.prepare(`
    SELECT o.status, o.signed_at FROM demo_orders o JOIN demo_order_items i USING (order_id)
    WHERE o.order_id = ? AND i.item_id = ? AND o.visitor_id = ?
  `);
  const insertApplication = db.prepare(`
    INSERT INTO return_applications (application_id, operation_id, visitor_id, order_id, item_id, status, created_at)
    VALUES (?, ?, ?, ?, ?, 'submitted', ?)
  `);
  const clearSummary = db.prepare(`
    DELETE FROM return_flows WHERE visitor_id = ? AND confirmation_id = ? AND order_id = ? AND item_id = ?
  `);
  const clearConflictedSummary = db.prepare(`
    DELETE FROM return_flows
    WHERE visitor_id = ? AND order_id = ? AND item_id = ? AND token_hash = ? AND confirmation_id = ?
      AND paused_handoff_id IS NULL
      AND EXISTS (
        SELECT 1 FROM exchange_applications e WHERE e.order_id = return_flows.order_id AND e.item_id = return_flows.item_id
      )
      AND NOT EXISTS (
        SELECT 1 FROM handoff_tickets WHERE visitor_id = return_flows.visitor_id AND state IN ('waiting', 'in_progress')
      )
  `);

  function write<T>(execute: () => T): T {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = execute();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function eligibility(row: Row, now: number, hasExchange: boolean) {
    return checkReturnOrder({
      status: String(row.status),
      signedAt: row.signed_at === null ? null : Number(row.signed_at)
    }, now, hasExchange);
  }

  return {
    findReceipt(tokenHash, now, applicationId) {
      return receiptFrom(receiptById.get(tokenHash, now, applicationId));
    },
    findReceiptForItem(tokenHash, now, target) {
      return receiptFrom(receiptByItem.get(tokenHash, now, target.orderId, target.itemId));
    },
    recover(tokenHash, now) {
      const flow = currentFlow.get(tokenHash, now);
      if (!flow) {
        const completed = receiptFrom(latestReceipt.get(tokenHash, now));
        return completed ? { status: 'submitted', ...completed } : null;
      }
      if (!flow.pending) return null;
      const orderId = String(flow.order_id);
      const itemId = String(flow.item_id);
      const confirmationId = String(flow.confirmation_id);
      const completed = receiptFrom(receiptByItem.get(tokenHash, now, orderId, itemId));
      if (completed) return { status: 'submitted', ...completed };
      const hasExchange = Boolean(flow.has_exchange);
      const denial = eligibility(flow, now, hasExchange);
      if (hasExchange) {
        const visitorId = activeSession.get(tokenHash, now)?.visitor_id;
        if (visitorId) {
          clearConflictedSummary.run(visitorId, orderId, itemId, tokenHash, confirmationId);
        }
      }
      return denial && (hasExchange || Number(flow.expires_at) > now)
        ? { status: 'ineligible', reason: denial }
        : { status: 'pending', confirmationId, orderId, item: itemFrom(flow) };
    },
    authorize({ tokenHash, confirmationId, now: clock }) {
      return write(() => {
        const unavailable = { status: 'rejected', reason: 'confirmation_unavailable' } as const;
        const now = clock();
        const session = activeSession.get(tokenHash, now);
        if (!session) return { status: 'rejected', reason: 'session_required' };
        const visitorId = String(session.visitor_id);
        const previous = previousAuthorization.get(confirmationId, tokenHash, visitorId);
        const binding = previous ? {
          visitorId,
          orderId: String(previous.order_id),
          itemId: String(previous.item_id),
          operationId: String(previous.operation_id),
          fingerprint: String(previous.fingerprint)
        } : undefined;
        if (binding && applicationForOperation.get(
          binding.operationId, visitorId, binding.orderId, binding.itemId
        )) {
          return { status: 'authorized', binding };
        }
        if (previous && previous.revoked_at !== null) return unavailable;
        if (activeHandoff.get(visitorId)) return { status: 'rejected', reason: 'handoff_active' };
        const summary = activeSummary.get(confirmationId, tokenHash, visitorId);
        if (summary?.paused_handoff_id) return { status: 'rejected', reason: 'handoff_active' };
        if (!summary || (!previous && Number(summary.expires_at) <= now)) return unavailable;
        const orderId = String(summary.order_id);
        const itemId = String(summary.item_id);
        if (binding) {
          return binding.orderId === orderId && binding.itemId === itemId
            ? { status: 'authorized', binding }
            : unavailable;
        }
        const operationId = randomUUID();
        const expiresAt = Number(summary.expires_at);
        const fingerprint = authorizationFingerprint(
          operationId, confirmationId, visitorId, orderId, tokenHash, expiresAt, itemId
        );
        insertAuthorization.run(
          operationId, confirmationId, visitorId, orderId, itemId, tokenHash, expiresAt, fingerprint
        );
        return { status: 'authorized', binding: { visitorId, orderId, itemId, operationId, fingerprint } };
      });
    },
    submit(delegation, clock) {
      const { visitorId, orderId, itemId: delegatedItem, operationId, fingerprint, expiresAt } =
        delegation;
      return write(() => {
        const now = clock();
        if (expiresAt <= now) return { resultCode: 'invalid_delegation' };
        const unavailable = { resultCode: 'confirmation_unavailable' } as const;
        const authorization = boundAuthorization.get(operationId, visitorId, orderId, fingerprint);
        if (!authorization) return unavailable;
        const itemId = String(authorization.item_id);
        const tokenHash = String(authorization.token_hash);
        const confirmationId = String(authorization.confirmation_id);
        const authorizedUntil = Number(authorization.expires_at);
        const expected = authorizationFingerprint(
          operationId, confirmationId, visitorId, orderId, tokenHash, authorizedUntil, delegatedItem
        );
        // 原委托保留原指纹和回读能力。新委托必须精确匹配已授权行。
        if (delegatedItem !== undefined && delegatedItem !== itemId) return unavailable;
        if (delegatedItem === undefined && expected !== fingerprint) return unavailable;
        const session = activeSession.get(tokenHash, now);
        if (session?.visitor_id !== visitorId) return { resultCode: 'session_required' };
        const existing = applicationForOperation.get(operationId, visitorId, orderId, itemId);
        if (existing) return { resultCode: 'submitted', applicationId: String(existing.application_id) };
        if (delegatedItem === undefined ||
            authorization.revoked_at !== null || expected !== fingerprint) return unavailable;
        if (activeHandoff.get(visitorId)) return { resultCode: 'handoff_active' };
        const summary = activeSummary.get(confirmationId, tokenHash, visitorId);
        if (summary?.paused_handoff_id) return { resultCode: 'handoff_active' };
        if (summary?.order_id !== orderId || summary.item_id !== itemId ||
            Number(summary.expires_at) !== authorizedUntil) return unavailable;

        const order = orderState.get(orderId, itemId, visitorId);
        if (!order) return unavailable;
        const hasExchange = Boolean(exchangeForItem.get(orderId, itemId));
        const denial = eligibility(order, now, hasExchange);
        if (hasExchange) {
          clearConflictedSummary.run(visitorId, orderId, itemId, tokenHash, confirmationId);
        }
        if (denial) return { resultCode: denial };
        if (authorizedUntil <= now) return unavailable;
        if (applicationForItem.get(orderId, itemId)) return { resultCode: 'return_exists' };

        // 两类办理在各自的 SQLite 写锁里核对同一明细，只允许一类申请成功。
        const applicationId = `RT-${randomBytes(9).toString('hex').toUpperCase()}`;
        insertApplication.run(applicationId, operationId, visitorId, orderId, itemId, now);
        clearSummary.run(visitorId, confirmationId, orderId, itemId);
        return { resultCode: 'submitted', applicationId };
      });
    }
  };
}
