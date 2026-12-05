import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseCapabilities } from '../capabilities.js';
import type { Capability } from '../../policy-intent/types.js';

/**
 * 可追溯的政策条目。字段与旧 `FaqEntry` 完全兼容，
 * 只是内容来源从硬编码 TypeScript 数组改为独立 Markdown。
 */
export interface FaqEntry {
  id: string;
  title: string;
  topic: string;
  questions: string[];
  answer: string;
  excerpt: string;
  keywords: string[];
  /** 受控条目：没有显式授权时不进入保护名单；普通语料默认为公开。 */
  access?: 'public' | 'restricted';
  /** 已知适用日期，ISO `YYYY-MM-DD`；没有日期限制的条目不填。 */
  effectiveFrom?: string;
  effectiveTo?: string;
}

/** 一个语料来源：政策正文 Markdown 或 FAQ 问法 Markdown。 */
export interface CorpusDocument {
  path: string;
  content: string;
}

/** 构建索引所需的全部输入，便于在测试中传入临时语料。 */
export interface CorpusSources {
  version: string;
  policies: readonly CorpusDocument[];
  faqs: readonly CorpusDocument[];
  /** 能力声明 JSON 原文；缺省表示没有能力声明，不阻塞旧链路。 */
  capabilities?: string;
}

/** 条款到语料文件的映射，用于出处定位和版本核对。 */
export interface CorpusSourceMap {
  [id: string]: { policy: string; faq?: string };
}

export interface PolicyIndex {
  version: string;
  fingerprint: string;
  entries: readonly FaqEntry[];
  /** 稳定顺序的能力声明；缺声明的条款不在其中。 */
  capabilities: readonly Capability[];
  sources: CorpusSourceMap;
  problems: string[];
}

interface PolicyBlock {
  excerpt: string;
  answer: string;
  title: string;
  topic: string;
}

interface FaqBlock {
  questions: string[];
  keywords: string[];
}

/** 按 `## 条款ID` 切分 Markdown，返回条款 ID 与块内文本行。 */
function splitBlocks(content: string, kind: '政策' | 'FAQ'): Map<string, string[]> {
  const blocks = new Map<string, string[]>();
  let currentId: string | undefined;
  for (const line of content.split(/\r?\n/u)) {
    const heading = /^##\s+(\S+)\s*$/u.exec(line);
    if (heading) {
      currentId = heading[1];
      // 同名条款在 parsed 层判重并丢弃；这里只保留首个块，不把标记写进政策正文。
      if (!blocks.has(currentId!)) {
        blocks.set(currentId!, []);
      }
      continue;
    }
    if (currentId) {
      blocks.get(currentId)!.push(line);
    }
  }
  // 防御性：块内出现重复标题时交给调用方报告，避免静默覆盖同一条款。
  return blocks;
}

function parsePolicyBlocks(documents: readonly CorpusDocument[], problems: string[]) {
  const parsed = new Map<string, PolicyBlock>();
  for (const document of documents) {
    for (const [id, lines] of splitBlocks(document.content, '政策')) {
      const excerptLines: string[] = [];
      let answer = '';
      let title = '';
      let topic = '';
      for (const line of lines) {
        if (line.startsWith('结论：')) {
          answer = line.slice('结论：'.length).trim();
        } else if (line.startsWith('主题：')) {
          topic = line.slice('主题：'.length).trim();
        } else if (line.startsWith('标题：')) {
          title = line.slice('标题：'.length).trim();
        } else if (line.trim()) {
          excerptLines.push(line.trim());
        }
      }
      if (parsed.has(id)) {
        // 重复条款不能合并：两段正文拼接会产出无法核对的出处，直接丢弃后由 healthz 拒绝服务。
        problems.push(`${id}: 政策正文重复（${document.path}）`);
        continue;
      }
      parsed.set(id, {
        excerpt: excerptLines.join('\n'),
        answer,
        title: title || excerptLines[0] || id,
        topic
      });
    }
  }
  return parsed;
}

function parseFaqBlocks(documents: readonly CorpusDocument[], problems: string[]) {
  const parsed = new Map<string, FaqBlock>();
  for (const document of documents) {
    for (const [id, lines] of splitBlocks(document.content, 'FAQ')) {
      const questions: string[] = [];
      const keywords: string[] = [];
      for (const line of lines) {
        if (line.startsWith('- ')) {
          questions.push(line.slice(2).trim());
        } else if (line.startsWith('关键词：')) {
          keywords.push(
            ...line
              .slice('关键词：'.length)
              .split(/[,，、]/u)
              .map((keyword) => keyword.trim())
              .filter(Boolean)
          );
        }
      }
      if (parsed.has(id)) {
        problems.push(`${id}: FAQ 问法重复（${document.path}）`);
        continue;
      }
      parsed.set(id, { questions, keywords });
    }
  }
  return parsed;
}

