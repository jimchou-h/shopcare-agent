import type { EvaluateResult } from 'promptfoo';
import type { FrozenManifest } from './frozen-manifest.js';
import {
  collectSuiteRows,
  printReportPaths,
  printReportOutcome,
  reportSummary,
  withOutcome,
  type ReportBaseFields,
  type ReportIdentity,
  type ReportOutcome
} from './report-core.js';
import {
  CONVERSATION_SOURCES,
  splitConversationPlanKey,
  type ConversationScenario,
  type ConversationSource
} from './conversation-fixtures.js';
import { recordsForCandidate } from './conversation-provider.js';
import {
  readConversationMetadata,
  type ConversationMetadata,
  type ConversationRunVerdict,
  type ConversationTurnEvidence
} from './conversation-verdict.js';
import {
  aggregateContextualComparison,
  QUERY_GROUPS,
  type GroupMetrics,
  type QueryGroup,
  type TurnRecord
} from '../contextual-query-metrics.js';

export const CONVERSATION_SUBSET: Record<ConversationSource, 'public_dev' | 'full_dialogue'> = {
  snapshot: 'public_dev',
  dialogue: 'full_dialogue',
  fault_vector_unavailable: 'public_dev',
  fault_rerank_failed: 'public_dev',
  fault_classifier_timeout: 'public_dev'
};

export interface ConversationCandidateMetrics {
  plannedTurns: number;
  observedTurns: number;
  executedTurns: number;
  passedTurns: number;
  metrics: GroupMetrics;
}

export interface ConversationPromptfooReport extends ReportBaseFields {
  suite: 'conversation';
  outcome: ReportOutcome;
  /**
   * 按冻结来源聚合 A/B/C 候选指标；全部从同次原生元数据的逐轮证据派生，
   * 不重跑请求，也不把缺失场景的轮次计入已观测数（计划轮数始终保留）。
   */
  sources: Record<ConversationSource, {
    subset: 'public_dev' | 'full_dialogue';
    candidates: Record<QueryGroup, ConversationCandidateMetrics>;
  }>;
  /**
   * 预标目标追问子集的独立聚合（与旧对照报告 targetTurnsOnly 同口径）：
   * 目标轮只由公开数据集的 targetTurn 标注决定，分母不随运行成功/失败变化；
   * 完整 30 轮公开对话仍保留在 sources.snapshot 中。
   */
  targetTurnsOnly: {
    subset: 'public_dev';
    plannedTurns: number;
    candidates: Record<QueryGroup, ConversationCandidateMetrics>;
  };
  results: Array<{
    /** 计划键 = 来源:对话组@候选，与冻结清单一一对应。 */
    sampleId: string;
    source: ConversationSource;
    dialogueGroup: string;
    candidate: QueryGroup;
    group: ConversationSource;
    verdict: ConversationRunVerdict;
    verdictSource: 'native';
    turnsPassed: number;
    turnsTotal: number;
    failureKind?: string;
    /** 逐轮证据只回读 metadata.shopcare；缺失时 null，不用空记录伪造通过。 */
    turns: ConversationTurnEvidence[] | null;
  }>;
}

type ConversationPlanSplit = NonNullable<ReturnType<typeof splitConversationPlanKey>>;

interface ConversationRowContext {
  split: ConversationPlanSplit;
  scenario: ConversationScenario;
  plannedTurns: number;
  base: {
    sampleId: string;
    source: ConversationSource;
    dialogueGroup: string;
    candidate: QueryGroup;
    group: ConversationSource;
    verdictSource: 'native';
  };
}

function conversationMetadataPlanKey(result: EvaluateResult): string {
  return String((result.metadata as { planKey?: unknown } | undefined)?.planKey ?? '');
}

function checkScenario(
  scenariosByKey: ReadonlyMap<string, ConversationScenario>,
  sampleId: string,
  group: string
): { scenario: ConversationScenario; split: ConversationPlanSplit } {
  const split = splitConversationPlanKey(sampleId);
  if (!split) throw new Error('对话专项计划键格式错误（已脱敏）');
  const scenario = scenariosByKey.get(sampleId);
  if (!scenario || scenario.source !== split.source || scenario.dialogueGroup !== split.dialogueGroup ||
      scenario.candidate !== split.candidate || group !== scenario.source) {
    throw new Error('对话专项冻结场景与清单不一致（已脱敏）');
  }
  return { scenario, split };
}

function conversationRowContext(
  scenariosByKey: ReadonlyMap<string, ConversationScenario>,
  entry: FrozenManifest['samples'][number]
): ConversationRowContext {
  const { scenario, split } = checkScenario(scenariosByKey, entry.sampleId, entry.group);
  return {
    split,
    scenario,
    plannedTurns: scenario.sampleIds.length,
    base: {
      sampleId: entry.sampleId,
      source: split.source,
      dialogueGroup: split.dialogueGroup,
      candidate: split.candidate,
      group: split.source,
      verdictSource: 'native'
    }
  };
}

