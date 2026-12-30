import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { PurchaseTarget } from '../../shared/purchases.js';
import type { FlowProgress, FlowProgressStore } from '../flows/runner.js';
import { liveReturnAuthorization } from './submission-store.js';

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
  cancelCurrent: (progress: FlowProgress) => boolean;
}

export function createReturnStore(db: DatabaseSync): ReturnStore {
  const read = db.prepare(`SELECT f.*, revision FROM return_flows f JOIN after_sales_flow_revisions r USING (visitor_id)
    WHERE f.visitor_id = ? AND r.operation = 'return'`);
  const currentRevision = `EXISTS (SELECT 1 FROM after_sales_flow_revisions r
    WHERE r.visitor_id = f.visitor_id AND r.operation = 'return' AND r.revision = ?)`;
  const canReplace = `paused_handoff_id IS NULL AND NOT ${liveReturnAuthorization}`;
  const remove = db.prepare(`DELETE FROM return_flows AS f WHERE visitor_id = ? AND ${currentRevision} AND ${canReplace}`);
  const start = db.prepare(`
    INSERT INTO return_flows (visitor_id, order_id, item_id, step, interaction_id, updated_at)
    SELECT $visitor, $order, $item, $step, $interaction, $time
    WHERE NOT EXISTS (SELECT 1 FROM exchange_flows WHERE visitor_id = $visitor)
      AND NOT EXISTS (SELECT 1 FROM address_flows WHERE visitor_id = $visitor)
      AND NOT EXISTS (SELECT 1 FROM handoff_tickets WHERE visitor_id = $visitor AND state IN ('waiting', 'in_progress'))
    ON CONFLICT(visitor_id) DO NOTHING
  `);
  const advance = db.prepare(`
    UPDATE return_flows AS f
    SET step = ?, interaction_id = ?, order_id = COALESCE(?, order_id), item_id = COALESCE(?, item_id),
        reason = ?, condition = ?, manual_reason = NULL, token_hash = ?,
        confirmation_id = ?, expires_at = ?, updated_at = ?, needs_review = 0
    WHERE visitor_id = ? AND step = ? AND interaction_id = ? AND ${currentRevision} AND ${canReplace}
  `);
  const removeCurrent = db.prepare(`
    DELETE FROM return_flows AS f WHERE visitor_id = ? AND interaction_id = ? AND ${currentRevision} AND ${canReplace}
  `);
  const selectManualReason = db.prepare(`
    UPDATE return_flows AS f SET manual_reason = ?
    WHERE visitor_id = ? AND step = 'reason' AND interaction_id = ? AND ${currentRevision} AND ${canReplace}
  `);
  return {
    start({ visitorId, orderId, now }) {
      const interactionId = randomUUID();
      return start.run({ visitor: visitorId, order: orderId, item: null, step: 'order', interaction: interactionId, time: now }).changes
        ? interactionId : '';
    },
    startForItem(visitorId, target, now) {
      return start.run({ visitor: visitorId, order: target.orderId, item: target.itemId, step: 'reason', interaction: randomUUID(), time: now }).changes !== 0;
    },
    find(visitorId) {
      const row = read.get(visitorId);
      return row ? {
        visitorId,
        orderId: String(row.order_id),
        itemId: row.item_id === null ? null : String(row.item_id),
        step: String(row.step),
        revision: String(row.revision),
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
    rotateInteraction(visitorId, now, progress) {
      const interactionId = randomUUID();
      const result = db.prepare(`
        UPDATE return_flows AS f SET interaction_id = ?, updated_at = ?
        WHERE visitor_id = ? AND ${currentRevision} AND ${canReplace}
      `).run(interactionId, now, visitorId, progress.revision ?? null);
      return result.changes === 0 ? null : interactionId;
    },
    clear(visitorId, progress) {
      remove.run(visitorId, progress?.revision ?? null);
    },
    cancel(visitorId, _now, progress) {
      return remove.run(visitorId, progress.revision ?? null).changes !== 0;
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
        progress.visitorId, progress.step, progress.interactionId, progress.revision ?? null
      );
    },
    cancelCurrent(progress) {
      return removeCurrent.run(progress.visitorId, progress.interactionId, progress.revision ?? null).changes !== 0;
    },
    selectManualReason(progress, reason) {
      return selectManualReason.run(reason, progress.visitorId, progress.interactionId, progress.revision ?? null).changes !== 0;
    }
  };
}
