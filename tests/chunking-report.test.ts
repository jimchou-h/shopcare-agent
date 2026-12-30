import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { sha256 } from '../scripts/knowledge/contract.js';
import { buildSnapshot } from '../scripts/knowledge/snapshot.js';
import { runProcess } from './support/async-process.js';

it('离线运行、查阅、复算并拒绝缺行、重复、错版及中断', async () => {
  const root = mkdtempSync(join(tmpdir(), 'shopcare-chunking-report-'));
  try {
    const snapshotRoot = join(root, 'knowledge');
    const directory = join(root, 'first');
    buildSnapshot({ source: 'content/knowledge/v1', output: snapshotRoot, version: 'v1' });
    const run = (...args: string[]) => runProcess(process.execPath, [
      '--import', 'tsx', 'scripts/bench/chunking.ts', ...args, '--snapshot-root', snapshotRoot
    ], { timeoutMs: 90000 });
    const built = await run('run', '--out', directory);
    expect(built.status, built.stderr).toBe(0);
    const reportPath = join(directory, 'report.json');
    const report = JSON.parse(readFileSync(reportPath, 'utf8'));
    const rebuilt = await run('report', '--run', directory);
    expect(rebuilt.status, rebuilt.stderr).toBe(0);
    expect(JSON.parse(rebuilt.stdout)).toEqual(report);
    expect(report.denominator).toEqual({ planned: 70, scored: 56, unsupported: 14 });
    expect(report.matrixComplete).toBe(false);
    expect(report.semanticFixture.strategy).toBe('semantic-fixture');
    expect(report.semanticFixture.executions).toMatchObject({ ok: 210, skipped: 0 });
    expect(report.strategies.find(({ strategy }: { strategy: string }) => strategy === 'semantic'))
      .toMatchObject({ executions: { ok: 0, skipped: 210 }, summary: { overall: { covered: null, recall: null }, p95Ms: null }, comparison: { candidate: false } });

    const query = await run('inspect', '--run', directory, '--strategy', 'structure', '--query', 'faq-01');
    expect(query.status, query.stderr).toBe(0);
    expect(JSON.parse(query.stdout)).toMatchObject({
      quality: { queryId: 'faq-01', status: 'ok' }, execution: { result: { hits: expect.any(Array) } }
    });
    const window = await run('inspect', '--run', directory, '--strategy', 'window-64', '--doc', 'demo-policy-return');
    expect(window.status, window.stderr).toBe(0);
    const viewed = JSON.parse(window.stdout);
    const source = [...viewed.document.text];
    expect(viewed.chunks[1].spans[0].start).toBe(448);
    expect(viewed.chunks[1].text).toBe(source.slice(448, 960).join(''));
    const repeat = await run('run', '--out', directory);
    expect(repeat.status).not.toBe(0);
    expect(readFileSync(reportPath, 'utf8')).toEqual(`${JSON.stringify(report, null, 2)}\n`);

    const roundsPath = join(directory, 'rounds.jsonl');
    const lockPath = join(directory, 'run-lock.json');
    const original = readFileSync(roundsPath, 'utf8');
    const initialLock = readFileSync(lockPath, 'utf8');
    const lock = JSON.parse(initialLock);
    const [first, ...rest] = original.trimEnd().split('\n');
    const checkEdited = async (file: string, edited: string, reason: string) => {
      writeFileSync(join(directory, file), edited);
      writeFileSync(lockPath, JSON.stringify({ ...lock, files: { ...lock.files, [file]: sha256(edited) } }));
      const rejected = await run('report', '--run', directory);
      expect(rejected.status).not.toBe(0);
      expect(rejected.stderr).toContain(reason);
      expect(readFileSync(join(directory, file), 'utf8')).toEqual(edited);
    };
    writeFileSync(roundsPath, `${rest.join('\n')}\n`);
    expect((await run('report', '--run', directory)).stderr).toContain('run_artifact_mismatch');
    await checkEdited('rounds.jsonl', `${rest.join('\n')}\n`, 'missing_execution_row');
    await checkEdited('rounds.jsonl', `${[first, ...rest, first].join('\n')}\n`, 'duplicate_execution_row');
    writeFileSync(roundsPath, original);

    const plan = JSON.parse(readFileSync(join(directory, 'plan.json'), 'utf8'));
    await checkEdited('plan.json', JSON.stringify({ ...plan, scorerVersion: 'other' }), 'scorer_version_mismatch');
    await checkEdited('plan.json', JSON.stringify({ ...plan, snapshotDigest: '0'.repeat(64) }), 'snapshot');

    const interrupted = join(root, 'interrupted');
    mkdirSync(interrupted);
    writeFileSync(join(interrupted, 'plan.json'), JSON.stringify(plan));
    const missing = await run('report', '--run', interrupted);
    expect(missing.status).not.toBe(0);
    expect(missing.stderr).toContain('incomplete_run');
    expect(readFileSync(join(interrupted, 'plan.json'), 'utf8')).toEqual(JSON.stringify(plan));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 150000);
