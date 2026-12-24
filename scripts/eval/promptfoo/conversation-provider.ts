import { z } from 'zod';
import type { ApiProvider, ProviderResponse } from 'promptfoo';
import {
  buildFrozenIndex,
  executeTurn,
  focusFromAnnotation,
  issueIsolatedPage,
  loadInputs,
  makeGroupHarness,
  observeStagedLists,
  shouldIsolatePage,
  stagedFromRuntime,
  unobservedStaged,
  buildTurnRecord,
  type DevDataset,
  type DevSample,
  type GroupHarness
} from '../contextual-query-compare.js';
import type { QueryGroup, StageKey, TurnRecord } from '../contextual-query-metrics.js';
import { QUERY_GROUPS } from '../contextual-query-metrics.js';
import { FAQ_CORPUS_VERSION, POLICY_INDEX } from '../../../src/server/faq/corpus.js';
import { loadPolicyAspects, type PolicyAspectsMap } from '../../../src/server/policy/policy-aspects.js';
import type { PolicyVectorIndexLoad } from '../../../src/server/faq/policy-vectors/index.js';
import type { ContextualQueryContext } from '../../../src/server/policy/contextual-query-rewrite.js';
import {
  conversationScenarios,
  type ConversationScenario,
  type ConversationSource
} from './conversation-fixtures.js';
import type { ConversationOutput, ConversationTurnEvidence } from './conversation-verdict.js';

const providerVarsSchema = z.object({ planKey: z.string().min(1) }).strict();

export interface ConversationRuntime {
  dev: DevDataset;
  aspects: PolicyAspectsMap;
  index: PolicyVectorIndexLoad;
  scenarios: ConversationScenario[];
  byKey: Map<string, ConversationScenario>;
}

let runtimePromise: Promise<ConversationRuntime> | undefined;

/** 公开开发集、映射、语料与冻结索引只加载一次；不读取仓库外题集或凭证。 */
export async function loadConversationRuntime(): Promise<ConversationRuntime> {
  if (!runtimePromise) {
    runtimePromise = (async () => {
      const { dev, baseline } = loadInputs();
      const aspectsResult = loadPolicyAspects();
      if (!aspectsResult.ok) throw new Error(`对话评测维度映射不可用：${aspectsResult.code}`);
      const aspects = aspectsResult.map;
      if (dev.policyAspectVersion !== aspects.identity || baseline.policyAspectVersion !== aspects.identity) {
        throw new Error('对话评测样例集映射版本与当前映射不一致');
      }
      if (dev.corpusVersion !== FAQ_CORPUS_VERSION || baseline.corpusVersion !== FAQ_CORPUS_VERSION ||
          baseline.corpusFingerprint !== POLICY_INDEX.fingerprint) {
        throw new Error('对话评测样例集语料版本或指纹与当前语料不一致');
      }
      const index = await buildFrozenIndex();
      const scenarios = conversationScenarios(dev);
      return {
        dev,
        aspects,
        index,
        scenarios,
        byKey: new Map(scenarios.map((scenario) => [scenario.key, scenario]))
      };
    })().catch((error) => {
      runtimePromise = undefined;
      throw error;
    });
  }
  return runtimePromise;
}

/** 仅测试使用：清空缓存以便注入反例场景。 */
export function clearConversationRuntimeCache(): void {
  runtimePromise = undefined;
}

function evidenceOf(
  record: TurnRecord,
  scenario: ConversationScenario,
  generation: { context?: ContextualQueryContext; candidateIds: string[] } | undefined,
  stagedTargetClauseId: string | undefined
): ConversationTurnEvidence {
  return {
    sampleId: record.sampleId,
    groupId: scenario.dialogueGroup,
    candidate: scenario.candidate,
    source: scenario.source,
    subset: record.subset,
    category: record.category,
    entry: record.entry,
    targetTurn: record.targetTurn,
    targetClauseIds: [...record.targetClauseIds],
    expectAnswered: record.expectAnswered,
    expectedEvidenceIds: [...record.expectedEvidenceIds],
    keyFacts: [...record.keyFacts],
    expectClarify: record.expectClarify,
    previousTopic: record.previousTopic,
    expectedRewrite: record.expectedRewrite,
    focusEffect: record.focusEffect,
    inheritedClauseIds: [...record.inheritedClauseIds],
    standalone: record.standalone,
    noInheritance: record.noInheritance,
    assignedGroup: record.assignedGroup,
    actualGroup: record.actualGroup,
    ...(record.skipReason ? { skipReason: record.skipReason } : {}),
    ...(record.degradationReason ? { degradationReason: record.degradationReason } : {}),
    ...(stagedTargetClauseId ? { targetClauseId: stagedTargetClauseId } : {}),
    status: record.status,
    evidenceIds: [...record.evidenceIds],
    keyFactsMatched: record.keyFactsMatched,
    deliveredCandidateIds: [...(record.stages.modelInput ?? [])],
    stages: record.stages as Partial<Record<StageKey, string[]>>,
    generatorContext: generation?.context ?? null,
    generatorCandidateIds: [...(generation?.candidateIds ?? [])],
    calls: record.calls,
    usage: { ...record.usage },
    timings: record.timings,
    routeObserved: record.routeObserved ?? false,
    timeout: record.timeout,
    degradations: [...record.degradations],
    executed: record.executed,
    passed: record.passed,
    failureCategory: record.failureCategory,
    ...(record.failureStage ? { failureStage: record.failureStage } : {})
  };
}

