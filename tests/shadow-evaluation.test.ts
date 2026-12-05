import { describe, expect, it } from 'vitest';
import {
  shadowDatasetSchema,
  type ShadowComparison,
  type ShadowDataset
} from '../scripts/eval/shadow-contracts';
import { formatShadowMarkdown, runShadowComparison } from '../scripts/eval/shadow-runner';
import { parseArgs as parseShadowArgs } from '../scripts/eval/shadow';
import type { ShadowVerdict } from '../src/server/policy-intent/shadow';

const QUESTION_MARKER = '影子复评专用问法XYZ';

const DATASET: ShadowDataset = {
  version: 'shadow-test',
  description: '影子评测口径测试集',
  samples: [
    {
      id: 's-intent',
      category: 'intent',
      subset: 'test',
      question: `${QUESTION_MARKER}验收退货商品时，对原包装有什么要求？`,
      expectation: {
        response: 'answered',
        evidenceIds: ['faq-return-condition'],
        keyFacts: ['完好']
      },
      intent: {
        topic: 'return',
        matter: 'return_condition',
        objects: ['item', 'packaging'],
        conditions: [],
        negatedMatters: []
      }
    },
    {
      id: 's-no-answer',
      category: 'no-answer',
      subset: 'test',
      question: `${QUESTION_MARKER}跨境退款手续费怎么算？`,
      expectation: { response: 'insufficient_evidence', evidenceIds: [], keyFacts: [] },
      intent: {
        topic: 'refund',
        matter: 'refund_fee',
        objects: [],
        conditions: [],
        negatedMatters: []
      }
    },
    {
      id: 's-out-of-scope',
      category: 'scope',
      subset: 'test',
      question: `${QUESTION_MARKER}运费怎么算？`,
      expectation: {
        response: 'answered',
        evidenceIds: ['faq-shipping-fee'],
        keyFacts: []
      }
    }
  ]
};

function verdict(overrides: Partial<ShadowVerdict> = {}): ShadowVerdict {
  return {
    status: 'evaluated',
    durationMs: 5,
    retainedCandidateIds: ['faq-return-condition'],
    fallbackEligible: true,
    ...overrides
  };
}

function answered(answer: string, evidenceId: string) {
  return {
    status: 'answered' as const,
    answer,
    source: {
      id: evidenceId,
      title: '条款',
      excerpt: answer,
      version: 'v'
    },
    mode: 'generated' as const
  };
}

async function comparison(overrides: Partial<Parameters<typeof runShadowComparison>[0]> = {}) {
  return runShadowComparison({
    dataset: DATASET,
    subset: 'all',
    budgetMs: 200,
    ...overrides,
    answer: overrides.answer ?? (async (sample) => {
      const shadow: ShadowVerdict | undefined =
        sample.id === 's-intent'
          ? verdict({
              plan: {
                id: 'q1',
                verified: {
                  basis: 'rule_verified',
                  intent: {
                    question: { start: 0, end: 1, quote: '问' },
                    conditions: [],
                    background: [],
                    negatedMatters: [],
                    state: 'resolved',
                    topic: { value: 'return', source: { start: 0, end: 1, quote: '问' } },
                    matter: {
                      value: 'return_condition',
                      source: { start: 0, end: 1, quote: '问' }
                    },
                    objects: [
                      { value: 'item', source: { start: 0, end: 1, quote: '问' } },
                      { value: 'packaging', source: { start: 0, end: 1, quote: '问' } }
                    ]
                  }
                }
              }
            })
          : sample.id === 's-no-answer'
            ? verdict({ fallbackEligible: false, reasonCode: 'no_capability' })
            : verdict({
                status: 'skipped',
                reasonCode: 'out_of_scope',
                retainedCandidateIds: ['faq-shipping-fee']
              });
      const chat =
        sample.id === 's-intent'
          ? answered('商品应保持完好，原包装齐全。', 'faq-return-condition')
          : sample.id === 's-out-of-scope'
            ? answered('运费规则。', 'faq-shipping-fee')
            : ({ status: 'insufficient_evidence', message: '请补充信息。' } as const);
      return {
        response: chat,
        observation: {
          route: 'rrf-rerank',
          degraded: false,
          requested: 'rrf-rerank' as const,
          candidates:
            sample.id === 's-out-of-scope'
              ? ['faq-shipping-fee']
              : ['faq-return-condition'],
          retrievalMs: 1
        },
        shadow,
        latencyMs: sample.id === 's-intent' ? 10 : 30
      };
    })
  });
}

describe('影子对照评测', () => {
  it('数据集只接受带意图标注的稳定 schema', () => {
    expect(shadowDatasetSchema.safeParse(DATASET).success).toBe(true);
    const extra = {
      ...DATASET,
      samples: [
        {
          ...DATASET.samples[0],
          secret: '不应出现'
        }
      ]
    };
    expect(shadowDatasetSchema.safeParse(extra).success).toBe(false);
  });

  it('指标分母只取有标注或有正确候选的题，P95 含全部请求', async () => {
    const run = await comparison();
    expect(run.metrics.intentAccuracy).toMatchObject({ numerator: 1, denominator: 2 });
    expect(run.metrics.evidenceRetention).toMatchObject({ numerator: 2, denominator: 2 });
    expect(run.metrics.noAnswerFalseAnswer.baseline).toMatchObject({
      numerator: 0,
      denominator: 1
    });
    expect(run.metrics.noAnswerFalseAnswer.shadow).toMatchObject({
      numerator: 0,
      denominator: 1
    });
    expect(run.metrics.p95.plannedCallMs).toBe(30);
    expect(run.metrics.p95.shadowChainMs).toBe(5);
    expect(run.metrics.p95.shadowTotalMs).toBe(35);
  });

  it('超时请求也计入实际执行与 P95，影子异常按稳定原因码聚合', async () => {
    const run = await comparison({
      answer: async (sample) => ({
        response: {
          status: 'error' as const,
          message: '超时'
        },
        observation: {
          route: 'rrf-rerank',
          degraded: false,
          requested: 'rrf-rerank' as const,
          candidates: [],
          retrievalMs: 0
        },
        shadow: verdict({ status: 'rejected', reasonCode: 'shadow_error' }),
        latencyMs: 600
      })
    });
    expect(run.run.executed).toBe(3);
    expect(run.metrics.p95.plannedCallMs).toBe(600);
    expect(run.reasonCodes.shadow_error).toBe(3);
  });

  it('聚合报告不含问句、回答正文或引文', async () => {
    const run = await comparison();
    const markdown = formatShadowMarkdown(run);
    const json = JSON.stringify(run);
    for (const text of [markdown, json]) {
      expect(text).not.toContain(QUESTION_MARKER);
      expect(text).not.toContain('商品应保持完好');
      expect(text).not.toContain('quote');
    }
  });

  it('超出延迟预算只记录结论，不切换默认策略', async () => {
    const run = await comparison({ budgetMs: 5 });
    expect(run.decision).toBe('over_budget');
    expect(run.defaultStrategy).toBe('rule');
  });

  it('CLI 只接受显式参数与别名', () => {
    expect(parseShadowArgs(['--out=reports/eval/shadow', '--budget-ms=200'])).toMatchObject({
      outputDir: 'reports/eval/shadow',
      budgetMs: 200
    });
    expect(() => parseShadowArgs(['--switch-default=candidate'])).toThrow();
  });
});
