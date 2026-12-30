import { expect, it } from 'vitest';
import { documentRecord, type Document } from '../scripts/knowledge/contract.js';
import type { Chunk, Span } from '../scripts/bench/chunking/cuts.js';
import { retrieve } from '../scripts/bench/chunking/retrieval.js';
import { scoreRetrieval, type Evidence, type Scores } from '../scripts/bench/chunking/scoring.js';
import { compareStrategies, summarizeStrategy } from '../scripts/bench/chunking/metrics.js';

const filters = { scope: 'demo', on: '2026-07-01' } as const;
const query = { ...filters, query: '续航' };

function document(
  docId: string, text: string, applicability: Document['applicability'] = { type: 'timeless' }
) {
  return documentRecord.parse({
    docId,
    text,
    applicability,
    revision: 'v1',
    kind: 'article',
    scope: 'demo',
    path: `article/${docId}.md`,
    clauseIds: [],
    rawDigest: '0'.repeat(64),
    blocks: [{
      blockId: 'b1',
      type: 'paragraph',
      headingPath: [],
      parentId: null,
      start: 0,
      end: [...text].length,
      firstLine: 1,
      lastLine: 1
    }]
  });
}

function chunk(
  source: Document, id: string, spans: Span[] = [{ start: 0, end: [...source.text].length }]
): Chunk {
  return {
    id,
    docId: source.docId,
    revision: source.revision,
    kind: source.kind,
    headingPath: ['续航'],
    reason: 'fixture',
    spans,
    text: spans.map(({ start, end }) => [...source.text].slice(start, end).join('')).join('\n')
  };
}

function evidence(evidenceId: string, source: Document, spans: Span[]): Evidence {
  return { evidenceId, alternatives: [{ docId: source.docId, revision: source.revision, spans }] };
}

function observedRanks(ranked: readonly Chunk[]) {
  const context = ranked.map(({ id, spans, text }) => ({ chunkId: id, spans, text }));
  return {
    hits: ranked.map(({ id }) => ({ chunkId: id, score: 1 })),
    context,
    contextCodePoints: [...context.map(({ text }) => text).join('\n')].length,
    contextTokenCount: null
  };
}

it('先排除不适用资料，等分按来源稳定排序并只索引实际返回正文', () => {
  const a = document('a', '续航');
  const b = document('b', '续航');
  const expired = document('expired', '续航续航', {
    type: 'dated', from: '2026-06-01', through: '2026-06-30'
  });
  const unverified = document('unknown', '续航', { type: 'unknown' });
  const forward = [
    chunk(a, 'z'), chunk(b, 'a'), chunk(expired, 'expired'), chunk(unverified, 'unknown')
  ];
  const documents = [a, b, expired, unverified];
  const backward = { chunks: [...forward].reverse(), parents: [] };
  const result = retrieve(documents, backward, query, false);
  expect(result).toEqual(
    retrieve([...documents].reverse(), { chunks: forward, parents: [] }, query, false)
  );
  expect(result.hits.map(({ chunkId }) => chunkId)).toEqual(['z', 'a']);
  expect(result.hits[0]?.score).toBeCloseTo(0.1823215567939546, 14);
  expect(result.hits[1]?.score).toBe(result.hits[0]?.score);
  expect(result.contextCodePoints).toBe(5);
  expect(result.contextTokenCount).toBeNull();
});

it('按新补全证据计分，同一个来源的重复命中不增加收益', () => {
  const source = document('evidence', '甲乙丙丁');
  const other = document('noise', '戊己');
  const ranked = [
    chunk(other, 'unrelated'),
    chunk(source, 'first', [{ start: 0, end: 2 }]),
    chunk(source, 'overlapping', [{ start: 0, end: 3 }])
  ];
  const result = scoreRetrieval({ chunks: ranked, parents: [] }, observedRanks(ranked), [
    evidence('a', source, [{ start: 0, end: 2 }]),
    evidence('b', source, [{ start: 3, end: 4 }])
  ]);
  expect(result).toMatchObject({
    recall: 0.5,
    precision: 0.2,
    mrr: 0.5,
    covered: false,
    ranks: [
      { chunkId: 'unrelated', evidenceIds: [] },
      { chunkId: 'first', evidenceIds: ['a'] },
      { chunkId: 'overlapping', evidenceIds: [] }
    ],
    contextEvidenceIds: ['a']
  });
  expect(result.ndcg).toBeCloseTo(0.31546487678572877, 14);
});

