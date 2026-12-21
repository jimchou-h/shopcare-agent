import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { FastifyInstance } from 'fastify';
import type { FeedbackReason } from '../../shared/feedback.js';

export const FEEDBACK_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const FEEDBACK_CLEANUP_INTERVAL_MS = 24 * 60 * 60 * 1000;
const CLEANUP_RETRY_MS = 60 * 1000;
const CLEANUP_BATCH_SIZE = 500;

export type FeedbackResponseStatus = 'answered' | 'insufficient_evidence' | 'multi_policy';

export interface FeedbackDiagnostics {
  responseStatus: FeedbackResponseStatus;
  traceId: string | null;
}

/**
 * 归属由调用方先验证。唯一凭据摘要保证首次写入的原因和时间不被重试覆盖；
 * 数据库失败会抛出，调用方可在同一凭据有效期内安全重试。
 */
export function createFeedbackStore(db: DatabaseSync, releaseVersion: string) {
  const insert = db.prepare(`
    INSERT INTO production_feedback (id, token_hash, created_at, reason, response_status, release_version, trace_id)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(token_hash) DO NOTHING
  `);
  const find = db.prepare('SELECT reason FROM production_feedback WHERE token_hash = ? AND created_at > ?');
  const safeVersion = releaseVersion.trim() === releaseVersion && /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/u.test(releaseVersion)
    ? releaseVersion : 'unknown';
  return {
    record(tokenHash: string, reason: FeedbackReason, diagnostics: FeedbackDiagnostics, now: number) {
      const result = insert.run(
        randomBytes(16).toString('hex'), tokenHash, now, reason,
        diagnostics.responseStatus, safeVersion, diagnostics.traceId
      );
      if (result.changes !== 0) return 'recorded';
      const row = find.get(tokenHash, now - FEEDBACK_RETENTION_MS);
      if (!row) return 'feedback_unavailable';
      return row.reason === reason ? 'recorded' : 'already_recorded';
    }
  };
}

/** 清理在线主库过期记录，外键在同一条 SQLite 写语句中回收复核记录。 */
export function purgeExpiredFeedback(db: DatabaseSync, now: number): void {
  const remove = db.prepare(`
    DELETE FROM production_feedback WHERE id IN (
      SELECT id FROM production_feedback WHERE created_at <= ? ORDER BY created_at, id LIMIT ?
    )
  `);
  const cutoff = now - FEEDBACK_RETENTION_MS;
  // 一个批次一条语句，避免清理大批历史记录时持有整轮写锁。
  while (Number(remove.run(cutoff, CLEANUP_BATCH_SIZE).changes) === CLEANUP_BATCH_SIZE) {
    // 以首次提交时间和记录标识排序，每批从剩余过期行继续。
  }
}

/** 监听前完成一次清理，运行中以有界间隔检查；清理错误只输出固定诊断。 */
export function registerFeedbackRetention(app: FastifyInstance, db: DatabaseSync, now: () => number): void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const warn = () => console.warn('[feedback] 过期记录清理失败。');
  const schedule = (delay: number): void => {
    timer = setTimeout(() => {
      try {
        purgeExpiredFeedback(db, now());
      } catch {
        warn();
        schedule(CLEANUP_RETRY_MS);
        return;
      }
      schedule(FEEDBACK_CLEANUP_INTERVAL_MS);
    }, delay);
    timer.unref();
  };
  app.addHook('onReady', async () => {
    try {
      purgeExpiredFeedback(db, now());
    } catch {
      warn();
      throw new Error('无法完成反馈数据的启动清理。');
    }
    schedule(FEEDBACK_CLEANUP_INTERVAL_MS);
  });
  app.addHook('onClose', async () => clearTimeout(timer));
}
