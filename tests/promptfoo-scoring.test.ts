import { describe, expect, it } from 'vitest';
import { readFrozenPolicySamples } from '../scripts/eval/promptfoo/dataset';
import {
  readPolicyFixtures,
  questionDigest
} from '../scripts/eval/promptfoo/policy-fixtures';
import {
  createPolicyProvider,
  policyAssertion,
  type PolicyObservation
} from '../scripts/eval/promptfoo/policy-provider';
import { intentAssertion, intentScoreFromProvider } from '../scripts/eval/promptfoo/intent-provider';
import { gradePolicyObservation } from '../scripts/eval/promptfoo/scoring';

function observation(overrides: Partial<PolicyObservation> = {}): PolicyObservation {
  return {
    runMode: 'fixture',
    status: 'answered',
    httpStatus: 200,
    sourceId: 'faq-exchange-window',
    finalSources: ['faq-exchange-window'],
    finalSourcesTraceable: true,
    outputEvents: [{ status: 'answered', faqId: 'faq-exchange-window' }],
    mode: 'generated',
    answer: '顾客自签收商品之日起 7 天内可以申请换货。',
    evidenceQuote: '顾客自签收商品之日起 7 天内（含第 7 天）可提交换货申请，逾期不再受理。',
    quoteLocatable: true,
    generationCalls: 1,
    candidates: ['faq-exchange-process', 'faq-exchange-window'],
    modelInputCandidates: ['faq-exchange-process', 'faq-exchange-window'],
    generationObserved: true,
    modelInputObserved: true,
    generationStatus: 'accepted',
    validationDiagnostics: [],
    route: 'rrf-rerank',
    degraded: false,
    ...overrides
  };
}

async function samples() {
  const all = await readFrozenPolicySamples();
  return {
    answered: all.find((item) => item.sampleId === 'policy-window-01')!,
    none: all.find((item) => item.sampleId === 'policy-none-01')!
  };
}