/** 固定快照/受控故障：每个样本独立页面，按标注焦点预置后只执行一轮。 */
/** 固定计时序列注入：按样本返回该轮使用的时钟，新旧聚合可用同一序列逐毫秒核对。 */
export type ClockForSample = (sample: DevSample) => () => number;

async function runSnapshotScenario(
  scenario: ConversationScenario,
  runtime: ConversationRuntime,
  clockForSample?: ClockForSample
): Promise<ConversationTurnEvidence[]> {
  const group = runtime.dev.groups.find((item) => item.id === scenario.dialogueGroup);
  if (!group) throw new Error('未知对话场景');
  const turns: ConversationTurnEvidence[] = [];
  for (const sample of group.samples) {
    const focus = focusFromAnnotation(sample, runtime.aspects);
    const clock = clockForSample?.(sample);
    const h: GroupHarness = await makeGroupHarness(scenario.candidate, runtime.index, runtime.aspects, {
      ...(scenario.fault ? { fault: scenario.fault } : {}),
      sample,
      ...(clock ? { clock } : {})
    });
    try {
      const page = await issueIsolatedPage(h, focus);
      const execution = await executeTurn(h, page, sample.question);
      const staged = execution.routeObserved
        ? await observeStagedLists({
            question: sample.question,
            group: scenario.candidate,
            ...(focus ? { focus } : {}),
            index: runtime.index,
            aspects: runtime.aspects,
            entry: sample.entry,
            observation: execution.observation,
            ...(scenario.fault ? { fault: scenario.fault } : {})
          })
        : {
            stages: {
              fusedBeforeTruncation: [],
              fusedTruncated: [],
              finalRetrieval: [],
              modelInput: []
            },
            assignedGroup: scenario.candidate,
            actualGroup: 'A' as QueryGroup
          };
      const record = buildTurnRecord({
        sample,
        group: scenario.candidate,
        subset: 'public_dev',
        execution,
        staged,
        aspects: runtime.aspects
      });
      turns.push(evidenceOf(record, scenario, h.stubs.generator.calls.at(-1), staged.targetClauseId));
    } finally {
      await h.app.close();
    }
  }
  return turns;
}

/**
 * 完整对话：一次 Provider 调用内按原顺序推进同一场景，每轮开始前应用冻结隔离事件
 * （跨页/访客、会话失效/清空/换版、对话段切换），实际策略只取运行时观测。
 */
async function runDialogueScenario(
  scenario: ConversationScenario,
  runtime: ConversationRuntime,
  skipIsolation: boolean,
  clockForSample?: ClockForSample
): Promise<ConversationTurnEvidence[]> {
  const group = runtime.dev.groups.find((item) => item.id === scenario.dialogueGroup);
  if (!group) throw new Error('未知对话场景');
  let currentClock: (() => number) | undefined;
  const h = await makeGroupHarness(scenario.candidate, runtime.index, runtime.aspects, {
    ...(clockForSample
      ? { clock: () => (currentClock ?? (() => performance.now()))() }
      : {})
  });
  try {
    let page = await issueIsolatedPage(h);
    let previousDialogue: string | undefined;
    const turns: ConversationTurnEvidence[] = [];
    for (const sample of group.samples) {
      currentClock = clockForSample?.(sample);
      h.stubs.setCurrentSample(sample);
      const dialogue = sample.dialogue ?? group.id;
      if (!skipIsolation && shouldIsolatePage(sample.category, dialogue, previousDialogue)) {
        page = await issueIsolatedPage(h);
      }
      previousDialogue = dialogue;
      const execution = await executeTurn(h, page, sample.question);
      const staged = execution.routeObserved
        ? stagedFromRuntime({ group: scenario.candidate, execution })
        : unobservedStaged(scenario.candidate);
      const record = buildTurnRecord({
        sample,
        group: scenario.candidate,
        subset: 'full_dialogue',
        execution,
        staged,
        aspects: runtime.aspects
      });
      turns.push(evidenceOf(record, scenario, h.stubs.generator.calls.at(-1), staged.targetClauseId));
    }
    return turns;
  } finally {
    await h.app.close();
  }
}

export async function runConversationScenario(
  scenario: ConversationScenario,
  runtime: ConversationRuntime,
  options: { skipIsolation?: boolean; clockForSample?: ClockForSample } = {}
): Promise<ConversationOutput> {
  const turns = scenario.source === 'dialogue'
    ? await runDialogueScenario(scenario, runtime, options.skipIsolation === true, options.clockForSample)
    : await runSnapshotScenario(scenario, runtime, options.clockForSample);
  return {
    schemaVersion: 1,
    planKey: scenario.key,
    source: scenario.source,
    dialogueGroup: scenario.dialogueGroup,
    candidate: scenario.candidate,
    turns
  };
}

