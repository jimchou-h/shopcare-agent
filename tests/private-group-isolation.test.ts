import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { loadSuite } from '../scripts/eval/promptfoo/public-data.js';

const repo = process.cwd();
const version = 'daily-policy-holdout-v003';
const group = 'daily-policy-holdout';
const marker = 'SYNTH_PRIVATE_MARKER_7f3a';
const privateQuestion = '我要改地址';
const privateConcept = '领取示例订单';

const tempDirs: string[] = [];
afterEach(() => {
  for (const directory of tempDirs.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(directory);
  return directory;
}

function safeEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  const guardPreload = /deny-external-network\.cjs/.test(process.env.NODE_OPTIONS ?? '')
    ? process.env.NODE_OPTIONS
    : '';
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || /API_KEY|SECRET|TOKEN|PASSWORD/i.test(key)) continue;
    if (/NODE_OPTIONS/i.test(key)) {
      // 测试默认拒绝外发的预加载需要继承到子进程；其他 NODE_OPTIONS 内容照旧隔离。
      if (key === 'NODE_OPTIONS' && guardPreload) env[key] = guardPreload;
      continue;
    }
    if (key === 'SHOPCARE_EVAL_ROOT' || key === 'PROMPTFOO_CONFIG_DIR') continue;
    env[key] = value;
  }
  return { ...env, ...extra };
}

function runNode(
  args: readonly string[],
  options: { cwd: string; env: NodeJS.ProcessEnv }
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((done, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += String(chunk); });
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    const timer = setTimeout(() => child.kill('SIGKILL'), 110_000);
    child.on('error', reject);
    child.on('close', (status) => {
      clearTimeout(timer);
      done({ status, stdout, stderr });
    });
  });
}

function writeGuard(directory: string): string {
  const path = join(directory, 'isolation-guard.mjs');
  writeFileSync(path, `
import fs from 'node:fs';
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const ledger = process.env.ISOLATION_LEDGER;
const log = (line) => { if (ledger) fs.appendFileSync(ledger, line + '\\n'); };
const readFileSync = fs.readFileSync.bind(fs);
fs.readFileSync = function (path, ...rest) {
  log('read:' + String(path));
  return readFileSync(path, ...rest);
};
const fork = cp.fork.bind(cp);
cp.fork = function (...args) {
  log('fork');
  return fork(...args);
};
syncBuiltinESMExports();
globalThis.fetch = async () => {
  log('fetch');
  throw new Error('network_blocked');
};
`);
  return pathToFileURL(path).href;
}

function treeFiles(directory: string, prefix = ''): string[] {
  if (!existsSync(directory)) return [];
  const files: string[] = [];
  for (const name of readdirSync(directory)) {
    const path = join(directory, name);
    const rel = prefix ? `${prefix}/${name}` : name;
    if (statSync(path).isDirectory()) files.push(...treeFiles(path, rel));
    else files.push(rel);
  }
  return files;
}

function assertNoPrivateInTree(directory: string): string[] {
  const files = treeFiles(directory);
  for (const file of files) {
    const bytes = readFileSync(join(directory, file));
    for (const needle of [marker, privateQuestion, privateConcept]) {
      expect(bytes.includes(Buffer.from(needle, 'utf8')), file).toBe(false);
    }
  }
  return files;
}

function ledgerLines(path: string): string[] {
  return existsSync(path) ? readFileSync(path, 'utf8').split(/\r?\n/).filter(Boolean) : [];
}

function writeNested(base: string, relativePath: string, content: string): void {
  const target = resolve(base, relativePath);
  mkdirSync(resolve(target, '..'), { recursive: true });
  writeFileSync(target, content);
}

function privateRootFixture(): string {
  const root = mkdtempSync(join(tmpdir(), 'shopcare-synthetic-'));
  tempDirs.push(root);
  const save = (path: string, data: unknown) => {
    const bytes = JSON.stringify(data);
    writeFileSync(join(root, path), bytes);
    return { path, sha256: createHash('sha256').update(bytes).digest('hex') };
  };
  const dataset = save('cases.json', {
    version,
    evaluationSet: 'reviewed_same_question_regression',
    samples: [
      {
        id: marker,
        question: privateQuestion,
        group: 'routine',
        risk: marker,
        expectation: {
          response: 'address_flow',
          fixture: 'empty_session',
          acceptableOutcomes: ['notice'],
          requiredMessageConcept: privateConcept
        }
      }
    ]
  });
  const rubricVersion = 'daily-policy-judge-v002';
  const rubric = save('rule.json', { schemaVersion: 1, version: rubricVersion });
  const suiteManifest = save('manifest.json', {
    schemaVersion: 1,
    datasetVersion: version,
    datasetSha256: dataset.sha256,
    evaluationSet: 'reviewed_same_question_regression',
    rubricVersion,
    corpus: { version: '2026-12-02.1', contentSnapshotSha256: 'a'.repeat(64) },
    coverage: {
      total: 1,
      reviewedRevised: 0,
      unmodified: 1,
      policy: 0,
      flow: 1,
      answerablePolicy: 0,
      insufficientEvidence: 0,
      groups: { routine: 1, 'near-clause': 0, boundary: 0, 'no-evidence': 0 }
    }
  });
  save('registry.json', {
    schemaVersion: 1,
    groups: [{ id: group, versions: [{ version, dataset, rubric, suiteManifest }] }]
  });
  save('promptfoo-access.json', {
    collection: 'regression',
    group,
    version,
    manifestSha256: suiteManifest.sha256,
    rubricSha256: rubric.sha256
  });
  return root;
}

