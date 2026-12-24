import { fork } from 'node:child_process';
import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { removeTempDir } from './support/temp';

const marker = 'SYNTHETIC_PRIVATE_PROMPTFOO_SENTINEL';
const engine = pathToFileURL(resolve('scripts/eval/promptfoo/private-engine.ts')).href;
const loader = pathToFileURL(resolve('node_modules/tsx/dist/loader.mjs')).href;

async function treeFiles(directory: string, prefix = ''): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files.push(...await treeFiles(join(directory, entry.name), relative));
    else files.push(relative);
  }
  return files;
}

async function runEngine(statements: string) {
  const directory = await mkdtemp(join(tmpdir(), 'shopcare-private-engine-'));
  try {
    const script = join(directory, 'synthetic.mjs');
    await writeFile(script, `import { runPrivatePromptfoo } from ${JSON.stringify(engine)};\n${statements}`);
    const result = await new Promise<{ code: number | null; messages: unknown[]; output: string }>((done, reject) => {
      const child = fork(script, [], {
        execArgv: ['--import', loader],
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        env: { ...process.env, PROMPTFOO_CONFIG_DIR: directory, PROMPTFOO_CACHE_PATH: join(directory, 'cache') }
      });
      const messages: unknown[] = [];
      let output = '';
      child.stdout?.on('data', (chunk) => { output += String(chunk); });
      child.stderr?.on('data', (chunk) => { output += String(chunk); });
      child.on('message', (message) => { messages.push(message); });
      child.on('error', reject);
      child.on('close', (code) => done({ code, messages, output }));
    });
    const files = await treeFiles(directory);
    const frameworkFiles = files.filter((name) => name !== 'synthetic.mjs');
    for (const file of frameworkFiles) {
      expect(await readFile(join(directory, file), 'utf8')).not.toContain(marker);
    }
    return { ...result, frameworkFiles };
  } finally {
    removeTempDir(directory);
  }
}

describe('隔离政策评测的 Promptfoo 调度入口', () => {
  it('逐场景调用一次，阶段覆盖与冻结覆盖使用独立分母，只回传聚合', async () => {
    const result = await runEngine(`
      const marker = ${JSON.stringify(marker)};
      const rows = Array.from({ length: 17 }, (_, ordinal) => ({
        ordinal, id: marker + ordinal, group: 'synthetic-policy', revision: 'unchanged', role: 'required',
        adapter: 'policy', question: marker, expectation: { status: 'answered' }
      }));
      const calls = new Set();
      const report = await runPrivatePromptfoo({ rows }, async (row) => {
        if (calls.has(row.id)) throw Error(marker);
        calls.add(row.id);
        if (row.ordinal === 0) {
          return { status: 'failed', reason: 'unexpected_outcome', metrics: { routingLoss: true, falseRefusal: true } };
        }
        return { status: 'passed', reason: 'matched', metrics: {
          rankingObserved: true, hitAt5: true, reciprocalRankAt5: 0.5, recallAt5: 1,
          modelInputObserved: true, modelInputHit: true, citationCorrect: true
        } };
      });
      process.send({ calls: calls.size, report });
    `);
    expect(result.code).toBe(0);
    expect(result.output).not.toContain(marker);
    expect(result.frameworkFiles.sort()).toEqual(['evalLastWritten', 'promptfoo.yaml']);
    expect(JSON.stringify(result.messages)).not.toContain(marker);
    expect(result.messages).toEqual([expect.objectContaining({ calls: 17,
report: expect.objectContaining({
      ok: false,
      total: expect.objectContaining({
        counts: { planned: 17, passed: 16, failed: 1, execution_error: 0, needs_review: 0, not_executed: 0 },
        metrics: expect.objectContaining({
          hitAt5: { numerator: 16, denominator: 16, value: 1 },
          endToEndModelInputEvidence: { numerator: 16, denominator: 17, value: 16 / 17 },
          routingLoss: 1
        })
      })
    }) })]);
  }, 60_000);

  it('超时、网络、解析失败和异常保留场景分母，阻止网络调用，只有有限的失败类别', async () => {
    const result = await runEngine(`
      const marker = ${JSON.stringify(marker)};
      const rows = ['timeout', 'fetch', 'tcp', 'parse', 'diagnostic', 'passed'].map((id) => ({
        id, group: 'synthetic-policy', revision: 'revised', role: id === 'diagnostic' ? 'diagnostic' : 'required',
        adapter: 'policy', question: marker, expectation: { status: 'insufficient_evidence' }
      }));
      const net = await import('node:net');
      const report = await runPrivatePromptfoo({ rows }, async (row, signal) => {
        if (row.id === 'timeout') await new Promise((_, reject) => {
          signal.addEventListener('abort', () => reject(new Error(marker)), { once: true });
        });
        if (row.id === 'fetch') await fetch('https://example.invalid/' + marker);
        if (row.id === 'tcp') net.connect(443, marker);
        if (row.id === 'parse') JSON.parse('{' + marker);
        if (row.id === 'diagnostic') return { status: 'review', reason: 'facts_unconfirmed', metrics: {} };
        return { status: 'passed', reason: 'matched', metrics: {} };
      }, 30);
      process.send(report);
    `);
    expect(result.code).toBe(0);
    expect(result.frameworkFiles.sort()).toEqual(['evalLastWritten', 'promptfoo.yaml']);
    expect(result.output).not.toContain(marker);
    expect(JSON.stringify(result.messages)).not.toContain(marker);
    expect(result.messages).toMatchObject([{
      ok: false,
      gateReasons: ['network_blocked', 'mandatory_execution_error'],
      total: {
        counts: { planned: 6, passed: 1, failed: 0, execution_error: 4, needs_review: 1, not_executed: 0 },
        failureCategories: { timeout: 1, request_error: 3, facts_unconfirmed: 1 },
        metrics: {
          hitAt5: { numerator: 0, denominator: 0, value: null },
          noEvidenceFalseAnswer: { numerator: 0, denominator: 0, value: null },
          missingObservations: { noEvidenceFalseAnswer: 6, modelCorrectRefusal: 6 }
        }
      },
      roles: {
        diagnostic: { counts: { planned: 1, needs_review: 1 } },
        required: { counts: { planned: 5, execution_error: 4, passed: 1 } }
      }
    }]);
  }, 60_000);
});
