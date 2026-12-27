import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { PurchaseTarget } from '../../shared/purchases.js';
import type { FlowProgress, FlowProgressStore } from '../flows/runner.js';

export interface ReturnProgress extends FlowProgress {
  interactionId: string;
  itemId: string | null;
  tokenHash: string | null;
  reason: 'no_reason' | null;
  condition: 'complete' | null;
  manualReason: ManualReturnReason | null;
  paused: boolean;
}

export type ManualReturnReason = 'quality' | 'other';

type ReturnTransition =
  | { step: 'reason'; target: PurchaseTarget }
  | { step: 'declaration'; collectedCondition?: 'complete' | null }
  | { step: 'confirmation'; tokenHash: string; expiresAt: number };

export interface ReturnStore extends FlowProgressStore {
  find: (visitorId: string) => ReturnProgress | null;
  startForItem: (visitorId: string, target: PurchaseTarget, now: number) => boolean;
  /** 仅推进匹配旧交互的步骤，写入摘要与轮换交互标识在同一条 SQL 中完成。 */
  advance: (progress: FlowProgress, next: ReturnTransition, now: number) => void;
  /** 记住需要人工协助的原因，同时保留当前按钮用于重新选择。 */
  selectManualReason: (progress: FlowProgress, reason: ManualReturnReason) => boolean;
  /** 拒绝让旧按钮取消新的草稿。 */
  cancelCurrent: (progress: FlowProgress, now: number) => boolean;
}

export function createReturnStore(db: DatabaseSync): ReturnStore {
  const read = db.prepare('SELECT * FROM return_flows WHERE visitor_id = ?');
  const remove = db.prepare('DELETE FROM return_flows WHERE visitor_id = ? AND paused_handoff_id IS NULL');
  // 确认和聊天动作可能并发，检查结果未知的授权与草稿写入共用同一条 SQL。
  const canReplace = `paused_handoff_id IS NULL AND NOT EXISTS (
    SELECT 1 FROM return_authorizations
    WHERE confirmation_id = return_flows.confirmation_id AND revoked_at IS NULL AND expires_at > ?
  )`;
  const start = db.prepare(`
    INSERT INTO return_flows (visitor_id, order_id, item_id, step, interaction_id, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(visitor_id) DO NOTHING
  `);
  const advance = db.prepare(`
    UPDATE return_flows
    SET step = ?, interaction_id = ?, order_id = COALESCE(?, order_id), item_id = COALESCE(?, item_id),
        reason = ?, condition = ?, manual_reason = NULL, token_hash = ?,
        confirmation_id = ?, expires_at = ?, updated_at = ?, needs_review = 0
    WHERE visitor_id = ? AND step = ? AND interaction_id = ? AND ${canReplace}
  `);
  const removeCurrent = db.prepare(`
    DELETE FROM return_flows WHERE visitor_id = ? AND interaction_id = ? AND ${canReplace}
  `);
  const selectManualReason = db.prepare(`
    UPDATE return_flows SET manual_reason = ?
    WHERE visitor_id = ? AND step = 'reason' AND interaction_id = ? AND paused_handoff_id IS NULL
  `);
  return {
    start({ visitorId, orderId, now }) {
      const interactionId = randomUUID();
      return start.run(visitorId, orderId, null, 'order', interactionId, now).changes ? interactionId : '';
    },
    startForItem(visitorId, target, now) {
      return start.run(visitorId, target.orderId, target.itemId, 'reason', randomUUID(), now).changes !== 0;
    },
    find(visitorId) {
      const row = read.get(visitorId);
      return row ? {
        visitorId,
        orderId: String(row.order_id),
        itemId: row.item_id === null ? null : String(row.item_id),
        step: String(row.step),
        interactionId: String(row.interaction_id),
        tokenHash: row.token_hash === null ? null : String(row.token_hash),
        reason: row.reason === 'no_reason' ? row.reason : null,
        condition: row.condition === 'complete' ? row.condition : null,
        manualReason: row.manual_reason === 'quality' || row.manual_reason === 'other' ? row.manual_reason : null,
        paused: row.paused_handoff_id !== null,
        confirmationId: row.confirmation_id === null ? null : String(row.confirmation_id),
        expiresAt: row.expires_at === null ? null : Number(row.expires_at)
      } : null;
    },
    rotateInteraction(visitorId, now) {
      const interactionId = randomUUID();
      const result = db.prepare(
        'UPDATE return_flows SET interaction_id = ?, updated_at = ? WHERE visitor_id = ? AND paused_handoff_id IS NULL'
      ).run(interactionId, now, visitorId);
      return result.changes === 0 ? null : interactionId;
    },
    clear(visitorId) {
      remove.run(visitorId);
    },
    cancel(visitorId) {
      return remove.run(visitorId).changes !== 0;
    },
    advance(progress, next, now) {
      const confirmation = next.step === 'confirmation' ? next : undefined;
      const target = next.step === 'reason' ? next.target : undefined;
      const collected = next.step === 'declaration' ? next.collectedCondition : null;
      advance.run(
        next.step,
        randomUUID(),
        target?.orderId ?? null,
        target?.itemId ?? null,
        next.step === 'reason' ? null : 'no_reason',
        confirmation ? 'complete' : collected ?? null,
        confirmation?.tokenHash ?? null,
        confirmation ? randomUUID() : null,
        confirmation?.expiresAt ?? null,
        now,
        progress.visitorId, progress.step, progress.interactionId, now
      );
    },
    cancelCurrent(progress, now) {
      return removeCurrent.run(progress.visitorId, progress.interactionId, now).changes !== 0;
    },
    selectManualReason(progress, reason) {
      return selectManualReason.run(reason, progress.visitorId, progress.interactionId).changes !== 0;
    }
  };
}
