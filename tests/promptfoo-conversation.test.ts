import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { EvaluateResult, EvaluateSummaryV3 } from 'promptfoo';
import {
  aggregateContextualComparison,
  QUERY_GROUPS,
  type GroupMetrics,
  type QueryGroup,
  type TurnRecord
} from '../scripts/eval/contextual-query-metrics.js';
import {
  runFullDialogue,
  runSnapshotReplay,
  type DevSample
} from '../scripts/eval/contextual-query-compare.js';
import {
  CONVERSATION_FAULTS,
  CONVERSATION_FIXTURE_VERSION,
  CONVERSATION_SOURCES,
  conversationPlanKey,
  type ConversationScenario
} from '../scripts/eval/promptfoo/conversation-fixtures.js';
import {
  loadConversationRuntime,
  runConversationScenario,
  type ConversationRuntime
} from '../scripts/eval/promptfoo/conversation-provider.js';
import { buildConversationTestSuite } from '../scripts/eval/promptfoo/conversation-suite.js';
import {
  conversationAssertion,
  conversationMetadataSchema,
  parseConversationOutput,
  readConversationMetadata,
  type ConversationMetadata,
  type ConversationTurnEvidence
} from '../scripts/eval/promptfoo/conversation-verdict.js';
import { frozenManifestOf, type FrozenManifest } from '../scripts/eval/promptfoo/frozen-manifest.js';
import {
  CONVERSATION_PLANNED_COUNTS,
  CONVERSATION_SUITE_VERSION
} from '../scripts/eval/promptfoo/manifest.js';
import {
  buildConversationReport,
  gateRunResult,
  parsePromptfooArgs,
  runPromptfooEval,
  type ConversationPromptfooReport,
  type ReportIdentity
} from '../scripts/eval/promptfoo/run.js';
import { removeTempDir } from './support/temp';

// 测试直接导入 Promptfoo 前先关闭遥测与更新检查；对话专项本身只运行本地隔离 harness。
process.env.PROMPTFOO_DISABLE_TELEMETRY = '1';
process.env.PROMPTFOO_DISABLE_UPDATE = '1';

type SuiteResult = {
  summary: EvaluateSummaryV3;
  callCounts: ReadonlyMap<string, number>;
};

async function runSuite(
  runtime: ConversationRuntime,
  scenarios: readonly ConversationScenario[],
  options: Parameters<typeof buildConversationTestSuite>[1] = {}
): Promise<SuiteResult> {
  const { testSuite, provider } = buildConversationTestSuite(runtime, { ...options, scenarios });
  const { default: promptfoo } = await import('promptfoo');
  const summary = await (await promptfoo.evaluate(testSuite, { cache: false, maxConcurrency: 1 }))
    .toEvaluateSummary();
  return { summary: summary as EvaluateSummaryV3, callCounts: provider.callCounts() };
}

const rows = (summary: EvaluateSummaryV3): EvaluateResult[] => summary.results as EvaluateResult[];

/** 去掉只能反映本机耗时的字段；语义、调用与聚合结构必须一致。 */
function withoutLatency(metrics: GroupMetrics): Omit<GroupMetrics, 'latency'> {
  const { latency: _latency, ...rest } = metrics;
  return rest;
}

/**
 * 固定计时序列只注入逐轮端到端耗时；服务端内部 span 的子阶段 P95 不在此链路内。
 * 比较时保留 e2eP95Ms 与 timeoutCount，仅屏蔽子阶段 P95，确保耗时结论仍被核对。
 */
function withFixedE2eLatency(metrics: GroupMetrics): GroupMetrics {
  return {
    ...metrics,
    latency: {
      e2eP95Ms: metrics.latency.e2eP95Ms,
      timeoutCount: metrics.latency.timeoutCount,
      retrievalP95Ms: null,
      rerankP95Ms: null,
      contextualRewriteP95Ms: null,
      classifyP95Ms: null,
      generateP95Ms: null
    }
  };
}

function conversationIdentity(manifest: FrozenManifest, runId: string): ReportIdentity {
  return {
    suite: 'conversation',
    suiteVersion: manifest.version,
    fixtureVersion: CONVERSATION_FIXTURE_VERSION,
    toolVersion: 'test',
    scoringVersion: 'test',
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
    runId
  };
}

/** 新旧逐轮证据投影：排除仅反映本机耗时的 timings/usage 与文本字段，其余逐字段核对。 */
function projectEvidenceTurn(turn: ConversationTurnEvidence): Record<string, unknown> {
  return {
    sampleId: turn.sampleId,
    category: turn.category,
    subset: turn.subset,
    entry: turn.entry,
    targetTurn: turn.targetTurn,
    targetClauseIds: turn.targetClauseIds,
    expectAnswered: turn.expectAnswered,
    expectedEvidenceIds: turn.expectedEvidenceIds,
    keyFacts: turn.keyFacts,
    expectClarify: turn.expectClarify,
    noInheritance: turn.noInheritance,
    standalone: turn.standalone,
    previousTopic: turn.previousTopic,
    expectedRewrite: turn.expectedRewrite,
    focusEffect: turn.focusEffect,
    inheritedClauseIds: turn.inheritedClauseIds,
    assignedGroup: turn.assignedGroup,
    actualGroup: turn.actualGroup,
    ...(turn.skipReason ? { skipReason: turn.skipReason } : {}),
    ...(turn.degradationReason ? { degradationReason: turn.degradationReason } : {}),
    executed: turn.executed,
    routeObserved: turn.routeObserved,
    status: turn.status,
    evidenceIds: turn.evidenceIds,
    keyFactsMatched: turn.keyFactsMatched,
    passed: turn.passed,
    failureCategory: turn.failureCategory,
    ...(turn.failureStage ? { failureStage: turn.failureStage } : {}),
    stages: turn.stages,
    calls: turn.calls,
    degradations: turn.degradations,
    timeout: turn.timeout
  };
}

