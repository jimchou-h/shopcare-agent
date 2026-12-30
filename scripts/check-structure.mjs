#!/usr/bin/env node
// 只读导航一致性检查：核对 README 文件职责索引、正文源码链接与实际工作树是否一致。
// 不联网、不读取凭证内容、不改写工作区；成功返回 0，发现问题返回非零并逐项给出路径与原因。

import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { indexWorktreePaths, listWorktreePaths, resolveInside } from './repository-paths.mjs';

// 默认检查本仓库；显式传入根目录仅供夹具测试使用，正常命令无需参数。
const REPO = resolve(process.argv[2] ?? dirname(fileURLToPath(import.meta.url)), process.argv[2] ? '.' : '..');
const README = join(REPO, 'README.md');
const BEGIN = '<!-- structure:begin -->';
const END = '<!-- structure:end -->';
const ROW = /^\|\s*\[([^\]]+)\]\(([^)]+)\)\s*\|\s*(.*?)\s*\|\s*$/;
// 正文中的 Markdown 行内链接；只用来发现引用，真正判定统一走 resolveInRepo。
const BODY_LINK = /\[([^\]]*)\]\(([^)]+)\)/g;

/** 只登记这三类文件；其余目录（tests/content/docs/openspec 等）按目录导航即可。 */
function inScope(path) {
  if (path === 'README.md') return false;
  if (path.startsWith('src/') || path.startsWith('scripts/')) return true;
  // 根目录下的受版本管理文件（不含路径分隔符）。
  return !path.includes('/') && !path.includes('\\');
}

/** 实际应登记的文件，排除工作树中已删除的项。 */
function worktreeFiles(files) {
  return files.filter(inScope).filter((path) => {
    try {
      return statSync(join(REPO, path)).isFile();
    } catch {
      return false;
    }
  });
}

function parseIndex(text) {
  const start = text.indexOf(BEGIN);
  const end = text.indexOf(END);
  if (start === -1 || end === -1 || end < start) {
    return { entries: [], section: '', markerError: 'README 缺少成对的 structure:begin / structure:end 注释' };
  }
  const section = text.slice(start + BEGIN.length, end);
  const entries = [];
  for (const line of section.split('\n')) {
    const match = ROW.exec(line.trim());
    if (match) entries.push({ label: match[1], path: match[2], duty: match[3] });
  }
  return { entries, section, markerError: undefined };
}

/** 仅解析仓库内相对路径链接，拒绝绝对、外部、协议与跳出仓库的路径。 */
function resolveInRepo(link) {
  if (!link || isAbsolute(link) || /^[a-z]+:/i.test(link) || link.startsWith('//')) return undefined;
  const cleaned = link.split('#')[0].split('?')[0];
  if (!cleaned) return undefined;
  return resolveInside(REPO, cleaned);
}

/**
 * 核对正文（索引区之外）所有指向仓库内相对路径的 Markdown 链接。
 *
 * 无论是源码、文档、测试还是规格，只要链接指向仓库内相对路径，都必须真实可达且大小写正确：
 * 正文按目录导航时任何失效入口都会让维护者扑空。重复链接按「原始路径」去重（保留大小写），
 * 因此先写正确的 src/app.ts 再写 src/APP.ts 不会被吞掉；完全相同的诊断只保留一条。
 */
function checkBodyLinks(text, realCase, problems) {
  // 把索引区整段挖掉，避免正文检查与索引条目重复报告同一行。
  const start = text.indexOf(BEGIN);
  const end = text.indexOf(END);
  const body = start !== -1 && end > start
    ? text.slice(0, start) + text.slice(end + END.length)
    : text;
  const seen = new Set();
  const diagnostics = new Set();
  const report = (message) => {
    if (!diagnostics.has(message)) {
      diagnostics.add(message);
      problems.push(message);
    }
  };
  for (const match of body.matchAll(BODY_LINK)) {
    const target = resolveInRepo(match[2]);
    if (!target) continue; // 外部、协议或跳出仓库的链接按目录导航处理，不在本检查范围。
    // 按原始链接路径去重，大小写不同视为不同引用，避免正确路径掩盖随后的错误写法。
    const key = match[2].split('#')[0].split('?')[0];
    if (seen.has(key)) continue;
    seen.add(key);

    const cased = realCase.get(target.toLowerCase());
    // 大小写不敏感文件系统上 existsSync 会放过 src/APP.ts → src/app.ts，
    // 因此只要工作树存在同名而大小写不同的真实路径，就按大小写错误报告。
    if (cased && cased !== target) {
      report(`正文链接大小写错误：登记为 ${target}，实际为 ${cased}`);
      continue;
    }

    const full = join(REPO, target);
    let isDir = false;
    let isFile = false;
    try {
      isDir = statSync(full).isDirectory();
      isFile = statSync(full).isFile();
    } catch {
      // 目标不存在：下面按是否带尾斜杠给出对应诊断。
    }
    // 带尾斜杠表示目录链接，必须指向真实目录；不带斜杠的文件/目录按存在性判定。
    if (key.endsWith('/') && !isDir) {
      report(`正文目录链接失效：${target}`);
    } else if (!isDir && !isFile) {
      report(`正文链接失效：${target}`);
    }
  }
}

function main() {
  const problems = [];
  const text = existsSync(README) ? readFileSync(README, 'utf8') : '';
  const { entries, markerError } = parseIndex(text);
  if (markerError) problems.push(markerError);

  let files;
  try {
    files = listWorktreePaths(REPO);
  } catch {
    process.stderr.write('check:structure 失败：无法读取 Git 文件清单\n');
    process.exitCode = 1;
    return;
  }
  const expected = new Set(worktreeFiles(files));
  const realCase = indexWorktreePaths(files).byLower;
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

  // 正文里的仓库内相对链接也要可达：防止正文引用已移动/失效的路径却因索引正确而漏报。
  checkBodyLinks(text, realCase, problems);

  if (problems.length > 0) {
    process.stderr.write('check:structure 失败：\n');
    for (const problem of problems) process.stderr.write(`  - ${problem}\n`);
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`check:structure 通过：${expected.size} 个文件与 README 索引一致。\n`);
}

main();