export interface ConversationProviderOptions {
  runtime?: ConversationRuntime;
  /** 仅测试反例使用：跳过隔离步骤，验证对照会失败。 */
  skipIsolation?: boolean;
  /** 固定计时序列注入（测试用）：同一序列在新旧聚合下应给出相同 P95/超时/分母。 */
  clockForSample?: ClockForSample;
}

export interface ConversationProvider extends ApiProvider {
  callCounts: () => ReadonlyMap<string, number>;
}

/**
 * conversation Provider：一次调用执行一个场景×候选，返回逐轮脱敏观测 JSON。
 * 判定不在 Provider 内进行，由原生断言消费观测并写入 metadata.shopcare。
 */
export function createConversationProvider(options: ConversationProviderOptions = {}): ConversationProvider {
  const calls = new Map<string, number>();
  const provider: ConversationProvider = {
    id: () => 'shopcare-conversation-harness',
    async callApi(_prompt: string, context): Promise<ProviderResponse> {
      const parsed = providerVarsSchema.safeParse(context?.vars ?? {});
      if (!parsed.success) return { output: 'ERROR:invalid_structure' };
      const key = parsed.data.planKey;
      let runtime: ConversationRuntime;
      try {
        runtime = options.runtime ?? await loadConversationRuntime();
      } catch {
        return { output: 'ERROR:runtime_unavailable' };
      }
      const scenario = runtime.byKey.get(key);
      if (!scenario) return { output: 'ERROR:unknown_scenario' };
      calls.set(key, (calls.get(key) ?? 0) + 1);
      try {
        const output = await runConversationScenario(scenario, runtime, {
          ...(options.skipIsolation === true ? { skipIsolation: true } : {}),
          ...(options.clockForSample ? { clockForSample: options.clockForSample } : {})
        });
        return { output: JSON.stringify(output) };
      } catch {
        // 不输出异常细节：可能含请求体或内部路径，统一由断言记为执行错误。
        return { output: 'ERROR:scenario_failed' };
      }
    },
    callCounts: () => calls
  };
  return provider;
}

/**
 * 按候选汇总逐轮证据；只重排既有判分结果，不新增判分口径。
 * targetOnly 时仅保留预先标注的 targetTurn 轮次（分母由标注决定，不随运行成败变化）。
 */
export function recordsForCandidate(
  scenarios: readonly ConversationScenario[],
  turnsByPlanKey: ReadonlyMap<string, readonly ConversationTurnEvidence[]>,
  source: ConversationSource,
  candidate: QueryGroup,
  targetOnly = false
): TurnRecord[] {
  const records: TurnRecord[] = [];
  for (const scenario of scenarios) {
    if (scenario.source !== source || scenario.candidate !== candidate) continue;
    const targetIds = targetOnly ? new Set(scenario.targetSampleIds) : undefined;
    const turns = (turnsByPlanKey.get(scenario.key) ?? [])
      .filter((turn) => !targetIds || targetIds.has(turn.sampleId));
    for (const turn of turns) {
      records.push({
        sampleId: turn.sampleId,
        category: turn.category,
        subset: turn.subset,
        entry: turn.entry,
        question: '',
        targetTurn: turn.targetTurn,
        targetClauseIds: [...turn.targetClauseIds],
        expectAnswered: turn.expectAnswered,
        expectedEvidenceIds: [...turn.expectedEvidenceIds],
        keyFacts: [...turn.keyFacts],
        expectClarify: turn.expectClarify,
        noInheritance: turn.noInheritance,
        standalone: turn.standalone,
        previousTopic: turn.previousTopic,
        expectedRewrite: turn.expectedRewrite,
        focusEffect: turn.focusEffect,
        inheritedClauseIds: [...turn.inheritedClauseIds],
        assignedGroup: turn.assignedGroup,
        actualGroup: turn.actualGroup,
        ...(turn.skipReason ? { skipReason: turn.skipReason } : {}),
        ...(turn.degradationReason ? { degradationReason: turn.degradationReason } : {}),
        executed: turn.executed,
        routeObserved: turn.routeObserved,
        status: turn.status,
        evidenceIds: [...turn.evidenceIds],
        keyFactsMatched: turn.keyFactsMatched,
        passed: turn.passed,
        failureCategory: turn.failureCategory as TurnRecord['failureCategory'],
        ...(turn.failureStage ? { failureStage: turn.failureStage } : {}),
        stages: turn.stages,
        calls: turn.calls,
        usage: { ...turn.usage },
        timings: turn.timings,
        degradations: [...turn.degradations],
        timeout: turn.timeout
      });
    }
  }
  return records;
}

/** 分组常量再导出，供报告层核对三候选齐全。 */
export { QUERY_GROUPS };
