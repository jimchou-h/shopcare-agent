import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/server/app';
import { FROZEN_POLICY_CANDIDATE_SELECTION } from '../scripts/eval/frozen-policy-candidates';
import { FAQ_CORPUS } from '../src/server/faq/corpus';
import { createShadowIntentObserver, type ShadowVerdict } from '../scripts/eval/policy-intent-shadow';
import { createRecordingTracer, type TraceRecord } from '../src/server/tracing';
import type { ChatResponse } from '../src/shared/chat';
import { runShadowSideAnswer } from '../scripts/eval/shadow';
import { runThreeWayComparison } from '../scripts/eval/three-way-runner';
import type { ThreeWayDataset } from '../scripts/eval/three-way-contracts';

const HOST = 'shadow-isolation.shopcare.test';

function stubGenerator() {
  return {
    generate: vi.fn(async ({ candidates }: { candidates: readonly { faqId: string; excerpt: string }[] }) => {
      const entry = candidates[0];
      if (!entry) {
        return { status: 'insufficient_evidence' as const };
      }
      return {
        status: 'answered' as const,
        faqId: entry.faqId,
        evidenceQuote: entry.excerpt,
        answer: entry.excerpt
      };
    })
  };
}

async function ask(question: string, enabled: boolean) {
  const generate = stubGenerator();
  const app = buildApp({
    config: {
      chatMode: 'deepseek',
      retrievalStrategy: 'rrf',
      policyAnswerChain: 'candidate',
      databasePath: ':memory:'
    },
    generate,
    ...(enabled ? { observePolicyCandidates: createShadowIntentObserver({ enabled: true, profile: 'simplified' as const }) } : {}),
    rateLimit: { limit: 100_000, windowMs: 60_000 }
  });
  try {
    const response = await app.inject({
      method: 'POST',
      url: '/api/chat',
      headers: { host: HOST, origin: `http://${HOST}` },
      payload: { question }
    });
    return { body: response.json<ChatResponse>(), calls: generate.generate.mock.calls.length };
  } finally {
    await app.close();
  }
}

function verdict(overrides: Partial<ShadowVerdict> = {}): ShadowVerdict {
  return {
    status: 'evaluated',
    durationMs: 1,
    retainedCandidateIds: ['faq-refund-timeline'],
    fallbackEligible: false,
    ...overrides
  };
}

const DATASET: ThreeWayDataset = {
  version: 'latency-isolation',
  description: 'HTTP 对照耗时单列',
  evaluationSet: 'public_dev',
  samples: [
    {
      id: 'latency-case',
      category: 'refund',
      subset: 'dev',
      question: '退款原路退到哪里？',
      expectation: { response: 'answered', evidenceIds: ['faq-refund-route'], keyFacts: [] }
    }
  ]
};

