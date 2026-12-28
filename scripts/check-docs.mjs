#!/usr/bin/env node
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import GithubSlugger from 'github-slugger';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { gfm } from 'micromark-extension-gfm';
import { parseFragment } from 'parse5';
import { indexWorktreePaths, listWorktreePaths, relativeInside, resolveInside } from './repository-paths.mjs';

const ROOT = realpathSync(process.argv[2] ?? fileURLToPath(new URL('../', import.meta.url)));
const ARCHIVE = 'openspec/changes/archive/';
const HTML_URL_ATTRIBUTE = new Map([['a', 'href'], ['img', 'src']]);
const LINE_FRAGMENT = /^L(\d+)(?:-L(\d+))?$/;
const SOURCE = /^(?:[^/]+\.md$|docs\/|\.agents\/skills\/shopcare-deploy\/|openspec\/(?:[^/]+\.md$|specs\/|changes\/))/;
const GFM_OPTIONS = { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] };
const UTF8 = new TextDecoder('utf-8', { fatal: true });

function walk(node, visit, childrenKey = 'children') {
  visit(node);
  for (const child of node[childrenKey] ?? []) walk(child, visit, childrenKey);
}

function headingText(node) {
  if (node.type === 'html') return '';
  return node.alt ?? node.value ?? (node.children ?? []).map(headingText).join('');
}

function readMarkdown(path) {
  const root = fromMarkdown(readText(path), GFM_OPTIONS);
  const slugger = new GithubSlugger();
  const anchors = new Set();
  const definitions = new Map();
  const references = [];
  const links = [];

  walk(root, (node) => {
    const line = node.position?.start.line;
    switch (node.type) {
      case 'heading':
        anchors.add(slugger.slug(headingText(node)));
        break;
      case 'link':
      case 'image':
        links.push({ line, url: node.url });
        break;
      case 'definition':
        // CommonMark 重复定义时使用第一条。
        if (!definitions.has(node.identifier)) definitions.set(node.identifier, node.url);
        break;
      case 'linkReference':
      case 'imageReference':
        references.push({ line, identifier: node.identifier });
        break;
      case 'html':
        walk(parseFragment(node.value, { sourceCodeLocationInfo: true }), (element) => {
          const attrs = new Map(element.attrs?.map(({ name, value }) => [name, value]));
          const id = attrs.get('id');
          const name = attrs.get('name');
          if (id) anchors.add(id);
          if (element.tagName === 'a' && name) anchors.add(name);
          const key = HTML_URL_ATTRIBUTE.get(element.tagName);
          if (key && attrs.has(key)) {
            const offset = element.sourceCodeLocation.attrs[key].startLine;
            links.push({ line: line + offset - 1, url: attrs.get(key) });
          }
        }, 'childNodes');
        break;
      default:
        break;
    }
  });

  for (const { line, identifier } of references) {
    if (definitions.has(identifier)) links.push({ line, url: definitions.get(identifier) });
  }
  return { anchors, links: links.sort((left, right) => left.line - right.line) };
}

function realTarget(path) {
  const full = realpathSync(resolve(ROOT, path));
  if (relativeInside(ROOT, full) === undefined) throw new Error('仓库外路径');
  return full;
}

function readText(path) {
  return UTF8.decode(readFileSync(realTarget(path)));
}

function decodeLink(url) {
  const hash = url.indexOf('#');
  const pathname = hash === -1 ? url : url.slice(0, hash);
  return {
    pathname: decodeURIComponent(pathname.split('?')[0]),
    fragment: hash === -1 ? '' : decodeURIComponent(url.slice(hash + 1))
  };
}

function lineProblem(path, fragment, lineCounts) {
  const match = LINE_FRAGMENT.exec(fragment);
  if (!match) return '锚点只支持代码行号（例如 L2-L5）';
  const start = Number(match[1]);
  const end = Number(match[2] ?? match[1]);
  if (!lineCounts.has(path)) {
    const text = readText(path);
    lineCounts.set(path, text ? text.replace(/\r?\n$/, '').split(/\r\n|\n|\r/).length : 0);
  }
  if (start < 1 || end < start || end > lineCounts.get(path)) return '行号范围无效或越界';
  return undefined;
}

