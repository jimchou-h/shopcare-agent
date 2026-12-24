import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { EvaluateResult, EvaluateSummaryV3 } from 'promptfoo';
import {
  DEFAULT_MULTI_DATASET,
  readMultiDataset,
  runMultiEvaluation,
  type MultiDataset
} from '../scripts/eval/multi-policy.js';
import {
  MULTI_POLICY_FIXTURE_VERSION,
  loadMultiPolicyDataset,
  multiPolicyPlanKey,
  multiPolicyPlans,
  type MultiPolicyPlan
} from '../scripts/eval/promptfoo/multi-policy-fixtures.js';
import { buildMultiPolicyTestSuite } from '../scripts/eval/promptfoo/multi-policy-suite.js';
import {
  MULTI_POLICY_VERSION,
  multiPolicyAssertion,
  multiPolicyMetadataSchema,
  parseMultiPolicyOutput,
  readMultiPolicyMetadata,
  type MultiPolicyMetadata
} from '../scripts/eval/promptfoo/multi-policy-verdict.js';
import { frozenManifestOf } from '../scripts/eval/promptfoo/frozen-manifest.js';
import {
  MULTI_POLICY_PLANNED_COUNTS,
  MULTI_POLICY_SUITE_VERSION
} from '../scripts/eval/promptfoo/manifest.js';
import {
  buildMultiPolicyReport,
  gateRunResult,
  parsePromptfooArgs,
  runPromptfooEval,
  type MultiPolicyPromptfooReport,
  type ReportIdentity
} from '../scripts/eval/promptfoo/run.js';
import { removeTempDir } from './support/temp';

// 测试直接导入 Promptfoo 前先关闭遥测与更新检查；双问专项本身只运行本地固定替身。
process.env.PROMPTFOO_DISABLE_TELEMETRY = '1';
process.env.PROMPTFOO_DISABLE_UPDATE = '1';

type SuiteResult = {
  summary: EvaluateSummaryV3;
  callCounts: ReadonlyMap<string, number>;
};

async function runSuite(
  dataset: MultiDataset,
  plans: readonly MultiPolicyPlan[],
  options: Parameters<typeof buildMultiPolicyTestSuite>[2] = {}
): Promise<SuiteResult> {
  const { testSuite, provider } = buildMultiPolicyTestSuite(dataset, plans, options);
  const { default: promptfoo } = await import('promptfoo');
  try {
    const summary = await (await promptfoo.evaluate(testSuite, { cache: false, maxConcurrency: 1 }))
      .toEvaluateSummary();
    return { summary: summary as EvaluateSummaryV3, callCounts: provider.callCounts() };
  } finally {
    await provider.close();
  }
}

const rows = (summary: EvaluateSummaryV3): EvaluateResult[] => summary.results as EvaluateResult[];

/** 去掉只能反映本机耗时的字段与随机 traceId；语义、调用与聚合结构必须一致。 */
function stripTiming(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripTiming);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
      if (key === 'latencyMs' || key === 'firstTokenMs' || key === 'traceId') continue;
      out[key] = stripTiming(inner);
    }
    return out;
  }
  return value;
}

const dataset = loadMultiPolicyDataset();
const plans = multiPolicyPlans(dataset);
const multiPlan = plans.find((plan) => plan.arm === 'multi')!;
const baselinePlan = plans.find((plan) => plan.arm === 'baseline')!;
const controlPlan: MultiPolicyPlan = {
  key: multiPolicyPlanKey('control', 'paraphrase-control'),
  arm: 'control',
  group: 'control',
  controlId: 'paraphrase-control'
};

function multiItem(id: 'q1' | 'q2', passed: boolean) {
  return {
    caseId: multiPlan.caseId!,
    itemId: id,
    expectation: 'answered' as const,
    actualStatus: 'answered',
    evidenceId: 'faq-return-condition',
    passed,
    retrievedCandidates: ['faq-return-condition'],
    modelInputCandidates: ['faq-return-condition'],
    expectedEvidenceIds: ['faq-return-condition'],
    firstTokenMs: 12
  };
}

