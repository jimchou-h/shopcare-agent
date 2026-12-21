import { DatabaseSync } from 'node:sqlite';
import { describe, it, expect } from 'vitest';
import { runMigrations } from '../src/server/db/migrations.js';
import { decide, query } from '../src/server/feedback/review.js';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { openDatabase } from '../src/server/db/database.js';

const now = 2_000_000_000_000;
const ids = ['a'.repeat(32), 'b'.repeat(32), 'c'.repeat(32), 'd'.repeat(32)] as const;
const evidence = { sample: 'refund-1', dataset: 'e'.repeat(64), criterion: 'arrival-v1', mode: 'stub', controls: 'fixed-v1', oldVersion: 'old-commit', oldReport: 'old-report', oldResult: 'fail' } as const;
function fixture() {
  const db = new DatabaseSync(':memory:');
  runMigrations(db);
  const add = db.prepare('INSERT INTO production_feedback VALUES (?, ?, ?, ?, ?, ?, ?)');
  ids.forEach((id, i) => add.run(id, String(i).repeat(64), i === 3 ? now - 30 * 86400000 : now, 'off_topic', 'answered', 'v1', null));
  return db;
}
describe('local feedback review', () => {
  it('registers a mixed exercise and rejects missing or incomparable proof', () => {
    const db = fixture();
    const reproduced = { state: 'reproduced', cause: 'generation', evidence };
    expect(decide(db, ids[0], reproduced, now)).toBe('updated');
    expect(decide(db, ids[0], reproduced, now)).toBe('unchanged');
    expect(decide(db, ids[1], { state: 'inconclusive', cause: 'other' }, now)).toBe('updated');
    expect(decide(db, ids[2], reproduced, now)).toBe('updated');
    expect(() => decide(db, ids[0], { state: 'verified', cause: 'generation', evidence: { ...evidence, sample: 'different', newVersion: 'new', newReport: 'new-report', newResult: 'pass' } }, now)).toThrow();
    expect(() => decide(db, ids[2], { state: 'verified', cause: 'generation', evidence: { ...evidence, newVersion: 'new' } }, now)).toThrow();
    const verified = { state: 'verified', cause: 'generation', evidence: { ...evidence, newVersion: 'new', newReport: 'new-report', newResult: 'pass' } };
    expect(decide(db, ids[0], verified, now)).toBe('updated');
    expect(decide(db, ids[0], verified, now)).toBe('unchanged');
    expect(() => decide(db, ids[0], { state: 'inconclusive', cause: 'other' }, now)).toThrow();
    expect(() => decide(db, ids[3], reproduced, now)).toThrow();
    const result = JSON.stringify(query(db, 'summary', [], now));
    expect(result).toContain('verified'); expect(result).toContain('inconclusive'); expect(result).toContain('reproduced');
    expect(result).not.toContain('secret');
    expect(JSON.stringify(query(db, 'list', [], now))).not.toContain('secret');
    expect(query(db, 'show', [ids[3]], now)).toBeNull();
    db.close();
  });
});

describe('feedback command concurrency', () => {
  it('accepts one competing decision and redacts invalid input', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shopcare-review-'));
    const path = join(dir, 'feedback.sqlite');
    const db = openDatabase(path);
    const id = 'a'.repeat(32);
    db.prepare('INSERT INTO production_feedback VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(id, 'f'.repeat(64), Date.now(), 'other', 'answered', 'v1', null);
    db.close();
    function run(args: string[]) {
      return new Promise<{ code: number | null; output: string }>((resolveResult, reject) => {
        const child = spawn(process.execPath, ['--import', 'tsx', resolve('src/server/feedback/cli.ts'), ...args], {
          env: { ...process.env, DATABASE_PATH: path }
        });
        let output = '';
        child.stdout.on('data', (chunk: Buffer) => { output += chunk.toString(); });
        child.stderr.on('data', (chunk: Buffer) => { output += chunk.toString(); });
        child.on('error', reject);
        child.on('close', (code) => resolveResult({ code, output }));
      });
    }
    try {
      const results = await Promise.all([
        run(['review', id, JSON.stringify({ state: 'inconclusive', cause: 'other' })]),
        run(['review', id, JSON.stringify({ state: 'inconclusive', cause: 'tool' })])
      ]);
      expect(results.map((result) => result.code).sort()).toEqual([0, 1]);
      const bad = await run(['review', id, '{"secret-sentinel":"private-message"}']);
      expect(bad.code).toBe(1);
      expect(bad.output).not.toContain('private-message');
      const verify = new DatabaseSync(path, { readOnly: true });
      expect(verify.prepare('SELECT count(*) AS n FROM production_feedback_review').get()?.n).toBe(1);
      verify.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 60_000);
});
