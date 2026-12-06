import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/server/app';
import { selectCandidateEvidenceFrozen } from '../src/server/chat/candidate-evidence';
import { FAQ_CORPUS } from '../src/server/faq/corpus';
import type { ShadowVerdict } from '../src/server/policy-intent/shadow';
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
    ...(enabled ? { shadowIntent: { enabled: true, profile: 'simplified' as const } } : {}),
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

  it('冻结旧影子保留 5827e44 的候选筛选行为', () => {
    const ranked = [
      { id: 'faq-refund-route' },
      ...FAQ_CORPUS.filter((entry) => entry.id !== 'faq-refund-route').map((entry) => ({ id: entry.id }))
    ];
    const frozen = selectCandidateEvidenceFrozen('退款原路退到哪里？', ranked, FAQ_CORPUS);
    expect(frozen.allowedEntryIds).toEqual(['faq-refund-route']);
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