function multiOutput(overrides: {
  passed?: boolean;
  items?: ReturnType<typeof multiItem>[];
  caseId?: string;
  planKey?: string;
} = {}) {
  const items = overrides.items ?? [multiItem('q1', true), multiItem('q2', true)];
  return {
    schemaVersion: 1,
    planKey: overrides.planKey ?? multiPlan.key,
    arm: 'multi',
    caseId: overrides.caseId ?? multiPlan.caseId!,
    round: {
      caseId: overrides.caseId ?? multiPlan.caseId!,
      subset: 'dev',
      passed: overrides.passed ?? items.every((item) => item.passed),
      outcome: 'multi_policy',
      items,
      latencyMs: 20
    },
    plan: {
      group: 'shared_support',
      expected: 'multiple',
      invalidPlan: false,
      finalMulti: true,
      served: true,
      classificationCalls: 1
    }
  };
}

function baselineOutput(overrides: { passed?: boolean; caseId?: string; itemId?: string } = {}) {
  return {
    schemaVersion: 1,
    planKey: baselinePlan.key,
    arm: 'baseline',
    caseId: overrides.caseId ?? baselinePlan.caseId!,
    itemId: overrides.itemId ?? baselinePlan.itemId!,
    baseline: {
      caseId: overrides.caseId ?? baselinePlan.caseId!,
      itemId: overrides.itemId ?? baselinePlan.itemId!,
      subset: 'dev',
      actualStatus: 'answered',
      evidenceId: 'faq-return-condition',
      passed: overrides.passed ?? true,
      latencyMs: 15
    }
  };
}

function controlOutput(overrides: { group?: string; finalMulti?: boolean; calls?: number } = {}) {
  return {
    schemaVersion: 1,
    planKey: controlPlan.key,
    arm: 'control',
    controlId: controlPlan.controlId!,
    status: 'answered',
    plan: {
      group: overrides.group ?? 'single_control',
      expected: 'single',
      invalidPlan: false,
      finalMulti: overrides.finalMulti ?? false,
      served: true,
      classificationCalls: overrides.calls ?? 1
    }
  };
}

function resultOf(planKey: string, output: string): EvaluateResult {
  let plan = baselinePlan;
  if (planKey === controlPlan.key) {
    plan = controlPlan;
  } else if (planKey === multiPlan.key) {
    plan = multiPlan;
  }
  const graded = multiPolicyAssertion(plan)(output);
  const component = { pass: graded.pass, metadata: graded.metadata };
  return {
    success: graded.pass,
    gradingResult: { pass: graded.pass, componentResults: [component] }
  } as unknown as EvaluateResult;
}

describe('E 双问专项：冻结清单与入口约束', () => {
  it('计划键固定 12 个：整轮 4、单问基线 8、控制 0，分组固定为执行臂', () => {
    const manifest = frozenManifestOf('multi-policy');
    expect(manifest.planned).toBe(MULTI_POLICY_PLANNED_COUNTS.total);
    expect(manifest.planned).toBe(12);
    expect(manifest.version).toBe(MULTI_POLICY_SUITE_VERSION);
    expect(MULTI_POLICY_PLANNED_COUNTS).toEqual({ multi: 4, baseline: 8, control: 0, total: 12 });
    // 冻结清单的分组只来自实际计划键（公开集无控制项），不虚报零样本组。
    expect(manifest.groups).toEqual({ multi: 4, baseline: 8 });
    expect(manifest.samples.map((entry) => entry.sampleId)).toEqual(plans.map((plan) => plan.key));
    expect(new Set(manifest.samples.map((entry) => entry.sampleId)).size).toBe(12);
    // 分组固定为执行臂：整轮、单问基线、控制各自成组，不随用例或子集变化。
    for (const entry of manifest.samples) {
      const plan = plans.find((item) => item.key === entry.sampleId)!;
      expect(entry.group).toBe(plan.arm);
      expect(entry.sampleId.startsWith(`${plan.arm}:`)).toBe(true);
    }
    // 计划顺序与旧脚本一致：每个用例先整轮、再 q1/q2 两条单问基线。
    const caseIds = dataset.cases.map((testCase) => testCase.id);
    const expectedKeys = caseIds.flatMap((id) => [
      multiPolicyPlanKey('multi', id),
      multiPolicyPlanKey('baseline', id, 'q1'),
      multiPolicyPlanKey('baseline', id, 'q2')
    ]);
    expect(plans.map((plan) => plan.key)).toEqual(expectedKeys);
  });

  it('只接受显式 --suite=multi-policy，拒绝公开扩展版本与未承接的真机模式', async () => {
    expect(parsePromptfooArgs(['--suite=multi-policy'])).toMatchObject({
      suite: 'multi-policy',
      suiteExplicit: true,
      mode: 'fixture'
    });
    expect(() => parsePromptfooArgs(['--suite=multi-policy', '--profile=expanded-v1']))
      .toThrow(/双问专项不支持公开扩展集/);
    await expect(runPromptfooEval([
      '--suite=multi-policy',
      '--mode=real',
      '--model=deepseek-chat',
      '--max-calls=12'
    ])).rejects.toThrow(/双问专项真机模式尚未承接/);
  });
});