describe('影子隔离阻塞项', () => {
  it('开启影子不改变现有 HTTP 答复与生成调用', async () => {
    const question = '退货后多久发起退款？';
    const baseline = await ask(question, false);
    const shadowed = await ask(question, true);
    expect(shadowed).toEqual(baseline);
    expect(shadowed.calls).toBe(1);
  });

  it.each(['candidate', 'simplified'] as const)(
    '生产装配跳过影子提案并保留 %s 应有的条件追踪',
    async (policyAnswerChain) => {
      const records: TraceRecord[] = [];
      const propose = vi.fn(async () => ({}));
      const observe = vi.fn();
      const entry = FAQ_CORPUS.find(({ id }) => id === 'faq-return-refund')!;
      const generate = vi.fn(async () => ({
        status: 'answered' as const,
        faqId: entry.id,
        evidenceQuote: entry.excerpt,
        answer: entry.answer
      }));
      const app = buildApp({
        production: true,
        config: { chatMode: 'deepseek', retrievalStrategy: 'rrf', policyAnswerChain, databasePath: ':memory:' },
        generate: { generate },
        orderToolClient: { getStatus: async () => ({ status: 'not_found' }), close: async () => undefined },
        tracer: createRecordingTracer({ sink: { record: (record) => records.push(record) } }),
        observePolicyCandidates: createShadowIntentObserver({ enabled: true, propose: { propose }, observe })
      });
      try {
        const response = await app.inject({
          method: 'POST',
          url: '/api/chat',
          headers: { host: HOST, origin: `http://${HOST}` },
          payload: { question: '退货后多久发起退款？' }
        });
        expect(response.statusCode).toBe(200);
        expect(response.json()).toMatchObject({ status: 'answered', mode: 'generated', source: { id: entry.id } });
        expect(generate).toHaveBeenCalledTimes(1);
        expect(propose).not.toHaveBeenCalled();
        expect(observe).not.toHaveBeenCalled();
        const spans = records[0]!.spans;
        const decision = spans.findIndex(({ name }) => name === 'shadow.decision');
        if (policyAnswerChain === 'simplified') {
          expect(decision).toBeGreaterThan(-1);
          expect(decision).toBeLessThan(spans.findIndex(({ name }) => name === 'generation.answer'));
          expect(spans[decision]?.attributes).toMatchObject({
            shadowStatus: 'evaluated',
            shadowReason: 'missing_conditions',
            shadowBasis: 'rule_verified',
            shadowMatter: 'refund_initiation'
          });
        } else {
          expect(decision).toBe(-1);
        }
      } finally {
        await app.close();
      }
    }
  );

  it('冻结旧影子保留 5827e44 的候选筛选行为', () => {
    const ranked = [
      { id: 'faq-refund-route' },
      ...FAQ_CORPUS.filter((entry) => entry.id !== 'faq-refund-route').map((entry) => ({ id: entry.id }))
    ];
    const frozen = FROZEN_POLICY_CANDIDATE_SELECTION.select('退款原路退到哪里？', ranked, FAQ_CORPUS);
    expect(frozen.allowedEntryIds).toEqual(['faq-refund-route']);
  });

  it.each([false, true])('冻结精排和筛选只在非生产装配中同时生效（production=%s）', async (production) => {
    const select = vi.fn(FROZEN_POLICY_CANDIDATE_SELECTION.select);
    const generate = stubGenerator();
    const rank = vi.fn(async (_query: string, documents: readonly string[]) =>
      documents.map((_document, index) => ({ index, relevance: 1 - index / 10 }))
    );
    const app = buildApp({
      production,
      config: {
        chatMode: 'deepseek',
        retrievalStrategy: 'rrf-rerank',
        policyAnswerChain: 'simplified',
        databasePath: ':memory:'
      },
      generate,
      candidateSelection: { ...FROZEN_POLICY_CANDIDATE_SELECTION, select },
      orderToolClient: { getStatus: async () => ({ status: 'not_found' }), close: async () => undefined },
      embeddingClient: { model: 'pool-size-fixture', dimensions: 2, embed: async (texts) => texts.map(() => [1, 0]) },
      rerankClient: { model: 'pool-size-fixture', rank }
    });
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/api/chat',
        headers: { host: HOST, origin: `http://${HOST}` },
        payload: { question: '退款原路退到哪里？' }
      });
      expect(response.statusCode).toBe(200);
      expect(rank).toHaveBeenCalledTimes(1);
      expect(rank.mock.calls[0]![1]).toHaveLength(production ? 10 : 5);
      expect(select).toHaveBeenCalledTimes(production ? 0 : 1);
      const inputs = generate.generate.mock.calls[0]![0].candidates.map(({ faqId }) => faqId);
      if (production) {
        expect(inputs).toHaveLength(5);
        expect(inputs).toContain('faq-refund-route');
      } else {
        expect(inputs).toEqual(['faq-refund-route']);
      }
    } finally {
      await app.close();
    }
  });

  it('旧影子不调用生成器时，影子侧入模名单为空', async () => {
    const calls: string[][] = [];
    const result = await runShadowSideAnswer({
      question: '跨境退款手续费怎么算？',
      verdict: verdict({ reasonCode: 'no_capability' }),
      profile: 'frozen',
      baselineResponse: { status: 'insufficient_evidence', message: '证据不足' },
      generate: {
        generate: async ({ candidates }) => {
          calls.push(candidates.map((candidate) => candidate.faqId));
          return { status: 'insufficient_evidence' };
        }
      }
    });
    expect(calls).toEqual([]);
    expect(result.modelInputCandidateIds).toEqual([]);
  });

  it('HTTP 对照耗时单列，不进入策略 P95', async () => {
    const answer = {
      response: {
        status: 'answered' as const,
        answer: '原路退回。',
        source: { id: 'faq-refund-route', title: '条款', excerpt: '原文', version: 'v' },
        mode: 'generated' as const
      },
      observation: {
        requested: 'rrf-rerank' as const,
        route: 'rrf-rerank' as const,
        degraded: false,
        candidates: ['faq-refund-route'],
        retrievalMs: 1
      },
      latencyMs: 4,
      baselineHttpLatencyMs: 300,
      modelInputCandidateIds: ['faq-refund-route'],
      protectedCandidateIds: ['faq-refund-route'],
      generationStatus: 'generated' as const
    };
    const run = await runThreeWayComparison({
      dataset: DATASET,
      budgetMs: 200,
      config: {
        datasetVersion: DATASET.version,
        corpusVersion: 'v',
        codeVersion: 'test',
        retrievalStrategy: 'rrf-rerank',
        answerChain: 'candidate',
        candidateBudget: 5,
        model: 'stub',
        generationMode: 'stub',
        evaluator: 'local',
        evaluationSet: 'public_dev'
      },
      answer: async () => answer
    });
    expect(run.metrics.C.p95EndToEndMs).toBe(4);
    expect(run.run.httpBaselineP95Ms).toBe(300);
  });

  it('B/C 策略 P95 包含检索与重排，仍排除 HTTP 对照生成', async () => {
    const answer = {
      response: {
        status: 'answered' as const,
        answer: '原路退回。',
        source: { id: 'faq-refund-route', title: '条款', excerpt: '原文', version: 'v' },
        mode: 'generated' as const
      },
      observation: {
        requested: 'rrf-rerank' as const,
        route: 'rrf-rerank' as const,
        degraded: false,
        candidates: ['faq-refund-route'],
        retrievalMs: 20,
        rerankMs: 30
      },
      latencyMs: 4,
      strategyRetrievalMs: 20,
      strategyRerankMs: 30,
      baselineHttpLatencyMs: 300,
      modelInputCandidateIds: ['faq-refund-route'],
      protectedCandidateIds: ['faq-refund-route'],
      generationStatus: 'generated' as const
    };
    const run = await runThreeWayComparison({
      dataset: DATASET,
      budgetMs: 200,
      config: {
        datasetVersion: DATASET.version,
        corpusVersion: 'v',
        codeVersion: 'test',
        retrievalStrategy: 'rrf-rerank',
        answerChain: 'candidate',
        candidateBudget: 5,
        model: 'stub',
        generationMode: 'stub',
        evaluator: 'local',
        evaluationSet: 'public_dev'
      },
      answer: async () => answer
    });
    expect(run.metrics.C.p95EndToEndMs).toBe(54);
    expect(run.run.httpBaselineP95Ms).toBe(300);
  });

  it('影子生成器出入站复用正式链路脱敏', async () => {
    const phone = '13812345678';
    const seen: string[] = [];
    const entry = FAQ_CORPUS.find((item) => item.id === 'faq-return-condition')!;
    const result = await runShadowSideAnswer({
      question: `退货原包装有什么要求？联系电话 ${phone}`,
      verdict: verdict({ retainedCandidateIds: ['faq-return-condition'] }),
      profile: 'simplified',
      protectedCandidateIds: ['faq-return-condition'],
      baselineResponse: { status: 'insufficient_evidence', message: '证据不足' },
      generate: {
        generate: async ({ question }) => {
          seen.push(question);
          return {
            status: 'answered',
            faqId: 'faq-return-condition',
            evidenceQuote: entry.excerpt,
            answer: `${entry.excerpt} 联系电话 ${phone}`
          };
        }
      }
    });
    expect(seen[0]).not.toContain(phone);
    expect(seen[0]).toContain('138****5678');
    expect(result.response.status).toBe('answered');
    if (result.response.status === 'answered') {
      expect(result.response.answer).not.toContain(phone);
      expect(result.response.answer).toContain('138****5678');
    }
  });
});
