import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { FlowProgress, FlowProgressStore } from '../flows/runner.js';

export interface ReturnProgress extends FlowProgress {
  interactionId: string;
  tokenHash: string | null;
  reason: 'no_reason' | null;
  condition: 'complete' | null;
}

type ReturnTransition =
  | { step: 'reason' }
  | { step: 'declaration' }
  | { step: 'confirmation'; tokenHash: string; expiresAt: number };

export interface ReturnStore extends FlowProgressStore {
  find(visitorId: string): ReturnProgress | null;
  /** 仅推进匹配旧交互的步骤，写入摘要与轮换交互标识在同一条 SQL 中完成。 */
  advance(progress: FlowProgress, next: ReturnTransition, now: number): void;
  /** 拒绝让旧按钮取消新的草稿。 */
  cancelCurrent(progress: FlowProgress): boolean;
}

export function createReturnStore(db: DatabaseSync): ReturnStore {
  const read = db.prepare('SELECT * FROM return_flows WHERE visitor_id = ?');
  const remove = db.prepare('DELETE FROM return_flows WHERE visitor_id = ?');
  const advance = db.prepare(`
    UPDATE return_flows
    SET step = ?, interaction_id = ?, reason = ?, condition = ?, token_hash = ?,
        confirmation_id = ?, expires_at = ?, updated_at = ?
    WHERE visitor_id = ? AND step = ? AND interaction_id = ?
  `);
  const removeCurrent = db.prepare('DELETE FROM return_flows WHERE visitor_id = ? AND interaction_id = ?');
  return {
    start({ visitorId, orderId, now }) {
      const interactionId = randomUUID();
      db.prepare(`
        INSERT INTO return_flows (visitor_id, order_id, step, interaction_id, updated_at)
        VALUES (?, ?, 'order', ?, ?)
        ON CONFLICT(visitor_id) DO UPDATE SET
          order_id = excluded.order_id, step = excluded.step, interaction_id = excluded.interaction_id,
          reason = NULL, condition = NULL, token_hash = NULL, confirmation_id = NULL, expires_at = NULL,
          updated_at = excluded.updated_at
      `).run(visitorId, orderId, interactionId, now);
      return interactionId;
    },
    find(visitorId) {
      const row = read.get(visitorId);
      return row ? {
        visitorId,
        orderId: String(row.order_id),
        step: String(row.step),
        interactionId: String(row.interaction_id),
        tokenHash: row.token_hash === null ? null : String(row.token_hash),
        reason: row.reason === 'no_reason' ? row.reason : null,
        condition: row.condition === 'complete' ? row.condition : null,
        confirmationId: row.confirmation_id === null ? null : String(row.confirmation_id),
        expiresAt: row.expires_at === null ? null : Number(row.expires_at)
      } : null;
    },
    rotateInteraction(visitorId, now) {
      const interactionId = randomUUID();
      const result = db.prepare(
        'UPDATE return_flows SET interaction_id = ?, updated_at = ? WHERE visitor_id = ?'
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
      advance.run(
        next.step,
        randomUUID(),
        next.step === 'reason' ? null : 'no_reason',
        confirmation ? 'complete' : null,
        confirmation?.tokenHash ?? null,
        confirmation ? randomUUID() : null,
        confirmation?.expiresAt ?? null,
        now,
        progress.visitorId, progress.step, progress.interactionId
      );
    },
    cancelCurrent(progress) {
      return removeCurrent.run(progress.visitorId, progress.interactionId).changes !== 0;
    }
  };
}
