import { day, type Document } from '../../knowledge/contract.js';
import { appliesOn } from '../../knowledge/snapshot.js';
import { tokenizeChinese } from '../../../src/server/faq/bm25.js';
import type { Chunk, Span } from './cuts.js';

export const TOP_K = 5;
export const CONTEXT_CODE_POINT_LIMIT = 2048;

export interface Pieces {
  readonly chunks: readonly Chunk[];
  readonly parents: readonly Chunk[];
}

interface Applicability {
  readonly scope: Document['scope'];
  readonly on: string;
}

export interface Retrieval {
  hits: Array<{ chunkId: string; score: number }>;
  context: Array<{ chunkId: string; spans: Span[]; text: string }>;
  contextCodePoints: number;
  contextTokenCount: number | null;
}

type ContextEntry = Retrieval['context'][number];

function counts(terms: Iterable<string>): Map<string, number> {
  const frequencies = new Map<string, number>();
  for (const term of terms) frequencies.set(term, (frequencies.get(term) ?? 0) + 1);
  return frequencies;
}

function sourceKey(source: { docId: string; revision: string }): string {
  return JSON.stringify([source.docId, source.revision]);
}

/** 计量实际块文本的字节及重复原文码点，LF 拼接不属于原文重复。 */
export function measureIndex(chunks: readonly Chunk[]) {
  const bySource = new Map<string, Span[]>();
  let indexBytes = 0;
  for (const chunk of chunks) {
    indexBytes += Buffer.byteLength(chunk.text);
    const key = sourceKey(chunk);
    const spans = bySource.get(key) ?? [];
    for (const span of chunk.spans) spans.push(span);
    bySource.set(key, spans);
  }
  let repeatedCodePoints = 0;
  for (const spans of bySource.values()) {
    spans.sort((left, right) => left.start - right.start || left.end - right.end);
    let rightmost = 0;
    for (const span of spans) {
      repeatedCodePoints += Math.max(0, Math.min(rightmost, span.end) - span.start);
      rightmost = Math.max(rightmost, span.end);
    }
  }
  return { chunkCount: chunks.length, indexBytes, repeatedCodePoints };
}

/** 返回可从来源回读的前缀，单独一个未跟随原文的分隔 LF 不进入上下文。 */
export function visiblePrefix(chunk: Chunk, budget: number): ContextEntry {
  const points = [...chunk.text];
  if (points.length <= budget) {
    return { chunkId: chunk.id, text: chunk.text, spans: [...chunk.spans] };
  }
  const spans: Span[] = [];
  let used = 0;
  for (const span of chunk.spans) {
    const separator = spans.length > 0 ? 1 : 0;
    const keep = Math.min(span.end - span.start, budget - used - separator);
    if (keep <= 0) break;
    spans.push({ start: span.start, end: span.start + keep });
    used += keep + separator;
  }
  return { chunkId: chunk.id, spans, text: points.slice(0, used).join('') };
}

function buildContext(
  ranked: readonly Chunk[],
  parents: ReadonlyMap<string, Chunk> | null,
  countTokens?: (text: string) => number
) {
  const context: ContextEntry[] = [];
  const seen = new Set<string>();
  let contextCodePoints = 0;
  for (const chunk of ranked) {
    const selected = parents && chunk.parentId ? parents.get(chunk.parentId) : chunk;
    if (!selected || selected.docId !== chunk.docId || selected.revision !== chunk.revision) {
      throw new Error('invalid_chunk_parent');
    }
    if (seen.has(selected.id)) continue;
    const separator = context.length > 0 ? 1 : 0;
    const remaining = CONTEXT_CODE_POINT_LIMIT - contextCodePoints - separator;
    if (remaining <= 0) break;
    const entry = visiblePrefix(selected, remaining);
    const { length } = [...entry.text];
    if (length === 0) break;
    context.push(entry);
    seen.add(selected.id);
    contextCodePoints += length + separator;
  }
  const text = context.map((entry) => entry.text).join('\n');
  return { context, contextCodePoints, contextTokenCount: countTokens?.(text) ?? null };
}

/**
 * 校验日期并按同一适用条件过滤后建库。结算只用实际块文本和锁定分词器。
 * prepare 在计时前调用，返回的 retrieve 只做查询、排序和上下文组装。
 */
export function prepareRetriever(
  documents: readonly Document[],
  pieces: Pieces,
  filters: Applicability,
  expandParents: boolean,
  countTokens?: (text: string) => number
) {
  if (!day.safeParse(filters.on).success) throw new Error('invalid_day');
  const applicable = new Set(documents
    .filter((doc) => doc.scope === filters.scope && appliesOn(doc, filters.on)).map(sourceKey));
  const chunks = pieces.chunks.filter((chunk) => applicable.has(sourceKey(chunk)));
  const parents = expandParents
    ? new Map(pieces.parents.map((parent) => [parent.id, parent]))
    : null;
  const indexed = chunks.map((chunk) => {
    const tokens = tokenizeChinese(chunk.text);
    return {
      chunk,
      frequencies: counts(tokens),
      length: tokens.length,
      docBytes: Buffer.from(chunk.docId),
      idBytes: Buffer.from(chunk.id),
      start: chunk.spans[0]!.start
    };
  });
  const totalLength = indexed.reduce((sum, entry) => sum + entry.length, 0);
  const averageLength = totalLength / (indexed.length || 1);
  const frequencies = counts(indexed.flatMap((entry) => [...entry.frequencies.keys()]));
  const idfs = new Map([...frequencies].map(([term, frequency]) =>
    [term, Math.log(1 + (indexed.length - frequency + 0.5) / (frequency + 0.5))]));
  const k1 = 1.5;
  const b = 0.75;

  function retrievePrepared(query: string): Retrieval {
    const queryTerms = counts(tokenizeChinese(query));
    const scored = [];
    for (const entry of indexed) {
      let score = 0;
      for (const [term, multiplicity] of queryTerms) {
        const frequency = entry.frequencies.get(term);
        if (frequency === undefined) continue;
        const denominator = frequency + k1 * (1 - b + b * entry.length / averageLength);
        score += idfs.get(term)! * (frequency * (k1 + 1) / denominator) * multiplicity;
      }
      if (score > 0) scored.push({ entry, score });
    }
    const ranked = scored.sort((left, right) =>
      right.score - left.score
      || Buffer.compare(left.entry.docBytes, right.entry.docBytes)
      || left.entry.start - right.entry.start
      || Buffer.compare(left.entry.idBytes, right.entry.idBytes)).slice(0, TOP_K);
    const hits = ranked.map(({ entry, score }) => ({ chunkId: entry.chunk.id, score }));
    return { hits, ...buildContext(ranked.map(({ entry }) => entry.chunk), parents, countTokens) };
  }

  return { retrieve: retrievePrepared, stats: measureIndex(chunks) };
}

/** 在同一次调用中建库并查询，性能对照应使用预建入口。 */
export function retrieve(
  documents: readonly Document[],
  pieces: Pieces,
  input: Applicability & { query: string },
  expandParents: boolean,
  countTokens?: (text: string) => number
): Retrieval {
  const prepared = prepareRetriever(documents, pieces, input, expandParents, countTokens);
  return prepared.retrieve(input.query);
}