function missingConversationRow(context: ConversationRowContext): ConversationPromptfooReport['results'][number] {
  return {
    ...context.base,
    verdict: 'not_executed' as const,
    turnsPassed: 0,
    turnsTotal: context.plannedTurns,
    failureKind: 'result_missing',
    turns: null
  };
}

function metadataErrorRow(
  context: ConversationRowContext,
  failureKind: string
): ConversationPromptfooReport['results'][number] {
  return {
    ...context.base,
    verdict: 'execution_error' as const,
    turnsPassed: 0,
    turnsTotal: context.plannedTurns,
    failureKind,
    turns: null
  };
}

function evaluateConversationResult(
  context: ConversationRowContext,
  result: EvaluateResult,
  turnsByPlanKey: Map<string, readonly ConversationTurnEvidence[]>
): ConversationPromptfooReport['results'][number] {
  const { split, plannedTurns, base, scenario } = context;
  const metadata: ConversationMetadata | undefined = readConversationMetadata(result, base.sampleId);
  if (!metadata || metadata.source !== split.source || metadata.dialogueGroup !== split.dialogueGroup ||
      metadata.candidate !== split.candidate) {
    return metadataErrorRow(context, 'invalid_assertion_metadata');
  }
  // 观测非法时断言只写 execution_error 且不带逐轮证据；计划轮数仍保留在分母。
  if (metadata.turns === null) return metadataErrorRow(context, 'invalid_observation');
  if (metadata.turnsTotal !== plannedTurns) return metadataErrorRow(context, 'turn_count_mismatch');
  // 报告层再核对逐轮身份顺序：重复或替换 sampleId 会让目标轮与分组分母漂移，
  // 即使 schema 只见元数据本身无法识别，也不能采信为有效逐轮证据。
  if (metadata.turns.length !== scenario.sampleIds.length ||
      metadata.turns.some((turn, index) => turn.sampleId !== scenario.sampleIds[index])) {
    return metadataErrorRow(context, 'invalid_assertion_metadata');
  }
  turnsByPlanKey.set(base.sampleId, metadata.turns);
  return {
    ...base,
    verdict: metadata.verdict,
    turnsPassed: metadata.turnsPassed,
    turnsTotal: metadata.turnsTotal,
    ...(metadata.verdict === 'execution_error' ? { failureKind: 'turn_execution_error' } : {}),
    ...(metadata.verdict === 'failed' ? { failureKind: 'conversation_failed' } : {}),
    turns: metadata.turns
  };
}

function recordsOfSource(
  scenarios: readonly ConversationScenario[],
  turnsByPlanKey: ReadonlyMap<string, readonly ConversationTurnEvidence[]>,
  source: ConversationSource,
  targetOnly: boolean
): Record<QueryGroup, TurnRecord[]> {
  return {
    A: recordsForCandidate(scenarios, turnsByPlanKey, source, 'A', targetOnly),
    B: recordsForCandidate(scenarios, turnsByPlanKey, source, 'B', targetOnly),
    C: recordsForCandidate(scenarios, turnsByPlanKey, source, 'C', targetOnly)
  };
}

function candidateMetricsOf(
  records: Record<QueryGroup, TurnRecord[]>,
  aggregate: ReturnType<typeof aggregateContextualComparison>,
  candidate: QueryGroup,
  plannedTurns: number
): ConversationCandidateMetrics {
  const rows = records[candidate];
  return {
    plannedTurns,
    observedTurns: rows.length,
    executedTurns: rows.filter((row) => row.executed).length,
    passedTurns: rows.filter((row) => row.executed && row.passed).length,
    metrics: aggregate.groups[candidate]
  };
}

/**
 * 对话专项报告：唯一逐键判定与逐轮证据来自原生断言写入的 metadata.shopcare；
 * 冻结清单是唯一分母（75 计划键），漏题或元数据损坏保留计划轮数并记未执行/执行错误。
 * 指标由同次元数据回读还原为 TurnRecord 后复用既有聚合器，不重新判分。
 */
