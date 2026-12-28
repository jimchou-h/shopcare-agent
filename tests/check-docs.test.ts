import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { runProcess } from './support/async-process';

const checker = resolve('scripts/check-docs.mjs');
const tempDirs: string[] = [];

function put(root: string, path: string, content: string): void {
  const target = join(root, path);
  mkdirSync(join(target, '..'), { recursive: true });
  writeFileSync(target, content);
}

async function git(root: string, args: string[]): Promise<string> {
  const result = await runProcess('git', args, { cwd: root });
  expect(result.status, result.stderr).toBe(0);
  return result.stdout;
}

async function fixture(files: Record<string, string> = {}): Promise<string> {
  const root = mkdtempSync(join(tmpdir(), 'check-docs-'));
  tempDirs.push(root);
  await git(root, ['init', '-q']);
  for (const [path, content] of Object.entries(files)) put(root, path, content);
  await git(root, ['add', '-A']);
  return root;
}

async function check(root: string) {
  const result = await runProcess(process.execPath, [checker, root], { cwd: root });
  return { code: result.status, out: result.stdout + result.stderr };
}

afterEach(() => {
  for (const root of tempDirs.splice(0)) rmSync(root, { recursive: true, force: true });
});

it('逐行报告混合问题，修复后通过，检查不改文件或暂存区', async () => {
  const broken = [
    '[中文](docs/说明.md#中文标题)',
    '[旧文件](docs/missing.md)',
    '[大小写](Docs/说明.md)',
    '[旧锚点](docs/说明.md#过期)',
    '![丢图](docs/missing.svg)',
    '[越界](src/demo.ts#L1-L3)',
    '[私有](private/local.md)'
  ].join('\n');
  const root = await fixture({
    '.gitignore': 'private/\n',
    'README.md': broken,
    'docs/说明.md': '# 中文**标题**\n\n# 中文标题\n\n<a id="明确"></a>\n',
    'docs/有 空格.md': '# 标题\n',
    'docs/diagram.svg': '<svg/>',
    'src/demo.ts': 'const first = 1;\nconst second = 2;\n',
    'private/local.md': '# 私有\n'
  });

  const index = await git(root, ['ls-files', '--stage']);
  const result = await check(root);
  expect(result.code).toBe(1);
  expect(result.out).not.toContain('README.md:1 ');
  for (const [line, target, reason] of [
    [2, 'docs/missing.md', '未随工作树交付'],
    [3, 'Docs/说明.md', '大小写'],
    [4, 'docs/说明.md#过期', '锚点'],
    [5, 'docs/missing.svg', '未随工作树交付'],
    [6, 'src/demo.ts#L1-L3', '行号'],
    [7, 'private/local.md', '未随工作树交付']
  ]) {
    expect(result.out).toContain(`README.md:${line} ${target} — ${reason}`);
  }
  expect(readFileSync(join(root, 'README.md'), 'utf8')).toBe(broken);
  expect(await git(root, ['ls-files', '--stage'])).toBe(index);

  const fixed = [
    '# 首页',
    '',
    '[同页](#首页) · [显式](docs/说明.md#明确) · [重复](docs/说明.md#中文标题-1)',
    '[空格](<docs/有 空格.md#标题>) · [编码](docs/有%20空格.md#%E6%A0%87%E9%A2%98)',
    '[代码行](src/demo.ts#L1-L2) · [外部](https://example.invalid/no-network)',
    '',
    '| 表头 |',
    '| --- |',
    '| ![图][diagram] |',
    '',
    '[diagram]: docs/diagram.svg',
    '',
    '```md',
    '[示例](docs/not-delivered.md)',
    '```'
  ].join('\n');
  put(root, 'README.md', fixed);
  expect(await check(root)).toMatchObject({ code: 0 });
  expect(readFileSync(join(root, 'README.md'), 'utf8')).toBe(fixed);
  expect(await git(root, ['ls-files', '--stage'])).toBe(index);
});

it('检查归档落点，单列历史出链，拒绝外部路径与坏编码', async () => {
  const archived = 'openspec/changes/archive/old/design.md';
  const root = await fixture({
    'README.md': `[落点](${archived}#旧决策)\n`,
    [archived]: '# 旧决策\n\n[当时的本机报告](missing.json)\n',
    'content/faq.md': '[不扫描](missing.md)'
  });
  const result = await check(root);
  expect(result.code).toBe(0);
  expect(result.out).toContain('历史归档');
  expect(result.out).toContain(`${archived}:3 missing.json`);
  expect(result.out).not.toContain('content/faq.md');

  put(root, 'README.md', [
    `[坏落点](${archived}#不存在)`,
    '[逃逸](../outside.md)',
    '[编码逃逸](%2e%2e%2foutside.md)',
    '[坏编码](docs/bad%ZZ.md)',
    '<img src="missing.svg" alt="缺图">',
    '',
    '| 引用式链接 |',
    '| --- |',
    '| [查看][missing] |',
    '',
    '[missing]: docs/unknown.md'
  ].join('\n'));
  const failures = await check(root);
  expect(failures.code).toBe(1);
  expect(failures.out).toContain(`README.md:1 ${archived}#不存在 — 锚点`);
  expect(failures.out).toContain('README.md:2 ../outside.md — 仓库外');
  expect(failures.out).toContain('README.md:3 %2e%2e%2foutside.md — 仓库外');
  expect(failures.out).toContain('README.md:4 docs/bad%ZZ.md — URL 编码');
  expect(failures.out).toContain('README.md:5 missing.svg — 未随工作树交付');
  expect(failures.out).toContain('README.md:9 docs/unknown.md — 未随工作树交付');
});

it('空扫描、文件无法解析及非 Git 目录均失败', async () => {
  const root = await fixture({ 'content/faq.md': '# 只作为目标' });
  const empty = await check(root);
  expect(empty.code).toBe(1);
  expect(empty.out).toContain('没有可检查的现行 Markdown');

  writeFileSync(join(root, 'README.md'), Buffer.from([0xff, 0xfe, 0xff]));
  const unreadable = await check(root);
  expect(unreadable.code).toBe(1);
  expect(unreadable.out).toContain('README.md — 无法解析');

  const outside = mkdtempSync(join(tmpdir(), 'check-docs-no-git-'));
  tempDirs.push(outside);
  const noGit = await check(outside);
  expect(noGit.code).toBe(1);
  expect(noGit.out).toContain('无法读取 Git 文件清单');
});