it('证据可由同版相邻片段补全，其他版本和等价来源不能混拼', () => {
  const original = document('original', '甲乙丙丁');
  const revised = { ...original, revision: 'v2' };
  const equivalent = document('equivalent', '甲乙丙丁');
  const required = evidence('single-fact', original, [{ start: 0, end: 4 }]);
  required.alternatives.push(...evidence('single-fact', equivalent, [{ start: 0, end: 4 }])
    .alternatives);
  const ranked = [
    chunk(original, 'original-half', [{ start: 0, end: 2 }]),
    chunk(revised, 'different-revision', [{ start: 2, end: 4 }]),
    chunk(equivalent, 'equivalent-tail', [{ start: 2, end: 4 }]),
    chunk(equivalent, 'equivalent-start', [{ start: 0, end: 2 }])
  ];
  const result = scoreRetrieval({ chunks: ranked, parents: [] }, observedRanks(ranked), [required]);
  expect(result.ranks.map(({ evidenceIds }) => evidenceIds)).toEqual([[], [], [], ['single-fact']]);
  expect(result).toMatchObject({ recall: 1, precision: 0.2, mrr: 0.25, covered: true });
});

const found = {
  recall: 1, precision: 0.2, mrr: 1, ndcg: 1, covered: true, ranks: [], contextEvidenceIds: ['a']
} satisfies Scores;
const unsupported = {
  recall: null,
  precision: null,
  mrr: null,
  ndcg: null,
  covered: null,
  ranks: [],
  contextEvidenceIds: []
} satisfies Scores;

function successfulQuality(queryId: string, hitCount: number, score: Scores) {
  return {
    queryId,
    status: 'ok' as const,
    hitCount,
    contextCodePoints: 2,
    contextTokenCount: 1,
    score
  };
}

it('把失败计入计划质量分母并把超时计入最近秩 P95', () => {
  const required = [evidence('a', document('a', '续航'), [{ start: 0, end: 2 }])];
  const queries = [
    { queryId: 'first', group: 'article', requiredEvidence: required },
    { queryId: 'second', group: 'article', requiredEvidence: required },
    { queryId: 'third', group: 'article', requiredEvidence: [] }
  ];
  const baselineQuality = [
    successfulQuality('first', 1, found),
    successfulQuality('second', 1, found),
    successfulQuality('third', 0, unsupported)
  ];
  const timedOut = {
    queryId: 'second',
    status: 'timeout',
    hitCount: 0,
    contextCodePoints: null,
    contextTokenCount: null,
    score: null
  } as const;
  const timings = [1, 2, 3].flatMap((round) => queries.map(({ queryId }) =>
    ({ queryId, round, durationMs: 10, status: 'ok' as const })));
  const checks = { stable: true, outOfBounds: 0, comparable: true };
  const baseline = summarizeStrategy(queries, baselineQuality, timings, checks);
  const firstRoundTimeout = timings.map((row) => {
    if (row.round === 1 && row.queryId === timedOut.queryId) {
      return { ...row, status: 'timeout' as const, durationMs: 2000 };
    }
    return row;
  });
  const blocked = summarizeStrategy(
    queries, [baselineQuality[0]!, timedOut, baselineQuality[2]!], firstRoundTimeout, checks
  );
  expect(baseline).toMatchObject({ complete: true, p95Ms: 10 });
  expect(blocked).toMatchObject({
    complete: false,
    planned: 3,
    plannedTimings: 9,
    measuredTimings: 9,
    p95Ms: 2000,
    overall: {
      withEvidence: 2,
      noEvidence: 1,
      emptyNoEvidence: 1,
      distractorNoEvidence: 0,
      recall: 0.5,
      precision: 0.1,
      mrr: 0.5,
      ndcg: 0.5,
      covered: 1,
      coverage: 0.5
    }
  });
  const missingTiming = summarizeStrategy(queries, baselineQuality, timings.slice(0, -1), checks);
  expect(missingTiming).toMatchObject({ complete: false, plannedTimings: 9, measuredTimings: 8 });
  expect(compareStrategies(baseline, blocked)).toMatchObject({ candidate: false, p95Ratio: 200 });
});

it('复评同时要求净增、分组退化上限及 P95 倍率', () => {
  const requiredEvidence = [evidence('a', document('a', '续航'), [{ start: 0, end: 2 }])];
  const queries = ['before-a', 'before-b', 'after-a', 'after-b', 'after-c', 'after-d']
    .map((queryId, index) => ({ queryId, group: index < 2 ? 'faq' : 'article', requiredEvidence }));
  const notFound = {
    recall: 0, precision: 0, mrr: 0, ndcg: 0, covered: false, ranks: [], contextEvidenceIds: []
  };
  const checks = { stable: true, comparable: true, outOfBounds: 0 };
  function summarize(covered: string[], durationMs: number) {
    const quality = queries.map(({ queryId }) =>
      successfulQuality(queryId, 1, covered.includes(queryId) ? found : notFound));
    const timings = [1, 2, 3].flatMap((round) => queries.map(({ queryId }) =>
      ({ queryId, round, durationMs, status: 'ok' as const })));
    return summarizeStrategy(queries, quality, timings, checks);
  }
  const baseline = summarize(['before-a', 'before-b'], 10);
  const adequate = ['before-a', 'after-a', 'after-b', 'after-c'];
  expect(compareStrategies(baseline, summarize(adequate, 12.5))).toEqual({
    candidate: true, reasons: [], coverageDelta: 2, regressedGroups: [], p95Ratio: 1.25
  });
  const regressed = ['after-a', 'after-b', 'after-c', 'after-d'];
  expect(compareStrategies(baseline, summarize(regressed, 12.6))).toMatchObject({
    candidate: false,
    reasons: ['group_regression', 'p95_over_budget'],
    coverageDelta: 2,
    regressedGroups: ['faq']
  });
});

