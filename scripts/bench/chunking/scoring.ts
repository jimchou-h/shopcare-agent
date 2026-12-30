import type { Chunk, Span } from './cuts.js';
import { CONTEXT_CODE_POINT_LIMIT, TOP_K, visiblePrefix, type Pieces, type Retrieval } from './retrieval.js';

interface EvidenceSource {
  docId: string;
  revision: string;
  spans: Span[];
}

export interface Evidence {
  evidenceId: string;
  alternatives: EvidenceSource[];
}

export interface Scores {
  recall: number | null;
  precision: number | null;
  mrr: number | null;
  ndcg: number | null;
  covered: boolean | null;
  ranks: Array<{ chunkId: string; evidenceIds: string[] }>;
  contextEvidenceIds: string[];
}

function sourceKey(source: EvidenceSource): string {
  return JSON.stringify([source.docId, source.revision]);
}

function union(left: readonly Span[], right: readonly Span[]): Span[] {
  const merged: Span[] = [];
  const sorted = [...left, ...right].sort((a, b) => a.start - b.start || a.end - b.end);
  for (const span of sorted) {
    const previous = merged.at(-1);
    if (previous && span.start <= previous.end) {
      previous.end = Math.max(previous.end, span.end);
    } else {
      merged.push({ ...span });
    }
  }
  return merged;
}

function accumulateEvidence(required: readonly Evidence[]) {
  const covered = new Set<string>();
  const visible = new Map<string, Span[]>();
  function add(source: EvidenceSource): string[] {
    const key = sourceKey(source);
    visible.set(key, union(visible.get(key) ?? [], source.spans));
    const newlyCovered = [];
    for (const item of required) {
      if (covered.has(item.evidenceId)) continue;
      const complete = item.alternatives.some((alternative) => {
        const spans = visible.get(sourceKey(alternative)) ?? [];
        return alternative.spans.every((requiredSpan) =>
          spans.some((span) => span.start <= requiredSpan.start && span.end >= requiredSpan.end));
      });
      if (complete) {
        covered.add(item.evidenceId);
        newlyCovered.push(item.evidenceId);
      }
    }
    return newlyCovered;
  }
  return { add, covered };
}

function resolveRanks(chunks: readonly Chunk[], result: Retrieval): Chunk[] {
  if (result.hits.length > TOP_K) throw new Error('invalid_retrieval_ranks');
  const byId = new Map(chunks.map((chunk) => [chunk.id, chunk]));
  const seen = new Set<string>();
  return result.hits.map(({ chunkId }) => {
    const chunk = byId.get(chunkId);
    if (!chunk || seen.has(chunkId)) throw new Error('invalid_retrieval_ranks');
    seen.add(chunkId);
    return chunk;
  });
}

function addContext(
  result: Retrieval, hits: readonly Chunk[], parents: readonly Chunk[],
  evidence: ReturnType<typeof accumulateEvidence>
): void {
  const parentById = new Map(parents.map((parent) => [parent.id, parent]));
  const visibleById = new Map(hits.map((hit) => [hit.id, hit]));
  for (const hit of hits) {
    if (!hit.parentId) continue;
    const parent = parentById.get(hit.parentId);
    if (parent && parent.docId === hit.docId && parent.revision === hit.revision) {
      visibleById.set(parent.id, parent);
    }
  }

  let count = 0;
  const seen = new Set<string>();
  for (const [position, entry] of result.context.entries()) {
    const chunk = visibleById.get(entry.chunkId);
    if (!chunk || seen.has(chunk.id)) throw new Error('invalid_retrieval_context');
    const { length } = [...entry.text];
    const expected = visiblePrefix(chunk, length);
    if (!length || entry.text !== expected.text || entry.spans.length !== expected.spans.length
      || entry.spans.some((span, index) => span.start !== expected.spans[index]!.start
        || span.end !== expected.spans[index]!.end)) {
      throw new Error('invalid_retrieval_context');
    }
    seen.add(chunk.id);
    count += length + (position === 0 ? 0 : 1);
    evidence.add({ docId: chunk.docId, revision: chunk.revision, spans: entry.spans });
  }
  if (count !== result.contextCodePoints || count > CONTEXT_CODE_POINT_LIMIT) throw new Error('invalid_context_budget');
}

/**
 * 按同文同版的可见原文并集计分，每项证据只在首次补全时贡献增益。
 * 前五与预算后上下文独立结算，无据题不进入排序质量指标。
 */
export function scoreRetrieval(
  pieces: Pieces, result: Retrieval, requiredEvidence: readonly Evidence[]
): Scores {
  const total = requiredEvidence.length;
  if (new Set(requiredEvidence.map((entry) => entry.evidenceId)).size !== total) {
    throw new Error('duplicate_required_evidence');
  }
  const hits = resolveRanks(pieces.chunks, result);
  const rankedEvidence = accumulateEvidence(requiredEvidence);
  const ranks = hits.map((chunk) => ({
    chunkId: chunk.id, evidenceIds: rankedEvidence.add(chunk)
  }));
  const contextEvidence = accumulateEvidence(requiredEvidence);
  addContext(result, hits, pieces.parents, contextEvidence);

  const first = ranks.findIndex(({ evidenceIds }) => evidenceIds.length > 0);
  const reciprocalRank = first === -1 ? 0 : 1 / (first + 1);
  const positiveRanks = ranks.filter(({ evidenceIds }) => evidenceIds.length > 0).length;
  const gains = ranks.reduce((sum, { evidenceIds }, position) =>
    sum + evidenceIds.length / Math.log2(position + 2), 0);
  return {
    recall: total ? rankedEvidence.covered.size / total : null,
    precision: total ? positiveRanks / TOP_K : null,
    mrr: total ? reciprocalRank : null,
    ndcg: total ? gains / total : null,
    covered: total ? contextEvidence.covered.size === total : null,
    ranks,
    contextEvidenceIds: [...contextEvidence.covered]
  };
}
