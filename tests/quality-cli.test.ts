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
    put('src/shared/example.ts', 'export const example = {\n  enabled: true\n};\ndebugger;\n');
    put('src/web/example.css', '.example { color: #zzzzzz; }\n');
    put('src/lib/probe.css', '.probe { color: #zzzzzz; }\n');
    put('scripts/example.mjs', 'const cwd = process.cwd();\nproces.cwd();\n');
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
