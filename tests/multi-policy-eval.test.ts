import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MULTI_DATASET,
  formatMultiReport,
  itemPassed,
  readMultiDataset,
  runMultiEvaluation,
  summarizeWholePolicyEvaluation,
  type WholePolicyEvaluationRow
} from '../scripts/eval/multi-policy.js';

describe('整句 C 的成对复评', () => {
  const item = (id: string) => ({
    expectedEvidenceIds: [id], expectedFactCount: 1, factsCovered: 1, conditionMet: true,
    outcome: 'answered' as const, citationId: id
  });
  const missing = { expectedEvidenceIds: [], expectedFactCount: 0, factsCovered: 0, conditionMet: true, outcome: 'missing' as const };
  const row = (overrides: Partial<WholePolicyEvaluationRow>): WholePolicyEvaluationRow => ({
    arm: 'whole', caseId: 'both', group: 'dual_distinct', expectedIntent: 'policy', actualIntent: 'policy',
    topCandidateIds: ['policy-a', 'policy-b'], modelInputCandidateIds: ['policy-a', 'policy-b'],
    sourceIds: ['policy-a', 'policy-b'], elapsedMs: 1250, firstVisibleMs: 1100,
    classificationCalls: 1, generationCalls: 1, upstreamError: false,
    items: [item('policy-a'), item('policy-b')], ...overrides
  });

  it('按同一冻结分母区分前五、入模、内容缺项及无依据误答', () => {
    const whole = [
      row({}),
      row({ caseId: 'partial', group: 'dual_partial', items: [item('policy-a'), missing] }),
      row({ caseId: 'shared', group: 'dual_shared', items: [item('policy-a'), item('policy-a')], modelInputCandidateIds: ['policy-b'], elapsedMs: 2100 }),
      row({ caseId: 'single', group: 'single', items: [item('policy-a')], actualIntent: 'handoff', generationCalls: 0 })
    ];
    const baseline = [
      row({ arm: 'baseline', topCandidateIds: ['policy-a', 'c0', 'c1', 'c2', 'c3', 'policy-b'],
        modelInputCandidateIds: ['policy-a'], sourceIds: ['policy-a'], items: [item('policy-a'), { ...item('policy-b'), factsCovered: 0, outcome: 'missing' }] }),
      row({ arm: 'baseline', caseId: 'partial', group: 'dual_partial', items: [{ ...item('policy-a'), conditionMet: false }, { ...missing, outcome: 'incorrect' }] }),
      row({ arm: 'baseline', caseId: 'shared', group: 'dual_shared', items: [item('policy-a'), item('policy-a')] }),
      row({ arm: 'baseline', caseId: 'single', group: 'single', items: [item('policy-a')] })
    ];
    const report = summarizeWholePolicyEvaluation([...whole, ...baseline]);
    expect(report.arms.whole.jointTop5).toMatchObject({ numerator: 2, denominator: 2 });
    expect(report.arms.whole.jointInModel).toMatchObject({ numerator: 1, denominator: 2 });
    expect(report.arms.whole.citationAccuracy).toMatchObject({ numerator: 3, denominator: 5 });
    expect(report.arms.whole.unansweredUnsupported).toMatchObject({ numerator: 1, denominator: 1 });
    expect(report.arms.baseline.noAnswerFalseAnswerRate).toMatchObject({ numerator: 1, denominator: 1 });
    expect(report.arms.whole.failures).toMatchObject({ input_dropped: 1, missing_limitation: 1, misroute: 1 });
    expect(report.arms.baseline.failures).toMatchObject({ top5_missing: 1, wrong_answer_on_unsupported: 1 });
    expect(report.arms.whole.singleCompatibility).toMatchObject({ numerator: 0, denominator: 1 });
    expect(report.arms.whole.latencyMs.dualEndToEndP95).toBe(2100);
    expect(report.paired.dual).toEqual({ total: 3, improved: 1, regressed: 1, bothPassed: 0, bothFailed: 1 });
    expect(report.qualityThresholdsMet).toBe(false);
  });

  it('拒绝缺少一侧、重复记录或改变预标事实分母的对照', () => {
    const whole = row({});
    const baseline = row({ arm: 'baseline' });
    expect(() => summarizeWholePolicyEvaluation([whole])).toThrow();
    expect(() => summarizeWholePolicyEvaluation([whole, baseline, baseline])).toThrow();
    expect(() => summarizeWholePolicyEvaluation([whole, { ...baseline, items: [item('policy-a'), item('policy-c')] }])).toThrow();
  });
});