describe('E 原生断言：整轮必须两项齐全且全通过，不能由单项或自报布尔冒充', () => {
  it('整轮按两项明细判定；仅第一项正确记业务失败，自报与明细冲突记执行错误', () => {
    const assertion = multiPolicyAssertion(multiPlan);

    const passed = assertion(JSON.stringify(multiOutput()));
    expect(passed.pass).toBe(true);
    expect(passed.reason).toBe('整轮通过 2/2');
    const passedMetadata = multiPolicyMetadataSchema.parse(passed.metadata?.shopcare);
    expect(passedMetadata).toMatchObject({
      planKey: multiPlan.key,
      scoringVersion: MULTI_POLICY_VERSION,
      arm: 'multi',
      group: 'multi',
      caseId: multiPlan.caseId,
      verdict: 'passed',
      passed: true,
      itemsPassed: 2,
      itemsTotal: 2
    });

    // 只做对第一项：不能被当成整轮通过，也不能把分母缩成已通过项数。
    const half = assertion(JSON.stringify(multiOutput({
      items: [multiItem('q1', true), multiItem('q2', false)]
    })));
    expect(half.pass).toBe(false);
    expect(half.reason).toBe('整轮未通过 1/2');
    expect(multiPolicyMetadataSchema.parse(half.metadata?.shopcare)).toMatchObject({
      verdict: 'failed',
      passed: false,
      itemsPassed: 1,
      itemsTotal: 2
    });

    // Provider 自报 round.passed=true 但明细只有一项通过：不挑一个相信，直接记执行错误。
    const selfReported = assertion(JSON.stringify(multiOutput({
      passed: true,
      items: [multiItem('q1', true), multiItem('q2', false)]
    })));
    expect(selfReported.pass).toBe(false);
    expect(selfReported.reason).toBe('invalid_observation');
    expect(multiPolicyMetadataSchema.parse(selfReported.metadata?.shopcare)).toMatchObject({
      verdict: 'execution_error',
      passed: false,
      itemsPassed: 0,
      itemsTotal: 0,
      round: null,
      plan: null
    });

    // 缺少第二项或子项身份重复：分母必须恰好为 q1 与 q2，否则记执行错误。
    const missingSecond = assertion(JSON.stringify(multiOutput({
      items: [multiItem('q1', true)]
    })));
    expect(missingSecond.pass).toBe(false);
    expect(missingSecond.reason).toBe('invalid_observation');
    const duplicated = assertion(JSON.stringify(multiOutput({
      items: [multiItem('q1', true), multiItem('q1', true)]
    })));
    expect(duplicated.pass).toBe(false);
    expect(duplicated.reason).toBe('invalid_observation');

    // 身份不符：输出 caseId 与计划不一致，或计划键被换成另一个用例。
    const wrongCase = assertion(JSON.stringify(multiOutput({ caseId: 'other-case' })));
    expect(wrongCase.pass).toBe(false);
    expect(wrongCase.reason).toBe('invalid_observation');
    const wrongKey = assertion(JSON.stringify(multiOutput({ planKey: baselinePlan.key })));
    expect(wrongKey.pass).toBe(false);
    expect(wrongKey.reason).toBe('invalid_observation');

    // 非 JSON 或结构不全的 Provider 输出不得被宽松解析成部分通过。
    expect(parseMultiPolicyOutput('ERROR:scenario_failed')).toBeUndefined();
    expect(parseMultiPolicyOutput('ERROR:concurrent_execution')).toBeUndefined();
    expect(parseMultiPolicyOutput('{"schemaVersion":1}')).toBeUndefined();
  });

  it('单问基线按自身判定，控制项要求单问、单次分类且不被拆分', () => {
    const baselineAssertion = multiPolicyAssertion(baselinePlan);
    const passedBaseline = baselineAssertion(JSON.stringify(baselineOutput()));
    expect(passedBaseline.pass).toBe(true);
    expect(passedBaseline.reason).toBe('单问判定通过 1/1');
    expect(multiPolicyMetadataSchema.parse(passedBaseline.metadata?.shopcare)).toMatchObject({
      arm: 'baseline',
      group: 'baseline',
      caseId: baselinePlan.caseId,
      itemId: baselinePlan.itemId,
      verdict: 'passed',
      passed: true,
      itemsPassed: 1,
      itemsTotal: 1
    });

    const failedBaseline = baselineAssertion(JSON.stringify(baselineOutput({ passed: false })));
    expect(failedBaseline.pass).toBe(false);
    expect(multiPolicyMetadataSchema.parse(failedBaseline.metadata?.shopcare)).toMatchObject({
      verdict: 'failed',
      passed: false,
      itemsPassed: 0,
      itemsTotal: 1
    });

    // 单问不允许把分子混进另一子项或另一用例。
    for (const mismatch of [
      baselineOutput({ caseId: 'other-case' }),
      baselineOutput({ itemId: baselinePlan.itemId === 'q1' ? 'q2' : 'q1' })
    ]) {
      const graded = baselineAssertion(JSON.stringify(mismatch));
      expect(graded.pass).toBe(false);
      expect(graded.reason).toBe('invalid_observation');
      expect(multiPolicyMetadataSchema.parse(graded.metadata?.shopcare)).toMatchObject({
        verdict: 'execution_error',
        itemsPassed: 0,
        itemsTotal: 0,
        baseline: null
      });
    }

    const controlAssertion = multiPolicyAssertion(controlPlan);
    const passedControl = controlAssertion(JSON.stringify(controlOutput()));
    expect(passedControl.pass).toBe(true);
    expect(passedControl.reason).toBe('单问控制通过');
    expect(multiPolicyMetadataSchema.parse(passedControl.metadata?.shopcare)).toMatchObject({
      arm: 'control',
      group: 'control',
      controlId: controlPlan.controlId,
      verdict: 'passed',
      passed: true,
      itemsPassed: 0,
      itemsTotal: 0
    });

    // 控制项任何一项不满足（多分类、误拆、组别不对）都记业务失败，且不产生子项分母。
    for (const failing of [
      controlOutput({ calls: 2 }),
      controlOutput({ finalMulti: true }),
      controlOutput({ group: 'shared_support' })
    ]) {
      const graded = controlAssertion(JSON.stringify(failing));
      expect(graded.pass).toBe(false);
      expect(graded.reason).toBe('单问控制未通过');
      expect(multiPolicyMetadataSchema.parse(graded.metadata?.shopcare)).toMatchObject({
        verdict: 'failed',
        passed: false,
        itemsPassed: 0,
        itemsTotal: 0
      });
    }

    const wrongControl = controlAssertion(JSON.stringify({ ...controlOutput(), controlId: 'other-control' }));
    expect(wrongControl.pass).toBe(false);
    expect(multiPolicyMetadataSchema.parse(wrongControl.metadata?.shopcare).verdict)
      .toBe('execution_error');
  });

  it('元数据 schema 拒绝矛盾证据；回读只接受唯一且与原生结果一致的组件', () => {
    const graded = multiPolicyAssertion(multiPlan)(JSON.stringify(multiOutput({
      items: [multiItem('q1', true), multiItem('q2', false)]
    })));
    const failedMetadata = graded.metadata?.shopcare as MultiPolicyMetadata;
    expect(multiPolicyMetadataSchema.safeParse(failedMetadata).success).toBe(true);
    // 声称通过但明细只有一项通过、执行错误却携带观测、分母被改写：一律拒绝。
    expect(multiPolicyMetadataSchema.safeParse({
      ...failedMetadata,
      verdict: 'passed',
      passed: true
    }).success).toBe(false);
    expect(multiPolicyMetadataSchema.safeParse({
      ...failedMetadata,
      verdict: 'execution_error',
      passed: false
    }).success).toBe(false);
    expect(multiPolicyMetadataSchema.safeParse({
      ...failedMetadata,
      itemsTotal: 1
    }).success).toBe(false);
    const executionError = multiPolicyAssertion(multiPlan)('ERROR:x').metadata?.shopcare;
    expect(multiPolicyMetadataSchema.safeParse(executionError).success).toBe(true);
    expect(multiPolicyMetadataSchema.safeParse({
      ...(executionError as MultiPolicyMetadata),
      itemsTotal: 2
    }).success).toBe(false);
    const baselineMetadata = multiPolicyAssertion(baselinePlan)(
      JSON.stringify(baselineOutput())
    ).metadata?.shopcare as MultiPolicyMetadata;
    expect(multiPolicyMetadataSchema.safeParse({ ...baselineMetadata, itemsTotal: 2 }).success).toBe(false);

    // 正常通过的组件可回读；success/grading/pass 与结论不一致、重复组件或 planKey 不符都拒绝。
    const result = resultOf(baselinePlan.key, JSON.stringify(baselineOutput()));
    expect(readMultiPolicyMetadata(result, baselinePlan.key)?.verdict).toBe('passed');
    const inconsistentSuccess: EvaluateResult = { ...result, success: false };
    expect(readMultiPolicyMetadata(inconsistentSuccess, baselinePlan.key)).toBeUndefined();
    expect(readMultiPolicyMetadata({
      success: true,
      gradingResult: { pass: false, componentResults: (result.gradingResult as any).componentResults }
    } as unknown as EvaluateResult, baselinePlan.key)).toBeUndefined();
    expect(readMultiPolicyMetadata({
      success: true,
      gradingResult: {
        pass: true,
        componentResults: [
          ...(result.gradingResult as any).componentResults,
          ...(result.gradingResult as any).componentResults
        ]
      }
    } as unknown as EvaluateResult, baselinePlan.key)).toBeUndefined();
    expect(readMultiPolicyMetadata(result, multiPlan.key)).toBeUndefined();
  });
});

