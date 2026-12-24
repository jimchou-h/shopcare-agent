import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runProcess } from './support/async-process';

/**
 * 导航检查器的隔离夹具：在临时 Git 仓库里核对正常清单与各类反例。
 * 检查器只读、无模型调用，这里只写临时仓库，不碰工作区。
 */
const CHECKER = 'scripts/check-structure.mjs';
const dirs: string[] = [];

interface RepoSpec {
  files: Record<string, string>;
  rows: string[];
  body?: string;
}

async function makeRepo(opts: RepoSpec): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'check-structure-'));
  dirs.push(dir);
  const git = async (args: string[]): Promise<void> => {
    const result = await runProcess('git', args, { cwd: dir });
    if (result.status !== 0) throw new Error(`git ${args.join(' ')} 失败`);
  };
  await git(['init', '-q']);
  for (const [path, content] of Object.entries(opts.files)) {
    const full = join(dir, path);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content);
  }
  const readme = `${opts.body ?? ''}\n<!-- structure:begin -->\n${opts.rows.join('\n')}\n<!-- structure:end -->\n`;
  writeFileSync(join(dir, 'README.md'), readme);
  // 跟踪所有已放置文件，使 untracked 场景可由调用方再补写文件模拟。
  await git(['add', '-A']);
  return dir;
}

