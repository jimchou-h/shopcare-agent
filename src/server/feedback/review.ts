import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { FEEDBACK_RETENTION_MS } from './store.js';

const identifier = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const idSchema = z.string().regex(/^[a-f0-9]{32}$/);
const causeSchema = z.enum(['routing', 'product', 'knowledge', 'retrieval', 'generation', 'tool', 'other']);
const reproducedSchema = z.object({
  sample: identifier,
dataset: digest,
criterion: identifier,
  mode: z.enum(['stub', 'service']),
controls: identifier,
  oldVersion: identifier,
oldReport: identifier,
oldResult: z.literal('fail')
}).strict();
const verifySchema = reproducedSchema.extend({
  newVersion: identifier, newReport: identifier, newResult: z.literal('pass')
}).strict().refine((v) => v.oldVersion !== v.newVersion && v.oldReport !== v.newReport);
const decisionSchema = z.discriminatedUnion('state', [
  z.object({ state: z.literal('inconclusive'), cause: causeSchema }).strict(),
  z.object({ state: z.literal('reproduced'), cause: causeSchema, evidence: reproducedSchema }).strict(),
  z.object({ state: z.literal('verified'), cause: causeSchema, evidence: verifySchema }).strict()
]);
type Decision = z.infer<typeof decisionSchema>;

/** 本地授权调用方须人工核对证据；事务只保证状态与登记内容一致。 */
export function decide(db: DatabaseSync, id: string, input: unknown, now = Date.now()): 'updated' | 'unchanged' {
  idSchema.parse(id);
  const decision: Decision = decisionSchema.parse(input);
  db.exec('BEGIN IMMEDIATE');
  try {
    const row = db.prepare(`SELECT r.state, r.cause, r.evidence
      FROM production_feedback f LEFT JOIN production_feedback_review r ON r.feedback_id=f.id
      WHERE f.id=? AND f.created_at>?`).get(id, now - FEEDBACK_RETENTION_MS);
    if (!row) throw new Error('feedback_unavailable');
    const state = (row.state as string | null) ?? 'pending';
    const evidence = JSON.stringify('evidence' in decision ? decision.evidence : {});
    if (state === decision.state && row.cause === decision.cause && row.evidence === evidence) {
      db.exec('COMMIT'); return 'unchanged';
    }
    if (decision.state === 'verified') {
      if (state !== 'reproduced' || row.cause !== decision.cause) throw new Error('state_conflict');
      const previous = reproducedSchema.parse(JSON.parse(String(row.evidence)));
      for (const key of Object.keys(previous) as Array<keyof typeof previous>) {
        if (previous[key] !== decision.evidence[key]) throw new Error('incomparable_evidence');
      }
    } else if (state !== 'pending') throw new Error('state_conflict');
    db.prepare(`INSERT INTO production_feedback_review(feedback_id,state,cause,evidence) VALUES(?,?,?,?)
      ON CONFLICT(feedback_id)
      DO UPDATE SET state=excluded.state,cause=excluded.cause,evidence=excluded.evidence`).run(id, decision.state, decision.cause, evidence);
    db.exec('COMMIT'); return 'updated';
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}

/** 返回未过期反馈，绝不读取凭据摘要。 */
export function query(db: DatabaseSync, command: string, args: string[], now = Date.now()): unknown {
  const cutoff = now - FEEDBACK_RETENTION_MS;
  if (command === 'summary' && args.length === 0) { return {
    reasons: db.prepare('SELECT reason, COUNT(*) AS count FROM production_feedback WHERE created_at>? GROUP BY reason ORDER BY reason').all(cutoff),
    states: db.prepare(`SELECT COALESCE(r.state,'pending') AS state, COUNT(*) AS count
      FROM production_feedback f LEFT JOIN production_feedback_review r ON r.feedback_id=f.id
      WHERE f.created_at>? GROUP BY COALESCE(r.state,'pending') ORDER BY state`).all(cutoff),
    causes: db.prepare(`SELECT r.cause, COUNT(*) AS count FROM production_feedback f JOIN production_feedback_review r ON r.feedback_id=f.id
      WHERE f.created_at>? GROUP BY r.cause ORDER BY r.cause`).all(cutoff)
  }; }
  const fields = "f.id, f.created_at, f.reason, f.response_status, f.release_version, f.trace_id, COALESCE(r.state,'pending') AS state, r.cause, r.evidence";
  if (command === 'show' && args.length === 1) {
    idSchema.parse(args[0]);
    return db.prepare(`SELECT ${fields}
      FROM production_feedback f LEFT JOIN production_feedback_review r ON r.feedback_id=f.id
      WHERE f.created_at>? AND f.id=?`).get(cutoff, args[0]!) ?? null;
  }
  if (command === 'list' && (args.length === 0 || args.length === 2)) {
    const [time, id] = args;
    if (args.length && (!/^\d{1,15}$/.test(time ?? '') || !idSchema.safeParse(id).success)) throw new Error('invalid_cursor');
    return db.prepare(`SELECT f.id, f.created_at, f.reason, COALESCE(r.state,'pending') AS state
      FROM production_feedback f LEFT JOIN production_feedback_review r ON r.feedback_id=f.id
      WHERE f.created_at>? AND (f.created_at<? OR (f.created_at=? AND f.id<?)) ORDER BY f.created_at DESC, f.id DESC LIMIT 50`).all(cutoff, args.length ? Number(time) : Number.MAX_SAFE_INTEGER, args.length ? Number(time) : Number.MAX_SAFE_INTEGER, id ?? 'z');
  }
  throw new Error('invalid_command');
}
