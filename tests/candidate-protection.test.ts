import { describe, expect, it, vi } from 'vitest';
import { answerChatQuestion } from '../src/server/policy/answer-question';
import {
  confirmedConditionsAllow,
  selectCandidateEvidence
} from '../src/server/chat/candidate-evidence';
import { FAQ_CORPUS, FAQ_CORPUS_VERSION } from '../src/server/faq/corpus';
import { runShadowIntent, type ShadowVerdict } from '../scripts/eval/policy-intent-shadow';
import { inferRuleIntent } from '../src/server/policy-intent/rule-intent';
import {
  runShadowSideAnswer
} from '../scripts/eval/shadow';

const routeEntry = FAQ_CORPUS.find((entry) => entry.id === 'faq-refund-route')!;
const timelineEntry = FAQ_CORPUS.find((entry) => entry.id === 'faq-refund-timeline')!;

function rankedCandidate(entry: typeof routeEntry, overrides: Record<string, unknown> = {}) {
  return {
    id: entry.id,
    title: entry.title,
    topic: entry.topic,
    excerpt: entry.excerpt,
    version: FAQ_CORPUS_VERSION,
    score: 1,
    strategy: 'rrf' as const,
    ...overrides
  };
}

function wrongProposal(question: string) {
  const full = { start: 0, end: question.length, quote: question };
  return {
    state: 'resolved',
    question: full,
    topic: { value: 'refund', source: full },
    matter: { value: 'refund_arrival', source: full },
    objects: [{ value: 'refund', source: full }],
    conditions: [],
    background: [],
    negatedMatters: []
  };
}

describe('#42 候选保护与硬过滤', () => {
  it('只按可核验字段硬过滤，正则或提案标签不删除前五候选', () => {
    const selected = selectCandidateEvidence(
      '退款原路退到哪里？',
      [
        rankedCandidate(routeEntry),
        rankedCandidate(timelineEntry, { version: 'stale-corpus' })
      ],
      FAQ_CORPUS,
      { corpusVersion: FAQ_CORPUS_VERSION }
    );

    expect(selected.entries.map((entry) => entry.id)).toContain('faq-refund-route');
    expect(selected.protectedEntryIds).toContain('faq-refund-route');
    expect(selected.supplementalEntryIds).not.toContain('faq-refund-route');
    expect(selected.filterReasons.version_mismatch).toContain('faq-refund-timeline');
  });

  it('无规则命中但预算内有有效条款时仍把候选交给回答生成器', async () => {
    const calls: string[][] = [];
    const observeRoute = vi.fn();
    const generate = {
      generate: vi.fn(async ({ candidates }: { candidates: ReadonlyArray<{ faqId: string }> }) => {
        calls.push(candidates.map((candidate) => candidate.faqId));
        return { status: 'insufficient_evidence' as const };
      })
    };

    const response = await answerChatQuestion('运费谁承担？', {
      mode: 'deepseek',
      strategy: 'rrf',
      answerChain: 'candidate',
      generate,
      observeRoute
    });

    expect(response.status).toBe('insufficient_evidence');
    expect(generate.generate).toHaveBeenCalledTimes(1);
    expect(calls[0]!.length).toBeGreaterThan(0);
    expect(observeRoute).toHaveBeenCalledWith(
      expect.objectContaining({ modelInputCandidateIds: calls[0] })
    );
  });

  it('简化影子丢弃无效提案并保留原问保护候选', async () => {
    const verdict = await runShadowIntent({
      question: '退款原路退到哪里？',
      candidates: ['faq-refund-route'],
      corpus: FAQ_CORPUS,
      options: {
        enabled: true,
        profile: 'simplified',
        propose: { propose: async () => ({ unexpected: true }) }
      }
    });

    expect(verdict?.status).toBe('evaluated');
    expect(verdict?.reasonCode).toBeUndefined();
    expect(verdict?.proposalReason).toBe('invalid_schema');
    expect(verdict?.retainedCandidateIds).toContain('faq-refund-route');
  });

  it('冻结旧影子仍把无效提案记为拒绝', async () => {
    const verdict = await runShadowIntent({
      question: '退款原路退到哪里？',
      candidates: ['faq-refund-route'],
      corpus: FAQ_CORPUS,
      options: {
        enabled: true,
        propose: { propose: async () => ({ unexpected: true }) }
      }
    });

    expect(verdict?.status).toBe('rejected');
    expect(verdict?.reasonCode).toBe('invalid_schema');
  });

  it('事项完全无能力声明时是结构事实，可否决相近条款引用', () => {
    const intent = inferRuleIntent('跨境退款手续费怎么算？');
    expect(intent?.state).toBe('resolved');
    expect(
      confirmedConditionsAllow(routeEntry, intent ? { intent, basis: 'rule_verified' } : undefined)
    ).toBe(false);
  });

  it('简化影子按可核验引用采纳保护候选，不受错误事项标签否决', async () => {
    const question = '退款原路退到哪里？';
    const verdict = await runShadowIntent({
      question,
      candidates: ['faq-refund-route'],
      corpus: FAQ_CORPUS,
      options: {
        enabled: true,
        profile: 'simplified',
        propose: { propose: async () => wrongProposal(question) }
      }
    }) as ShadowVerdict;

    const result = await runShadowSideAnswer({
      question,
      verdict,
      profile: 'simplified',
      protectedCandidateIds: ['faq-refund-route'],
      baselineResponse: { status: 'insufficient_evidence', message: '证据不足' },
      generate: {
        generate: async () => ({
          status: 'answered' as const,
          faqId: 'faq-refund-route',
          evidenceQuote: routeEntry.excerpt,
          answer: routeEntry.excerpt
        })
      }
    });

    expect(result.modelInputCandidateIds).toEqual(['faq-refund-route']);
    expect(result.response.status).toBe('answered');
  });
});
