import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { ReturnDelegation, ReturnToolResult } from '../orders-mcp/return-tool.js';
import { checkReturnOrder } from './eligibility.js';

export type ReturnOperationBinding = Pick<ReturnDelegation, 'visitorId' | 'orderId' | 'operationId' | 'fingerprint'>;

type AuthorizationResult =
  | { status: 'authorized'; binding: ReturnOperationBinding }
  | { status: 'rejected'; reason: 'session_required' | 'confirmation_unavailable' | 'handoff_active' };

interface AuthorizationInput {
  tokenHash: string;
  confirmationId: string;
  now: () => number;
}

export interface ReturnSubmissionStore {
  /**
   * 从当前同源顾客的确认中确定唯一操作。授权事务应在向工具发请求前结束；
   * 任一待授权字段变化都会要求新的确认。
   */
  authorize(input: AuthorizationInput): AuthorizationResult;
  /**
   * 按已经校验的短期写委托提交。首次写入和唯一业务回执在同一 SQLite 事务中完成。
   * 现有回执在有效原会话内可重复读取。
   */
  submit(delegation: ReturnDelegation, now: () => number): ReturnToolResult;
}

export function createReturnSubmissionStore(db: DatabaseSync): ReturnSubmissionStore {
  const activeSession = db.prepare(`
    SELECT visitor_id, order_id FROM demo_sessions WHERE token_hash = ? AND expires_at > ?
  `);
  const activeHandoff = db.prepare(`
    SELECT 1 FROM handoff_tickets WHERE visitor_id = ? AND state IN ('waiting', 'in_progress')
  `);
  const activeSummary = db.prepare(`
    SELECT expires_at FROM return_flows
    WHERE confirmation_id = ? AND token_hash = ? AND visitor_id = ? AND order_id = ?
      AND step = 'confirmation' AND reason = 'no_reason' AND condition = 'complete'
  `);
  const previousAuthorization = db.prepare(`
    SELECT operation_id, fingerprint FROM return_authorizations
    WHERE confirmation_id = ? AND token_hash = ? AND visitor_id = ? AND order_id = ?
  `);
  const insertAuthorization = db.prepare(`
    INSERT INTO return_authorizations
      (operation_id, confirmation_id, visitor_id, order_id, token_hash, reason, condition, expires_at, fingerprint)
    VALUES (?, ?, ?, ?, ?, 'no_reason', 'complete', ?, ?)
  `);
  const boundAuthorization = db.prepare(`
    SELECT confirmation_id, token_hash, expires_at FROM return_authorizations
    WHERE operation_id = ? AND visitor_id = ? AND order_id = ? AND fingerprint = ?
  `);
  const applicationForOperation = db.prepare('SELECT application_id FROM return_applications WHERE operation_id = ?');
  const applicationForOrder = db.prepare('SELECT 1 FROM return_applications WHERE order_id = ?');
  const exchangeForOrder = db.prepare('SELECT 1 FROM exchange_applications WHERE order_id = ?');
  const orderState = db.prepare('SELECT status, signed_at FROM demo_orders WHERE order_id = ? AND visitor_id = ?');
  const insertApplication = db.prepare(`
    INSERT INTO return_applications (application_id, operation_id, visitor_id, order_id, status, created_at)
    VALUES (?, ?, ?, ?, 'submitted', ?)
  `);
  const clearSummary = db.prepare(`
    DELETE FROM return_flows WHERE visitor_id = ? AND confirmation_id = ?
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

  return {
    authorize({ tokenHash, confirmationId, now: clock }) {
      return write(() => {
        const now = clock();
        const session = activeSession.get(tokenHash, now);
        if (!session) return { status: 'rejected', reason: 'session_required' };
        const visitorId = String(session.visitor_id);
        const orderId = String(session.order_id);
        const previous = previousAuthorization.get(confirmationId, tokenHash, visitorId, orderId);
        if (previous && applicationForOperation.get(String(previous.operation_id))) {
          return {
            status: 'authorized',
            binding: { visitorId, orderId, operationId: String(previous.operation_id), fingerprint: String(previous.fingerprint) }
          };
        }
        if (activeHandoff.get(visitorId)) return { status: 'rejected', reason: 'handoff_active' };
        const summary = activeSummary.get(confirmationId, tokenHash, visitorId, orderId);
        // 已授权操作的真正期限由工具在写入时复核；有效的原操作仍用同一个 ID。
        if (!summary || (!previous && Number(summary.expires_at) <= now)) {
          return { status: 'rejected', reason: 'confirmation_unavailable' };
        }
        if (previous) {
          return {
            status: 'authorized',
            binding: { visitorId, orderId, operationId: String(previous.operation_id), fingerprint: String(previous.fingerprint) }
          };
        }
        const operationId = randomUUID();
        const expiresAt = Number(summary.expires_at);
        // 固定顺序的摘要覆盖会话及申报，工具调用方无法替换已确认的商品条件。
        const fingerprint = createHash('sha256')
          .update(JSON.stringify([operationId, confirmationId, visitorId, orderId, tokenHash, 'no_reason', 'complete', expiresAt]))
          .digest('hex');
        insertAuthorization.run(operationId, confirmationId, visitorId, orderId, tokenHash, expiresAt, fingerprint);
        return { status: 'authorized', binding: { visitorId, orderId, operationId, fingerprint } };
      });
    },
    submit({ visitorId, orderId, operationId, fingerprint, expiresAt }, clock) {
      return write(() => {
        // 排队等待另一个写入方时也可能跨过会话、委托或申请的截止时间。
        const now = clock();
        if (expiresAt <= now) return { resultCode: 'invalid_delegation' };
        const authorization = boundAuthorization.get(operationId, visitorId, orderId, fingerprint);
        if (!authorization) return { resultCode: 'confirmation_unavailable' };
        const tokenHash = String(authorization.token_hash);
        const confirmationId = String(authorization.confirmation_id);
        const session = activeSession.get(tokenHash, now);
        if (!session || session.visitor_id !== visitorId || session.order_id !== orderId) {
          return { resultCode: 'session_required' };
        }

        const existing = applicationForOperation.get(operationId);
        if (existing) return { resultCode: 'submitted', applicationId: String(existing.application_id) };
        if (activeHandoff.get(visitorId)) return { resultCode: 'handoff_active' };
        const summary = activeSummary.get(confirmationId, tokenHash, visitorId, orderId);
        if (!summary || Number(summary.expires_at) !== Number(authorization.expires_at)) {
          return { resultCode: 'confirmation_unavailable' };
        }

        const order = orderState.get(orderId, visitorId);
        if (!order) return { resultCode: 'confirmation_unavailable' };
        const denial = checkReturnOrder({
          status: String(order.status),
          signedAt: order.signed_at === null ? null : Number(order.signed_at)
        }, now, Boolean(exchangeForOrder.get(orderId)));
        if (denial) return { resultCode: denial };
        if (Number(authorization.expires_at) <= now) return { resultCode: 'confirmation_unavailable' };
        if (applicationForOrder.get(orderId)) return { resultCode: 'return_exists' };

        // 两个办理都在各自的写事务中看另一种申请，检查与写入之间不会插入并发事务。
        const applicationId = `RT-${randomBytes(9).toString('hex').toUpperCase()}`;
        insertApplication.run(applicationId, operationId, visitorId, orderId, now);
        clearSummary.run(visitorId, confirmationId);
        return { resultCode: 'submitted', applicationId };
      });
    }
  };
}