async function runCheck(dir: string): Promise<{ code: number; out: string }> {
  const result = await runProcess(process.execPath, [join(process.cwd(), CHECKER), dir], { cwd: dir });
  return { code: result.status ?? 1, out: `${result.stdout}${result.stderr}` };
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const row = (path: string, duty = '说明职责'): string =>
  `| [${path.split('/').at(-1)}](${path}) | ${duty} |`;
const baseFiles: Record<string, string> = {
  'src/app.ts': '// app',
  'scripts/tool.mjs': '// tool',
  'package.json': '{}'
};
const baseRows = (): string[] => [
  row('src/app.ts', '应用装配'),
  row('scripts/tool.mjs', '工具'),
  row('package.json', '清单')
];

describe('check:structure 导航一致性检查', () => {
  it('正常清单返回零', async () => {
    const dir = await makeRepo({ files: { ...baseFiles, 'docs/notes.md': '不在登记范围' }, rows: baseRows() });
    const result = await runCheck(dir);
    expect(result.code).toBe(0);
    expect(result.out).toContain('通过');
  });

  it('漏登新增、移动后旧路径与空职责均报错并指出路径', async () => {
    const dir = await makeRepo({
      files: { ...baseFiles, 'src/new.ts': '// new' },
      rows: [
        row('src/app.ts', '应用装配'),
        row('src/gone.ts', '已移动文件的旧路径'),
        row('scripts/tool.mjs', ''),
        row('package.json', '清单')
      ]
    });
    const result = await runCheck(dir);
    expect(result.code).not.toBe(0);
    expect(result.out).toContain('漏登文件：src/new.ts');
    expect(result.out).toContain('失效路径：src/gone.ts');
    expect(result.out).toContain('职责为空：scripts/tool.mjs');
  });

  it('重复主条目与错误大小写各报一次', async () => {
    const dir = await makeRepo({
      files: { 'src/app.ts': '// app', 'package.json': '{}' },
      rows: [row('src/app.ts'), row('src/app.ts'), row('src/APP.ts'), row('package.json', '清单')]
    });
    const result = await runCheck(dir);
    expect(result.code).not.toBe(0);
    expect(result.out).toContain('重复主条目：src/app.ts');
    expect(result.out).toContain('路径大小写错误');
  });

  it('阅读路径重复链接、不同目录同名文件与忽略产物不误报', async () => {
    const dir = await makeRepo({
      files: {
        'src/a/handoff.ts': '// a',
        'src/b/handoff.ts': '// b',
        'scripts/tool.mjs': '// tool',
        'package.json': '{}',
        'data/local.db': 'ignored'
      },
      rows: [
        row('src/a/handoff.ts', '甲目录换货'),
        row('src/b/handoff.ts', '乙目录退货'),
        row('scripts/tool.mjs', '工具'),
        row('package.json', '清单')
      ],
      body: '阅读路径再次引用 [app](src/a/handoff.ts) 与 [再次](src/a/handoff.ts#L1)，重复有效链接不误报。'
    });
    const result = await runCheck(dir);
    expect(result.code).toBe(0);
  });

  it('仓库外链接报错，缺失主条目标记报错', async () => {
    const dir = await makeRepo({
      files: { 'src/app.ts': '// app', 'package.json': '{}' },
      rows: [
        row('src/app.ts'),
        row('package.json', '清单'),
        '| [外部](https://example.com/x) | 说明 |',
        '| [逃逸](../../etc/passwd) | 说明 |'
      ]
    });
    const result = await runCheck(dir);
    expect(result.code).not.toBe(0);
    expect(result.out).toContain('仓库外或非法路径');
  });

  it('正文引用不存在的源码报失效', async () => {
    const dir = await makeRepo({ files: baseFiles, rows: baseRows(), body: '正文引用 [旧入口](src/old.ts) 已不存在。' });
    const result = await runCheck(dir);
    expect(result.code).not.toBe(0);
    expect(result.out).toContain('正文链接失效：src/old.ts');
  });

  it('正文源码链接大小写错误报出', async () => {
    const dir = await makeRepo({ files: baseFiles, rows: baseRows(), body: '正文引用 [入口](src/APP.ts)。' });
    const result = await runCheck(dir);
    expect(result.code).not.toBe(0);
    expect(result.out).toContain('正文链接大小写错误');
  });

  it('正文引用不存在的目录报失效', async () => {
    const dir = await makeRepo({ files: baseFiles, rows: baseRows(), body: '回归见 [目录](tests/absent/) 下的用例。' });
    const result = await runCheck(dir);
    expect(result.code).not.toBe(0);
    expect(result.out).toContain('正文目录链接失效：tests/absent');
  });

  it('正文目录链接大小写错误报出', async () => {
    const dir = await makeRepo({
      files: { ...baseFiles, 'docs/adr/note.md': '// note' },
      rows: baseRows(),
      body: '设计见 [目录](docs/ADR/)。'
    });
    const result = await runCheck(dir);
    expect(result.code).not.toBe(0);
    expect(result.out).toContain('正文链接大小写错误');
  });

  it('正文指向真实目录的链接不误报', async () => {
    const dir = await makeRepo({
      files: { ...baseFiles, 'docs/adr/note.md': '// note' },
      rows: baseRows(),
      body: '设计记录在 [目录](docs/adr/)。'
    });
    const result = await runCheck(dir);
    expect(result.code).toBe(0);
  });

  it('未登记的中文路径新文件也被识别', async () => {
    const dir = await makeRepo({ files: baseFiles, rows: baseRows() });
    // git 默认对中文路径做八进制转义，检查器须用 -z/NUL 分割才能发现此漏登。
    writeFileSync(join(dir, 'src', '订单.ts'), '// 订单');
    const result = await runCheck(dir);
    expect(result.code).not.toBe(0);
    expect(result.out).toContain('漏登文件：src/订单.ts');
  });

  it('先写正确路径再写大小写错误路径不被去重吞掉', async () => {
    const dir = await makeRepo({
      files: baseFiles,
      rows: baseRows(),
      body: '先看 [入口](src/app.ts)，再看 [再次](src/APP.ts)。'
    });
    const result = await runCheck(dir);
    expect(result.code).not.toBe(0);
    expect(result.out).toContain('正文链接大小写错误：登记为 src/APP.ts，实际为 src/app.ts');
  });

  it('正文顶级目录大小写错误报出', async () => {
    const dir = await makeRepo({ files: baseFiles, rows: baseRows(), body: '入口在 [SRC](SRC/app.ts)。' });
    const result = await runCheck(dir);
    expect(result.code).not.toBe(0);
    expect(result.out).toContain('正文链接大小写错误');
  });

  it('正文引用不存在的文档文件报失效', async () => {
    const dir = await makeRepo({ files: baseFiles, rows: baseRows(), body: '手册见 [说明](docs/missing-guide.md)。' });
    const result = await runCheck(dir);
    expect(result.code).not.toBe(0);
    expect(result.out).toContain('正文链接失效：docs/missing-guide.md');
  });

  it('正文引用不存在的测试文件报失效', async () => {
    const dir = await makeRepo({ files: baseFiles, rows: baseRows(), body: '回归见 [用例](tests/missing.test.ts)。' });
    const result = await runCheck(dir);
    expect(result.code).not.toBe(0);
    expect(result.out).toContain('正文链接失效：tests/missing.test.ts');
  });

  it('正文无尾斜杠的失效目录也报失效', async () => {
    const dir = await makeRepo({ files: baseFiles, rows: baseRows(), body: '归档见 [目录](openspec/changes/absent)。' });
    const result = await runCheck(dir);
    expect(result.code).not.toBe(0);
    expect(result.out).toContain('正文链接失效：openspec/changes/absent');
  });
});
