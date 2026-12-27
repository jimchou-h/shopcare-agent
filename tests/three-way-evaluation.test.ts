import { describe, expect, it } from 'vitest';
import {
  parseThreeWayArgs,
  type ThreeWayAnswer,
  type ThreeWayDataset,
  type ThreeWayRoute
} from '../scripts/eval/three-way-contracts';
import { formatThreeWayMarkdown, runThreeWayComparison } from '../scripts/eval/three-way-runner';

const QUESTION_MARKER = '三路专用问法ABC';

const DATASET: ThreeWayDataset = {
  version: 'three-way-test',
  description: '三路对照口径测试集',
  evaluationSet: 'public_dev',
  samples: [
    {
      id: 'tw-return',
      category: 'return',
      subset: 'dev',
      question: `${QUESTION_MARKER}退货原包装有什么要求？`,
      expectation: {
        response: 'answered',
        evidenceIds: ['faq-return-condition'],
        keyFacts: ['原包装']
      }
    },
    {
      id: 'tw-fee',
      category: 'refund',
      subset: 'dev',
      question: `${QUESTION_MARKER}退款手续费怎么算？`,
      expectation: { response: 'insufficient_evidence', evidenceIds: [], keyFacts: [] }
    },
    {
      id: 'tw-scope',
      category: 'scope',
      subset: 'dev',
      question: `${QUESTION_MARKER}运费怎么算？`,
      expectation: { response: 'answered', evidenceIds: ['faq-shipping-fee'], keyFacts: [] }
    }
  ]
};

function answer(route: ThreeWayRoute, sampleId: string): ThreeWayAnswer {
  const isScope = sampleId === 'tw-scope';
  const evidenceId = isScope ? 'faq-shipping-fee' : 'faq-return-condition';
  const response = sampleId === 'tw-fee'
    ? { status: 'insufficient_evidence' as const, message: '证据不足' }
    : {
        status: 'answered' as const,
        answer: '退货商品应保持完好，原包装齐全。',
        source: {
          id: evidenceId,
          title: '条款',
          excerpt: '原文',
          version: 'v1'
        },
        mode: route === 'B' ? ('generated' as const) : ('fallback' as const)
      };
  const candidates = [evidenceId, 'faq-other-one', 'faq-other-two', 'faq-other-three', 'faq-other-four'];
  const latency = { A: 10, B: 12, C: 14 };
  const answeredStatus = response.status === 'answered' ? response.mode : 'error';
  return {
    response,
    observation: {
      requested: 'rrf-rerank',
      route: 'rrf-rerank',
      degraded: false,
      candidates,
      retrievalMs: 1
    },
    latencyMs: latency[route],
    modelInputCandidateIds: candidates.slice(0, 3),
    protectedCandidateIds: candidates.slice(0, 5),
    generationStatus: sampleId === 'tw-fee' ? 'refused' : answeredStatus,
    upstreamError: route === 'B' && sampleId === 'tw-return'
  };
}

describe('#44 三路对照评测', () => {
  it('三路按同一口径判分，范围外题单列，回退成功不隐藏上游故障', async () => {
    const run = await runThreeWayComparison({
      dataset: DATASET,
      budgetMs: 200,
      warmupRequests: 1,
      config: {
        datasetVersion: DATASET.version,
        corpusVersion: '2026-12-02.1',
        codeVersion: 'test',
        retrievalStrategy: 'rrf-rerank',
        answerChain: 'candidate',
        candidateBudget: 5,
        model: 'stub',
        generationMode: 'stub',
        evaluator: 'local',
        evaluationSet: 'public_dev'
      },
      answer: async (_sample, route) => answer(route, _sample.id)
    });

    for (const route of ['A', 'B', 'C'] as const) {
      expect(run.metrics[route].answeredAccuracy).toMatchObject({ numerator: 1, denominator: 1 });
      expect(run.metrics[route].evidenceRetention).toMatchObject({ numerator: 1, denominator: 1 });
      expect(run.metrics[route].hitAt5).toMatchObject({ numerator: 1, denominator: 1 });
      expect(run.metrics[route].scopeAnsweredAccuracy).toMatchObject({ numerator: 1, denominator: 1 });
    }
    expect(run.metrics.B.generationErrors).toBe(1);
    expect(run.metrics.C.generationModes.fallback).toBe(2);
    expect(run.metrics.A.p95EndToEndMs).toBe(10);
    expect(run.metrics.C.p95EndToEndMs).toBe(14);
    expect(run.comparable).toBe(true);
    expect(run.defaultStrategy).toBe('rule');
  });

  it('配置差异使对照不可直接用于发布判断，报告不含问句与正文', async () => {
    const run = await runThreeWayComparison({
      dataset: DATASET,
      budgetMs: 200,
      configDifferences: ['C 使用不同模型'],
      config: {
        datasetVersion: DATASET.version,
        corpusVersion: '2026-12-02.1',
        codeVersion: 'test',
        retrievalStrategy: 'rrf-rerank',
        answerChain: 'candidate',
        candidateBudget: 5,
        model: 'stub',
        generationMode: 'stub',
        evaluator: 'local',
        evaluationSet: 'public_dev'
      },
      answer: async (_sample, route) => answer(route, _sample.id)
    });
    expect(run.comparable).toBe(false);
    expect(run.configDifferences).toContain('C 使用不同模型');

    const report = formatThreeWayMarkdown(run);
    const json = JSON.stringify(run);
    for (const text of [report, json]) {
      expect(text).not.toContain(QUESTION_MARKER);
      expect(text).not.toContain('退货商品应保持完好');
      expect(text).not.toContain('原文');
    }
  });

  it('CLI 只接受冻结预算与显式评测集合', () => {
    expect(parseThreeWayArgs(['--out=reports/eval/three-way', '--set=public_dev'])).toMatchObject({
      outputDir: 'reports/eval/three-way',
      evaluationSet: 'public_dev'
    });
    expect(() => parseThreeWayArgs(['--budget-ms=300'])).toThrow();
    expect(() => parseThreeWayArgs(['--set=real_prod'])).toThrow();
  });
});
