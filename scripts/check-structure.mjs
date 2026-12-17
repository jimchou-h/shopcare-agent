#!/usr/bin/env node
// 只读导航一致性检查：核对 README 文件职责索引与实际工作树是否一致。
// 不联网、不读取凭证内容、不改写工作区；成功返回 0，发现问题返回非零并逐项给出路径与原因。

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

// 默认检查本仓库；显式传入根目录仅供夹具测试使用，正常命令无需参数。
const REPO = resolve(process.argv[2] ?? dirname(fileURLToPath(import.meta.url)), process.argv[2] ? '.' : '..');
const README = join(REPO, 'README.md');
const BEGIN = '<!-- structure:begin -->';
const END = '<!-- structure:end -->';
const ROW = /^\|\s*\[([^\]]+)\]\(([^)]+)\)\s*\|\s*(.*?)\s*\|\s*$/;

/** 只登记这三类文件；其余目录（tests/content/docs/openspec 等）按目录导航即可。 */
function inScope(path) {
  if (path === 'README.md') return false;
  if (path.startsWith('src/') || path.startsWith('scripts/')) return true;
  // 根目录下的受版本管理文件（不含路径分隔符）。
  return !path.includes('/') && !path.includes('\\');
}

function gitLines(args) {
  try {
    return execFileSync('git', args, { cwd: REPO, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

/** 实际应登记的工作树文件：跟踪文件 + 未忽略的新文件，排除已删除项。 */
function worktreeFiles() {
  const tracked = gitLines(['ls-files']);
  const untracked = gitLines(['ls-files', '--others', '--exclude-standard']);
  const all = new Set([...tracked, ...untracked].map((p) => p.replace(/\\/g, '/')));
  return [...all]
    .filter(inScope)
    .filter((path) => {
      const full = join(REPO, path);
      try {
        return existsSync(full) && statSync(full).isFile();
      } catch {
        return false;
      }
    });
}

/** 把工作树里的真实大小写映射出来，用于检测仅大小写不同的错误路径。 */
function realCaseByLower() {
  const map = new Map();
  for (const path of worktreeFiles()) {
    map.set(path.toLowerCase(), path);
  }
  return map;
}

function parseIndex(text) {
  const start = text.indexOf(BEGIN);
  const end = text.indexOf(END);
  if (start === -1 || end === -1 || end < start) {
    return { entries: [], markerError: 'README 缺少成对的 structure:begin / structure:end 注释' };
  }
  const section = text.slice(start + BEGIN.length, end);
  const entries = [];
  for (const line of section.split('\n')) {
    const match = ROW.exec(line.trim());
    if (match) entries.push({ label: match[1], path: match[2], duty: match[3] });
  }
  return { entries, markerError: undefined };
}

/** 仅解析仓库内相对路径链接，拒绝绝对、外部、协议与跳出仓库的路径。 */
function resolveInRepo(link) {
  if (!link || isAbsolute(link) || /^[a-z]+:/i.test(link) || link.startsWith('//')) return undefined;
  const cleaned = link.split('#')[0].split('?')[0];
  if (!cleaned) return undefined;
  const target = normalize(resolve(REPO, cleaned));
  if (target !== REPO && !target.startsWith(REPO + sep)) return undefined;
  return relative(REPO, target).replace(/\\/g, '/');
}

function main() {
  const problems = [];
  const text = existsSync(README) ? readFileSync(README, 'utf8') : '';
  const { entries, markerError } = parseIndex(text);
  if (markerError) problems.push(markerError);

  const expected = new Set(worktreeFiles());
  const realCase = realCaseByLower();
  const seen = new Map();

  for (const entry of entries) {
    const target = resolveInRepo(entry.path);
    if (!target) {
      problems.push(`导航链接指向仓库外或非法路径：${entry.path}`);
      continue;
    }
    if (seen.has(target)) {
      problems.push(`重复主条目：${target}`);
    } else {
      seen.set(target, entry);
    }
    if (!entry.duty.trim()) {
      problems.push(`职责为空：${target}`);
    }
    // 大小写不敏感的文件系统上 existsSync 会放过 src/APP.ts 指向 src/app.ts，
    // 因此对每个登记路径都用工作树真实大小写核对，不仅限于路径不存在时。
    const cased = realCase.get(target.toLowerCase());
    if (inScope(target) && cased && cased !== target) {
      problems.push(`路径大小写错误：登记为 ${target}，实际为 ${cased}`);
    } else if (!existsSync(join(REPO, target))) {
      problems.push(`失效路径：${target}`);
    }
  }

  for (const path of expected) {
    if (!seen.has(path)) {
      problems.push(`漏登文件：${path}`);
    }
  }

  if (problems.length > 0) {
    console.error('check:structure 失败：');
    for (const problem of problems) console.error(`  - ${problem}`);
    process.exitCode = 1;
    return;
  }
  console.log(`check:structure 通过：${expected.size} 个文件与 README 索引一致。`);
}

main();