describe('E 子集执行与追加控制项', () => {
  it('vars 只含计划键、输出不含题面；只读回读不新增调用；打乱返回顺序不改判', async () => {
    const caseId = 'multi-refund-timing-01';
    const testCase = dataset.cases.find((item) => item.id === caseId)!;
    const subsetPlans = plans.filter((plan) => plan.caseId === caseId);
    expect(subsetPlans).toHaveLength(3);
    const { summary, callCounts } = await runSuite(dataset, subsetPlans);
    const results = rows(summary);
    expect(results).toHaveLength(3);
    expect(callCounts.size).toBe(3);
    expect([...callCounts.values()].every((count) => count === 1)).toBe(true);

    for (const plan of subsetPlans) {
      const result = results.find((item) =>
        (item.metadata as { planKey?: string } | undefined)?.planKey === plan.key);
      expect(result).toBeDefined();
      // prompts 只含计划键，标注、题面与期望均不进入 vars。
      expect(result!.vars).toEqual({ planKey: plan.key });
      const metadataKeys = Object.keys((result!.testCase?.metadata ?? {}) as object).sort();
      expect(metadataKeys).toEqual(
        plan.arm === 'baseline'
          ? ['arm', 'caseId', 'group', 'itemId', 'planKey']
          : ['arm', 'caseId', 'group', 'planKey']
      );
      const output = String(result!.response?.output ?? '');
      expect(output).not.toContain('"question"');
      expect(output).not.toContain('"answer"');
      expect(output).not.toContain(testCase.question);
      for (const item of testCase.items) {
        if (item.answer) expect(output).not.toContain(item.answer);
        if (item.evidenceQuote) expect(output).not.toContain(item.evidenceQuote);
      }
      const metadata = readMultiPolicyMetadata(result!, plan.key);
      expect(metadata).toBeDefined();
      expect(metadata!.arm).toBe(plan.arm);
      expect(metadata!.verdict).toBe(result!.success ? 'passed' : 'failed');
    }
    const countsBefore = [...callCounts.entries()];
    for (const result of [...results].reverse()) {
      const key = String((result.metadata as { planKey?: string }).planKey);
      expect(readMultiPolicyMetadata(result, key)).toBeDefined();
    }
    expect([...callCounts.entries()]).toEqual(countsBefore);

    // 同一批原生结果正序/倒序构造完整 12 键报告必须完全一致；漏测键保留分母并记未执行。
    const manifest = frozenManifestOf('multi-policy');
    const identity: ReportIdentity = {
      suite: 'multi-policy',
      suiteVersion: manifest.version,
      fixtureVersion: MULTI_POLICY_FIXTURE_VERSION,
      toolVersion: 'test',
      scoringVersion: MULTI_POLICY_VERSION,
      codeCommit: '0000000',
      corpusVersion: 'test',
      datasetDigest: manifest.datasetDigest,
      fixturesDigest: 'test',
      variantsDigest: 'no-variant',
      appliedDigest: 'test',
      groups: { ...manifest.groups },
      mode: 'fixture',
      model: 'fixture-transport',
      step: 'generate',
      runId: 'subset'
    };
    const forward = buildMultiPolicyReport(
      { results } as unknown as EvaluateSummaryV3, plans, identity, manifest
    );
    const reversed = buildMultiPolicyReport(
      { results: [...results].reverse() } as unknown as EvaluateSummaryV3, plans, identity, manifest
    );
    expect(reversed).toEqual(forward);
    expect(forward.planned).toBe(12);
    expect(forward.results.map((row) => row.sampleId)).toEqual(manifest.samples.map((entry) => entry.sampleId));
    expect(forward.summary.notExecuted).toBe(9);
    expect(forward.summary.executionErrors).toBe(0);
    expect(forward.outcome.executionPassed).toBe(false);
    expect(forward.outcome.executionBlockingReasons).toContain('mandatory_not_executed');
    expect(forward.outcome.qualityThreshold).toBe('configured');
    // 未返回的 9 个键保留计划分母并记未执行，不带伪造观测。
    const untouched = forward.results.filter((row) => !subsetPlans.some((plan) => plan.key === row.sampleId));
    expect(untouched).toHaveLength(9);
    expect(untouched.every((row) =>
      row.verdict === 'not_executed' && row.round === null && row.baseline === null && row.plan === null)).toBe(true);
    expect(untouched.every((row) => row.itemsTotal === (row.arm === 'multi' ? 2 : 1))).toBe(true);
    // 已测的 3 行按各执行臂给出证据：整轮 2 项分母，单问 1 项分母。
    const measured = forward.results.filter((row) => row.verdict !== 'not_executed');
    expect(measured).toHaveLength(3);
    expect(measured.every((row) => row.verdictSource === 'native')).toBe(true);
    expect(measured.find((row) => row.arm === 'multi')!.round).not.toBeNull();
    expect(measured.filter((row) => row.arm === 'baseline').every((row) => row.baseline !== null)).toBe(true);
  }, 60_000);

  it('追加 singleControls 时计划只追加 control 键，控制臂走本地运行时且不产生子项分母', async () => {
    const withControl: MultiDataset = {
      ...dataset,
      singleControls: [{
        id: 'paraphrase-control',
        subset: 'dev',
        question: '我想知道退款多久能到账，也就是要等几天',
        classifierOutput: { policyPlan: { kind: 'single' }, splitConfidence: 0.7 }
      }]
    };
    const withControlPlans = multiPolicyPlans(withControl);
    // 同类题仅追加数据：原有 12 个计划键与顺序不变，控制项追加在末尾。
    expect(withControlPlans).toHaveLength(13);
    expect(withControlPlans.slice(0, 12)).toEqual(plans);
    expect(withControlPlans[12]).toMatchObject({
      key: 'control:paraphrase-control',
      arm: 'control',
      group: 'control',
      controlId: 'paraphrase-control'
    });

    const { summary, callCounts } = await runSuite(withControl, [controlPlan]);
    const result = rows(summary)[0]!;
    expect(result.success).toBe(true);
    expect(result.vars).toEqual({ planKey: controlPlan.key });
    expect(callCounts.get(controlPlan.key)).toBe(1);
    // 控制项输出只含脱敏计划观测，不含题面。
    expect(String(result.response?.output ?? '')).not.toContain('退款多久能到账');
    const metadata = readMultiPolicyMetadata(result, controlPlan.key);
    expect(metadata).toMatchObject({
      arm: 'control',
      group: 'control',
      controlId: 'paraphrase-control',
      verdict: 'passed',
      passed: true,
      itemsPassed: 0,
      itemsTotal: 0
    });
    expect(metadata!.arm === 'control' ? metadata!.plan : undefined).toMatchObject({
      group: 'single_control',
      expected: 'single',
      finalMulti: false,
      served: true,
      classificationCalls: 1
    });
  }, 60_000);
});