describe('双诉求复评脚本', () => {
  it('把模型判对数量、片段校验失败、最终回落和单问分类分开计数', async () => {
    const dataset = readMultiDataset(DEFAULT_MULTI_DATASET);
    const trial = { ...dataset.cases[0]!, coverageGroup: 'model_only' as const, classifierOutput: {
      policyPlan: { kind: 'multiple', items: ['不在原问中的文本', '退款发起后多久到账？'] }, splitConfidence: 0.9
    } };
    const report = await runMultiEvaluation({ ...dataset, cases: [trial], singleControls: [{
      id: 'paraphrase-control', subset: 'dev', question: '我想知道退款多久能到账，也就是要等几天',
      classifierOutput: { policyPlan: { kind: 'single' }, splitConfidence: 0.7 }
    }] });
    expect(report.planning.groups.model_only).toMatchObject({ cases: 1, modelCountCorrect: 1, invalidPlans: 1, fallbacks: 1, missedSplits: 1 });
    expect(report.planning.groups.single_control).toMatchObject({ cases: 1, oneClassification: 1, falseSplits: 0, controlPassed: 1 });
    expect(report.planning.confidenceBins.at(-1)).toMatchObject({ samples: 1, meanSelfScore: 0.9, correctCounts: 1 });
    expect(report.releaseDecision).toBe('hold');
  });

  it('把已绑定的衔接语和未归属的实质内容保留在同一个预标分母', async () => {
    const dataset = readMultiDataset(DEFAULT_MULTI_DATASET);
    const first = '退货验收无误后多久发起退款';
    const second = '退款发起后多久到账';
    const bridge = '顺便问下';
    const trial = {
      ...dataset.cases[0]!,
      coverageGroup: 'model_only' as const,
      classifierOutput: {
        policyPlan: { kind: 'multiple', items: [first, second], discourse: { betweenItems: bridge } },
        splitConfidence: 0.1
      }
    };
    const report = await runMultiEvaluation({ ...dataset, cases: [
      { ...trial, id: 'covered-discourse', question: `${first}，${bridge}，${second}` },
      { ...trial, id: 'uncovered-precondition', question: `${first}，${bridge}，如果是跨境支付，${second}` }
    ] });

    expect(report.rounds.map((round) => round.outcome)).toEqual(['multi_policy', 'single_fallback']);
    expect(report.planning.groups.model_only).toMatchObject({
      cases: 2, modelCountCorrect: 2, invalidPlans: 1, planDetails: { uncovered_text: 1 },
      fallbacks: 1, missedSplits: 1, oneClassification: 2
    });
    expect(JSON.stringify(report.planning)).not.toContain(bridge);
  });

  it('按冻结分母逐项统计并核对调用次数与时延', async () => {
    const dataset = readMultiDataset(DEFAULT_MULTI_DATASET);
    const report = await runMultiEvaluation(dataset);

    expect(report.cases).toBe(4);
    expect(report.metrics.roundPassRate).toMatchObject({ numerator: 1, denominator: 4 });
    expect(report.metrics.itemCitationAccuracy).toMatchObject({ numerator: 2, denominator: 6 });
    expect(report.metrics.noAnswerFalseAnswerRate).toMatchObject({ numerator: 0, denominator: 2 });
    expect(report.metrics.evidenceRetention.denominator).toBeGreaterThan(0);
    expect(report.calls).toEqual({
      multiClassifyCalls: 4,
      multiGenerationCalls: 1,
      fallbackGenerationCalls: 3,
      singleClassifyCalls: 8,
      singleGenerationCalls: 8
    });
    // 一次共享生成：生成调用数不能随子项数翻倍。
    expect(report.calls.multiGenerationCalls + report.calls.fallbackGenerationCalls).toBe(report.calls.multiClassifyCalls);
    expect(report.latencyMs.multiEndToEndP95).toBeGreaterThan(0);
    expect(report.latencyMs.singleEndToEndP95).toBeGreaterThan(0);
  });

  it('引用正确但正文缺关键事实时，只扣整轮质量', async () => {
    const dataset = readMultiDataset(DEFAULT_MULTI_DATASET);
    const trial = structuredClone(dataset.cases[0]!);
    trial.items[0].keyFacts = ['不同于条款的 72 小时'];
    const report = await runMultiEvaluation({ ...dataset, cases: [trial] });

    expect(report.metrics.itemCitationAccuracy).toMatchObject({ numerator: 2, denominator: 2 });
    expect(report.metrics.roundPassRate).toMatchObject({ numerator: 0, denominator: 1 });
    expect(report.rounds[0]?.items[0]).toMatchObject({ actualStatus: 'answered', passed: false });
  });

  it('独立留出集可单独聚合，且报告不携带问句或正文', async () => {
    const dataset = readMultiDataset(DEFAULT_MULTI_DATASET);
    const report = await runMultiEvaluation(dataset, { subset: 'holdout' });
    expect(report.subset).toBe('holdout');
    expect(report.cases).toBe(1);
    const serialized = JSON.stringify(report);
    for (const testCase of dataset.cases) {
      expect(serialized).not.toContain(testCase.question);
      for (const item of testCase.items) {
        if (item.answer) {
          expect(serialized).not.toContain(item.answer);
        }
      }
    }
    expect(formatMultiReport(report)).toContain('整轮通过率');
  });

  it('没有适用分母时写 N/A 而不是伪造通过', async () => {
    const dataset = readMultiDataset(DEFAULT_MULTI_DATASET);
    const noAnswerCase = structuredClone(dataset.cases[2]!);
    noAnswerCase.id = 'multi-only-no-answer';
    noAnswerCase.items = [
      { ...noAnswerCase.items[0]!, expectation: 'no_answer', evidenceIds: [], keyFacts: [] },
      { ...noAnswerCase.items[1]!, expectation: 'no_answer', evidenceIds: [], keyFacts: [] }
    ];
    const report = await runMultiEvaluation(
      { ...dataset, cases: [noAnswerCase] },
      { subset: 'all' }
    );
    expect(report.metrics.itemCitationAccuracy.value).toBe('N/A');
    expect(report.metrics.evidenceRetention.value).toBe('N/A');
    expect(report.releaseDecision).toBe('hold');
  });

  it('无答案项只有明确说明证据不足才算通过，缺项与可重试失败都记失败', () => {
    const dataset = readMultiDataset(DEFAULT_MULTI_DATASET);
    const item = structuredClone(dataset.cases[2]!.items[1]!);
    expect(item.expectation).toBe('no_answer');
    expect(itemPassed(item, undefined)).toBe(false);
    expect(
      itemPassed(item, {
        id: 'q2',
        label: '退款',
        status: 'unavailable',
        reason: 'retrieval_timeout',
        message: '查询政策依据超时，请重试。'
      })
    ).toBe(false);
    expect(
      itemPassed(item, {
        id: 'q2',
        label: '退款',
        status: 'insufficient_evidence',
        reason: 'missing_context',
        message: '现有政策依据不足以回答这个问题，请补充具体条件。'
      })
    ).toBe(true);
  });

  it('拆分被拒、两个子项都缺项时，整轮不记通过', async () => {
    const dataset = readMultiDataset(DEFAULT_MULTI_DATASET);
    const rejected = structuredClone(dataset.cases[0]!);
    rejected.id = 'multi-split-rejected';
    rejected.question = '多久发起退款，退款发起后多久到账？';
    rejected.sharedConditions = [];
    rejected.items = [
      {
        ...rejected.items[0]!,
        // 标注片段不参与拆分；未命中问段形状时整句走 C。
        questionQuote: '原句里没有的片段',
        from: 5,
        backgroundQuotes: [],
        expectation: 'no_answer',
        evidenceIds: [],
        keyFacts: []
      },
      {
        ...rejected.items[1]!,
        from: 12,
        backgroundQuotes: [],
        expectation: 'no_answer',
        evidenceIds: [],
        keyFacts: []
      }
    ];
    rejected.baselineQuestions = ['多久发起退款？', '退款发起后多久到账？'];

    const report = await runMultiEvaluation({ ...dataset, cases: [rejected] }, { subset: 'all' });
    const round = report.rounds[0]!;
    expect(round.outcome).toBe('single_fallback');
    expect(round.items.map((item) => item.actualStatus)).toEqual(['missing', 'missing']);
    expect(round.items.some((item) => item.passed)).toBe(false);
    expect(round.passed).toBe(false);
    expect(report.metrics.roundPassRate).toMatchObject({ numerator: 0, denominator: 1 });
    expect(report.releaseDecision).toBe('hold');
  });
});
