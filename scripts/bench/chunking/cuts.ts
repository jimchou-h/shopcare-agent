import type { Document } from '../../knowledge/contract.js';
import { cutAtBoundaries, recursiveBoundaries, sentenceEnds } from './boundaries.js';
import { faqPairs, tablePieces } from './materials.js';
import { semanticCuts } from './semantic.js';
import { tokenMetadata, tokenSpans } from './token.js';

export { makeSemanticFixture, semanticInput } from './semantic.js';
export { countTokens } from './token.js';

export type Span = { start: number; end: number };

export type Chunk = {
  id: string;
  docId: string;
  revision: string;
  kind: Document['kind'];
  headingPath: string[];
  spans: Span[];
  text: string;
  reason: string;
  parentId?: string;
  rowKey?: string;
  tokenCount?: number;
  cosine?: number;
};

export const strategyIds: readonly string[] = [
  'structure', 'fixed-256', 'fixed-512', 'fixed-1024', 'window-64', 'window-128',
  'recursive', 'semantic', 'parent-child', 'parent-fill', 'token-256', 'token-512',
  'token-1024', 'faq', 'table'
];

type ChunkOptions = Pick<Chunk, 'parentId' | 'rowKey' | 'tokenCount' | 'cosine'>;

function createChunk(
  document: Document, points: readonly string[], strategy: string, spans: Span[],
  reason: string, options?: ChunkOptions
): Chunk {
  let low = 0;
  let high = document.blocks.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (document.blocks[middle]!.start <= spans[0]!.start) low = middle + 1;
    else high = middle;
  }
  const heading = document.blocks[Math.max(0, low - 1)];
  const ranges = spans.map(({ start, end }) => `${start}-${end}`).join(',');
  return {
    id: `${strategy}:${document.docId}:${document.revision}:${ranges}`,
    docId: document.docId,
    revision: document.revision,
    kind: document.kind,
    headingPath: [...(heading?.headingPath ?? [])],
    spans,
    text: spans.map(({ start, end }) => points.slice(start, end).join('')).join('\n'),
    reason,
    ...options
  };
}

function fixedSpans(span: Span, size: number, overlap = 0): Span[] {
  const pieces: Span[] = [];
  for (let { start } = span; start < span.end; start += size - overlap) {
    const end = Math.min(start + size, span.end);
    pieces.push({ start, end });
    if (end === span.end) break;
  }
  return pieces;
}

const MAX_CODE_POINTS = 512;
const CHILD_CODE_POINTS = 128;

function childSpans(span: Span, points: readonly string[]): Span[] {
  const pieces = fixedSpans(span, CHILD_CODE_POINTS);
  const last = pieces.at(-1);
  const previous = pieces.at(-2);
  if (!last || !previous || points.slice(last.start, last.end).join('').trim()) return pieces;

  // 子块末尾若只剩换行，移动相邻正文边界，仍遵守上限并保留完整父文。
  const earliest = Math.max(previous.start + 1, last.end - CHILD_CODE_POINTS);
  let boundary = previous.end - 1;
  while (boundary >= earliest && !points[boundary]!.trim()) boundary--;
  if (boundary >= earliest && points.slice(previous.start, boundary).join('').trim()) {
    previous.end = boundary;
    last.start = boundary;
  }
  return pieces;
}

function structuralChunks(document: Document, points: readonly string[]): Chunk[] {
  const sentences = [{ kind: 'sentence', ends: sentenceEnds(points) }];
  return document.blocks.flatMap((block, index, blocks) => {
    // 解析器的块不含分隔空白。将分隔符留在前块，首块接纳文件开头的空白。
    const owned = {
      start: index === 0 ? 0 : block.start,
      end: blocks[index + 1]?.start ?? points.length
    };
    return cutAtBoundaries(owned, MAX_CODE_POINTS, sentences, block.type)
      .map(({ start, end, reason }) => {
        return createChunk(document, points, 'structure', [{ start, end }], `structure-${reason}`);
      });
  });
}