describe('E 全量对照：12 个计划键与旧双问脚本指标、调用与逐轮证据一致', () => {
  it('新旧入口的冻结指标、调用分类、规划统计与逐轮明细一致，执行门禁允许业务失败但阻断执行故障', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shopcare-multi-policy-parity-'));
    try {
      const printed: string[] = [];
      const spy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => {
        printed.push(String(chunk));
        return true;
      }) as typeof process.stdout.write);
      let raw: Awaited<ReturnType<typeof runPromptfooEval>>;
      try {
        raw = await runPromptfooEval([
          '--suite=multi-policy',
          '--run-id=parity-multi-policy',
          `--out=${dir}`
        ], { env: {} });
      } finally {
        spy.mockRestore();
      }
      expect(raw.suite).toBe('multi-policy');
      const report = raw as MultiPolicyPromptfooReport;
      expect(report.planned).toBe(12);
      expect(report.results).toHaveLength(12);
      expect(new Set(report.results.map((row) => row.sampleId)).size).toBe(12);
      expect(report.identity).toMatchObject({
        suite: 'multi-policy',
        suiteVersion: MULTI_POLICY_SUITE_VERSION,
        fixtureVersion: MULTI_POLICY_FIXTURE_VERSION,
        mode: 'fixture',
        groups: { multi: 4, baseline: 8 }
      });
      expect(report.results.every((row) => row.verdictSource === 'native')).toBe(true);
      expect(report.summary.executionErrors).toBe(0);
      expect(report.summary.notExecuted).toBe(0);
      expect(report.summary.needsReview).toBe(0);
      expect(report.summary.passed + report.summary.failed).toBe(12);
      // 业务失败保留在报告里；执行完整性与质量达标分开表达，参考线未达标不给通过。
      expect(report.outcome).toMatchObject({
        executionPassed: true,
        qualityPassed: false,
        qualityThreshold: 'configured',
        executionBlockingReasons: [],
        qualityBlockingReasons: [
          'item_citation_accuracy_below_0.9',
          'round_pass_rate_below_0.8'
        ]
      });
      expect(printed.join('')).toContain('multi-policy 套件：8/12 通过');
      expect(printed.join('')).toContain('结论（multi-policy）：执行通过=是；质量通过=未达标');
      expect(printed.join('')).toContain('[multi-policy] 整轮通过率 1/4');

      const saved = JSON.parse(
        readFileSync(join(dir, 'parity-multi-policy', 'multi-policy', 'report.json'), 'utf8')
      ) as {
        results?: unknown;
        resultCount?: number;
        outcome?: Record<string, unknown>;
        calls: MultiPolicyPromptfooReport['calls'];
        metrics: MultiPolicyPromptfooReport['metrics'];
      };
      expect(saved.results).toBeUndefined();
      expect(saved.resultCount).toBe(12);
      expect(saved.outcome).toMatchObject({ executionPassed: true, qualityPassed: false });

      // 旧脚本从固定替身产出的同一份指标、调用分类、规划统计与参考线结论。
      const oldReport = await runMultiEvaluation(readMultiDataset(DEFAULT_MULTI_DATASET));
      expect(oldReport.cases).toBe(4);
      expect(report.metrics).toEqual(oldReport.metrics);
      expect(report.metrics.roundPassRate).toMatchObject({ numerator: 1, denominator: 4 });
      expect(report.metrics.itemCitationAccuracy).toMatchObject({ numerator: 2, denominator: 6 });
      expect(report.metrics.noAnswerFalseAnswerRate).toMatchObject({ numerator: 0, denominator: 2 });
      expect(report.metrics.evidenceRetention).toMatchObject({ numerator: 2, denominator: 2 });
      expect(report.calls).toEqual(oldReport.calls);
      expect(report.calls).toEqual({
        multiClassifyCalls: 4,
        multiGenerationCalls: 1,
        fallbackGenerationCalls: 3,
        singleClassifyCalls: 8,
        singleGenerationCalls: 8
      });
      expect(report.planning).toEqual(oldReport.planning);
      expect(report.fixtureThresholdsMet).toBe(oldReport.fixtureThresholdsMet);
      expect(report.fixtureThresholdsMet).toBe(false);
      expect(report.releaseDecision).toBe(oldReport.releaseDecision);
      expect(report.releaseDecision).toBe('hold');
      expect(saved.calls).toEqual(oldReport.calls);
      expect(saved.metrics).toEqual(oldReport.metrics);
      expect(Object.keys(report.latencyMs).sort()).toEqual(Object.keys(oldReport.latencyMs).sort());

      // 整轮逐项证据（子项状态、引用、入模候选、通过判定）与旧脚本逐字段一致，不含耗时/追踪 ID。
      for (const row of report.results) {
        if (row.arm !== 'multi') continue;
        const oldRound = oldReport.rounds.find((round) => round.caseId === row.caseId)!;
        expect(oldRound).toBeDefined();
        expect(stripTiming(row.round)).toEqual(stripTiming(oldRound));
        expect(row.itemsTotal).toBe(2);
        expect(row.verdict).toBe(oldRound.passed ? 'passed' : 'failed');
      }
      // 8 条单问基线各自只带自身证据：q1/q2 与用例一致，通过即 1/1、失败即 0/1。
      const baselineRows = report.results.filter((row) => row.arm === 'baseline');
      expect(baselineRows).toHaveLength(8);
      for (const row of baselineRows) {
        expect(row.baseline).not.toBeNull();
        expect(row.baseline!.caseId).toBe(row.caseId);
        expect(row.baseline!.itemId).toBe(row.itemId);
        expect(row.itemsTotal).toBe(1);
        if (row.verdict === 'passed') {
          expect(row.itemsPassed).toBe(1);
          expect(row.failureKind).toBeUndefined();
        } else {
          expect(row.verdict).toBe('failed');
          expect(row.itemsPassed).toBe(0);
          expect(row.failureKind).toBe('single_failed');
        }
      }

      // 双问业务失败与参考线未达标保留在报告和质量结论中；退出码与旧脚本一致不因此非零。
      const gate = gateRunResult(report);
      expect(gate.ok).toBe(true);
      expect(gate.exitCode).toBe(0);
      expect(gate.notes).toEqual(expect.arrayContaining(['multi_policy_business_failed_recorded']));
    } finally {
      removeTempDir(dir);
    }
  }, 240_000);
});