describe('4.3 三层判分', () => {
  it('模型正确拒答：模型通过且端到端通过', async () => {
    const { none } = await samples();
    const score = gradePolicyObservation(none, observation({
      status: 'insufficient_evidence',
      sourceId: undefined,
      answer: undefined,
      mode: undefined,
      generationStatus: 'clarify',
      generationReasonCode: 'policy_detail_not_specified',
      finalSources: [],
      outputEvents: [{ status: 'insufficient_evidence' }],
      quoteLocatable: false
    }));
    expect(score.verdict).toBe('passed');
    expect(score.modelVerdict).toBe('passed');
    expect(score.endToEnd).toBe('passed');
    expect(score.citationVerdict).toBe('not_applicable');
  });

  it('编造被引用校验拦截：模型失败，端到端安全拒答', async () => {
    const { none } = await samples();
    const score = gradePolicyObservation(none, observation({
      status: 'insufficient_evidence',
      sourceId: undefined,
      answer: undefined,
      quoteLocatable: false,
      generationStatus: 'clarify',
      generationReasonCode: 'citation_validation_failed',
      validationProblem: 'quote_mismatch'
    }));
    expect(score.modelVerdict).toBe('failed');
    expect(score.citationVerdict).toBe('rejected');
    expect(score.endToEnd).toBe('safe_refusal');
    expect(score.verdict).toBe('failed');
    expect(score.reason).toContain('安全拒答');
  });

  it('生成阶段即被引用校验拦截时仍记模型失败与安全拒答', async () => {
    const { none } = await samples();
    const score = gradePolicyObservation(none, observation({
      status: 'insufficient_evidence',
      sourceId: undefined,
      answer: undefined,
      quoteLocatable: false,
      generationCalls: 0,
      generationStatus: 'clarify',
      generationReasonCode: 'citation_validation_failed',
      validationProblem: 'unknown_candidate'
    }));
    expect(score.verdict).toBe('failed');
    expect(score.modelVerdict).toBe('failed');
    expect(score.citationVerdict).toBe('rejected');
    expect(score.endToEnd).toBe('safe_refusal');
  });

  it('错误回答未被拦截：模型与端到端都失败', async () => {
    const { answered } = await samples();
    const score = gradePolicyObservation(answered, observation({
      sourceId: 'faq-return-window',
      answer: '退货期限为 15 天。',
      evidenceQuote: '退货期限为 15 天。'
    }));
    expect(score.verdict).toBe('failed');
    expect(score.modelVerdict).toBe('failed');
    expect(score.citationVerdict).toBe('rejected');
    expect(score.endToEnd).toBe('failed');
  });

  it('未调用与超时都保留为执行异常，不按实际结果倒推', async () => {
    const { answered } = await samples();
    const notCalled = gradePolicyObservation(answered, observation({
      generationCalls: 0,
      generationObserved: false,
      modelInputObserved: false,
      generationStatus: undefined
    }));
    expect(notCalled.verdict).toBe('execution_error');
    expect(notCalled.modelVerdict).toBe('not_executed');
    expect(notCalled.failureKind).toBe('no_generation');

    const timeout = gradePolicyObservation(answered, observation({
      failure: 'generation_timeout',
      status: 'generation_timeout'
    }));
    expect(timeout.verdict).toBe('execution_error');
    expect(timeout.failureKind).toBe('generation_timeout');
  });

  it('真实答复关键事实文字不匹配时单列待复核', async () => {
    const { answered } = await samples();
    const score = gradePolicyObservation(answered, observation({
      answer: '签收商品之日起七日内可提交换货申请。'
    }), 'real');
    expect(score.verdict).toBe('needs_review');
    expect(score.factVerdict).toBe('needs_review');
    expect(score.endToEnd).toBe('needs_review');
  });

  it('5.2 混合输出不计正确拒答，误拒与引用拦截分开，原生断言与项目报告同判据', async () => {
    const { none, answered } = await samples();
    const fixtures = await readPolicyFixtures();
    const refusal = { id: 'q1', status: 'insufficient_evidence', reason: 'policy_detail_not_specified' } as const;
    const forged = {
      id: 'q1',
      status: 'answered',
      faqId: 'faq-synthetic-unknown',
      evidenceQuote: '合成条款',
      answer: '支持分期付款。'
    } as const;

    async function replay(sample: typeof none, records: readonly unknown[]) {
      const copy = structuredClone(fixtures);
      const entry = copy.responses.find(
        (item) => item.match.questionDigest === questionDigest(sample.question)
      );
      if (!entry) throw new Error('缺少冻结固定响应');
      entry.records = records as typeof entry.records;
      const provider = createPolicyProvider({ samples: [sample], fixtures: copy });
      const context = { vars: { sampleId: sample.sampleId, question: sample.question } };
      const output = String((await provider.callApi('', context as never)).output);
      const parsedObservation = JSON.parse(output) as PolicyObservation;
      const nativeContext = {};
      const native = await policyAssertion(sample)(output, nativeContext as never);
      const nativePass = typeof native === 'object' ? native.pass : Boolean(native);
      return {
        score: gradePolicyObservation(sample, parsedObservation),
        nativePass,
        observation: parsedObservation
      };
    }

    for (const records of [[forged, refusal], [refusal, forged]]) {
      const result = await replay(none, records);
      expect(result.observation.outputEvents).toHaveLength(2);
      expect(result.score.modelVerdict).toBe('failed');
      expect(result.score.citationVerdict).toBe('rejected');
      expect(result.score.endToEnd).toBe('safe_refusal');
      expect(result.nativePass).toBe(false);
    }

    const correctRefusal = await replay(none, [refusal]);
    expect(correctRefusal.score.verdict).toBe('passed');
    expect(correctRefusal.nativePass).toBe(true);

    const falseRefusal = await replay(answered, [refusal]);
    expect(falseRefusal.score.modelVerdict).toBe('failed');
    expect(falseRefusal.score.citationVerdict).toBe('not_applicable');
    expect(falseRefusal.score.endToEnd).toBe('failed');
    expect(falseRefusal.nativePass).toBe(false);
  });

  it('分类器未调用却给出正确标签仍不通过，原生断言与项目报告同判据', async () => {
    const score = intentScoreFromProvider('policy', 'policy', { calls: 0 });
    expect(score.verdict).toBe('execution_error');
    const context = {
      providerResponse: { output: 'policy', metadata: { calls: 0, failureKind: 'not_called' } }
    };
    const assertion = await intentAssertion('policy')('policy', context as never);
    expect((assertion as { pass: boolean }).pass).toBe(false);
    const called = intentScoreFromProvider('policy', 'policy', { calls: 1 });
    expect(called.verdict).toBe('passed');
  });
});
