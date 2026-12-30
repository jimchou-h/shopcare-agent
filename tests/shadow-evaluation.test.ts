import { describe, expect, it } from 'vitest';
import {
  shadowDatasetSchema,
  type ShadowAnswer,
  type ShadowComparison,
  type ShadowDataset,
  type ShadowSample
} from '../scripts/eval/shadow-contracts';
import { formatShadowMarkdown, runShadowComparison } from '../scripts/eval/shadow-runner';
import {
  createEvaluationGenerator,
  parseArgs as parseShadowArgs,
  runShadowSideAnswer,
  shadowResponseFromHttp,
  SHADOW_EVAL_CONFIG
} from '../scripts/eval/shadow';
import { buildApp } from '../src/server/app';
import { ChatUpstreamError } from '../src/server/policy/answer-question';
import { FAQ_CORPUS } from '../src/server/faq/corpus';
import { createShadowIntentObserver, type ShadowVerdict } from '../scripts/eval/policy-intent-shadow';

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
        keyFacts: ['完好', '原包装']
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

function verdictFor(sample: ShadowSample): ShadowVerdict | undefined {
  if (sample.id === 's-intent') {
    return verdict({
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
    });
  }
  if (sample.id === 's-no-answer') {
    return verdict({ fallbackEligible: false, reasonCode: 'no_capability' });
  }
  return verdict({
    status: 'skipped',
    reasonCode: 'out_of_scope',
    retainedCandidateIds: ['faq-shipping-fee']
  });
}

function chatFor(sample: ShadowSample) {
  if (sample.id === 's-intent') {
    return answered('商品应保持完好，原包装齐全。', 'faq-return-condition');
  }
  if (sample.id === 's-out-of-scope') {
    return answered('运费规则。', 'faq-shipping-fee');
  }
  return { status: 'insufficient_evidence' as const, message: '请补充信息。' };
}

function makeAnswer(sample: ShadowSample, mode: 'baseline' | 'shadow'): ShadowAnswer {
  const shadow = mode === 'shadow' ? verdictFor(sample) : undefined;
  const modelInputCandidateIds =
    sample.id === 's-out-of-scope' ? ['faq-shipping-fee'] : ['faq-return-condition'];
  const intentLatency = mode === 'baseline' ? 10 : 14;
  const policyLatency = mode === 'baseline' ? 30 : 40;
  return {
    response: chatFor(sample),
    observation: {
      route: 'rrf-rerank',
      degraded: false,
      requested: 'rrf-rerank' as const,
      candidates: modelInputCandidateIds,
      retrievalMs: 1
    },
    ...(shadow ? { shadow } : {}),
    modelInputCandidateIds,
    ...(shadow
      ? {
          shadowResponse:
            sample.id === 's-no-answer'
              ? ({ status: 'insufficient_evidence' as const, message: '证据不足' })
              : chatFor(sample),
          shadowModelInputCandidateIds: shadow.retainedCandidateIds
        }
      : {}),
    latencyMs: sample.id === 's-intent' ? intentLatency : policyLatency
  };
}

