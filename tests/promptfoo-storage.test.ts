import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { promptfooProjectDir } from '../scripts/eval/promptfoo/storage';
import { projectReportForDisk, projectSummaryForDisk } from '../scripts/eval/promptfoo/run';
import { codeCommit } from '../scripts/eval/promptfoo/code-version';

process.env.PROMPTFOO_DISABLE_TELEMETRY = '1';
process.env.PROMPTFOO_DISABLE_UPDATE = '1';

const RUN_ENTRY = pathToFileURL(resolve('scripts/eval/promptfoo/run.ts')).href;
const RUN_SOURCE = resolve('scripts/eval/promptfoo/run.ts');
const SUITE_RUNNER_SOURCE = resolve('scripts/eval/promptfoo/suite-runners.ts');
const VIEW_SOURCE = resolve('scripts/eval/promptfoo/view.ts');

describe('11.1 原生结果库与查看器共用受控目录', () => {
  it('评测与查看器都通过同一函数解析项目库，不各自拼路径', () => {
    const run = readFileSync(RUN_SOURCE, 'utf8');
    const view = readFileSync(VIEW_SOURCE, 'utf8');
    expect(run).toContain("import { promptfooProjectDir } from './storage.js'");
    expect(view).toContain("import { promptfooProjectDir } from './storage.js'");
    expect(run).toContain('process.env.PROMPTFOO_CONFIG_DIR = promptfooProjectDir(projectDir)');
    expect(view).toContain('process.env.PROMPTFOO_CONFIG_DIR = directory');
    expect(view).toContain('const directory = promptfooProjectDir(requested)');
    // 不再按运行 ID 拆分原生库目录。
    expect(run).not.toContain('promptfooProjectDir(outputDir)');
  });

  it('相对与绝对 outDir 都归一到同一绝对路径', () => {
    expect(promptfooProjectDir('reports/eval/promptfoo')).toBe(resolve('reports/eval/promptfoo'));
    const abs = join(tmpdir(), 'shopcare-shared-store');
    expect(promptfooProjectDir(abs)).toBe(resolve(abs));
  });

  it('各套件都开启原生持久化，JSON 导出仍进各运行子目录', () => {
    const run = readFileSync(RUN_SOURCE, 'utf8');
    const runners = readFileSync(SUITE_RUNNER_SOURCE, 'utf8');
    // 恰好六处：意图、政策、安全、对话、双问与任务套件各一处（报告构建已下沉到各专项，套件执行集中在适配层）。
    expect(runners.match(/writeLatestResults: true/g)).toHaveLength(6);
    expect(run).not.toContain('writeLatestResults: true');
    expect(runners).toContain("const outputPath = resolve(suiteDir, 'promptfoo-results.json')");
    expect(run).toContain('const outputDir = resolve(options.outDir, runId)');
  });

  it('11.3 report.json 投影不重复逐题明细，指向原生 JSON', () => {
    const report = {
      suite: 'intent' as const,
      identity: { suite: 'intent', runId: 'r1' },
      summary: { passed: 15 },
      planned: 15,
      results: Array.from({ length: 15 }, (_, index) => ({ sampleId: `s${index}` }))
    };
    const projection = projectReportForDisk(report as never);
    expect(projection).not.toHaveProperty('results');
    expect(projection.resultRef).toBe('promptfoo-results.json');
    expect(projection.resultCount).toBe(15);
    expect(JSON.stringify(projection)).not.toContain('s0');
  });

  it('11.3 summary.json 只留运行引用与分组指标，不内嵌逐题报告', () => {
    const identity = { suite: 'intent', runId: 'r1' };
    const combined = {
      suite: 'all' as const,
      mode: 'fixture' as const,
      reports: [{
        suite: 'intent' as const,
        identity,
        summary: { passed: 15 },
        results: Array.from({ length: 15 }, (_, index) => ({ sampleId: `s${index}` }))
      }]
    };
    const projection = projectSummaryForDisk(combined as never, 'r1');
    expect(projection.runId).toBe('r1');
    expect(projection.reports[0]).toMatchObject({
      suite: 'intent', path: 'intent/report.json', resultRef: 'promptfoo-results.json'
    });
    expect(projection.reports[0]).not.toHaveProperty('results');
    expect(JSON.stringify(projection)).not.toContain('s0');
  });

  it('11.3 代码提交版本只读本地且脱敏，判分版本不代替代码版本', () => {
    const run = readFileSync(RUN_SOURCE, 'utf8');
    expect(run).toContain('codeCommit: codeCommit()');
    expect(run).toContain('import { codeCommit } from');
    const commit = codeCommit();
    expect(commit === 'unknown' || /^[0-9a-f]{7,12}$/.test(commit)).toBe(true);
    expect(commit).not.toContain('fatal');
    expect(commit).not.toContain('stderr');
  });

  it('两轮正式运行写入同一原生库目录，导出按运行 ID 隔离', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shopcare-pf-shared-'));
    const { spawn } = await import('node:child_process');
    const code = [
      `const { runPromptfooEval } = await import(${JSON.stringify(RUN_ENTRY)});`,
      `await runPromptfooEval(['--suite=intent', '--run-id=one', '--out=${dir.replace(/\\/g, '/')}']);`,
      `await runPromptfooEval(['--suite=intent', '--run-id=two', '--out=${dir.replace(/\\/g, '/')}']);`
    ].join('\n');
    const exitCode = await new Promise<number | null>((done) => {
      const child = spawn(process.execPath, ['--import', 'tsx', '--input-type', 'module', '-e', code], {
        cwd: process.cwd(),
        env: process.env
      });
      child.stdout.resume();
      let stderr = '';
      child.stderr.on('data', (chunk) => { stderr += String(chunk); });
      child.on('close', (status) => {
        if (status !== 0) process.stderr.write(stderr);
        done(status);
      });
    });
    expect(exitCode).toBe(0);
    // 原生 SQLite 历史与 evalLastWritten 落在共用 outDir 根，两轮共享一份。
    expect(readFileSync(join(dir, 'promptfoo.db'))).toBeInstanceOf(Buffer);
    expect(readFileSync(join(dir, 'evalLastWritten'), 'utf8').trim().length).toBeGreaterThan(0);
    // 导出报告仍按运行 ID 隔离，互不覆盖。
    const one = readFileSync(join(dir, 'one', 'intent', 'report.json'), 'utf8');
    const two = readFileSync(join(dir, 'two', 'intent', 'report.json'), 'utf8');
    expect(JSON.parse(one)).toMatchObject({ resultRef: 'promptfoo-results.json', resultCount: 15 });
    expect(JSON.parse(two)).toMatchObject({ resultRef: 'promptfoo-results.json', resultCount: 15 });
    expect(JSON.parse(one).identity.runId).toBe('one');
    expect(JSON.parse(two).identity.runId).toBe('two');
    // 逐题明细只在原生 JSON 一份。
    expect(readFileSync(join(dir, 'one', 'intent', 'promptfoo-results.json'), 'utf8')).toContain('intent-policy-01');
  }, 180_000);
});