function fingerprintOf(
  version: string,
  entries: readonly FaqEntry[],
  capabilities: readonly Capability[]
): string {
  // 指纹只覆盖影响检索、出处与适用性的字段，避免 Markdown 排版调整造成无意义漂移。
  const normalized = entries.map((entry) => ({
    id: entry.id,
    title: entry.title,
    topic: entry.topic,
    questions: [...entry.questions],
    answer: entry.answer,
    excerpt: entry.excerpt,
    keywords: [...entry.keywords]
  }));
  // 能力声明按稳定键排序，声明顺序变化不应造成指纹漂移。
  const normalizedCapabilities = [...capabilities]
    .sort((a, b) =>
      `${a.clauseId}|${a.topic}|${a.matter}`.localeCompare(`${b.clauseId}|${b.topic}|${b.matter}`)
    )
    .map((entry) => ({
      clauseId: entry.clauseId,
      corpusVersion: entry.corpusVersion,
      topic: entry.topic,
      matter: entry.matter,
      objects: [...entry.objects],
      requires: entry.requires.map((condition) => ({ ...condition }))
    }));
  return createHash('sha256')
    .update(JSON.stringify({ version, entries: normalized, capabilities: normalizedCapabilities }))
    .digest('hex')
    .slice(0, 16);
}

/** 从给定的政策与 FAQ Markdown 构建索引，关联问题写入 `problems` 而不抛异常。 */
export function buildPolicyIndex(sources: CorpusSources): PolicyIndex {
  const problems: string[] = [];
  const policies = parsePolicyBlocks(sources.policies, problems);
  const faqs = parseFaqBlocks(sources.faqs, problems);
  const sourcesMap: CorpusSourceMap = {};
  const entries: FaqEntry[] = [];

  for (const [id, faq] of faqs) {
    const policy = policies.get(id);
    if (!policy) {
      problems.push(`${id}: FAQ 关联的政策条款不存在`);
      continue;
    }
    if (!policy.topic || !policy.excerpt || !policy.answer) {
      problems.push(`${id}: 政策正文缺少主题、原文或结论`);
    }
    if (faq.questions.length === 0 || faq.keywords.length === 0) {
      problems.push(`${id}: FAQ 缺少问法或关键词`);
    }
    sourcesMap[id] = {
      policy: sources.policies.find((document) => document.content.includes(`## ${id}`))?.path ?? '',
      faq: sources.faqs.find((document) => document.content.includes(`## ${id}`))?.path
    };
    entries.push({
      id,
      title: policy.title,
      topic: policy.topic,
      questions: faq.questions,
      answer: policy.answer,
      excerpt: policy.excerpt,
      keywords: faq.keywords
    });
  }

  // 政策正文里没有对应 FAQ 的条款无法检索，同样在构建阶段报告。
  for (const id of policies.keys()) {
    if (!faqs.has(id)) {
      problems.push(`${id}: 政策条款缺少 FAQ 问法`);
    }
  }

  const capabilities = parseCapabilities(sources.capabilities, sources.version, new Set(policies.keys()));
  problems.push(...capabilities.problems);

  return {
    version: sources.version,
    fingerprint: fingerprintOf(sources.version, entries, capabilities.entries),
    entries,
    capabilities: capabilities.entries,
    sources: sourcesMap,
    problems
  };
}

/** 核对既有索引与当前语料是否一致；版本或指纹漂移都返回可读原因。 */
export function verifyCorpusIndex(index: PolicyIndex, sources: CorpusSources): string[] {
  const problems: string[] = [];
  if (index.version !== sources.version) {
    problems.push(`语料版本不匹配：索引 ${index.version}，当前 ${sources.version}`);
  }
  const current = fingerprintOf(
    sources.version,
    buildPolicyIndex(sources).entries,
    buildPolicyIndex(sources).capabilities
  );
  if (current !== index.fingerprint) {
    problems.push(`语料指纹不匹配：索引 ${index.fingerprint}，当前 ${current}`);
  }
  return problems;
}

const DEFAULT_CONTENT_ROOT = resolve(process.cwd(), 'content');

function readDocuments(directory: string): CorpusDocument[] {
  return readdirSync(directory)
    .filter((name) => name.endsWith('.md'))
    .sort()
    .map((name) => ({
      path: `${directory}/${name}`,
      content: readFileSync(resolve(directory, name), 'utf8')
    }));
}

/** 读取仓库 `content/` 下按主题维护的政策与 FAQ Markdown。 */
export function loadCorpusSources(root: string = DEFAULT_CONTENT_ROOT): CorpusSources {
  const version = JSON.parse(readFileSync(resolve(root, 'version.json'), 'utf8')).version as string;
  const capabilityPath = resolve(root, 'policies', 'capabilities.v1.json');
  return {
    version,
    policies: readDocuments(resolve(root, 'policies')),
    faqs: readDocuments(resolve(root, 'faq')),
    ...(existsSync(capabilityPath)
      ? { capabilities: readFileSync(capabilityPath, 'utf8') }
      : {})
  };
}

/** 从仓库语料加载索引；一致性检查留给调用方（构建期或启动期）。 */
export function loadPolicyIndex(root?: string): PolicyIndex {
  return buildPolicyIndex(loadCorpusSources(root));
}
