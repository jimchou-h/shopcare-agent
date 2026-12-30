import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { buildSnapshot } from '../scripts/knowledge/snapshot.js';
import { runProcess } from './support/async-process.js';

it('从同一 v1 连续生成一致的计划，锁定完整分母与不同切分参数', async () => {
  const root = mkdtempSync(join(tmpdir(), 'shopcare-chunking-plan-'));
  try {
    const snapshotRoot = join(root, 'knowledge');
    const manifest = buildSnapshot({ source: 'content/knowledge/v1', output: snapshotRoot, version: 'v1' });
    const run = () => runProcess(process.execPath, [
      '--import', 'tsx', 'scripts/bench/chunking.ts', 'plan', '--snapshot-root', snapshotRoot
    ], { timeoutMs: 30000 });
    const first = await run();
    expect(first.status, first.stderr).toBe(0);
    const second = await run();
    expect(second.status, second.stderr).toBe(0);
    const plan = JSON.parse(first.stdout);
    expect(JSON.parse(second.stdout)).toEqual(plan);
    expect(plan).toMatchObject({ snapshotDigest: manifest.digest, questionCount: 70, scoredCount: 56, rounds: 3 });
    expect(plan.strategies).toEqual(expect.arrayContaining(['structure', 'fixed-512', 'window-64', 'parent-fill', 'semantic']));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 65000);