export function buildConversationReport(
  summary: Parameters<typeof collectSuiteRows>[0]['summary'],
  scenarios: readonly ConversationScenario[],
  identity: ReportIdentity,
  manifest: FrozenManifest
): ConversationPromptfooReport {
  const scenariosByKey = new Map(scenarios.map((scenario) => [scenario.key, scenario]));
  const turnsByPlanKey = new Map<string, readonly ConversationTurnEvidence[]>();
  const { returned, verdicts, results } = collectSuiteRows({
    summary,
    manifest,
    suite: 'conversation',
    keyOf: conversationMetadataPlanKey,
    context: (entry) => conversationRowContext(scenariosByKey, entry),
    missing: (_entry, context) => missingConversationRow(context),
    evaluate: (_entry, result, context) =>
      evaluateConversationResult(context, result, turnsByPlanKey)
  });

  const sources = Object.fromEntries(CONVERSATION_SOURCES.map((source) => {
    const records = recordsOfSource(scenarios, turnsByPlanKey, source, false);
    const aggregate = aggregateContextualComparison({
      version: manifest.version,
      subset: CONVERSATION_SUBSET[source],
      recordsByGroup: records
    });
    const candidates = Object.fromEntries(QUERY_GROUPS.map((candidate) => {
      const plannedTurns = scenarios
        .filter((scenario) => scenario.source === source && scenario.candidate === candidate)
        .reduce((sum, scenario) => sum + scenario.sampleIds.length, 0);
      return [candidate, candidateMetricsOf(records, aggregate, candidate, plannedTurns)];
    })) as Record<QueryGroup, ConversationCandidateMetrics>;
    return [source, { subset: CONVERSATION_SUBSET[source], candidates }];
  })) as ConversationPromptfooReport['sources'];

  // 目标追问只按预标 targetTurn 选轮；三组共用同一组预标目标轮，不按执行结果改分母。
  const targetRecords = recordsOfSource(scenarios, turnsByPlanKey, 'snapshot', true);
  const targetAggregate = aggregateContextualComparison({
    version: manifest.version,
    subset: 'public_dev',
    recordsByGroup: targetRecords
  });
  const targetPlanned = scenarios
    .filter((scenario) => scenario.source === 'snapshot' && scenario.candidate === 'A')
    .reduce((sum, scenario) => sum + scenario.targetSampleIds.length, 0);
  const targetCandidates = Object.fromEntries(QUERY_GROUPS.map((candidate) => [
    candidate,
    candidateMetricsOf(targetRecords, targetAggregate, candidate, targetPlanned)
  ])) as ConversationPromptfooReport['targetTurnsOnly']['candidates'];
  const targetTurnsOnly = {
    subset: 'public_dev' as const,
    plannedTurns: targetPlanned,
    candidates: targetCandidates
  };

  const report = {
    suite: 'conversation' as const,
    ...reportSummary(identity, manifest, returned, verdicts),
    sources,
    targetTurnsOnly,
    results
  };
  return withOutcome(report, manifest);
}

function percent(metric: { numerator: number; denominator: number; value: number | null }): string {
  return `${metric.numerator}/${metric.denominator}` +
    `${metric.value === null ? '' : `（${(metric.value * 100).toFixed(1)}%）`}`;
}

export function printConversationReport(
  report: ConversationPromptfooReport,
  reportPath: string,
  callEntries: number
): void {
  printReportOutcome(report);
  for (const source of CONVERSATION_SOURCES) {
    const block = report.sources[source];
    if (!block) continue;
    for (const candidate of QUERY_GROUPS) {
      const entry = block.candidates[candidate];
      const m = entry.metrics;
      process.stdout.write(
        `[${source}/${candidate}] 计划轮 ${entry.plannedTurns}，观测 ${entry.observedTurns}，` +
          `执行 ${entry.executedTurns}，通过 ${entry.passedTurns}；` +
          `答全且引全 ${percent(m.quality.completeAnswerAndCitations)}，` +
          `误继承 ${percent(m.quality.falseInheritance)}，` +
          `独立问法退化 ${percent(m.quality.standaloneDegradation)}，` +
          `分类 ${m.calls.classify} 生成 ${m.calls.generate} 编码 ${m.calls.encodedQueries}\n`
      );
    }
  }
  for (const candidate of QUERY_GROUPS) {
    const entry = report.targetTurnsOnly.candidates[candidate];
    const m = entry.metrics;
    process.stdout.write(
      `[targetTurnsOnly/${candidate}] 计划轮 ${entry.plannedTurns}，观测 ${entry.observedTurns}，` +
        `执行 ${entry.executedTurns}，通过 ${entry.passedTurns}；` +
        `答全且引全 ${percent(m.quality.completeAnswerAndCitations)}，` +
        `误继承 ${percent(m.quality.falseInheritance)}，` +
        `独立问法退化 ${percent(m.quality.standaloneDegradation)}\n`
    );
  }
  printReportPaths(reportPath, callEntries);
}

/** 对话报告的被测调用次数：三候选全部来源的实际分类/生成/BM25/向量/编码/精排请求之和。 */
export function conversationCallEntries(report: ConversationPromptfooReport): number {
  return CONVERSATION_SOURCES.reduce((total, source) =>
    total + QUERY_GROUPS.reduce((inner, candidate) => {
      const calls = report.sources[source].candidates[candidate].metrics.calls;
      return inner + calls.classify + calls.generate + calls.bm25Lists + calls.vectorRequests +
        calls.encodedQueries + calls.rerankRequests;
    }, 0), 0);
}
