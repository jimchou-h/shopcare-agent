import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

/**
 * 导航检查器的隔离夹具：在临时 Git 仓库里核对正常清单与各类反例。
 * 检查器只读、无模型调用，这里只改临时目录，不触碰工作区。
 */
const CHECKER = join(process.cwd(), 'scripts/check-structure.mjs');
const tempDirs: string[] = [];

function makeRepo(files: Record<string, string>, index: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'shopcare-structure-'));
  tempDirs.push(dir);
  execFileSync('git', ['init', '-q'], { cwd: dir });
  for (const [path, content] of Object.entries(files)) {
    const full = join(dir, path);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content);
  }
  writeFileSync(
    join(dir, 'README.md'),
    `# 夹具\n\n<!-- structure:begin -->\n${index}\n<!-- structure:end -->\n`
  );
  execFileSync('git', ['add', '-A'], { cwd: dir });
  return dir;
}

function runCheck(dir: string): { code: number; out: string } {
  try {
    const out = execFileSync('node', [CHECKER, dir], { cwd: dir, encoding: 'utf8' });
    return { code: 0, out };
  } catch (error) {
    const e = error as { status: number; stdout: string; stderr: string };
    return { code: e.status, out: `${e.stdout ?? ''}${e.stderr ?? ''}` };
  }
}

const row = (path: string, duty = '说明职责') => `| [${path.split('/').at(-1)}](${path}) | ${duty} |`;

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('check:structure 导航一致性检查', () => {
  it('正常清单返回零', () => {
    const dir = makeRepo(
      {
        'src/app.ts': '// app',
        'scripts/tool.mjs': '// tool',
        'package.json': '{}',
        'docs/notes.md': '不在登记范围'
      },
      [row('src/app.ts', '应用装配'), row('scripts/tool.mjs', '工具'), row('package.json', '清单')].join('\n')
    );
    const result = runCheck(dir);
    expect(result.code).toBe(0);
    expect(result.out).toContain('通过');
  });

  it('漏登新增、移动后旧路径与空职责均报错并指出路径', () => {
    const dir = makeRepo(
      { 'src/app.ts': '// app', 'src/new.ts': '// new', 'scripts/tool.mjs': '// tool', 'package.json': '{}' },
      [
        row('src/app.ts', '应用装配'),
        row('src/gone.ts', '已移动文件的旧路径'),
        row('scripts/tool.mjs', ''),
        row('package.json', '清单')
      ].join('\n')
    );
    const result = runCheck(dir);
    expect(result.code).not.toBe(0);
    expect(result.out).toContain('漏登文件：src/new.ts');
    expect(result.out).toContain('失效路径：src/gone.ts');
    expect(result.out).toContain('职责为空：scripts/tool.mjs');
  });

  it('重复主条目与错误大小写各报一次', () => {
    const dir = makeRepo(
      { 'src/app.ts': '// app', 'package.json': '{}' },
      [row('src/app.ts'), row('src/app.ts'), row('src/APP.ts'), row('package.json', '清单')].join('\n')
    );
    const result = runCheck(dir);
    expect(result.code).not.toBe(0);
    expect(result.out).toContain('重复主条目：src/app.ts');
    expect(result.out).toContain('路径大小写错误');
  });

  it('阅读路径重复链接、不同目录同名文件与忽略产物不误报', () => {
    const dir = makeRepo(
      {
        'src/a/handoff.ts': '// a',
        'src/b/handoff.ts': '// b',
        'scripts/tool.mjs': '// tool',
        'package.json': '{}',
        'data/local.db': 'ignored'
      },
      [
        row('src/a/handoff.ts', '甲目录换货'),
        row('src/b/handoff.ts', '乙目录退货'),
        row('scripts/tool.mjs', '工具'),
        row('package.json', '清单')
      ].join('\n')
    );
    // README 阅读路径重复引用同一文件，不应被当作第二个主条目。
    const readme = join(dir, 'README.md');
    const withExtra = `${readFileSync(readme, 'utf8')}\n阅读路径再次引用 [app](src/a/handoff.ts) 与 [清单](package.json)。\n`;
    writeFileSync(readme, withExtra);
    const result = runCheck(dir);
    expect(result.code).toBe(0);
  });

  it('仓库外链接报错，缺失标记报错', () => {
    const dir = makeRepo(
      { 'src/app.ts': '// app', 'package.json': '{}' },
      [row('src/app.ts'), row('package.json', '清单'), '| [外部](https://example.com/x) | 说明 |', '| [逃逸](../../etc/passwd) | 说明 |'].join('\n')
    );
    const result = runCheck(dir);
    expect(result.code).not.toBe(0);
    expect(result.out).toContain('仓库外或非法路径');
  });
});
