import { execFile } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { z } from 'zod';

const reportSchema = z.object({
  exitCode: z.number(),
  errorCount: z.number(),
  results: z.array(z.object({
    filePath: z.string(),
    messages: z.array(z.object({ rule: z.string().nullable(), line: z.number() }))
  })),
  runErrors: z.array(z.object({ code: z.string() }))
});

const manifest = JSON.parse(readFileSync('package.json', 'utf8'));
const cli = resolve('scripts/lint.mjs');

it('三个目录分别使用只读 JSON 扫描，不在第一处违规后短路', () => {
  expect(manifest.scripts.lint).toBe('node scripts/lint.mjs');
  for (const scope of ['src', 'tests', 'scripts']) {
    expect(manifest.scripts[`lint:${scope}`]).toBe(`node scripts/lint.mjs ${scope}`);
  }
});

it('检查真实配置的范围、诊断位置、存量替换和故障优先级', async () => {
  // 放在仓库内部以复用本地依赖。只在副本中制造故障，绝不修改工作区配置。
  const cwd = mkdtempSync(resolve('.quality-fixture-'));
  const put = (file: string, text: string) => writeFileSync(join(cwd, file), text);
  const snapshot = () => readdirSync(cwd, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => [entry.parentPath, entry.name, readFileSync(join(entry.parentPath, entry.name), 'utf8')])
    .sort();

  try {
    for (const dir of ['src/shared', 'src/web', 'src/lib', 'scripts', 'tests']) {
      mkdirSync(join(cwd, dir), { recursive: true });
    }
    for (const name of ['package.json', 'eslint.config.cjs', '.stylelintrc.cjs']) {
      copyFileSync(name, join(cwd, name));
    }
    put('tsconfig.json', JSON.stringify({ compilerOptions: { noEmit: true }, include: ['src', 'tests'] }));
    put('src/shared/example.ts', 'export const example: { enabled: boolean } = {\n  enabled: true\n};\ndebugger;\n');
    put('src/web/example.css', '.example { color: #zzzzzz; }\n');
    put('src/lib/probe.css', '.probe { color: #zzzzzz; }\n');
    put('scripts/example.mjs', 'const cwd = process.cwd();\nproces.cwd();\n');
    put('src/shared/bad-import.mjs', "import './misspelled.js';\n");
    put('tests/clean.js', 'export const answer = 42;\n');

    // 同进程复用解析器，避免为每个规则样例冷启动一次 CLI。
    const { scan } = createRequire(import.meta.url)('code-lint-fs');
    const check = async (include: string) => reportSchema.parse(await scan({ cwd, include }));
    const before = snapshot();
    const run = async () => {
      const failure = await promisify(execFile)(process.execPath, [cli, 'src'], {
        cwd, timeout: 60000
      }).catch((error: unknown) => z.object({ code: z.number(), stdout: z.string() }).parse(error));
      const report = reportSchema.parse(JSON.parse(failure.stdout));
      expect(failure).toHaveProperty('code', report.exitCode);
      return report;
    };
    const src = await run();
    const scripts = await check('scripts');
    expect(src.exitCode).toBe(1);
    expect(scripts.exitCode).toBe(1);
    const diagnostics = (report: typeof src) => report.results.flatMap((file) =>
      file.messages.map(({ rule, line }) => [file.filePath, rule, line]));
    expect(diagnostics(src)).toContainEqual(['src/shared/example.ts', 'no-debugger', 4]);
    expect(diagnostics(src)).toContainEqual(['src/web/example.css', 'color-no-invalid-hex', 1]);
    expect(diagnostics(src)).toContainEqual(['src/lib/probe.css', 'color-no-invalid-hex', 1]);
    expect(diagnostics(src)).toContainEqual(['src/shared/bad-import.mjs', 'import/no-unresolved', 1]);
    expect(diagnostics(src)).not.toContainEqual(['src/shared/example.ts', 'comma-dangle', 2]);
    expect(src.results.every((file) => file.filePath.startsWith('src/'))).toBe(true);
    expect(diagnostics(scripts).filter(([, rule]) => rule === 'no-undef'))
      .toEqual([['scripts/example.mjs', 'no-undef', 2]]);
    expect(snapshot()).toEqual(before);

    expect((await check('tests')).exitCode).toBe(0);
    put('tests/clean.js', 'debugger;\n');
    const old = await check('tests');
    rmSync(join(cwd, 'tests/clean.js'));
    put('tests/new.js', 'debugger;\n');
    const next = await check('tests');
    expect(next.errorCount).toBe(old.errorCount);
    expect(diagnostics(old)).toContainEqual(['tests/clean.js', 'no-debugger', 1]);
    expect(diagnostics(next)).toContainEqual(['tests/new.js', 'no-debugger', 1]);
    rmSync(join(cwd, 'tests/new.js'));
    put('tests/ignored.txt', 'no supported files');
    expect(await check('tests')).toMatchObject({ exitCode: 2, runErrors: [{ code: 'NO_FILES' }] });

    // 独立进程重新加载损坏的样式配置，同时验证 CLI 退出码优先于已有规则错误。
    put('.stylelintrc.cjs', 'module.exports = { extends: ["missing-stylelint-config"] };\n');
    const report = await run();
    expect(report).toMatchObject({ exitCode: 2, runErrors: [{ code: 'MISSING_DEPENDENCY' }] });
    expect(diagnostics(report)).toContainEqual(['src/shared/example.ts', 'no-debugger', 4]);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 120000);
it('统一项目命令从三个目录报告真实违规、故障与逐文件覆盖', async () => {
  const cwd = mkdtempSync(resolve('.quality-gate-'));
  const put = (file: string, content: string) => writeFileSync(join(cwd, file), content);
  const packageScripts = Object.fromEntries(['lint', 'lint:src', 'lint:tests', 'lint:scripts'].map(
    (name) => [name, manifest.scripts[name].replace('scripts/lint.mjs', JSON.stringify(cli))]
  ));
  const scopes = ['src', 'tests', 'scripts'];
  const group = reportSchema.extend({
    runErrors: z.array(z.object({ code: z.string(), message: z.string() })),
    warningCount: z.number(),
    engines: z.record(z.string(), z.object({ files: z.array(z.string()) }))
  });
  const failedGroup = z.object({ exitCode: z.literal(2), failure: z.string() });
  const aggregate = z.object({
    exitCode: z.number(), scopes: z.record(z.string(), group.or(failedGroup))
  });
  const execute = promisify(execFile);
  async function run(command: string, expected: number, preload?: string) {
    const env = { ...process.env };
    if (preload) env.NODE_OPTIONS = `--require=${JSON.stringify(join(cwd, preload))}`;
    const args = ['--silent', command];
    const manager = process.env.npm_execpath;
    const options = { cwd, env, timeout: 120000 };
    const windows = process.platform === 'win32';
    const managerArgs = windows ? ['/d', '/c', 'pnpm', ...args] : args;
    const task = manager && /pnpm/iu.test(manager)
      ? execute(process.execPath, [manager, ...args], options)
      : execute(windows ? 'cmd.exe' : 'pnpm', managerArgs, options);
    const output = await task.catch((error: unknown) =>
      z.object({ code: z.number(), stdout: z.string(), stderr: z.string() }).parse(error));
    const exitCode = 'code' in output ? output.code : 0;
    expect(exitCode, output.stderr || output.stdout).toBe(expected);
    return JSON.parse(output.stdout);
  }

  const runAll = async (expected: number, preload?: string) => {
    const report = aggregate.parse(await run('lint', expected, preload));
    expect(report.exitCode).toBe(expected);
    expect(Object.keys(report.scopes)).toEqual(scopes);
    for (const [name, detail] of Object.entries(report.scopes)) {
      if ('results' in detail) {
        expect(detail.results.every(({ filePath }) => filePath.startsWith(`${name}/`))).toBe(true);
      }
    }
    return report.scopes;
  };

  try {
    for (const dir of ['src/lib/nested', 'src/build', 'tests', 'scripts']) mkdirSync(join(cwd, dir), { recursive: true });
    copyFileSync('.stylelintrc.cjs', join(cwd, '.stylelintrc.cjs'));
    put('eslint.config.cjs', [
      'module.exports = [{',
      '  files: ["**/*.{mjs,mts}"],',
      '  rules: { "no-debugger": "error", "max-len": ["warn", 100] }',
      '}];'
    ].join('\n'));
    put('package.json', JSON.stringify({ type: 'module', scripts: packageScripts }));
    put('tsconfig.json', JSON.stringify({ compilerOptions: { noEmit: true }, include: ['src', 'tests'] }));
    put('src/lib/nested/probe.css', '.probe { color: #fff; }\n');
    put('src/build/ignored.mjs', 'debugger;\n');
    put('src/second.mts', 'export const second = 2;\n');
    const sample = 'export const answer = 42;\n';
    for (const scope of scopes) put(`${scope}/sample.mjs`, sample);

    const original = readFileSync(join(cwd, 'eslint.config.cjs'), 'utf8');
    const clean = await runAll(0);
    expect(clean.src).toMatchObject({ engines: {
      eslint: { files: ['src/sample.mjs', 'src/second.mts'] },
      stylelint: { files: ['src/lib/nested/probe.css'] }
    } });
    expect(clean.tests).toMatchObject({ results: [], engines: { stylelint: { files: [] } } });

    async function checkViolation(scope: string) {
      const file = `${scope}/sample.mjs`;
      put(file, 'debugger;\n');
      const result = await runAll(1);
      if (scope === 'tests') {
        await Promise.all(scopes.map(async (name) => {
          const individual = await run(`lint:${name}`, Number(name === scope));
          expect(individual).toMatchObject(group.parse(result[name]));
        }));
      }
      expect(result[scope]).toMatchObject({ results: [
        { filePath: file, messages: [expect.objectContaining({ line: 1, rule: 'no-debugger' })] }
      ] });
      expect(readFileSync(join(cwd, file), 'utf8')).toBe('debugger;\n');
      expect(readFileSync(join(cwd, 'eslint.config.cjs'), 'utf8')).toBe(original);
      put(file, sample);
    }
    await checkViolation('src');
    await checkViolation('tests');
    await checkViolation('scripts');
    expect(await runAll(0)).toEqual(clean);

    put('src/sample.mjs', `export const answer = '${'x'.repeat(145)}';\n`);
    expect((await runAll(0)).src).toMatchObject({ warningCount: 1, errorCount: 0 });
    put('src/sample.mjs', 'debugger;\n');
    put('.stylelintrc.cjs', 'module.exports = { extends: ["missing-stylelint-config"] };');
    expect((await runAll(2)).src).toMatchObject({ errorCount: 1, runErrors: [{ code: 'MISSING_DEPENDENCY' }] });
    copyFileSync('.stylelintrc.cjs', join(cwd, '.stylelintrc.cjs'));
    put('src/sample.mjs', sample);
    put('tests/sample.mjs', 'export const =\n');
    expect((await runAll(2)).tests).toMatchObject({ runErrors: [{ code: 'PARSE_FAILED' }] });
    rmSync(join(cwd, 'tests/sample.mjs'));
    expect((await runAll(2)).tests).toMatchObject({ runErrors: [{ code: 'NO_FILES' }] });
    put('tests/only.css', '.fixture { color: #fff; }\n');
    const cssOnly = await runAll(2);
    expect(cssOnly.tests).toMatchObject({
      runErrors: [{ code: 'NO_FILES' }],
      engines: { eslint: { files: [] }, stylelint: { files: ['tests/only.css'] } }
    });
    expect(cssOnly.scripts).toEqual(clean.scripts);
    rmSync(join(cwd, 'tests/only.css'));
    put('tests/sample.mjs', sample);
    put('eslint.config.cjs', `${original}\nmodule.exports.unshift({ ignores: ['src/second.mts'] });\n`);
    expect((await runAll(2)).src).toMatchObject({ runErrors: [{ message: expect.stringContaining('second.mts') }] });
    put('eslint.config.cjs', 'module.exports = [{ files: ["**/*.{mjs,mts}"] }];');
    expect((await runAll(2)).src).toMatchObject({ runErrors: [{ code: 'MISSING_CONFIG' }] });
    put('eslint.config.cjs', original);

    put('inject.cjs', [
      "const child = require('node:child_process');",
      "const { syncBuiltinESMExports } = require('node:module');",
      "const spawn = child.spawnSync;",
      "child.spawnSync = (bin, args, opts) => {",
      "  if (args[1] === 'src') return { status: 0, stdout: '[' };",
      "  if (args[1] === 'tests') return { status: null, signal: 'SIGTERM' };",
      "  const result = spawn(bin, args, opts);",
      "  return { ...result, status: 1 };",
      "};",
      "syncBuiltinESMExports();"
    ].join('\n'));
    const corrupt = await runAll(2, 'inject.cjs');
    expect(corrupt.src).toMatchObject({ failure: expect.any(String) });
    expect(corrupt.tests).toMatchObject({ failure: expect.stringContaining('SIGTERM') });
    expect(corrupt.scripts).toMatchObject({ failure: expect.stringContaining('退出码') });

    put('duplicate.cjs', [
      "const { ESLint } = require('eslint');",
      "const lint = ESLint.prototype.lintFiles;",
      "ESLint.prototype.lintFiles = async function(files) {",
      "  const result = await lint.call(this, files);",
      "  return files.length === 2 ? [result[0], result[0]] : result;",
      "};"
    ].join('\n'));
    const coverage = await runAll(2, 'duplicate.cjs');
    expect(coverage.src).toMatchObject({ runErrors: [
      { message: expect.stringContaining('src/second.mts') }
    ] });
    expect(coverage.tests).toEqual(clean.tests);
    expect(coverage.scripts).toEqual(clean.scripts);
    expect(await runAll(0)).toEqual(clean);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 300000);