function projectOldTurn(record: TurnRecord): Record<string, unknown> {
  return {
    sampleId: record.sampleId,
    category: record.category,
    subset: record.subset,
    entry: record.entry,
    targetTurn: record.targetTurn,
    targetClauseIds: record.targetClauseIds,
    expectAnswered: record.expectAnswered,
    expectedEvidenceIds: record.expectedEvidenceIds,
    keyFacts: record.keyFacts,
    expectClarify: record.expectClarify,
    noInheritance: record.noInheritance,
    standalone: record.standalone,
    previousTopic: record.previousTopic,
    expectedRewrite: record.expectedRewrite,
    focusEffect: record.focusEffect,
    inheritedClauseIds: record.inheritedClauseIds,
    assignedGroup: record.assignedGroup,
    actualGroup: record.actualGroup,
    ...(record.skipReason ? { skipReason: record.skipReason } : {}),
    ...(record.degradationReason ? { degradationReason: record.degradationReason } : {}),
    executed: record.executed,
    routeObserved: record.routeObserved,
    status: record.status,
    evidenceIds: record.evidenceIds,
    keyFactsMatched: record.keyFactsMatched,
    passed: record.passed,
    failureCategory: record.failureCategory,
    ...(record.failureStage ? { failureStage: record.failureStage } : {}),
    stages: record.stages,
    calls: record.calls,
    degradations: record.degradations,
    timeout: record.timeout
  };
}

function syntheticIsolationRuntime(runtime: ConversationRuntime): {
  runtime: ConversationRuntime;
  scenario: ConversationScenario;
} {
  const group = runtime.dev.groups.find((item) => item.id === 'g5-invalidation-and-isolation');
  const setup = group?.samples.find((sample) => sample.id === 'cr-g5-01');
  const crossPage = group?.samples.find((sample) => sample.id === 'cr-g5-03');
  if (!setup || !crossPage) throw new Error('缺少隔离反例样本');
  const sampleIds = [setup.id, crossPage.id] as const;
  const scenario: ConversationScenario = {
    key: conversationPlanKey('dialogue', 'g-synth-isolation', 'C'),
    source: 'dialogue',
    dialogueGroup: 'g-synth-isolation',
    candidate: 'C',
    sampleIds,
    targetSampleIds: [crossPage.id]
  };
  const synthetic: ConversationRuntime = {
    ...runtime,
    dev: {
      ...runtime.dev,
      groups: [
        ...runtime.dev.groups,
        {
          id: scenario.dialogueGroup,
          purpose: '合成隔离反例：第一轮建立退货焦点，第二轮跨页省略问不得继承',
          targetTurnIds: [crossPage.id],
          samples: [setup, crossPage]
        }
      ]
    },
    scenarios: [scenario],
    byKey: new Map([[scenario.key, scenario]])
  };
  return { runtime: synthetic, scenario };
}

describe('D 对话专项：冻结清单与入口约束', () => {
  it('计划键固定 75 个，5 来源各 15，运行时场景与冻结清单顺序一致', async () => {
    const manifest = frozenManifestOf('conversation');
    expect(manifest.planned).toBe(CONVERSATION_PLANNED_COUNTS.total);
    expect(manifest.planned).toBe(75);
    expect(manifest.version).toBe(CONVERSATION_SUITE_VERSION);
    const { total: _total, ...groups } = CONVERSATION_PLANNED_COUNTS;
    expect(manifest.groups).toEqual(groups);
    expect(new Set(manifest.samples.map((entry) => entry.sampleId)).size).toBe(75);
    // 分组固定为来源，每个键都以「来源:」开头，避免候选或对话组混入分组。
    expect(manifest.samples.every((entry) => entry.sampleId.startsWith(`${entry.group}:`))).toBe(true);
    const runtime = await loadConversationRuntime();
    expect(runtime.scenarios.map((scenario) => scenario.key))
      .toEqual(manifest.samples.map((entry) => entry.sampleId));
    expect(new Set(runtime.scenarios.map((scenario) => scenario.key)).size).toBe(75);
    expect(runtime.scenarios.every((scenario) => scenario.sampleIds.length === 6)).toBe(true);
  });

  it('只接受显式 --suite=conversation，拒绝公开扩展版本与未承接的真机模式', async () => {
    expect(parsePromptfooArgs(['--suite=conversation'])).toMatchObject({
      suite: 'conversation',
      suiteExplicit: true,
      mode: 'fixture'
    });
    expect(() => parsePromptfooArgs(['--suite=conversation', '--profile=expanded-v1']))
      .toThrow(/对话专项不支持公开扩展集/);
    await expect(runPromptfooEval([
      '--suite=conversation',
      '--mode=real',
      '--model=deepseek-chat',
      '--max-calls=75'
    ])).rejects.toThrow(/对话专项真机模式尚未承接/);
  });
});