it('表头与正文同词各计一次词频，独立标题元数据仍不入索引', () => {
  const source = document('table', '续航 续航 | 标注');
  const withHeader = chunk(source, 'with-header', [{ start: 0, end: 2 }, { start: 3, end: 5 }]);
  const unrelated = chunk(source, 'unrelated', [{ start: 8, end: 10 }]);
  const pieces = { chunks: [unrelated, withHeader], parents: [] };
  const result = retrieve([source], pieces, query, false);
  expect(result.hits.map(({ chunkId }) => chunkId)).toEqual(['with-header']);
  expect(result.hits[0]?.score).toBeCloseTo(0.8943834587870262, 14);
  expect(result.context).toEqual([{
    chunkId: 'with-header', spans: withHeader.spans, text: '续航\n续航'
  }]);
});

it('同父块只回填一次，截断后仅可见原文计分并保留表情码点', () => {
  const long = document('a', `续航续航${'😀'.repeat(2036)}`);
  const conditions = document('b', '续航 步骤内容紧急例外');
  const parentA = chunk(long, 'parent-a');
  const parentB = chunk(conditions, 'parent-b', [{ start: 0, end: 2 }, { start: 3, end: 11 }]);
  const chunks = [
    { ...chunk(long, 'a-1', [{ start: 0, end: 2 }]), parentId: parentA.id },
    { ...chunk(long, 'a-2', [{ start: 2, end: 4 }]), parentId: parentA.id },
    { ...chunk(conditions, 'b-1', [{ start: 0, end: 2 }]), parentId: parentB.id }
  ];
  const pieces = { chunks, parents: [parentA, parentB] };
  const result = retrieve([long, conditions], pieces, query, true);
  const childrenOnly = retrieve([long, conditions], pieces, query, false);
  expect(result.hits.map(({ chunkId }) => chunkId)).toEqual(['a-1', 'a-2', 'b-1']);
  expect(childrenOnly.hits).toEqual(result.hits);
  expect(childrenOnly.context.map(({ chunkId }) => chunkId)).toEqual(['a-1', 'a-2', 'b-1']);
  expect(result.contextCodePoints).toBe(2048);
  expect(result.context[0]?.text.endsWith('😀')).toBe(true);
  expect(result.context.slice(1)).toEqual([{
    chunkId: 'parent-b', spans: [{ start: 0, end: 2 }, { start: 3, end: 7 }], text: '续航\n步骤内容'
  }]);

  const required = [
    evidence('visible', conditions, [{ start: 3, end: 7 }]),
    evidence('invisible', conditions, [{ start: 7, end: 10 }])
  ];
  expect(scoreRetrieval(pieces, result, required)).toMatchObject({
    recall: 0, covered: false, contextEvidenceIds: ['visible']
  });
  expect(scoreRetrieval(pieces, childrenOnly, required).contextEvidenceIds).toEqual([]);
  const invalidTail = { ...result.context[1]!, spans: parentB.spans };
  const invalidResult = { ...result, context: [result.context[0]!, invalidTail] };
  expect(() => scoreRetrieval(pieces, invalidResult, required)).toThrow('invalid_retrieval_context');
});

it('父回填合并后的空位不从第六名补入', () => {
  const a = document('a', '续航'.repeat(5));
  const b = document('b', '续航');
  const parentA = chunk(a, 'parent-a');
  const chunks = Array.from({ length: 5 }, (_, index) => ({
    ...chunk(a, `a-${index}`, [{ start: 2 * index, end: 2 * index + 2 }]),
    parentId: parentA.id
  }));
  const pieces = { chunks: [...chunks, chunk(b, 'sixth')], parents: [parentA] };
  const result = retrieve([a, b], pieces, query, true);
  expect(result.hits.map(({ chunkId }) => chunkId)).toEqual(chunks.map(({ id }) => id));
  expect(result.context.map(({ chunkId }) => chunkId)).toEqual(['parent-a']);
});

it('父回填引用缺失时拒绝产生缺省上下文', () => {
  const source = document('a', '续航');
  const child = { ...chunk(source, 'child'), parentId: 'missing-parent' };
  const pieces = { chunks: [child], parents: [] };
  expect(() => retrieve([source], pieces, query, true)).toThrow('invalid_chunk_parent');
});