describe('2.3 私有组与受控路径隔离', () => {
  it('越界根目录、缺授权与错误组名在读取私有题面前拒绝且零外呼', async () => {
    const base = tempDir('shopcare-oob-');
    const privateRoot = join(base, 'private-root');
    writeNested(base, 'private-root/cases.json', JSON.stringify({ marker }));
    writeNested(base, 'private-root/promptfoo-access.json', JSON.stringify({ marker }));
    writeNested(base, 'private-root/registry.json', JSON.stringify({ marker }));
    const ledger = join(base, 'ledger.txt');
    const guard = writeGuard(base);
    const loader = pathToFileURL(resolve(repo, 'node_modules/tsx/dist/loader.mjs')).href;
    const source = pathToFileURL(resolve(repo, 'scripts/eval/promptfoo/regression-source.ts')).href;
    const script = `const mod = await import(${JSON.stringify(source)});
try { mod.loadRegression(process.env.PRIVATE_ROOT, process.env.EVAL_VERSION); console.log('UNEXPECTED'); }
catch (error) { console.log(error instanceof Error ? error.message : String(error)); }`;
    const direct = await runNode(
      ['--import', guard, '--import', loader, '--input-type=module', '-e', script],
      {
        cwd: base,
        env: safeEnv({
          PRIVATE_ROOT: privateRoot,
          EVAL_VERSION: version,
          ISOLATION_LEDGER: ledger
        })
      }
    );
    expect(direct.status).toBe(0);
    expect(direct.stdout).toContain('invalid_registration');
    expect(direct.stdout + direct.stderr).not.toContain(marker);

    const missingAuth = await runNode(
      ['--import', guard, '--import', 'tsx', 'scripts/eval/promptfoo/entry.ts',
        '--collection=regression', `--group=${group}`, '--version=daily-policy-holdout-v002'],
      { cwd: repo, env: safeEnv({ ISOLATION_LEDGER: ledger }) }
    );
    expect(missingAuth.status).toBe(1);
    expect(missingAuth.stdout + missingAuth.stderr).toContain('授权');
    expect(missingAuth.stdout + missingAuth.stderr).not.toContain(marker);

    const wrongGroup = await runNode(
      ['--import', guard, '--import', 'tsx', 'scripts/eval/promptfoo/entry.ts',
        '--collection=regression', '--group=private-other', '--version=daily-policy-holdout-v002'],
      {
        cwd: repo,
        env: safeEnv({ ISOLATION_LEDGER: ledger, SHOPCARE_EVAL_ROOT: privateRoot })
      }
    );
    expect(wrongGroup.status).toBe(1);
    expect(wrongGroup.stdout + wrongGroup.stderr).toContain('需要明确的回归组');
    expect(wrongGroup.stdout + wrongGroup.stderr).not.toContain(marker);

    const allLedger = ledgerLines(ledger);
    expect(allLedger.filter((line) => line.includes('private-root'))).toEqual([]);
    expect(allLedger.filter((line) => /^(fork|fetch)$/.test(line))).toEqual([]);
  }, 90_000);

  it('合成私有组与公开运行并行时互不污染，公开题可读回且失败仍保留分母', async () => {
    const root = privateRootFixture();
    const base = tempDir('shopcare-parallel-');
    const publicOut = join(base, 'public');
    const sharedStore = join(base, 'shared-store');
    const [privateRun, publicRun] = await Promise.all([
      runNode(
        ['--import', 'tsx', 'scripts/eval/promptfoo/entry.ts',
          '--collection=regression', `--group=${group}`, `--version=${version}`],
        {
          cwd: repo,
          env: safeEnv({
            CHAT_MODE: 'preset',
            SHOPCARE_EVAL_ROOT: root,
            PROMPTFOO_CONFIG_DIR: sharedStore
          })
        }
      ),
      runNode(
        ['--import', 'tsx', 'scripts/eval/promptfoo/entry.ts',
          '--suite=intent', '--run-id=parallel', `--out=${publicOut}`],
        { cwd: repo, env: safeEnv({ CHAT_MODE: 'preset' }) }
      )
    ]);
    expect(privateRun.status, privateRun.stderr).toBe(0);
    expect(publicRun.status, publicRun.stderr).toBe(0);
    for (const output of [privateRun.stdout, privateRun.stderr, publicRun.stdout, publicRun.stderr]) {
      expect(output).not.toContain(marker);
      expect(output).not.toContain(privateQuestion);
      expect(output).not.toContain(privateConcept);
    }
    expect(JSON.parse(privateRun.stdout)).toMatchObject({
      version,
      report: { total: { counts: { planned: 1, passed: 1 } } }
    });

    // 共享目录、缓存、原生历史与公开导出均不应包含私有标记。
    expect(assertNoPrivateInTree(sharedStore)).toEqual([]);
    const publicFiles = assertNoPrivateInTree(publicOut);
    expect(publicFiles).toContain('parallel/intent/report.json');
    expect(publicFiles).toContain('parallel/intent/promptfoo-results.json');
    expect(publicFiles.some((file) => file.endsWith('.db'))).toBe(true);

    // 公开合成题仍可从原始结果与报告读回。
    const suite = await loadSuite('intent');
    if (suite.suite !== 'intent') throw new Error('意图套件加载类型异常');
    const firstSample = suite.samples[0] as { question: string };
    const results = readFileSync(join(publicOut, 'parallel/intent/promptfoo-results.json'), 'utf8');
    expect(results).toContain(firstSample.question);
    expect(JSON.parse(readFileSync(join(publicOut, 'parallel/intent/report.json'), 'utf8')))
      .toMatchObject({ resultCount: 15, identity: { runId: 'parallel', mode: 'fixture' } });
  }, 120_000);
});