describe('D 原生断言：缺轮、乱序与身份不符都不得整段通过', () => {
  it('完整且全通过才判 passed；缺轮/乱序/身份不符记执行错误；单轮失败记业务失败', async () => {
    const runtime = await loadConversationRuntime();
    const scenario = runtime.scenarios.find(
      (item) => item.key === 'snapshot:g2-variants-and-uncovered@C'
    )!;
    const output = await runConversationScenario(scenario, runtime);
    expect(output.turns.every((turn) => turn.executed && turn.passed)).toBe(true);
    const assertion = conversationAssertion(scenario);

    const passed = assertion(JSON.stringify(output));
    expect(passed.pass).toBe(true);
    const passedMetadata = conversationMetadataSchema.parse(passed.metadata?.shopcare);
    expect(passedMetadata).toMatchObject({
      planKey: scenario.key,
      scoringVersion: 'conversation-suite-v1',
      verdict: 'passed',
      passed: true,
      turnsPassed: 6,
      turnsTotal: 6
    });
    expect(passedMetadata.turns).toHaveLength(6);

    const missing = assertion(JSON.stringify({ ...output, turns: output.turns.slice(0, -1) }));
    expect(missing.pass).toBe(false);
    expect(conversationMetadataSchema.parse(missing.metadata?.shopcare)).toMatchObject({
      verdict: 'execution_error',
      passed: false,
      turnsPassed: 0,
      turnsTotal: 0,
      turns: null
    });

    const swapped = [...output.turns];
    [swapped[0], swapped[1]] = [swapped[1]!, swapped[0]!];
    const shuffled = assertion(JSON.stringify({ ...output, turns: swapped }));
    expect(shuffled.pass).toBe(false);
    expect(conversationMetadataSchema.parse(shuffled.metadata?.shopcare)).toMatchObject({
      verdict: 'execution_error',
      turns: null
    });

    const wrongCandidate = assertion(JSON.stringify({ ...output, candidate: 'A' }));
    expect(wrongCandidate.pass).toBe(false);
    expect(conversationMetadataSchema.parse(wrongCandidate.metadata?.shopcare).verdict)
      .toBe('execution_error');

    const oneFailed = assertion(JSON.stringify({
      ...output,
      turns: output.turns.map((turn, index) => (index === 0 ? { ...turn, passed: false } : turn))
    }));
    expect(oneFailed.pass).toBe(false);
    const failedMetadata = conversationMetadataSchema.parse(oneFailed.metadata?.shopcare);
    expect(failedMetadata).toMatchObject({
      verdict: 'failed',
      passed: false,
      turnsPassed: 5,
      turnsTotal: 6
    });
    // 失败原因只含稳定统计，不回显题面或答案原文。
    expect(String(oneFailed.reason)).not.toContain(scenario.sampleIds.join(''));
    expect(String(oneFailed.reason)).toMatch(/^会话判定 failed 5\/6$/u);

    // 观测非法时 Provider 输出不是合法会话 JSON，不得被宽松解析成部分通过。
    expect(parseConversationOutput('ERROR:scenario_failed')).toBeUndefined();
    expect(parseConversationOutput('{"schemaVersion":1}')).toBeUndefined();
  });

  it('只回读唯一且与原生断言一致的 metadata.shopcare；矛盾或重复组件记无效', async () => {
    const runtime = await loadConversationRuntime();
    const scenario = runtime.scenarios.find(
      (item) => item.key === 'snapshot:g2-variants-and-uncovered@C'
    )!;
    const output = await runConversationScenario(scenario, runtime);
    const graded = conversationAssertion(scenario)(JSON.stringify(output));
    const metadata = graded.metadata?.shopcare as ConversationMetadata;
    const component = { pass: true, metadata: { shopcare: metadata } };
    const result = {
      success: true,
      gradingResult: { pass: true, componentResults: [component] }
    } as unknown as EvaluateResult;
    expect(readConversationMetadata(result, scenario.key)?.turnsPassed).toBe(6);

    // 原生 success/grading/pass 与元数据结论不一致：不能信任元数据。
    const inconsistentSuccess: EvaluateResult = { ...result, success: false };
    expect(readConversationMetadata(inconsistentSuccess, scenario.key)).toBeUndefined();
    expect(readConversationMetadata({
      success: true,
      gradingResult: { pass: false, componentResults: [component] }
    } as unknown as EvaluateResult, scenario.key)).toBeUndefined();
    // 两个 shopcare 组件或 planKey 不符都拒绝回读，避免挑一个通过的凑数。
    expect(readConversationMetadata({
      success: true,
      gradingResult: { pass: true, componentResults: [component, component] }
    } as unknown as EvaluateResult, scenario.key)).toBeUndefined();
    expect(readConversationMetadata(result, 'snapshot:other@C')).toBeUndefined();
  });
});

