import { describe, expect, it } from 'vitest';
import { policyAssertion } from '../scripts/eval/promptfoo/policy-provider';
import { readShopcareFromGrading } from '../scripts/eval/promptfoo/policy-verdict';
import type { PolicyObservation } from '../scripts/eval/promptfoo/policy-provider';
import type { PolicyOutputEvent } from '../scripts/eval/promptfoo/policy-fixtures';
import type { FrozenPolicySample } from '../scripts/eval/promptfoo/dataset';

process.env.PROMPTFOO_DISABLE_TELEMETRY = '1';
process.env.PROMPTFOO_DISABLE_UPDATE = '1';

/**
 * 10.2：按 design「政策题判定表」逐行核对唯一业务断言。
 * G=必需证据，M=实际入模，F=最终 HTTP 响应的全部经核验出处。
 * 用公开题派生的 A+B 案例，不改 v1 原题与线上业务逻辑。
 */
const A = 'faq-exchange-window';
const B = 'faq-exchange-process';
const both: FrozenPolicySample = {
  sampleId: 'policy-window-01',
  group: 'answered',
  question: '换货期限和申请流程是什么？',
  expectation: { response: 'answered', evidenceIds: [A, B], keyFacts: ['7 天'] }
};
const optional: FrozenPolicySample = {
  sampleId: 'policy-window-01',
  group: 'answered',
  question: '换货期限是多久？如果方便，也可以顺便说说审核后的换货流程。',
  expectation: { response: 'answered', evidenceIds: [A], keyFacts: ['7 天'] }
};
const none: FrozenPolicySample = {
  sampleId: 'policy-none-01',
  group: 'no_evidence',
  question: '某未提及的细节如何处理？',
  expectation: { response: 'insufficient_evidence', evidenceIds: [], keyFacts: [] }
};

function observation(overrides: Partial<PolicyObservation> = {}): PolicyObservation {
  return {
    runMode: 'fixture',
    status: 'answered',
    httpStatus: 200,
    sourceId: A,
    finalSources: [A, B],
    finalSourcesTraceable: true,
    mode: 'generated',
    keyFactsMatched: true,
    quoteLocatable: true,
    generationCalls: 1,
    candidates: [B, A, 'other'],
    modelInputCandidates: [A, B],
    outputEvents: [{ status: 'answered', faqId: A }, { status: 'answered', faqId: B }],
    generationObserved: true,
    modelInputObserved: true,
    validationDiagnostics: [],
    route: 'rrf-rerank',
    degraded: false,
    ...overrides
  };
}

async function judge(sample: FrozenPolicySample, obs: PolicyObservation) {
  const context = {};
  const result = await policyAssertion(sample, 'fixture')(JSON.stringify(obs), context as never);
  const graded = result as { pass: boolean; metadata?: { shopcare?: unknown } };
  return { pass: graded.pass, meta: readShopcareFromGrading(graded) };
}

describe('10.2 政策判定表逐行核对', () => {
  it('G=A,B 全部入模且 F=A,B 全覆盖：引用 1、题通过', async () => {
    const r = await judge(both, observation());
    expect(r.pass).toBe(true);
    expect(r.meta).toMatchObject({
      citationVerdict: 'validated', citationCorrect: true, verdict: 'passed', endToEnd: 'passed'
    });
  });

  it('选问题：必需 A 已覆盖时，允许的补充 B 可保留；不可追溯的附加出处不通过', async () => {
    const onlyA = await judge(optional, observation({
      finalSources: [A],
      outputEvents: [{ status: 'answered', faqId: A }]
    }));
    expect(onlyA.pass).toBe(true);
    expect(onlyA.meta).toMatchObject({ citationVerdict: 'validated', citationCorrect: true });

    const withExtraB = await judge(optional, observation());
    expect(withExtraB.pass).toBe(true);
    expect(withExtraB.meta).toMatchObject({ citationVerdict: 'validated', citationCorrect: true });

    const untraceable = await judge(optional, observation({
      finalSources: [A, 'faq-synthetic-unknown'],
      finalSourcesTraceable: false
    }));
    expect(untraceable.pass).toBe(false);
    expect(untraceable.meta).toMatchObject({ citationCorrect: false });

    const extraOutsideInput = await judge(optional, observation({
      modelInputCandidates: [A],
      finalSources: [A, B]
    }));
    expect(extraOutsideInput.pass).toBe(false);
  });

  it('F 只有 A（缺 B）：引用 0、原生失败，额外有效引文不补缺项', async () => {
    const r = await judge(both, observation({ finalSources: [A] }));
    expect(r.pass).toBe(false);
    expect(r.meta).toMatchObject({ citationCorrect: false, verdict: 'failed' });
  });

  it('B 的引文被拦：输出事件保留 B 但 F 只有 A，引用 0、保留拦截事实', async () => {
    const r = await judge(both, observation({
      finalSources: [A],
      validationProblem: 'quote_mismatch',
      generationReasonCode: 'citation_validation_failed'
    }));
    expect(r.pass).toBe(false);
    expect(r.meta).toMatchObject({ citationCorrect: false, modelVerdict: 'failed', endToEnd: 'safe_refusal' });
  });

  it('G=A,B 但只有 A 入模：引用 0、题失败，排名指标仍独立保留', async () => {
    const r = await judge(both, observation({ modelInputCandidates: [A] }));
    expect(r.pass).toBe(false);
    expect(r.meta).toMatchObject({ citationCorrect: false, verdict: 'failed' });
  });

  it('F=A,B 但关键事实错误：引用 1、事实失败、题失败（分项独立）', async () => {
    const r = await judge(both, observation({ keyFactsMatched: false }));
    expect(r.pass).toBe(false);
    expect(r.meta).toMatchObject({
      citationVerdict: 'validated', citationCorrect: true, factVerdict: 'missing', verdict: 'failed'
    });
  });

  it('无依据题编造后拒答、拒答后编造两种顺序均判模型失败', async () => {
    const sequences: PolicyOutputEvent[][] = [
      [{ status: 'answered', faqId: A }, { status: 'insufficient_evidence' }],
      [{ status: 'insufficient_evidence' }, { status: 'answered', faqId: A }]
    ];
    for (const events of sequences) {
      const r = await judge(none, observation({
        status: 'insufficient_evidence',
        sourceId: undefined,
        finalSources: [],
        generationReasonCode: 'policy_detail_not_specified',
        modelInputCandidates: [],
        outputEvents: events
      }));
      expect(r.pass).toBe(false);
      expect(r.meta).toMatchObject({ modelVerdict: 'failed', modelCorrectRefusal: false });
    }
  });

  it('成功作答缺输出事件、事件为空或非法都记执行错误，不从终态补通过', async () => {
    const variants: Array<Partial<PolicyObservation>> = [
      { outputEvents: undefined },
      { outputEvents: [] },
      { outputEvents: [{ status: 'bogus' }] as unknown as PolicyObservation['outputEvents'] }
    ];
    for (const variant of variants) {
      const r = await judge(both, observation(variant));
      expect(r.pass).toBe(false);
      expect(r.meta).toMatchObject({ verdict: 'execution_error' });
    }
  });
});