function faqChunks(document: Document, points: readonly string[]): Chunk[] {
  const structure = structuralChunks(document, points);
  if (document.kind !== 'faq') return structure;
  const chunks: Chunk[] = [];
  let index = 0;
  for (const { range, pieces } of faqPairs(document.blocks, points, MAX_CODE_POINTS)) {
    while (structure[index]?.spans[0] && structure[index]!.spans[0]!.start < range.start) {
      chunks.push(structure[index++]!);
    }
    chunks.push(...pieces.map(({ spans, reason }) => createChunk(document, points, 'faq', spans, reason)));
    while (structure[index]?.spans[0] && structure[index]!.spans[0]!.start < range.end) index++;
  }
  chunks.push(...structure.slice(index));
  return chunks;
}

/**
 * 为已验证快照生成可回读的检索块。偏移为规范原文的半开 Unicode 码点区间。
 * 父子组返回可用于后续回填的结构父块，语义组要求与该快照绑定的离线向量。
 */
export function buildChunks(
  documents: readonly Document[], strategy: string, vectors?: unknown
): { chunks: Chunk[]; parents: Chunk[]; metadata?: Record<string, unknown> } {
  if (!strategyIds.includes(strategy)) throw new Error(`unknown_chunking_strategy ${strategy}`);
  const size = Number(strategy.split('-')[1]);
  const tokenLimit = strategy.startsWith('token-') ? size : undefined;
  const parents: Chunk[] = [];
  const semantic = strategy === 'semantic' ? semanticCuts(documents, vectors, MAX_CODE_POINTS) : undefined;
  const chunks = documents.flatMap((document) => {
    const points = [...document.text];
    const full = { start: 0, end: points.length };
    if (strategy.startsWith('fixed-')) {
      return fixedSpans(full, size).map((span) => {
        return createChunk(document, points, strategy, [span], 'fixed-code-points');
      });
    }
    if (strategy.startsWith('window-')) {
      return fixedSpans(full, MAX_CODE_POINTS, size).map((span) => {
        return createChunk(document, points, strategy, [span], 'overlapping-window');
      });
    }
    if (tokenLimit !== undefined) {
      return tokenSpans(points, tokenLimit).map(({ start, end, tokenCount }) => {
        return createChunk(document, points, strategy, [{ start, end }], 'token-budget', { tokenCount });
      });
    }
    if (semantic) {
      const spans = semantic.byDocument.get(`${document.docId}:${document.revision}`) ?? [];
      return spans.map(({ start, end, reason, cosine }) => {
        const options = cosine === undefined ? undefined : { cosine };
        return createChunk(document, points, strategy, [{ start, end }], reason, options);
      });
    }
    if (strategy === 'table') {
      if (document.kind !== 'table') return structuralChunks(document, points);
      return tablePieces(document.blocks, points.length, MAX_CODE_POINTS).map(({ spans, reason, rowKey }) => {
        const options = rowKey === undefined ? undefined : { rowKey };
        return createChunk(document, points, 'table', spans, reason, options);
      });
    }
    if (strategy === 'faq') return faqChunks(document, points);
    if (strategy === 'structure') return structuralChunks(document, points);
    if (strategy === 'parent-child' || strategy === 'parent-fill') {
      const byStructure = structuralChunks(document, points);
      parents.push(...byStructure);
      // 回填只影响检索后的上下文，两个对照使用同一份子索引。
      return byStructure.flatMap((parent) => {
        return childSpans(parent.spans[0]!, points).map((span) => {
          const options = { parentId: parent.id };
          return createChunk(document, points, 'parent-child', [span], 'parent-child', options);
        });
      });
    }

    return cutAtBoundaries(full, MAX_CODE_POINTS, recursiveBoundaries(points), 'end')
      .map(({ start, end, reason }) => {
        return createChunk(document, points, strategy, [{ start, end }], `recursive-${reason}`);
      });
  });
  const metadata = tokenLimit === undefined ? semantic?.metadata : { ...tokenMetadata, tokenLimit };
  return { chunks, parents, ...(metadata && { metadata }) };
}