async function comparison(overrides: Partial<Parameters<typeof runShadowComparison>[0]> = {}) {
  return runShadowComparison({
    dataset: DATASET,
    subset: 'all',
    budgetMs: 200,
    ...overrides,
    answer:
      overrides.answer ??
      (async (sample, mode) => makeAnswer(sample, mode))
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

  it('指标分母只取有标注或实际入模正确条款的题，延迟分别实测', async () => {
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
    expect(run.metrics.p95.withShadowMs).toBe(40);
    expect(run.metrics.p95.shadowInternalMs).toBe(5);
  });

  it('重排预算内有正确条款才进分母，实际没入模则不通过', async () => {
    const run = await comparison({
      answer: async (sample, mode) => ({
        ...makeAnswer(sample, mode),
        observation: {
          route: 'rrf-rerank',
          degraded: false,
          requested: 'rrf-rerank' as const,
          candidates: ['faq-return-condition', 'faq-shipping-fee'],
          retrievalMs: 1
        },
        modelInputCandidateIds: [],
        shadowModelInputCandidateIds: []
      })
    });
    expect(run.metrics.evidenceRetention).toMatchObject({ numerator: 0, denominator: 2 });
  });

  it('影子误答取实测答复，不用回退资格或原因码反推', async () => {
    const run = await comparison({
      answer: async (sample, mode) => {
        const base = makeAnswer(sample, mode);
        if (mode !== 'shadow' || sample.id !== 's-no-answer') {
          return base;
        }
        return {
          ...base,
          shadow: verdict({ fallbackEligible: false, reasonCode: 'no_capability' }),
          shadowResponse: answered('错误地回答了收费政策。', 'faq-refund-timeline')
        };
      }
    });
    expect(run.metrics.noAnswerFalseAnswer.shadow).toMatchObject({ numerator: 1, denominator: 1 });
  });

  it('影子判定允许回退但实测答复为澄清时不记误答', async () => {
    const run = await comparison({
      answer: async (sample, mode) => {
        const base = makeAnswer(sample, mode);
        if (mode !== 'shadow' || sample.id !== 's-no-answer') {
          return base;
        }
        return {
          ...base,
          shadow: verdict({ fallbackEligible: true }),
          shadowResponse: { status: 'insufficient_evidence' as const, message: '证据不足' }
        };
      }
    });
    expect(run.metrics.noAnswerFalseAnswer.shadow).toMatchObject({ numerator: 0, denominator: 1 });
  });

  it('影子耗时不再重复加到端到端；预算按关闭影子的请求判定', async () => {
    const run = await comparison({
      budgetMs: 200,
      answer: async (sample, mode) => ({
        ...makeAnswer(sample, mode),
        ...(mode === 'baseline'
          ? { latencyMs: 190 }
          : { latencyMs: 260, shadow: verdict({ durationMs: 70 }) })
      })
    });
    expect(run.metrics.p95.plannedCallMs).toBe(190);
    expect(run.metrics.p95.withShadowMs).toBe(260);
    expect(run.metrics.p95.shadowInternalMs).toBe(70);
    expect(run.decision).toBe('within_budget');
    expect(JSON.stringify(run)).not.toContain('shadowTotalMs');
  });

  it('有答案题按状态、引用和关键事实判分，影子答复变化会改变报告', async () => {
    const correct = await comparison();
    expect(correct.metrics.answeredAccuracy.baseline).toMatchObject({ numerator: 2, denominator: 2 });
    expect(correct.metrics.answeredAccuracy.shadow).toMatchObject({ numerator: 2, denominator: 2 });

    const insufficient = await comparison({
      answer: async (sample, mode) => {
        const base = makeAnswer(sample, mode);
        if (mode !== 'shadow' || sample.id !== 's-intent') {
          return base;
        }
        return {
          ...base,
          shadowResponse: { status: 'insufficient_evidence', message: '证据不足' }
        };
      }
    });
    expect(insufficient.metrics.answeredAccuracy.shadow).toMatchObject({
      numerator: 1,
      denominator: 2
    });
    expect(insufficient.metrics.answeredAccuracy.baseline).toMatchObject({
      numerator: 2,
      denominator: 2
    });
    expect(insufficient.metrics.answeredAccuracy.shadowFailures.wrong_status).toBe(1);

    const wrongCitation = await comparison({
      answer: async (sample, mode) => {
        const base = makeAnswer(sample, mode);
        if (mode !== 'shadow' || sample.id !== 's-intent') {
          return base;
        }
        return { ...base, shadowResponse: answered('商品应保持完好，原包装齐全。', 'faq-refund-timeline') };
      }
    });
    expect(wrongCitation.metrics.answeredAccuracy.shadowFailures.wrong_citation).toBe(1);

    const missingFact = await comparison({
      answer: async (sample, mode) => {
        const base = makeAnswer(sample, mode);
        if (mode !== 'shadow' || sample.id !== 's-intent') {
          return base;
        }
        return { ...base, shadowResponse: answered('商品应保持完好。', 'faq-return-condition') };
      }
    });
    expect(missingFact.metrics.answeredAccuracy.shadowFailures.key_fact_missing).toBe(1);
  });

  it('生成替身超时被转成可统计失败并计入执行与 P95', async () => {
    const result = await runShadowSideAnswer({
      question: '退货原包装有什么要求？',
      verdict: verdict({ retainedCandidateIds: ['faq-return-condition'] }),
      baselineResponse: { status: 'insufficient_evidence', message: '请补充信息' },
      generate: {
        generate: async () => {
          throw new Error('timeout');
        }
      }
    });
    expect(result.response.status).toBe('error');
    expect(result.modelInputCandidateIds).toEqual(['faq-return-condition']);

    const run = await comparison({
      answer: async (sample, mode) => ({
        ...makeAnswer(sample, mode),
        response: { status: 'error' as const, message: 'timeout' },
        ...(mode === 'shadow'
          ? {
              shadowResponse: { status: 'error' as const, message: 'timeout' },
              shadowModelInputCandidateIds: []
            }
          : {}),
        latencyMs: 640
      })
    });
    expect(run.run.executed).toBe(3);
    expect(run.metrics.p95.plannedCallMs).toBe(640);
    expect(run.metrics.p95.withShadowMs).toBe(640);
    expect(run.metrics.generationErrors.baseline).toBe(3);
    expect(run.metrics.generationErrors.shadow).toBe(3);
  });

  it('超时请求也计入实际执行与 P95，影子异常按稳定原因码聚合', async () => {
    const run = await comparison({
      answer: async (sample, mode) => ({
        response: { status: 'error' as const, message: '超时' },
        observation: {
          route: 'rrf-rerank',
          degraded: false,
          requested: 'rrf-rerank' as const,
          candidates: [],
          retrievalMs: 0
        },
        ...(mode === 'shadow' ? { shadow: verdict({ status: 'rejected', reasonCode: 'shadow_error' }) } : {}),
        modelInputCandidateIds: [],
        latencyMs: 600
      })
    });
    expect(run.run.executed).toBe(3);
    expect(run.metrics.p95.plannedCallMs).toBe(600);
    expect(run.metrics.p95.withShadowMs).toBe(600);
    expect(run.reasonCodes.shadow_error).toBe(3);
  });

  it('聚合报告不含问句、回答正文或引文', async () => {
    const run: ShadowComparison = await comparison();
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

  it('评测配置启用候选链路，包装题确实调用了生成器并收到正确条款', async () => {
    expect(SHADOW_EVAL_CONFIG.policyAnswerChain).toBe('candidate');
    const calls: string[][] = [];
    const app = buildApp({
      config: SHADOW_EVAL_CONFIG,
      generate: createEvaluationGenerator((ids) => calls.push([...ids])),
      rateLimit: { limit: 100_000, windowMs: 60_000 }
    });
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/api/chat',
        headers: { host: 'shadow-eval.shopcare.test', origin: 'http://shadow-eval.shopcare.test' },
        payload: { question: '验收退货商品时，对原包装有什么要求？' }
      });
      expect(response.statusCode).toBe(200);
      expect(calls.length).toBe(1);
      expect(calls[0]).toContain('faq-return-condition');
    } finally {
      await app.close();
    }
  });

  it('错误事项提案不挤掉实际入模的退款去向条款', async () => {
    const question = '退款原路退到哪里？';
    const full = { start: 0, end: question.length, quote: question };
    const proposal = {
      state: 'resolved',
      question: full,
      conditions: [],
      background: [],
      negatedMatters: [],
      topic: { value: 'refund', source: full },
      matter: { value: 'refund_arrival', source: full },
      objects: [{ value: 'refund', source: full }]
    };
    const calls: string[][] = [];
    const app = buildApp({
      config: SHADOW_EVAL_CONFIG,
      generate: createEvaluationGenerator((ids) => calls.push([...ids])),
      observePolicyCandidates: createShadowIntentObserver({
        enabled: true,
        propose: { propose: async () => proposal }
      }),
      rateLimit: { limit: 100_000, windowMs: 60_000 }
    });
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/api/chat',
        headers: { host: 'shadow-eval.shopcare.test', origin: 'http://shadow-eval.shopcare.test' },
        payload: { question }
      });
      expect(response.statusCode).toBe(200);
      expect(calls[0]).toContain('faq-refund-route');
    } finally {
      await app.close();
    }
  });

  it('影子判定跳过时不调用生成器，影子侧沿用基线答复', async () => {
    const calls: string[][] = [];
    const baseline = answered('运费规则。', 'faq-shipping-fee');
    const result = await runShadowSideAnswer({
      question: '运费怎么算？',
      verdict: verdict({
        status: 'skipped',
        reasonCode: 'out_of_scope',
        retainedCandidateIds: ['faq-shipping-fee']
      }),
      baselineResponse: baseline,
      generate: createEvaluationGenerator((ids) => calls.push([...ids]))
    });
    expect(calls).toEqual([]);
    expect(result.modelInputCandidateIds).toEqual([]);
    expect(result.response).toEqual(baseline);
  });

  it('条件缺失时影子侧不生成完整答复', async () => {
    const calls: string[][] = [];
    const result = await runShadowSideAnswer({
      question: '退款验收还没通过，商家要在几天内发起退款？',
      verdict: verdict({
        fallbackEligible: false,
        reasonCode: 'missing_conditions',
        retainedCandidateIds: ['faq-return-refund']
      }),
      baselineResponse: answered('3 个工作日内发起退款。', 'faq-return-refund'),
      generate: createEvaluationGenerator((ids) => calls.push([...ids]))
    });
    expect(calls).toEqual([]);
    expect(result.response.status).toBe('insufficient_evidence');
  });

  it('影子判定允许回退但生成器拒答时用已核验条款确定性作答', async () => {
    const result = await runShadowSideAnswer({
      question: '验收退货商品时，对原包装有什么要求？',
      verdict: verdict({
        fallbackEligible: true,
        capabilityId: 'faq-return-condition',
        retainedCandidateIds: ['faq-return-condition'],
        plan: {
          id: 'q1',
          verified: {
            basis: 'rule_verified',
            intent: verdictFor(DATASET.samples[0]!)!.plan!.verified.intent
          }
        }
      }),
      baselineResponse: { status: 'insufficient_evidence', message: '请补充信息' },
      generate: { generate: async () => ({ status: 'insufficient_evidence' as const }) }
    });
    expect(result.response.status).toBe('answered');
    if (result.response.status !== 'answered') {
      return;
    }
    expect(result.response.source.id).toBe('faq-return-condition');
    expect(result.response.mode).toBe('fallback');
  });

  it('影子答复的规则意图冲突只作诊断，引用合法时仍通过', async () => {
    const question = '退货时，原包装和赠品需要保持什么状态？';
    const full = { start: 0, end: question.length, quote: question };
    const exchange = FAQ_CORPUS.find((entry) => entry.id === 'faq-exchange-condition')!;
    const result = await runShadowSideAnswer({
      question,
      verdict: verdict({
        retainedCandidateIds: ['faq-return-condition', 'faq-exchange-condition'],
        plan: {
          id: 'q1',
          verified: {
            basis: 'rule_verified',
            intent: {
              question: full,
              conditions: [],
              background: [],
              negatedMatters: [],
              state: 'resolved',
              topic: { value: 'return', source: full },
              matter: { value: 'return_condition', source: full },
              objects: [
                { value: 'packaging', source: full },
                { value: 'gift', source: full }
              ]
            }
          }
        }
      }),
      baselineResponse: { status: 'insufficient_evidence', message: '请补充信息' },
      generate: {
        generate: async () => ({
          status: 'answered' as const,
          faqId: 'faq-exchange-condition',
          evidenceQuote: exchange.excerpt,
          answer: exchange.excerpt
        })
      }
    });
    expect(result.response.status).toBe('answered');
    if (result.response.status === 'answered') {
      expect(result.response.source.id).toBe('faq-exchange-condition');
    }
  });

  it('HTTP 上游 502 映射为可统计失败并从 HTTP 入口计数', async () => {
    const app = buildApp({
      config: SHADOW_EVAL_CONFIG,
      generate: {
        generate: async () => {
          throw new ChatUpstreamError('timeout');
        }
      },
      rateLimit: { limit: 100_000, windowMs: 60_000 }
    });
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/api/chat',
        headers: { host: 'shadow-eval.shopcare.test', origin: 'http://shadow-eval.shopcare.test' },
        payload: { question: '验收退货商品时，对原包装有什么要求？' }
      });
      expect(response.statusCode).toBe(502);
      const mapped = shadowResponseFromHttp(response.statusCode, response.json());
      expect(mapped.status).toBe('error');
      const run = await comparison({
        answer: async (sample, mode) => ({
          ...makeAnswer(sample, mode),
          response: mapped,
          latencyMs: 610
        })
      });
      expect(run.metrics.generationErrors.baseline).toBe(3);
      expect(run.metrics.p95.plannedCallMs).toBe(610);
    } finally {
      await app.close();
    }
  });

  it('范围内请求的 HTTP 502 也进入影子侧失败计数', async () => {
    const verdicts: ShadowVerdict[] = [];
    const question = '验收退货商品时，对原包装有什么要求？';
    const app = buildApp({
      config: SHADOW_EVAL_CONFIG,
      generate: {
        generate: async () => {
          throw new ChatUpstreamError('timeout');
        }
      },
      observePolicyCandidates: createShadowIntentObserver({
        enabled: true,
        observe: (shadowVerdict) => verdicts.push(shadowVerdict)
      }),
      rateLimit: { limit: 100_000, windowMs: 60_000 }
    });
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/api/chat',
        headers: { host: 'shadow-eval.shopcare.test', origin: 'http://shadow-eval.shopcare.test' },
        payload: { question }
      });
      expect(response.statusCode).toBe(502);
      expect(verdicts[0]?.status).toBe('evaluated');
      const mapped = shadowResponseFromHttp(response.statusCode, response.json());
      const shadowSide = await runShadowSideAnswer({
        question,
        verdict: verdicts[0],
        baselineResponse: mapped,
        generate: createEvaluationGenerator(() => undefined)
      });
      expect(shadowSide.response.status).toBe('error');

      const run = await comparison({
        dataset: { ...DATASET, samples: [DATASET.samples[0]!] },
        answer: async (sample, mode) => ({
          ...makeAnswer(sample, mode),
          response: mapped,
          ...(mode === 'shadow'
            ? {
                shadow: verdicts[0],
                shadowResponse: shadowSide.response,
                shadowModelInputCandidateIds: shadowSide.modelInputCandidateIds
              }
            : {}),
          latencyMs: 620
        })
      });
      expect(run.metrics.generationErrors.baseline).toBe(1);
      expect(run.metrics.generationErrors.shadow).toBe(1);
    } finally {
      await app.close();
    }
  });

  it('回退判定与计划事项或候选不一致时不产出确定性答复', async () => {
    const result = await runShadowSideAnswer({
      question: '退货原包装有什么要求？',
      verdict: verdict({
        fallbackEligible: true,
        capabilityId: 'faq-refund-timeline',
        retainedCandidateIds: ['faq-return-condition']
      }),
      baselineResponse: { status: 'insufficient_evidence', message: '请补充信息' },
      generate: { generate: async () => ({ status: 'insufficient_evidence' as const }) }
    });
    expect(result.response.status).toBe('insufficient_evidence');
  });

  it('无答案误答按实际 mode 分列生成与回退', async () => {
    const run = await comparison({
      answer: async (sample, mode) => {
        const base = makeAnswer(sample, mode);
        if (mode !== 'shadow' || sample.id !== 's-no-answer') {
          return base;
        }
        return {
          ...base,
          shadow: verdict({ fallbackEligible: false }),
          shadowResponse: answered('错误地回答了收费政策。', 'faq-refund-timeline')
        };
      }
    });
    expect(run.metrics.noAnswerFalseAnswer.shadow).toMatchObject({ numerator: 1, denominator: 1 });
    expect(run.metrics.noAnswerFalseAnswer.shadowGenerated).toMatchObject({
      numerator: 1,
      denominator: 1
    });
    expect(run.metrics.noAnswerFalseAnswer.shadowFallback).toMatchObject({
      numerator: 0,
      denominator: 1
    });
  });

  it('失分按未生成与证据被挤掉分列', async () => {
    const run = await comparison();
    expect(run.metrics.evidenceRetention).toMatchObject({ numerator: 2, denominator: 2 });
    expect(run.metrics.retentionLoss).toMatchObject({ notGenerated: 0, evidenceLost: 0 });
  });

  it('预算冻结为 200ms，空题集不能给出通过结论', async () => {
    expect(() => parseShadowArgs(['--budget-ms=999999'])).toThrow();
    const emptyDataset = { ...DATASET, samples: [] };
    await expect(
      comparison({ dataset: emptyDataset as never })
    ).rejects.toThrow();
  });

  it('影子侧答复来自实际生成与校验，词面冲突只作诊断', async () => {
    const fee = await runShadowSideAnswer({
      question: '跨境退款手续费怎么算？',
      verdict: verdict({ retainedCandidateIds: ['faq-refund-timeline'] }),
      baselineResponse: { status: 'insufficient_evidence', message: '请补充信息' },
      generate: createEvaluationGenerator(() => undefined)
    });
    expect(fee.modelInputCandidateIds).toEqual(['faq-refund-timeline']);
    expect(fee.response.status).toBe('answered');

    const condition = await runShadowSideAnswer({
      question: '退货原包装有什么要求？',
      verdict: verdict({
        retainedCandidateIds: ['faq-return-condition'],
        plan: {
          id: 'q1',
          verified: {
            basis: 'rule_verified',
            intent: verdictFor(DATASET.samples[0]!)!.plan!.verified.intent
          }
        }
      }),
      baselineResponse: { status: 'insufficient_evidence', message: '请补充信息' },
      generate: createEvaluationGenerator(() => undefined)
    });
    expect(condition.modelInputCandidateIds).toEqual(['faq-return-condition']);
    expect(condition.response.status).toBe('answered');
  });
});