function checkLink(source, url, paths, markdown, lineCounts) {
  if (/^[a-z][a-z\d+.-]*:/i.test(url) && !/^(?:file:|[a-z]:)/i.test(url)) return undefined;
  if (url.startsWith('//')) return undefined;
  let decoded;
  try {
    decoded = decodeLink(url);
  } catch {
    return 'URL 编码无效';
  }
  const { pathname, fragment } = decoded;
  if (isAbsolute(pathname) || /^(?:file:|[a-z]:|[\\/])/i.test(pathname) || pathname.includes('\\')) {
    return '仓库外或非法绝对路径';
  }
  const target = pathname ? resolveInside(ROOT, resolve(ROOT, dirname(source), pathname)) : source;
  if (target === undefined) return '仓库外路径';
  if (!paths.exact.has(target)) {
    const actual = paths.byLower.get(target.toLowerCase());
    return actual ? `大小写错误，实际为 ${actual}` : '未随工作树交付（缺失或已忽略）';
  }

  let targetStat;
  try {
    const actual = realTarget(target);
    if (!paths.exact.has(relativeInside(ROOT, actual))) return '未随工作树交付（符号链接目标已忽略）';
    targetStat = statSync(actual);
  } catch (error) {
    return error.code === 'ENOENT' ? '未随工作树交付（已删除）' : `无法读取目标：${error.message}`;
  }
  if (pathname.endsWith('/') && !targetStat.isDirectory()) return '目录引用指向文件';
  if (!fragment) return undefined;
  if (!targetStat.isFile()) return '锚点须指向文件';
  if (target.endsWith('.md')) {
    if (markdown(target).anchors.has(fragment)) return undefined;
    if (!LINE_FRAGMENT.test(fragment)) return '锚点不存在';
  }
  return lineProblem(target, fragment, lineCounts);
}

function main() {
  let files;
  try {
    files = listWorktreePaths(ROOT);
  } catch {
    process.stderr.write('check:docs 失败：无法读取 Git 文件清单\n');
    process.exitCode = 1;
    return;
  }

  const paths = indexWorktreePaths(files);
  const cache = new Map();
  const lineCounts = new Map();
  const markdown = (path) => {
    if (!cache.has(path)) cache.set(path, readMarkdown(path));
    return cache.get(path);
  };
  const current = [];
  const historical = [];
  let currentCount = 0;
  for (const path of files.sort()) {
    if (!path.endsWith('.md') || !SOURCE.test(path)) continue;
    const isHistorical = path.startsWith(ARCHIVE);
    const issues = isHistorical ? historical : current;
    let document;
    try {
      document = markdown(path);
    } catch (error) {
      // Git 索引中的删除尚未暂存时，这一页不再是检查源，所有指向它的链接仍会失败。
      if (error.code === 'ENOENT') continue;
      issues.push(`${path} — 无法解析：${error.message}`);
      continue;
    }
    if (!isHistorical) currentCount++;
    for (const { line, url } of document.links) {
      try {
        const reason = checkLink(path, url, paths, markdown, lineCounts);
        if (reason) issues.push(`${path}:${line} ${url} — ${reason}`);
      } catch (error) {
        issues.push(`${path}:${line} ${url} — 无法解析目标：${error.message}`);
      }
    }
  }

  if (historical.length) {
    process.stdout.write(`历史归档引用问题（${historical.length} 项）：\n${historical.join('\n')}\n`);
  }
  if (!currentCount) current.push('没有可检查的现行 Markdown');
  if (current.length) {
    process.stderr.write(`check:docs 失败（${current.length} 项）：\n${current.join('\n')}\n`);
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`check:docs 通过：已核对 ${currentCount} 份现行 Markdown。\n`);
}

main();
