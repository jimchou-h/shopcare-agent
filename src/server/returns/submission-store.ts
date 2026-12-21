import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { ReturnDelegation, ReturnToolResult } from '../orders-mcp/return-tool.js';
import { checkReturnOrder } from './eligibility.js';

export type ReturnOperationBinding = Pick<ReturnDelegation, 'visitorId' | 'orderId' | 'operationId' | 'fingerprint'>;

type AuthorizationResult =
  | { status: 'authorized'; binding: ReturnOperationBinding }
  | { status: 'rejected'; reason: 'session_required' | 'confirmation_unavailable' | 'handoff_active' };

type ReturnRecovery =
  | { status: 'submitted'; applicationId: string }
  | { status: 'pending'; confirmationId: string }
  | { status: 'ineligible'; reason: NonNullable<ReturnType<typeof checkReturnOrder>> };

interface AuthorizationInput {
  tokenHash: string;
  confirmationId: string;
  now: () => number;
}

export interface ReturnSubmissionStore {
  /** 仅原有效会话可回读持久回执，申请期限和当前办理状态不影响只读结果。 */
  findReceipt: (tokenHash: string, now: number, applicationId: string) => string | null;
  /** 区分已写入回执与待核对确认。换货已提交时，只结束仍匹配原确认的退货草稿。 */
  recover: (tokenHash: string, now: number) => ReturnRecovery | null;
  /**
   * 从当前同源顾客的确认中确定唯一操作。授权事务应在向工具发请求前结束；
   * 任一待授权字段变化都会要求新的确认。
   */
  authorize: (input: AuthorizationInput) => AuthorizationResult;
  /**
   * 按已经校验的短期写委托提交。首次写入和唯一业务回执在同一 SQLite 事务中完成。
   * 现有回执在有效原会话内可重复读取。
   */
  submit: (delegation: ReturnDelegation, now: () => number) => ReturnToolResult;
}

export function createReturnSubmissionStore(db: DatabaseSync): ReturnSubmissionStore {
  const activeSession = db.prepare(`
    SELECT visitor_id, order_id FROM demo_sessions WHERE token_hash = ? AND expires_at > ?
  `);
  const activeHandoff = db.prepare(`
    SELECT 1 FROM handoff_tickets WHERE visitor_id = ? AND state IN ('waiting', 'in_progress')
  `);
  const activeSummary = db.prepare(`
    SELECT expires_at, paused_handoff_id FROM return_flows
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
  const submissionForSession = db.prepare(`
    SELECT application.application_id, authorization.confirmation_id, session.visitor_id, session.order_id,
      demo_order.status, demo_order.signed_at,
      EXISTS (SELECT 1 FROM exchange_applications WHERE order_id = session.order_id) AS has_exchange
    FROM demo_sessions session
    JOIN demo_orders demo_order ON demo_order.order_id = session.order_id AND demo_order.visitor_id = session.visitor_id
    JOIN return_authorizations authorization ON authorization.token_hash = session.token_hash
      AND authorization.order_id = session.order_id AND authorization.visitor_id = session.visitor_id
    LEFT JOIN return_applications application ON application.operation_id = authorization.operation_id
      AND application.order_id = session.order_id AND application.visitor_id = session.visitor_id
    LEFT JOIN return_flows flow ON flow.confirmation_id = authorization.confirmation_id
      AND flow.order_id = session.order_id AND flow.visitor_id = session.visitor_id AND flow.token_hash = session.token_hash
    WHERE session.token_hash = ? AND session.expires_at > ?
      AND (? IS NULL OR application.application_id = ?)
      AND (application.application_id IS NOT NULL OR (
        flow.step = 'confirmation' AND flow.paused_handoff_id IS NULL AND authorization.expires_at > ?
      ))
    ORDER BY application.application_id IS NULL
    LIMIT 1
  `);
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
  // 已提交换货使本订单的退货无法首次写入。只清除仍属于此次确认且未暂停的草稿。
  const clearConflictedSummary = db.prepare(`
    DELETE FROM return_flows
    WHERE visitor_id = ? AND order_id = ? AND token_hash = ? AND confirmation_id = ?
      AND paused_handoff_id IS NULL
      AND EXISTS (SELECT 1 FROM exchange_applications WHERE order_id = return_flows.order_id)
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

  return {
    findReceipt(tokenHash, now, applicationId) {
      const row = submissionForSession.get(tokenHash, now, applicationId, applicationId, now);
      return row ? String(row.application_id) : null;
    },
    recover(tokenHash, now) {
      const row = submissionForSession.get(tokenHash, now, null, null, now);
      if (!row) return null;
      if (row.application_id !== null) return { status: 'submitted', applicationId: String(row.application_id) };
      // 已写入的回执优先回读，未写入的原确认仍须满足当前订单资格。
      const hasExchange = Boolean(row.has_exchange);
      const denial = checkReturnOrder({
        status: String(row.status),
        signedAt: row.signed_at === null ? null : Number(row.signed_at)
      }, now, hasExchange);
      if (hasExchange) {
        clearConflictedSummary.run(String(row.visitor_id), String(row.order_id), tokenHash, String(row.confirmation_id));
      }
      return denial
        ? { status: 'ineligible', reason: denial }
        : { status: 'pending', confirmationId: String(row.confirmation_id) };
    },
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
        if (summary?.paused_handoff_id) return { status: 'rejected', reason: 'handoff_active' };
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
        if (summary?.paused_handoff_id) return { resultCode: 'handoff_active' };
        if (!summary || Number(summary.expires_at) !== Number(authorization.expires_at)) {
          return { resultCode: 'confirmation_unavailable' };
        }

        const order = orderState.get(orderId, visitorId);
        if (!order) return { resultCode: 'confirmation_unavailable' };
        const hasExchange = Boolean(exchangeForOrder.get(orderId));
        const denial = checkReturnOrder({
          status: String(order.status),
          signedAt: order.signed_at === null ? null : Number(order.signed_at)
        }, now, hasExchange);
        if (hasExchange) clearConflictedSummary.run(visitorId, orderId, tokenHash, confirmationId);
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
