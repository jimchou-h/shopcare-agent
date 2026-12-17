#!/usr/bin/env node
// 只读导航一致性检查：核对 README 文件职责索引、正文源码链接与实际工作树是否一致。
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
// 正文中的 Markdown 行内链接；只用来发现引用，真正判定统一走 resolveInRepo。
const BODY_LINK = /\[([^\]]*)\]\(([^)]+)\)/g;

/** 只登记这三类文件；其余目录（tests/content/docs/openspec 等）按目录导航即可。 */
function inScope(path) {
  if (path === 'README.md') return false;
  if (path.startsWith('src/') || path.startsWith('scripts/')) return true;
  // 根目录下的受版本管理文件（不含路径分隔符）。
  return !path.includes('/') && !path.includes('\\');
}

// git 默认把非 ASCII 路径转成带引号的八进制转义（"src/\350..."），会导致中文路径漏检。
// 统一用 -z 输出 NUL 分隔的原始字节路径，再按 NUL 切分，保留中文与真实大小写。
function gitLines(args) {
  try {
    return execFileSync('git', [...args, '-z'], { cwd: REPO, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      .split('\0')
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

/** 工作树里的全部路径（不限登记范围）与真实大小写，供正文链接核对存在性与大小写。 */
function realCaseByLower() {
  const tracked = gitLines(['ls-files']);
  const untracked = gitLines(['ls-files', '--others', '--exclude-standard']);
  const map = new Map();
  for (const path of new Set([...tracked, ...untracked].map((p) => p.replace(/\\/g, '/')))) {
    map.set(path.toLowerCase(), path);
    // 同时登记各级父目录的真实大小写，供正文目录链接核对。
    const parts = path.split('/');
    for (let i = 1; i < parts.length; i++) {
      const dir = parts.slice(0, i).join('/');
      if (!map.has(dir.toLowerCase())) map.set(dir.toLowerCase(), dir);
    }
  }
  return map;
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
  const target = normalize(resolve(REPO, cleaned));
  if (target !== REPO && !target.startsWith(REPO + sep)) return undefined;
  return relative(REPO, target).replace(/\\/g, '/');
}

/**
 * 核对正文（索引区之外）指向仓库内源码路径的 Markdown 链接。
 *
 * 正文允许重复引用同一文件（阅读路径会多次出现），因此这里只校验「引用必须可达且大小写正确」，
 * 不参与主条目的重复判定。 Checks whether a link that points into src/ or scripts/ really exists,
 * keeps directory links (trailing slash) valid, and reports case-only mismatches on a
 * case-insensitive filesystem via the worktree real-case map.
 */
function checkBodyLinks(text, section, realCase, problems) {
  // 把索引区整段挖掉，避免正文检查与索引条目重复报告同一行。
  const start = text.indexOf(BEGIN);
  const end = text.indexOf(END);
  const body = start !== -1 && end > start
    ? text.slice(0, start) + text.slice(end + END.length)
    : text;
  const seen = new Set();
  for (const match of body.matchAll(BODY_LINK)) {
    const target = resolveInRepo(match[2]);
    if (!target) continue;
    const wantsDir = match[2].split('#')[0].split('?')[0].endsWith('/');
    // 目录引用覆盖整个仓库（正文按目录导航）；文件引用只管源码与工具目录，
    // 文档/规格/题集等文件按目录导航即可，避免正文大量相对链接要求逐一登记。
    if (!wantsDir && !target.startsWith('src/') && !target.startsWith('scripts/')) continue;
    const key = `${target.toLowerCase()}|${wantsDir}`;
    if (seen.has(key)) continue; // 同一正文链接重复出现只报一次。
    seen.add(key);
    const cased = realCase.get(target.toLowerCase());
    if (wantsDir) {
      // 目录链接：存在且必须是目录。
      const full = join(REPO, target);
      let isDir = false;
      try {
        isDir = statSync(full).isDirectory();
      } catch {
        isDir = false;
      }
      if (!isDir) problems.push(`正文目录链接失效：${target}`);
      if (cased && cased !== target) problems.push(`正文链接大小写错误：登记为 ${target}，实际为 ${cased}`);
      continue;
    }
    // 文件链接：大小写不符（大小写不敏感文件系统上 existsSync 会放过）优先按大小写报错。
    if (cased && cased !== target) {
      problems.push(`正文链接大小写错误：登记为 ${target}，实际为 ${cased}`);
    } else if (!existsSync(join(REPO, target))) {
      problems.push(`正文链接失效：${target}`);
    }
  }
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

  // 正文里的源码链接也要可达：防止正文引用已移动/不存在的源码却因索引正确而漏报。
  checkBodyLinks(text, markerError ? '' : parseIndex(text).section, realCase, problems);

  if (problems.length > 0) {
    console.error('check:structure 失败：');
    for (const problem of problems) console.error(`  - ${problem}`);
    process.exitCode = 1;
    return;
  }
  console.log(`check:structure 通过：${expected.size} 个文件与 README 索引一致。`);
}

main();