describe('D 子集执行与隔离反例', () => {
  it('vars 只含计划键、输出不含题面；只读回读不新增调用；打乱返回顺序不改判', async () => {
    const runtime = await loadConversationRuntime();
    const dialogueGroup = 'g2-variants-and-uncovered';
    const sources = ['snapshot', 'dialogue', 'fault_classifier_timeout'] as const;
    const scenarios = runtime.scenarios.filter((item) =>
      item.dialogueGroup === dialogueGroup && item.candidate === 'C' &&
      (sources as readonly string[]).includes(item.source));
    expect(scenarios).toHaveLength(3);
    const { summary, callCounts } = await runSuite(runtime, scenarios);
    const results = rows(summary);
    expect(results).toHaveLength(3);
    expect(callCounts.size).toBe(3);
    for (const scenario of scenarios) {
      const result = results.find((item) =>
        (item.metadata as { planKey?: string } | undefined)?.planKey === scenario.key);
      expect(result).toBeDefined();
      // prompts 只含计划键，标注、样本与期望均不进入 vars。
      expect(result!.vars).toEqual({ planKey: scenario.key });
      expect(Object.keys((result!.testCase?.metadata ?? {}) as object).sort())
        .toEqual(['candidate', 'dialogueGroup', 'planKey', 'source']);
      const output = String(result!.response?.output ?? '');
      expect(output).not.toContain('"question"');
      expect(output).not.toContain('"answer"');
      for (const sample of runtime.dev.groups.find((group) => group.id === dialogueGroup)!.samples) {
        expect(output).not.toContain(sample.question);
      }
      const metadata = readConversationMetadata(result!, scenario.key);
      expect(metadata).toBeDefined();
      expect(metadata!.verdict).toBe(result!.success ? 'passed' : 'failed');
      expect(metadata!.turns).toHaveLength(6);
      expect(metadata!.turns!.map((turn) => turn.sampleId))
        .toEqual([...scenario.sampleIds]);
      expect(metadata!.turnsTotal).toBe(6);
    }
    const countsBefore = [...callCounts.entries()];
    for (const result of [...results].reverse()) {
      const key = String((result.metadata as { planKey?: string }).planKey);
      expect(readConversationMetadata(result, key)).toBeDefined();
    }
    expect([...callCounts.entries()]).toEqual(countsBefore);

    // 同一批原生结果正序/倒序构造完整 75 键报告必须完全一致；漏测键保留分母并记未执行。
    const manifest = frozenManifestOf('conversation');
    const identity = conversationIdentity(manifest, 'subset');
    const forward = buildConversationReport(
      { results } as unknown as EvaluateSummaryV3, runtime.scenarios, identity, manifest
    );
    const reversed = buildConversationReport(
      { results: [...results].reverse() } as unknown as EvaluateSummaryV3,
      runtime.scenarios, identity, manifest
    );
    expect(reversed).toEqual(forward);
    expect(forward.planned).toBe(75);
    expect(forward.results.map((row) => row.sampleId))
      .toEqual(manifest.samples.map((entry) => entry.sampleId));
    expect(forward.summary.notExecuted).toBe(72);
    expect(forward.summary.executionErrors).toBe(0);
    expect(forward.outcome.executionPassed).toBe(false);
    expect(forward.outcome.executionBlockingReasons).toContain('mandatory_not_executed');
    expect(forward.outcome.qualityThreshold).toBe('not_configured');
    for (const source of ['snapshot', 'dialogue', 'fault_classifier_timeout'] as const) {
      const block = forward.sources[source];
      // 仅 C 候选有 3 个已测场景的逐轮证据；计划轮数仍按冻结清单保留 30，A/B 观测为 0。
      expect(block.candidates.C.plannedTurns).toBe(30);
      expect(block.candidates.C.observedTurns).toBe(6);
      expect(block.candidates.A.plannedTurns).toBe(30);
      expect(block.candidates.A.observedTurns).toBe(0);
      expect(block.candidates.A.metrics.executed).toBe(0);
    }
    // 目标追问子集只取公开数据预标 targetTurn（8 轮），与完整 30 轮公开对话并存。
    expect(forward.targetTurnsOnly.plannedTurns).toBe(8);
    for (const candidate of QUERY_GROUPS) {
      expect(forward.targetTurnsOnly.candidates[candidate].plannedTurns).toBe(8);
    }
    expect(forward.targetTurnsOnly.candidates.C.observedTurns).toBe(2);
    expect(forward.targetTurnsOnly.candidates.A.observedTurns).toBe(0);
    expect(forward.targetTurnsOnly.candidates.B.observedTurns).toBe(0);
    expect(forward.sources.snapshot.candidates.C.plannedTurns).toBe(30);
    expect(forward.sources.snapshot.candidates.C.observedTurns).toBe(6);
    // 受控超时：超时轮仍保留在 executed 分母与含超时的 P95 中，不被重试或过滤掉。
    const timeoutBlock = forward.sources.fault_classifier_timeout.candidates.C;
    const timeoutTurns = forward.results
      .filter((row) => row.source === 'fault_classifier_timeout' && row.candidate === 'C')
      .flatMap((row) => row.turns ?? []);
    expect(timeoutTurns).toHaveLength(6);
    expect(timeoutTurns.every((turn) => turn.timeout && turn.executed)).toBe(true);
    expect(timeoutBlock.executedTurns).toBe(6);
    expect(timeoutBlock.metrics.latency.timeoutCount).toBe(6);
    expect(timeoutBlock.metrics.latency.e2eP95Ms).toBeGreaterThanOrEqual(60);
    // 未在本次结果中返回的冻结键记 not_executed 且不带伪造证据。
    const untouched = forward.results.filter((row) => !scenarios.some((item) => item.key === row.sampleId));
    expect(untouched).toHaveLength(72);
    expect(untouched.every((row) => row.verdict === 'not_executed' && row.turns === null)).toBe(true);
  }, 60_000);

  it('目标追问分母只由预标 targetTurn 决定：目标轮失败或整场景缺测都不改计划分母', async () => {
    const runtime = await loadConversationRuntime();
    const manifest = frozenManifestOf('conversation');
    const identity = conversationIdentity(manifest, 'target-denominator');
    const scenario = runtime.scenarios.find(
      (item) => item.key === 'snapshot:g2-variants-and-uncovered@C'
    )!;
    const output = await runConversationScenario(scenario, runtime);
    const targetId = scenario.targetSampleIds[0]!;
    const failedOutput = {
      ...output,
      turns: output.turns.map((turn) => (turn.sampleId === targetId ? { ...turn, passed: false } : turn))
    };
    const graded = conversationAssertion(scenario)(JSON.stringify(failedOutput));
    expect(graded.pass).toBe(false);
    const failedResult = {
      metadata: { planKey: scenario.key },
      success: graded.pass,
      gradingResult: {
        pass: graded.pass,
        componentResults: [{ pass: graded.pass, metadata: graded.metadata }]
      }
    } as unknown as EvaluateResult;
    const report = buildConversationReport(
      { results: [failedResult] } as unknown as EvaluateSummaryV3,
      runtime.scenarios, identity, manifest
    );
    // 目标轮失败仍保留在目标子集分母与已观测轮数中，且完整 30 轮公开对话仍独立保留。
    expect(report.sources.snapshot.candidates.C.plannedTurns).toBe(30);
    expect(report.sources.snapshot.candidates.C.observedTurns).toBe(6);
    expect(report.targetTurnsOnly.plannedTurns).toBe(8);
    expect(report.targetTurnsOnly.candidates.C).toMatchObject({
      plannedTurns: 8,
      observedTurns: 2,
      executedTurns: 2,
      passedTurns: 1
    });
    expect(report.results.find((row) => row.sampleId === scenario.key)?.turns).toHaveLength(6);
    // 整场景缺测时计划分母保持 30/8，不按已返回题数缩分母。
    const missing = buildConversationReport(
      { results: [] } as unknown as EvaluateSummaryV3,
      runtime.scenarios, identity, manifest
    );
    expect(missing.sources.snapshot.candidates.C.plannedTurns).toBe(30);
    expect(missing.sources.snapshot.candidates.C.observedTurns).toBe(0);
    expect(missing.targetTurnsOnly.plannedTurns).toBe(8);
    expect(missing.targetTurnsOnly.candidates.C.plannedTurns).toBe(8);
    expect(missing.targetTurnsOnly.candidates.C.observedTurns).toBe(0);
  }, 60_000);

  it('报告层拒绝伪造通过与重复样本身份：矛盾结论不采信，目标轮分母不被改写', async () => {
    const runtime = await loadConversationRuntime();
    const manifest = frozenManifestOf('conversation');
    const identity = conversationIdentity(manifest, 'report-identity-guard');
    const scenario = runtime.scenarios.find(
      (item) => item.key === 'snapshot:g2-variants-and-uncovered@C'
    )!;
    const output = await runConversationScenario(scenario, runtime);
    const graded = conversationAssertion(scenario)(JSON.stringify(output));
    const metadata = graded.metadata?.shopcare as ConversationMetadata;
    expect(metadata.verdict).toBe('passed');

    // 反例一：逐轮全部未执行/未通过却伪造 verdict=passed；schema 与回读都必须拒绝。
    const fakePassed: ConversationMetadata = {
      ...metadata,
      verdict: 'passed',
      passed: true,
      turnsPassed: 0,
      turnsTotal: metadata.turns!.length,
      turns: metadata.turns!.map((turn) => ({ ...turn, executed: false, passed: false }))
    };
    expect(conversationMetadataSchema.safeParse(fakePassed).success).toBe(false);
    const fakeResult = {
      metadata: { planKey: scenario.key },
      success: true,
      gradingResult: {
        pass: true,
        componentResults: [{ pass: true, metadata: { shopcare: fakePassed } }]
      }
    } as unknown as EvaluateResult;
    expect(readConversationMetadata(fakeResult, scenario.key)).toBeUndefined();
    const fakeReport = buildConversationReport(
      { results: [fakeResult] } as unknown as EvaluateSummaryV3,
      runtime.scenarios, identity, manifest
    );
    expect(fakeReport.results.find((row) => row.sampleId === scenario.key)).toMatchObject({
      verdict: 'execution_error',
      failureKind: 'invalid_assertion_metadata',
      turnsPassed: 0,
      turnsTotal: 6,
      turns: null
    });
    expect(fakeReport.summary.passed).toBe(0);
    expect(fakeReport.outcome.executionPassed).toBe(false);
    expect(gateRunResult(fakeReport).ok).toBe(false);

    // 反例二：全部轮次复制成首个目标轮 ID；报告层核对身份顺序后拒绝，
    // 不把 8 个预标目标轮统计成 30 轮。
    const duplicatedIds: ConversationMetadata = {
      ...metadata,
      turns: metadata.turns!.map((turn) => ({
        ...turn,
        sampleId: scenario.targetSampleIds[0]!
      }))
    };
    const duplicatedResult = {
      metadata: { planKey: scenario.key },
      success: graded.pass,
      gradingResult: {
        pass: graded.pass,
        componentResults: [{ pass: graded.pass, metadata: { shopcare: duplicatedIds } }]
      }
    } as unknown as EvaluateResult;
    const duplicatedReport = buildConversationReport(
      { results: [duplicatedResult] } as unknown as EvaluateSummaryV3,
      runtime.scenarios, identity, manifest
    );
    expect(duplicatedReport.results.find((row) => row.sampleId === scenario.key)).toMatchObject({
      verdict: 'execution_error',
      failureKind: 'invalid_assertion_metadata',
      turnsPassed: 0,
      turnsTotal: 6,
      turns: null
    });
    expect(duplicatedReport.targetTurnsOnly.plannedTurns).toBe(8);
    expect(duplicatedReport.targetTurnsOnly.candidates.C).toMatchObject({
      plannedTurns: 8,
      observedTurns: 0,
      executedTurns: 0,
      passedTurns: 0
    });
    expect(duplicatedReport.sources.snapshot.candidates.C).toMatchObject({
      plannedTurns: 30,
      observedTurns: 0
    });
    expect(duplicatedReport.summary.passed).toBe(0);
    expect(gateRunResult(duplicatedReport).ok).toBe(false);
  }, 60_000);

  it('移除隔离步骤的对照会失败：合成跨对话段场景在隔离下通过、跳过隔离时继承旧焦点', async () => {
    const base = await loadConversationRuntime();
    const { runtime, scenario } = syntheticIsolationRuntime(base);
    const isolated = await runConversationScenario(scenario, runtime);
    expect(isolated.turns.map((turn) => [turn.sampleId, turn.status, turn.actualGroup, turn.passed]))
      .toEqual([
        ['cr-g5-01', 'answered', 'A', true],
        ['cr-g5-03', 'insufficient_evidence', 'A', true]
      ]);
    const leaked = await runConversationScenario(scenario, runtime, { skipIsolation: true });
    expect(leaked.turns[1]).toMatchObject({
      sampleId: 'cr-g5-03',
      status: 'answered',
      actualGroup: 'C',
      passed: false
    });
    // 旧焦点让省略问改写成换货运费并给出引用，正好违反跨页不继承的期望。
    expect(leaked.turns[1]!.evidenceIds).toContain('faq-exchange-shipping');

    const isolatedRun = await runSuite(runtime, [scenario]);
    const isolatedResult = rows(isolatedRun.summary)[0]!;
    expect(isolatedResult.success).toBe(true);
    expect(readConversationMetadata(isolatedResult, scenario.key)).toMatchObject({
      verdict: 'passed',
      turnsPassed: 2,
      turnsTotal: 2
    });

    const leakedRun = await runSuite(runtime, [scenario], { skipIsolation: true });
    const leakedResult = rows(leakedRun.summary)[0]!;
    expect(leakedResult.success).toBe(false);
    // 移除隔离属业务失败（部分轮次不通过），不能被记成执行通过或冒充整段通过。
    expect(readConversationMetadata(leakedResult, scenario.key)).toMatchObject({
      verdict: 'failed',
      passed: false,
      turnsPassed: 1,
      turnsTotal: 2
    });
  }, 60_000);
});

