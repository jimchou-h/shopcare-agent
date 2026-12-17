import { describe, expect, it, vi } from 'vitest';
import { answerChatQuestion } from '../src/server/policy/answer-question';
import { selectCandidateEvidence } from '../src/server/chat/candidate-evidence';
import type { RetrievalObservation } from '../src/server/chat/retrieval-route';
import { FAQ_CORPUS, FAQ_CORPUS_VERSION, type FaqEntry } from '../src/server/faq/corpus';
import { selectCSourceCandidates } from '../scripts/eval/three-way';

const refundEntry = FAQ_CORPUS.find((entry) => entry.id === 'faq-return-refund')!;

function ranked(extra: Record<string, unknown> = {}) {
  return FAQ_CORPUS.map((entry) => ({
    id: entry.id,
    version: FAQ_CORPUS_VERSION,
    topic: entry.topic,
    excerpt: entry.excerpt,
    ...(entry.id === 'faq-return-refund' ? extra : {})
  }));
}

function observation(overrides: Partial<RetrievalObservation> = {}): RetrievalObservation {
  return {
    requested: 'rrf-rerank',
    route: 'rrf-rerank',
    degraded: false,
    candidates: ['faq-exchange-window', 'faq-return-refund'],
    protectedCandidateIds: [],
    retrievalMs: 0,
    ...overrides
  };
}

describe('C 候选来源只消费硬过滤后的名单', () => {
  it('联合问答无主题词时保留原顺序，失效、未授权和过期条款不能补位', () => {
    const rows = ranked().slice(0, 8);
    const corpus: FaqEntry[] = FAQ_CORPUS.map((entry) => {
      if (entry.id === rows[1]!.id) return { ...entry, access: 'restricted' };
      if (entry.id === rows[3]!.id) return { ...entry, effectiveTo: '2026-01-01' };
      return entry;
    });
    rows[0]!.version = 'old';
    const selected = selectCandidateEvidence(
      'L1 的耳塞丢了还能退吗？',
      rows,
      corpus,
      { corpusVersion: FAQ_CORPUS_VERSION, questionDate: '2026-12-14' },
      'ranked'
    );
    const expected = [2, 4, 5, 6, 7].map((i) => rows[i]!.id);
    expect(selected.entries.map((entry) => entry.id)).toEqual(expected);
    expect(selected.allowedEntryIds).toEqual(expected);
    expect(selected.filterReasons).toEqual({
      version_mismatch: [rows[0]!.id],
      access_denied: [rows[1]!.id],
      date_inapplicable: [rows[3]!.id]
    });
  });

  it('软范围规则命中时仍暴露硬过滤后的候选，HTTP 侧仍判澄清', () => {
    const question = '东西退回仓库验好后多久给钱？';
    const selected = selectCandidateEvidence(question, ranked(), FAQ_CORPUS, {
      corpusVersion: FAQ_CORPUS_VERSION
    });
    // 软规则（字面主题词/字面支撑）仍拦住正式答复。
    expect(selected.reason).toBe('insufficient_support');
    expect(selected.entries).toEqual([]);
    // 但硬过滤后的候选被单独保留，供影子侧让模型判断：按名次取预算数，
    // 只经过可核验字段过滤，不再被字面主题词软规则清空。
    expect(selected.hardFilteredEntryIds).toEqual(
      ranked().slice(0, 5).map((candidate) => candidate.id)
    );
  });

  it('版本不符的条款不进入硬过滤名单', () => {
    const selected = selectCandidateEvidence(
      '退货后多久发起退款？',
      ranked({ version: 'stale-corpus' }),
      FAQ_CORPUS,
      { corpusVersion: FAQ_CORPUS_VERSION }
    );
    expect(selected.filterReasons.version_mismatch).toContain('faq-return-refund');
    expect(selected.hardFilteredEntryIds).not.toContain('faq-return-refund');
  });

  it('权限不足的条款不进入硬过滤名单', () => {
    const corpus: FaqEntry[] = FAQ_CORPUS.map((entry) =>
      entry.id === 'faq-return-refund' ? { ...entry, access: 'restricted' } : entry
    );
    const selected = selectCandidateEvidence(
      '退货后多久发起退款？',
      ranked(),
      corpus,
      { corpusVersion: FAQ_CORPUS_VERSION, accessGrantedIds: new Set() }
    );
    expect(selected.filterReasons.access_denied).toContain('faq-return-refund');
    expect(selected.hardFilteredEntryIds).not.toContain('faq-return-refund');
  });

  it('日期不适用的条款不进入硬过滤名单', () => {
    const corpus: FaqEntry[] = FAQ_CORPUS.map((entry) =>
      entry.id === 'faq-return-refund'
        ? { ...entry, effectiveFrom: '2025-01-01' }
        : entry
    );
    const selected = selectCandidateEvidence(
      '退货后多久发起退款？',
      ranked(),
      corpus,
      { corpusVersion: FAQ_CORPUS_VERSION, questionDate: '2000-01-01' }
    );
    expect(selected.filterReasons.date_inapplicable).toContain('faq-return-refund');
    expect(selected.hardFilteredEntryIds).not.toContain('faq-return-refund');
  });

  it('硬过滤后为空时，C 保持空名单而不是回退到未过滤的重排候选', () => {
    const obs = observation({
      candidates: ['faq-return-refund', 'faq-exchange-window'],
      protectedCandidateIds: [],
      hardFilteredCandidateIds: []
    });
    expect(selectCSourceCandidates('东西退回仓库验好后多久给钱？', obs)).toEqual([]);
  });

  it('C 消费硬过滤名单，不受未过滤重排候选与软信号影响', () => {
    const obs = observation({
      candidates: ['faq-exchange-window', 'faq-refund-timeline', 'faq-return-refund'],
      protectedCandidateIds: [],
      hardFilteredCandidateIds: ['faq-return-refund']
    });
    expect(selectCSourceCandidates('东西退回仓库验好后多久给钱？', obs)).toEqual([
      'faq-return-refund'
    ]);
  });

  it('硬过滤名单字段缺失时保持空，不再从重排候选兜底', () => {
    const obs = observation({
      candidates: ['faq-return-refund', 'faq-exchange-window'],
      protectedCandidateIds: []
    });
    expect(selectCSourceCandidates('东西退回仓库验好后多久给钱？', obs)).toEqual([]);
  });

  it('回答链路把硬过滤名单上报给观察器', async () => {
    const observations: RetrievalObservation[] = [];
    const generate = {
      generate: vi.fn(async () => ({ status: 'insufficient_evidence' as const }))
    };
    await answerChatQuestion('退货后多久发起退款？', {
      mode: 'deepseek',
      strategy: 'rrf',
      answerChain: 'candidate',
      generate,
      observeRoute: (value) => observations.push(value)
    });
    expect(observations.length).toBeGreaterThan(0);
    const latest = observations[observations.length - 1]!;
    expect(latest.hardFilteredCandidateIds).toBeDefined();
    expect(latest.hardFilteredCandidateIds!.length).toBeGreaterThan(0);
  });
});