describe('D 全量对照：75 个计划键与旧 runner 逐轮/聚合指标一致', () => {
  it('新旧入口逐来源逐候选的轮次、通过数与冻结指标一致，执行门禁允许业务失败但阻断执行故障', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shopcare-conversation-parity-'));
    try {
      const printed: string[] = [];
      const spy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => {
        printed.push(String(chunk));
        return true;
      }) as typeof process.stdout.write);
      let raw: Awaited<ReturnType<typeof runPromptfooEval>>;
      try {
        raw = await runPromptfooEval([
          '--suite=conversation',
          '--run-id=parity-conversation',
          `--out=${dir}`
        ], { env: {} });
      } finally {
        spy.mockRestore();
      }
      expect(raw.suite).toBe('conversation');
      const report = raw as ConversationPromptfooReport;
      expect(report.planned).toBe(75);
      expect(report.results).toHaveLength(75);
      expect(new Set(report.results.map((row) => row.sampleId)).size).toBe(75);
      expect(report.identity).toMatchObject({
        suite: 'conversation',
        suiteVersion: CONVERSATION_SUITE_VERSION,
        fixtureVersion: CONVERSATION_FIXTURE_VERSION,
        mode: 'fixture',
        groups: Object.fromEntries(CONVERSATION_SOURCES.map((source) => [source, 15]))
      });
      expect(report.summary.executionErrors).toBe(0);
      expect(report.summary.notExecuted).toBe(0);
      expect(report.summary.needsReview).toBe(0);
      expect(report.summary.passed + report.summary.failed).toBe(75);
      expect(report.outcome).toMatchObject({
        executionPassed: true,
        qualityPassed: null,
        qualityThreshold: 'not_configured',
        executionBlockingReasons: []
      });
      expect(printed.join('')).toContain('conversation 套件：');
      expect(printed.join('')).toContain('结论（conversation）：执行通过=是；质量通过=未评估（未配置质量门槛）');
      const saved = JSON.parse(readFileSync(join(dir, 'parity-conversation', 'conversation', 'report.json'), 'utf8')) as {
        results?: unknown;
        resultCount?: number;
        outcome?: Record<string, unknown>;
        sources: ConversationPromptfooReport['sources'];
      };
      expect(saved.results).toBeUndefined();
      expect(saved.resultCount).toBe(75);
      expect(saved.outcome).toMatchObject({ executionPassed: true, qualityPassed: null });
      expect(Object.keys(saved.sources)).toEqual([...CONVERSATION_SOURCES]);

      const runtime = await loadConversationRuntime();
      // 旧 runner 的固定快照、三类受控故障与完整对话逐组重放，与新版逐来源聚合对照。
      const compareSource = (
        source: (typeof CONVERSATION_SOURCES)[number],
        oldRecords: Record<QueryGroup, readonly TurnRecord[]>,
        subset: 'public_dev' | 'full_dialogue'
      ) => {
        const aggregate = aggregateContextualComparison({
          version: runtime.dev.version,
          subset,
          recordsByGroup: oldRecords
        });
        expect(report.sources[source].subset).toBe(subset);
        for (const candidate of QUERY_GROUPS) {
          const current = report.sources[source].candidates[candidate];
          expect(current.plannedTurns).toBe(30);
          expect(current.observedTurns).toBe(30);
          expect(current.executedTurns).toBe(oldRecords[candidate].filter((record) => record.executed).length);
          expect(current.passedTurns).toBe(
            oldRecords[candidate].filter((record) => record.executed && record.passed).length
          );
          // 逐轮实际策略/焦点/送达/引用/调用记录与旧 runner 一致，再看聚合指标（除耗时毫秒）。
          const newTurns = report.results
            .filter((row) => row.source === source && row.candidate === candidate)
            .flatMap((row) => row.turns ?? [])
            .map(projectEvidenceTurn);
          const oldTurns = oldRecords[candidate].map(projectOldTurn);
          expect(newTurns).toEqual(oldTurns);
          // 超时轮保留在 P95 与 executed 分母中，逐候选核对超时计数一致。
          expect(current.metrics.latency.timeoutCount)
            .toBe(aggregate.groups[candidate].latency.timeoutCount);
          expect(withoutLatency(current.metrics)).toEqual(withoutLatency(aggregate.groups[candidate]));
        }
      };

      const snapshotOld = await runSnapshotReplay({
        dev: runtime.dev, index: runtime.index, aspects: runtime.aspects
      });
      compareSource('snapshot', snapshotOld.recordsByGroup, 'public_dev');
      // 目标追问子集与旧报告 targetTurnsOnly 同口径：按预标 targetTurn 过滤同批快照证据。
      const oldTargetRecords: Record<QueryGroup, TurnRecord[]> = {
        A: snapshotOld.recordsByGroup.A.filter((record) => record.targetTurn),
        B: snapshotOld.recordsByGroup.B.filter((record) => record.targetTurn),
        C: snapshotOld.recordsByGroup.C.filter((record) => record.targetTurn)
      };
      const oldTargetAggregate = aggregateContextualComparison({
        version: runtime.dev.version,
        subset: 'public_dev',
        recordsByGroup: oldTargetRecords
      });
      expect(report.targetTurnsOnly.plannedTurns).toBe(8);
      expect(report.targetTurnsOnly.subset).toBe('public_dev');
      for (const candidate of QUERY_GROUPS) {
        const current = report.targetTurnsOnly.candidates[candidate];
        expect(current.plannedTurns).toBe(8);
        expect(current.observedTurns).toBe(oldTargetRecords[candidate].length);
        expect(current.executedTurns).toBe(
          oldTargetRecords[candidate].filter((record) => record.executed).length
        );
        expect(current.passedTurns).toBe(
          oldTargetRecords[candidate].filter((record) => record.executed && record.passed).length
        );
        expect(withoutLatency(current.metrics)).toEqual(
          withoutLatency(oldTargetAggregate.groups[candidate])
        );
      }
      expect(printed.join('')).toContain('[targetTurnsOnly/A] 计划轮 8');
      const faultMap = {
        fault_vector_unavailable: CONVERSATION_FAULTS.fault_vector_unavailable!,
        fault_rerank_failed: CONVERSATION_FAULTS.fault_rerank_failed!,
        fault_classifier_timeout: CONVERSATION_FAULTS.fault_classifier_timeout!
      } as const;
      for (const [source, fault] of Object.entries(faultMap) as Array<
        [keyof typeof faultMap, (typeof faultMap)[keyof typeof faultMap]]
      >) {
        const replay = await runSnapshotReplay({
          dev: runtime.dev, index: runtime.index, aspects: runtime.aspects, fault
        });
        compareSource(source, replay.recordsByGroup, 'public_dev');
      }
      const fullOld = await runFullDialogue({
        dev: runtime.dev, index: runtime.index, aspects: runtime.aspects
      });
      compareSource('dialogue', fullOld.recordsByGroup, 'full_dialogue');

      // 业务失败保留在报告指标和逐轮证据中；退出码与旧 runner 一致不因此非零。
      const gate = gateRunResult(report);
      expect(gate.ok).toBe(true);
      expect(gate.exitCode).toBe(0);
      expect(gate.notes).toEqual(expect.arrayContaining(['conversation_business_failed_recorded']));
    } finally {
      removeTempDir(dir);
    }
  }, 240_000);

  it('相同固定计时序列下新旧 P95、超时与缺测分母逐毫秒一致', async () => {
    const runtime = await loadConversationRuntime();
    const manifest = frozenManifestOf('conversation');
    const allSamples = runtime.dev.groups.flatMap((group) => group.samples);
    // 固定计时序列按样本标注分配：新旧执行各自读取同一样本时钟，聚类结果必须完全相同。
    const fixedDurations = new Map(allSamples.map((sample, index) => [sample.id, 10 + index * 3]));
    const timeoutDurations = new Map(allSamples.map((sample, index) => [sample.id, 60 + (index % 6) * 7]));
    const clockFor = (durations: ReadonlyMap<string, number>) => (sample: DevSample) => {
      const duration = durations.get(sample.id);
      if (duration === undefined) throw new Error('缺少固定计时样本');
      let tick = 0;
      return () => {
        tick += 1;
        return tick === 1 ? 1000 : 1000 + duration;
      };
    };

    const oldSnapshot = await runSnapshotReplay({
      dev: runtime.dev,
      index: runtime.index,
      aspects: runtime.aspects,
      clockForSample: clockFor(fixedDurations)
    });
    const newSnapshot = await runSuite(
      runtime,
      runtime.scenarios.filter((scenario) => scenario.source === 'snapshot'),
      { clockForSample: clockFor(fixedDurations) }
    );
    const snapshotReport = buildConversationReport(
      newSnapshot.summary, runtime.scenarios, conversationIdentity(manifest, 'fixed-timing-snapshot'), manifest
    );
    const oldSnapshotAggregate = aggregateContextualComparison({
      version: runtime.dev.version,
      subset: 'public_dev',
      recordsByGroup: oldSnapshot.recordsByGroup
    });
    const oldTargetAggregate = aggregateContextualComparison({
      version: runtime.dev.version,
      subset: 'public_dev',
      recordsByGroup: {
        A: oldSnapshot.recordsByGroup.A.filter((record) => record.targetTurn),
        B: oldSnapshot.recordsByGroup.B.filter((record) => record.targetTurn),
        C: oldSnapshot.recordsByGroup.C.filter((record) => record.targetTurn)
      }
    });
    for (const candidate of QUERY_GROUPS) {
      const full = snapshotReport.sources.snapshot.candidates[candidate];
      expect(full.plannedTurns).toBe(30);
      expect(full.observedTurns).toBe(30);
      // 含端到端 P95/超时计数的完整指标逐字段一致（不通过 withoutLatency 排除耗时）。
      expect(withFixedE2eLatency(full.metrics))
        .toEqual(withFixedE2eLatency(oldSnapshotAggregate.groups[candidate]));
      expect(full.metrics.latency.e2eP95Ms)
        .toBe(oldSnapshotAggregate.groups[candidate].latency.e2eP95Ms);
      const target = snapshotReport.targetTurnsOnly.candidates[candidate];
      expect(target.plannedTurns).toBe(8);
      expect(withFixedE2eLatency(target.metrics))
        .toEqual(withFixedE2eLatency(oldTargetAggregate.groups[candidate]));
      expect(target.metrics.latency.e2eP95Ms)
        .toBe(oldTargetAggregate.groups[candidate].latency.e2eP95Ms);
      // 逐轮耗时证据也来自同一固定序列。
      const newTurnMs = snapshotReport.results
        .filter((row) => row.source === 'snapshot' && row.candidate === candidate)
        .flatMap((row) => row.turns ?? [])
        .map((turn) => turn.timings.e2eMs);
      const oldTurnMs = oldSnapshot.recordsByGroup[candidate].map((record) => record.timings.e2eMs);
      expect(newTurnMs).toEqual(oldTurnMs);
    }

    // 受控超时：超时轮保留在 executed 分母与含超时 P95 中，新旧超时计数与 P95 一致。
    const oldTimeout = await runSnapshotReplay({
      dev: runtime.dev,
      index: runtime.index,
      aspects: runtime.aspects,
      fault: CONVERSATION_FAULTS.fault_classifier_timeout!,
      clockForSample: clockFor(timeoutDurations)
    });
    const newTimeout = await runSuite(
      runtime,
      runtime.scenarios.filter((scenario) => scenario.source === 'fault_classifier_timeout'),
      { clockForSample: clockFor(timeoutDurations) }
    );
    const timeoutReport = buildConversationReport(
      newTimeout.summary, runtime.scenarios, conversationIdentity(manifest, 'fixed-timing-timeout'), manifest
    );
    const oldTimeoutAggregate = aggregateContextualComparison({
      version: runtime.dev.version,
      subset: 'public_dev',
      recordsByGroup: oldTimeout.recordsByGroup
    });
    for (const candidate of QUERY_GROUPS) {
      const block = timeoutReport.sources.fault_classifier_timeout.candidates[candidate];
      expect(block.plannedTurns).toBe(30);
      expect(block.observedTurns).toBe(30);
      expect(block.executedTurns).toBe(30);
      expect(withFixedE2eLatency(block.metrics))
        .toEqual(withFixedE2eLatency(oldTimeoutAggregate.groups[candidate]));
      const oldTimeouts = oldTimeout.recordsByGroup[candidate].filter((record) => record.timeout);
      expect(block.metrics.latency.timeoutCount).toBe(oldTimeouts.length);
      expect(oldTimeouts.length).toBeGreaterThan(0);
      expect(block.metrics.latency.e2eP95Ms)
        .toBe(oldTimeoutAggregate.groups[candidate].latency.e2eP95Ms);
      expect(block.metrics.latency.e2eP95Ms).toBeGreaterThanOrEqual(60);
    }

    // 缺测分母：丢回一个场景的返回结果后，计划轮数仍为 30/8，观测轮数只按实际返回减少。
    const droppedKey = 'snapshot:g1-aspect-bidirectional@A';
    const droppedSummary = {
      results: (newSnapshot.summary.results as EvaluateResult[]).filter((result) =>
        (result.metadata as { planKey?: string } | undefined)?.planKey !== droppedKey)
    } as unknown as EvaluateSummaryV3;
    const partial = buildConversationReport(
      droppedSummary, runtime.scenarios, conversationIdentity(manifest, 'fixed-timing-missing'), manifest
    );
    expect(partial.sources.snapshot.candidates.A).toMatchObject({
      plannedTurns: 30,
      observedTurns: 24,
      executedTurns: 24
    });
    expect(partial.targetTurnsOnly.plannedTurns).toBe(8);
    expect(partial.targetTurnsOnly.candidates.A).toMatchObject({
      plannedTurns: 8,
      observedTurns: 5,
      executedTurns: 5
    });
    expect(partial.results.find((row) => row.sampleId === droppedKey)).toMatchObject({
      verdict: 'not_executed',
      turnsPassed: 0,
      turnsTotal: 6,
      turns: null
    });
    expect(partial.outcome.executionPassed).toBe(false);
    expect(partial.outcome.executionBlockingReasons).toContain('mandatory_not_executed');
  }, 240_000);
});
