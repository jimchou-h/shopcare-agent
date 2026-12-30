import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { buildApp } from '../../src/server/app.js';
import type { IntentClassifier } from '../../src/server/chat/handoff.js';
import { splitPolicyQuestions } from '../../src/server/policy-intent/multi-plan.js';
import type {
  DeepSeekGenerator,
  MultiGeneration,
  MultiGenerationItem
} from '../../src/server/deepseek/client.js';
import {
  createRecordingTracer,
  type SupportTracer,
  type TraceRecord
} from '../../src/server/tracing/index.js';
import type { ChatResponse, PolicyItem } from '../../src/shared/chat.js';
import { keyFactsMatched } from './key-facts.js';
import { FAQ_CORPUS_VERSION } from '../../src/server/faq/corpus.js';

/**
 * 双诉求本地复评。
 *
 * 数据集只含合成问句与标注；分类规划和生成都由固定替身按标注驱动，
 * 因此这里产出的是「同配置对照」而不是真实模型质量结论。真实模型评测
 * 需另记数据集、模型与运行配置，不能复用本报告的数字。
 */

const itemExpectation = z.enum(['answered', 'no_answer']);
const itemAnnotationSchema = z
  .object({
    id: z.enum(['q1', 'q2']),
    questionQuote: z.string().min(1),
    topicQuote: z.string().min(1),
    matterQuote: z.string().min(1),
    topic: z.enum(['return', 'refund']).optional(),
    matter: z.enum([
      'return_condition',
      'refund_initiation',
      'refund_arrival',
      'refund_destination',
      'partial_refund',
      'refund_fee'
    ]),
    backgroundQuotes: z.array(z.string()).default([]),
    from: z.number().int().nonnegative().optional(),
    expectation: itemExpectation,
    evidenceIds: z.array(z.string()).default([]),
    keyFacts: z.array(z.string()).default([]),
    evidenceQuote: z.string().optional(),
    answer: z.string().optional(),
    /** 故意让替身违反无答案标注，用来证明误答率不是恒零的装饰指标。 */
    stubConclusion: z.boolean().optional()
  })
  .strict();

export const multiDatasetSchema = z
  .object({
    version: z.literal('multi-v1'),
    cases: z
      .array(
        z
          .object({
            id: z.string().min(1),
            subset: z.enum(['dev', 'holdout']),
            question: z.string().min(1),
            coverageGroup: z.enum(['shared_support', 'model_only', 'outside']).optional(),
            classifierOutput: z.object({ policyPlan: z.unknown().optional(), splitConfidence: z.unknown().optional() }).optional(),
            sharedConditions: z
              .array(
                z
                  .object({
                    key: z.enum(['inspection', 'return_extent', 'shipment_context']),
                    value: z.string().min(1),
                    quote: z.string().min(1)
                  })
                  .strict()
              )
              .default([]),
            items: z.tuple([itemAnnotationSchema, itemAnnotationSchema]),
            baselineQuestions: z.tuple([z.string().min(1), z.string().min(1)])
          })
          .strict()
      )
      .min(1),
    singleControls: z.array(z.object({
      id: z.string().min(1),
      question: z.string().min(1),
      subset: z.enum(['dev', 'holdout']),
      classifierOutput: z.object({ policyPlan: z.unknown().optional(), splitConfidence: z.unknown().optional() })
    }).strict()).optional()
  })
  .strict();

export type MultiDataset = z.infer<typeof multiDatasetSchema>;
export type MultiCase = MultiDataset['cases'][number];
export type MultiItemAnnotation = MultiCase['items'][number];

export const DEFAULT_MULTI_DATASET = 'scripts/eval/dataset/multi-v1.json';

export function readMultiDataset(path: string): MultiDataset {
  const raw: unknown = JSON.parse(readFileSync(path, 'utf8'));
  const parsed = multiDatasetSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`多诉求评测集格式错误：${JSON.stringify(parsed.error.issues)}`);
  }
  return parsed.data;
}

function generationFor(item: MultiItemAnnotation): MultiGenerationItem {
  if (
    (item.expectation === 'no_answer' && !item.stubConclusion) ||
    !item.answer ||
    !item.evidenceQuote
  ) {
    return { id: item.id, status: 'insufficient_evidence', reason: 'policy_detail_not_specified' };
  }
  return {
    id: item.id,
    status: 'answered',
    faqId: item.evidenceIds[0]!,
    evidenceQuote: item.evidenceQuote,
    answer: item.answer
  };
}

export interface ItemResult {
  caseId: string;
  itemId: 'q1' | 'q2';
  expectation: 'answered' | 'no_answer';
  actualStatus: string;
  evidenceId?: string;
  passed: boolean;
  retrievedCandidates: string[];
  modelInputCandidates: string[];
  /** 标注证据 ID 用于分母计算，报告不含问句或正文。 */
  expectedEvidenceIds: string[];
  firstTokenMs: number;
}

export interface RoundResult {
  caseId: string;
  subset: 'dev' | 'holdout';
  passed: boolean;
  outcome: 'multi_policy' | 'single_fallback' | 'multi_failed';
  traceId?: string;
  items: ItemResult[];
  latencyMs: number;
}

export interface PolicyPlanObservation {
  group: 'shared_support' | 'model_only' | 'outside' | 'single_control' | 'uncategorized';
  expected: 'single' | 'multiple';
  modelKind?: string;
  confidence?: number;
  invalidPlan: boolean;
  planDetail?: string;
  finalMulti: boolean;
  served: boolean;
  classificationCalls: number;
}

/** 计数始终使用预标组。回退和上游失败同样保留在原组。 */
function summarizePlanning(rows: readonly PolicyPlanObservation[]) {
  const confidenceBins = ([[0, 0.5], [0.5, 0.8], [0.8, 1]] as const).map(([lower, upper]) => {
    const scores = rows.flatMap((row) => (row.confidence !== undefined && row.confidence >= lower &&
      (row.confidence < upper || (upper === 1 && row.confidence === 1))
      ? [{ confidence: row.confidence, correct: row.modelKind === row.expected }] : []));
    return {
      lower,
upper,
samples: scores.length,
      meanSelfScore: scores.length ? scores.reduce((sum, sample) => sum + sample.confidence, 0) / scores.length : null,
      correctCounts: scores.filter((sample) => sample.correct).length
    };
  });
  return {
    groups: Object.fromEntries((['shared_support', 'model_only', 'outside', 'single_control', 'uncategorized'] as const).map((group) => {
      const selected = rows.filter((row) => row.group === group);
      const planDetails: Record<string, number> = {};
      for (const row of selected) {
        if (row.planDetail) planDetails[row.planDetail] = (planDetails[row.planDetail] ?? 0) + 1;
      }
      return [group, {
        cases: selected.length,
        oneClassification: selected.filter((row) => row.classificationCalls === 1).length,
        modelCountCorrect: selected.filter((row) => row.modelKind === row.expected).length,
        invalidPlans: selected.filter((row) => row.invalidPlan).length,
        planDetails,
        fallbacks: selected.filter((row) => row.expected === 'multiple' && !row.finalMulti && row.served).length,
        missedSplits: selected.filter((row) => row.expected === 'multiple' && !row.finalMulti).length,
        falseSplits: selected.filter((row) => row.expected === 'single' && row.finalMulti).length,
        unavailable: selected.filter((row) => !row.served && !row.finalMulti).length,
        controlPassed: selected.filter((row) => row.expected === 'single' && !row.finalMulti && row.served && row.classificationCalls === 1).length
      }];
    })),
    missingConfidence: rows.filter((row) => row.confidence === undefined).length,
    confidenceBins
  };
}

export interface RatioMetric {
  numerator: number;
  denominator: number;
  value: string;
}

export interface MultiEvaluationReport {
  version: string;
  mode: 'local-fixture';
  config: {
    answerChain: 'simplified';
    strategy: 'rrf-rerank';
    multiPolicyEnabled: true;
    corpusVersion: string;
  };
  subset: 'dev' | 'holdout' | 'all';
  cases: number;
  metrics: {
    evidenceRetention: RatioMetric;
    itemCitationAccuracy: RatioMetric;
    roundPassRate: RatioMetric;
    noAnswerFalseAnswerRate: RatioMetric;
  };
  calls: {
    multiClassifyCalls: number;
    multiGenerationCalls: number;
    fallbackGenerationCalls: number;
    singleClassifyCalls: number;
    singleGenerationCalls: number;
  };
  latencyMs: {
    multiFirstTokenP95: number;
    multiEndToEndP95: number;
    singleEndToEndP95: number;
  };
  rounds: RoundResult[];
  planning: ReturnType<typeof summarizePlanning>;
  fixtureThresholdsMet: boolean;
  releaseDecision: 'hold';
}

function ratio(numerator: number, denominator: number): RatioMetric {
  return {
    numerator,
    denominator,
    value: denominator === 0 ? 'N/A' : (numerator / denominator).toFixed(3)
  };
}

function p95(values: readonly number[]): number {
  if (values.length === 0) {
    return 0;
  }
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1);
  return Number(sorted[index]!.toFixed(3));
}

function spansFor(records: readonly TraceRecord[], traceId: string | undefined, name: string) {
  return records.filter((record) => record.traceId === traceId).flatMap((record) => record.spans)
    .filter((span) => span.name === name);
}

function attributeStrings(attributes: Record<string, unknown>): string[] {
  const value = attributes.candidateIds;
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function hasCorrectClause(candidates: readonly string[], expected: readonly string[]): boolean {
  return expected.some((id) => candidates.includes(id));
}

interface WholePolicyJudgedItem {
  expectedEvidenceIds: readonly string[];
  expectedFactCount: number;
  factsCovered: number;
  conditionMet: boolean;
  outcome: 'answered' | 'incorrect' | 'unsupported' | 'missing';
  /** 独立评测方核对该项事实与出处的对应关系，聚合层再核对入模与实际返回的 ID。 */
  citationId?: string;
}

export interface WholePolicyEvaluationRow {
  arm: 'baseline' | 'whole';
  caseId: string;
  group: 'dual_distinct' | 'dual_shared' | 'dual_partial' | 'dual_none' | 'single';
  expectedIntent: string;
  actualIntent?: string;
  topCandidateIds: readonly string[];
  modelInputCandidateIds: readonly string[];
  sourceIds: readonly string[];
  elapsedMs: number;
  firstVisibleMs?: number;
  classificationCalls: number;
  generationCalls: number;
  upstreamError: boolean;
  items: readonly WholePolicyJudgedItem[];
}

const WHOLE_POLICY_GROUPS: ReadonlyArray<WholePolicyEvaluationRow['group']> = [
  'dual_distinct', 'dual_shared', 'dual_partial', 'dual_none', 'single'
];

function assessWholeRound(row: WholePolicyEvaluationRow) {
  const correctlyRouted = row.actualIntent === row.expectedIntent;
  const available = correctlyRouted && !row.upstreamError;
  const failures = new Set<string>();
  if (!correctlyRouted) failures.add(row.actualIntent ? 'misroute' : 'classification_unavailable');
  if (row.upstreamError) failures.add('upstream_error');

  const items = row.items.map((item) => {
    const answerable = item.expectedEvidenceIds.length > 0;
    const top5 = hasCorrectClause(row.topCandidateIds.slice(0, 5), item.expectedEvidenceIds);
    const inModel = hasCorrectClause(row.modelInputCandidateIds, item.expectedEvidenceIds);
    const cited = available && !!item.citationId && item.expectedEvidenceIds.includes(item.citationId) &&
      row.modelInputCandidateIds.includes(item.citationId) && row.sourceIds.includes(item.citationId);
    const factsCovered = available ? item.factsCovered : 0;
    const supportedAnswer = item.outcome === 'answered' && factsCovered === item.expectedFactCount && item.conditionMet;
    const passed = available && (answerable ? supportedAnswer && cited : item.outcome === 'unsupported');

    if (!passed && available) {
      if (!answerable) {
        failures.add(item.outcome === 'incorrect' ? 'wrong_answer_on_unsupported' : 'missing_limitation');
      } else if (!inModel) {
        failures.add(top5 ? 'input_dropped' : 'top5_missing');
      } else if (!supportedAnswer) {
        failures.add('answer_incomplete_after_input');
      } else {
        failures.add('incorrect_citation_after_input');
      }
    }
    return { ...item, answerable, top5, inModel, cited, factsCovered, passed };
  });

  return { row, items, passed: available && items.every((item) => item.passed), failures };
}

function summarizeWholeArm(rounds: ReadonlyArray<ReturnType<typeof assessWholeRound>>) {
  const dual = rounds.filter(({ row }) => row.group !== 'single');
  const single = rounds.filter(({ row }) => row.group === 'single');
  const dualAnswerable = dual.filter(({ items }) => items.every((item) => item.answerable));
  const items = dual.flatMap((round) => round.items);
  const answerable = items.filter((item) => item.answerable);
  const unsupported = items.filter((item) => !item.answerable);
  const firstTimings = dual.flatMap(({ row }) => (row.firstVisibleMs === undefined ? [] : [row.firstVisibleMs]));
  const failures: Record<string, number> = {};
  for (const round of rounds) {
    for (const failure of round.failures) failures[failure] = (failures[failure] ?? 0) + 1;
  }

  return {
    roundPassRate: ratio(dual.filter((round) => round.passed).length, dual.length),
    singleCompatibility: ratio(single.filter((round) => round.passed).length, single.length),
    misroute: ratio(rounds.filter(({ failures: reasons }) => reasons.has('misroute')).length, rounds.length),
    classificationUnavailable: ratio(rounds.filter(({ failures: reasons }) => reasons.has('classification_unavailable')).length, rounds.length),
    jointTop5: ratio(dualAnswerable.filter(({ items: pair }) => pair.every((item) => item.top5)).length, dualAnswerable.length),
    jointInModel: ratio(dualAnswerable.filter(({ items: pair }) => pair.every((item) => item.inModel)).length, dualAnswerable.length),
    citationAccuracy: ratio(answerable.filter((item) => item.cited).length, answerable.length),
    keyFactCoverage: ratio(answerable.reduce((sum, item) => sum + item.factsCovered, 0),
      answerable.reduce((sum, item) => sum + item.expectedFactCount, 0)),
    noAnswerFalseAnswerRate: ratio(unsupported.filter((item) => item.outcome === 'incorrect').length, unsupported.length),
    unansweredUnsupported: ratio(unsupported.filter((item) => item.outcome === 'missing').length, unsupported.length),
    groups: Object.fromEntries(WHOLE_POLICY_GROUPS.map((group) => {
      const matching = rounds.filter(({ row }) => row.group === group);
      return [group, ratio(matching.filter((round) => round.passed).length, matching.length)];
    })),
    calls: {
      classification: rounds.reduce((sum, { row }) => sum + row.classificationCalls, 0),
      generation: rounds.reduce((sum, { row }) => sum + row.generationCalls, 0),
      upstreamErrors: rounds.filter(({ row }) => row.upstreamError).length
    },
    latencyMs: {
      dualEndToEndP95: p95(dual.map(({ row }) => row.elapsedMs)),
      singleEndToEndP95: p95(single.map(({ row }) => row.elapsedMs)),
      dualFirstVisibleP95: firstTimings.length ? p95(firstTimings) : null,
      dualFirstVisibleCount: firstTimings.length
    },
    failures
  };
}

function frozenJudgmentKey(row: WholePolicyEvaluationRow): string {
  return JSON.stringify([row.group, row.expectedIntent, row.items.map((item) => [
    [...item.expectedEvidenceIds].sort(), item.expectedFactCount
  ])]);
}

/** 对冻结标签的独立判分做同题对照，报告只保留聚合结果。 */
export function summarizeWholePolicyEvaluation(rows: readonly WholePolicyEvaluationRow[]) {
  const rounds = { baseline: new Map<string, ReturnType<typeof assessWholeRound>>(), whole: new Map<string, ReturnType<typeof assessWholeRound>>() };
  for (const row of rows) {
    const arm = rounds[row.arm];
    if (arm.has(row.caseId) || row.items.length !== (row.group === 'single' ? 1 : 2) || row.items.some((item) =>
      !Number.isSafeInteger(item.expectedFactCount) || !Number.isSafeInteger(item.factsCovered) ||
      item.factsCovered < 0 || item.factsCovered > item.expectedFactCount)) {
      throw new Error('整句评测的成对记录含重复或无效分母');
    }
    arm.set(row.caseId, assessWholeRound(row));
  }
  if (!rounds.whole.size || rounds.baseline.size !== rounds.whole.size) {
    throw new Error('整句评测需要完整的同题对照');
  }

  const paired = {
    dual: { total: 0, improved: 0, regressed: 0, bothPassed: 0, bothFailed: 0 },
    single: { total: 0, improved: 0, regressed: 0, bothPassed: 0, bothFailed: 0 }
  };
  for (const [id, current] of rounds.whole) {
    const baseline = rounds.baseline.get(id);
    if (!baseline || frozenJudgmentKey(current.row) !== frozenJudgmentKey(baseline.row)) {
      throw new Error('整句评测的同题分组或计分分母不一致');
    }
    const counts = current.row.group === 'single' ? paired.single : paired.dual;
    counts.total++;
    if (current.passed) {
      if (baseline.passed) counts.bothPassed++;
      else counts.improved++;
    } else if (baseline.passed) counts.regressed++;
    else counts.bothFailed++;
  }

  const arms = { baseline: summarizeWholeArm([...rounds.baseline.values()]), whole: summarizeWholeArm([...rounds.whole.values()]) };
  const { roundPassRate, citationAccuracy, noAnswerFalseAnswerRate, singleCompatibility } = arms.whole;
  const gates = {
    roundPass: roundPassRate.denominator > 0 && 100 * roundPassRate.numerator >= 80 * roundPassRate.denominator,
    citation: citationAccuracy.denominator > 0 && 100 * citationAccuracy.numerator >= 90 * citationAccuracy.denominator,
    noAnswer: noAnswerFalseAnswerRate.denominator > 0 && 100 * noAnswerFalseAnswerRate.numerator <= 5 * noAnswerFalseAnswerRate.denominator,
    singleCompatibility: singleCompatibility.denominator > 0 && singleCompatibility.numerator === singleCompatibility.denominator
  };
  return { arms, paired, gates, qualityThresholdsMet: Object.values(gates).every(Boolean) };
}

function traceIdOf(headers: Record<string, unknown>): string | undefined {
  const value = headers['x-shopcare-trace-id'];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/**
 * 子项判分。
 *
 * 有答案项须通过引用与关键事实；无答案项只有明确澄清或说明证据不足才算通过，
 * 缺项、超时与可重试的失败原因都记失败，不能因为「没答」就算答对。
 */
export function itemPassed(
  item: MultiItemAnnotation,
  found: PolicyItem | undefined
): boolean {
  if (item.expectation === 'answered') {
    return (
      found?.status === 'answered' &&
      item.evidenceIds.includes(found.source.id) &&
      keyFactsMatched(item.keyFacts, found.answer)
    );
  }
  return found?.status === 'insufficient_evidence';
}

export interface MultiCaseRunResult {
  round: RoundResult;
  plan: PolicyPlanObservation;
}

export interface MultiBaselineRunResult {
  caseId: string;
  itemId: 'q1' | 'q2';
  subset: 'dev' | 'holdout';
  actualStatus: string;
  evidenceId?: string;
  passed: boolean;
  latencyMs: number;
}

export interface MultiControlRunResult {
  plan: PolicyPlanObservation;
  status: string;
}

export interface MultiCallCounts {
  multiClassifyCalls: number;
  multiGenerationCalls: number;
  fallbackGenerationCalls: number;
  singleClassifyCalls: number;
  singleGenerationCalls: number;
}

export interface MultiEvaluationRuntime {
  runCase(testCase: MultiCase): Promise<MultiCaseRunResult>;
  runBaseline(testCase: MultiCase, index: number): Promise<MultiBaselineRunResult>;
  runControl(control: NonNullable<MultiDataset['singleControls']>[number]): Promise<MultiControlRunResult>;
  callCounts(): MultiCallCounts;
  observations(): readonly PolicyPlanObservation[];
  close(): Promise<void>;
}

/**
 * 双诉求执行运行时：旧复评脚本与 Promptfoo multi-policy 套件共用同一份
 * 分类/生成替身、策略规划观测与单问基线执行定义，避免两套入口各自重写。
 */
export function createMultiEvaluationRuntime(): MultiEvaluationRuntime {
  const records: TraceRecord[] = [];
  const tracer: SupportTracer = createRecordingTracer({
    sink: { record: (record) => records.push(record) }
  });
  let currentCase: MultiCase | undefined;
  let currentControl: NonNullable<MultiDataset['singleControls']>[number] | undefined;
  let planningCalls = 0;
  let currentSingle:
    | { item: MultiItemAnnotation; question: string }
    | undefined;
  const calls: MultiCallCounts = {
    multiClassifyCalls: 0,
    multiGenerationCalls: 0,
    fallbackGenerationCalls: 0,
    singleClassifyCalls: 0,
    singleGenerationCalls: 0
  };
  const observations: PolicyPlanObservation[] = [];

  const classifier: IntentClassifier = {
    classify: async (input) => {
      if (currentSingle) calls.singleClassifyCalls += 1;
      else if (!currentControl) calls.multiClassifyCalls += 1;
      if (typeof input === 'string' || !input.policyPlanning) return 'policy';
      planningCalls += 1;
      const configured = currentControl?.classifierOutput ?? currentCase?.classifierOutput;
      if (configured) return { intent: 'policy', ...configured };
      // 旧本地样例的规则结果用于固定替身。新版样例可注入显式的分类输出。
      const baseline = splitPolicyQuestions(input.question);
      return { intent: 'policy',
        policyPlan: baseline
        ? { kind: 'multiple', items: baseline.items.map((item) => item.question.quote) }
        : { kind: 'single' } };
    }
  };
  const generate: DeepSeekGenerator = {
    generate: async () => {
      if (currentSingle) calls.singleGenerationCalls += 1;
      else calls.fallbackGenerationCalls += 1;
      const item = currentSingle?.item;
      if (
        !item ||
        (item.expectation === 'no_answer' && !item.stubConclusion) ||
        !item.answer ||
        !item.evidenceQuote
      ) {
        return { status: 'insufficient_evidence' as const };
      }
      return {
        status: 'answered' as const,
        faqId: item.evidenceIds[0]!,
        evidenceQuote: item.evidenceQuote,
        answer: item.answer
      };
    },
    generateMulti: async (): Promise<MultiGeneration> => {
      calls.multiGenerationCalls += 1;
      return { items: currentCase?.items.map(generationFor) ?? [] };
    }
  };
  const app = buildApp({
    config: {
      chatMode: 'deepseek',
      deepseekApiKey: 'sk-eval-fixture',
      policyAnswerChain: 'simplified',
      retrievalStrategy: 'rrf-rerank'
    },
    policyPlanReplay: { enabled: true },
    handoffClassifier: classifier,
    generate,
    tracer,
    rateLimit: { limit: 100_000, windowMs: 60_000 }
  });

  function observePlan(
    group: PolicyPlanObservation['group'],
    expected: PolicyPlanObservation['expected'],
    traceId: string | undefined,
    served: boolean,
    finalMulti: boolean
  ): PolicyPlanObservation {
    const attributes = spansFor(records, traceId, 'chat.policy_plan').at(-1)?.attributes;
    const observation: PolicyPlanObservation = {
      group,
      expected,
      served,
      finalMulti,
      classificationCalls: planningCalls,
      ...(typeof attributes?.modelPlanKind === 'string' ? { modelKind: attributes.modelPlanKind } : {}),
      ...(typeof attributes?.splitConfidence === 'number' ? { confidence: attributes.splitConfidence } : {}),
      ...(typeof attributes?.planDetail === 'string' ? { planDetail: attributes.planDetail } : {}),
      invalidPlan: Boolean(attributes?.planReason === 'invalid_plan')
    };
    observations.push(observation);
    return observation;
  }

  return {
    async runCase(testCase) {
      currentCase = testCase;
      currentSingle = undefined;
      planningCalls = 0;
      const started = performance.now();
      const response = await app.inject({
        method: 'POST',
        url: '/api/chat',
        headers: { host: 'eval.shopcare.test', origin: 'http://eval.shopcare.test' },
        payload: { question: testCase.question, policyResponseVersion: 2 }
      });
      const latencyMs = Number((performance.now() - started).toFixed(3));
      const body = response.json() as ChatResponse;
      const traceId = traceIdOf(response.headers as Record<string, unknown>);
      const plan = observePlan(
        testCase.coverageGroup ?? 'uncategorized',
        'multiple',
        traceId,
        response.statusCode === 200,
        body.status === 'multi_policy'
      );
      const items: ItemResult[] = testCase.items.map((item) => {
        const found =
          body.status === 'multi_policy'
            ? body.items.find((result) => result.id === item.id)
            : undefined;
        const answerPass = itemPassed(item, found);
        const evidenceId = found?.status === 'answered' ? found.source.id : undefined;
        const itemSpans = spansFor(records, traceId, 'evidence.selection').filter(
          (span) => span.attributes.itemId === item.id
        );
        const retrievalSpans = spansFor(records, traceId, 'retrieval.candidates').filter(
          (span) => span.attributes.itemId === item.id
        );
        return {
          caseId: testCase.id,
          itemId: item.id,
          expectation: item.expectation,
          actualStatus: found?.status ?? 'missing',
          ...(evidenceId ? { evidenceId } : {}),
          passed: answerPass,
          retrievedCandidates: retrievalSpans.flatMap((span) => attributeStrings(span.attributes)),
          modelInputCandidates: itemSpans.flatMap((span) => {
            const actual = attributeStrings({ candidateIds: span.attributes.modelInputCandidateIds });
            return actual.length > 0 ? actual : attributeStrings(span.attributes);
          }),
          expectedEvidenceIds: item.evidenceIds,
          // 本地替身一次返回整轮终态；正文就绪时间即本轮首字可展示时间。
          firstTokenMs: latencyMs
        };
      });
      let outcome: 'multi_policy' | 'multi_failed' | 'single_fallback' = 'single_fallback';
      if (body.status === 'multi_policy') outcome = 'multi_policy';
      else if (spansFor(records, traceId, 'chat.policy_plan').some(
        (span) => span.attributes.planKind === 'multiple'
      )) outcome = 'multi_failed';
      const round: RoundResult = {
        caseId: testCase.id,
        subset: testCase.subset,
        passed: items.every((item) => item.passed),
        outcome,
        ...(traceId ? { traceId } : {}),
        items,
        latencyMs
      };
      return { round, plan };
    },
    async runBaseline(testCase, index) {
      const item = testCase.items[index];
      const question = testCase.baselineQuestions[index];
      if (!item || !question) throw new Error('单问基线下标越界');
      currentCase = testCase;
      currentSingle = { item, question };
      const singleStarted = performance.now();
      try {
        const response = await app.inject({
          method: 'POST',
          url: '/api/chat',
          headers: { host: 'eval.shopcare.test', origin: 'http://eval.shopcare.test' },
          payload: { question }
        });
        const latencyMs = Number((performance.now() - singleStarted).toFixed(3));
        const body = response.json() as ChatResponse;
        let found: PolicyItem | undefined;
        if (body.status === 'answered') {
          found = {
            id: item.id,
            label: item.id,
            status: 'answered',
            answer: body.answer,
            source: body.source,
            mode: 'generated'
          };
        } else if (body.status === 'insufficient_evidence') {
          found = {
            id: item.id,
            label: item.id,
            status: 'insufficient_evidence',
            message: body.message,
            reason: 'no_evidence'
          };
        }
        // 单问只回答了一个子项；缺失/不可用统一按未通过处理，不伪装整轮通过。
        const passed = found ? itemPassed(item, found) : false;
        return {
          caseId: testCase.id,
          itemId: item.id,
          subset: testCase.subset,
          actualStatus: body.status,
          ...(found?.status === 'answered' ? { evidenceId: found.source.id } : {}),
          passed,
          latencyMs
        };
      } finally {
        currentSingle = undefined;
      }
    },
    async runControl(control) {
      currentControl = control;
      currentSingle = undefined;
      planningCalls = 0;
      const response = await app.inject({
        method: 'POST',
        url: '/api/chat',
        headers: { host: 'eval.shopcare.test', origin: 'http://eval.shopcare.test' },
        payload: { question: control.question, policyResponseVersion: 2 }
      });
      const { status } = response.json() as { status?: string };
      const plan = observePlan(
        'single_control',
        'single',
        traceIdOf(response.headers as Record<string, unknown>),
        response.statusCode === 200 && (status === 'answered' || status === 'insufficient_evidence'),
        status === 'multi_policy'
      );
      return { plan, status: String(status ?? 'missing') };
    },
    callCounts: () => ({ ...calls }),
    observations: () => observations,
    close: () => app.close()
  };
}

/** 在固定样例和替身上跑一轮复评；返回可直接落盘的结构化报告。 */
export async function runMultiEvaluation(
  dataset: MultiDataset,
  options: { subset?: 'dev' | 'holdout' | 'all' } = {}
): Promise<MultiEvaluationReport> {
  const subset = options.subset ?? 'all';
  const selected = dataset.cases.filter(
    (testCase) => subset === 'all' || testCase.subset === subset
  );
  const runtime = createMultiEvaluationRuntime();
  const rounds: RoundResult[] = [];
  const singleLatencies: number[] = [];
  try {
    for (const testCase of selected) {
      const { round } = await runtime.runCase(testCase);
      rounds.push(round);
      // 同一 C 配置下的单问基线：固定题集、固定替身，不做第二轮模型调用。
      for (let index = 0; index < testCase.baselineQuestions.length; index += 1) {
        const baseline = await runtime.runBaseline(testCase, index);
        singleLatencies.push(baseline.latencyMs);
      }
    }
    for (const control of dataset.singleControls ?? []) {
      if (subset !== 'all' && control.subset !== subset) continue;
      await runtime.runControl(control);
    }
  } finally {
    await runtime.close();
  }
  const calls = runtime.callCounts();
  const observations = runtime.observations();
  const summary = aggregateMultiEvaluation({ rounds, calls, observations, singleLatencies });

  return {
    version: 'multi-eval-v1',
    mode: 'local-fixture',
    config: {
      answerChain: 'simplified',
      strategy: 'rrf-rerank',
      multiPolicyEnabled: true,
      corpusVersion: FAQ_CORPUS_VERSION
    },
    subset,
    cases: rounds.length,
    ...summary,
    rounds
  };
}

export interface MultiAggregateSummary {
  metrics: MultiEvaluationReport['metrics'];
  calls: MultiEvaluationReport['calls'];
  latencyMs: MultiEvaluationReport['latencyMs'];
  planning: MultiEvaluationReport['planning'];
  fixtureThresholdsMet: boolean;
  releaseDecision: 'hold';
}

/**
 * 由逐轮证据、调用计数与策略观测聚合旧口径指标；旧脚本报告与 Promptfoo 报告共用，
 * 保证分子分母、调用分类与拆分可信度统计只有一份定义。
 */
export function aggregateMultiEvaluation(input: {
  rounds: readonly RoundResult[];
  calls: MultiCallCounts;
  observations: readonly PolicyPlanObservation[];
  singleLatencies: readonly number[];
}): MultiAggregateSummary {
  const { rounds, calls, observations, singleLatencies } = input;
  const allItems = rounds.flatMap((round) => round.items);
  const answerItems = allItems.filter((item) => item.expectation === 'answered');
  const noAnswerItems = allItems.filter((item) => item.expectation === 'no_answer');
  // 冻结分母：只取重排预算内的前五条；无重排适配器时如实按降级名单前五条计算。
  const retentionDenominator = allItems.filter((item) =>
    hasCorrectClause(item.retrievedCandidates.slice(0, 5), expectedEvidence(item)));
  const retentionNumerator = retentionDenominator.filter((item) =>
    hasCorrectClause(item.modelInputCandidates, expectedEvidence(item)));
  const metrics = {
    evidenceRetention: ratio(retentionNumerator.length, retentionDenominator.length),
    itemCitationAccuracy: ratio(
      answerItems.filter(
        (item) =>
          typeof item.evidenceId === 'string' &&
          expectedEvidence(item).includes(item.evidenceId)
      ).length,
      answerItems.length
    ),
    roundPassRate: ratio(rounds.filter((round) => round.passed).length, rounds.length),
    noAnswerFalseAnswerRate: ratio(
      noAnswerItems.filter((item) => item.actualStatus === 'answered').length,
      noAnswerItems.length
    )
  };
  const fixtureThresholdsMet =
    toNumber(metrics.itemCitationAccuracy) >= 0.9 &&
    toNumber(metrics.roundPassRate) >= 0.8 &&
    toNumber(metrics.noAnswerFalseAnswerRate) <= 0.05;
  return {
    metrics,
    calls,
    latencyMs: {
      multiFirstTokenP95: p95(allItems.map((item) => item.firstTokenMs)),
      multiEndToEndP95: p95(rounds.map((round) => round.latencyMs)),
      singleEndToEndP95: p95(singleLatencies)
    },
    planning: summarizePlanning(observations),
    fixtureThresholdsMet,
    releaseDecision: 'hold'
  };
}

function expectedEvidence(item: ItemResult): string[] {
  return item.expectedEvidenceIds;
}

function toNumber(metric: RatioMetric): number {
  return metric.value === 'N/A' ? 0 : Number(metric.value);
}

/** 生成中文报告；不写问句、正文或客户信息。 */
export function formatMultiReport(report: MultiEvaluationReport): string {
  const metric = (label: string, value: RatioMetric) =>
    `| ${label} | ${value.numerator}/${value.denominator} | ${value.value} |`;
  return [
    '# 双诉求政策问答复评',
    '',
    `- 模式：${report.mode}（固定样例 + 模型替身，不代表真实模型质量）`,
    `- 子集：${report.subset}；用例数：${report.cases}`,
    `- 配置：${report.config.answerChain} / ${report.config.strategy} / 多诉求开启`,
    '- 本报告使用固定样例与替身，真实模型质量和发布判断见独立验收记录。',
    '',
    '| 指标 | 分子/分母 | 结果 |',
    '| --- | --- | --- |',
    metric('入模证据保留率', report.metrics.evidenceRetention),
    metric('子项引用正确率', report.metrics.itemCitationAccuracy),
    metric('整轮通过率', report.metrics.roundPassRate),
    metric('无答案误答率', report.metrics.noAnswerFalseAnswerRate),
    '',
    `- 分类调用：整轮 ${report.calls.multiClassifyCalls} 次，单问基线 ${report.calls.singleClassifyCalls} 次；整句回退生成 ${report.calls.fallbackGenerationCalls} 次`,
    `- 生成调用：双问 ${report.calls.multiGenerationCalls} 次，单问 ${report.calls.singleGenerationCalls} 次`,
    ...Object.entries(report.planning.groups).filter(([, group]) => group.cases > 0).flatMap(([name, group]) => {
      const reasons = Object.entries(group.planDetails).map(([reason, count]) => `${reason} ${count}`);
      return [
        `- ${name} ${group.cases} 题，分类一次 ${group.oneClassification}，模型数量判对 ${group.modelCountCorrect}，原文或计划无效 ${group.invalidPlans}，回落 ${group.fallbacks}，误拆 ${group.falseSplits}，漏拆 ${group.missedSplits}。`,
        ...(reasons.length > 0 ? [`  计划校验原因 ${reasons.join('、')}。`] : [])
      ];
    }),
    `- 拆分可信度缺测 ${report.planning.missingConfidence} 题。各分箱样本、均值与正确数见 JSON。`,
    `- 正文就绪 / 端到端 P95（双问）：${report.latencyMs.multiFirstTokenP95} / ${report.latencyMs.multiEndToEndP95} ms（正文一次性到达，两项计时相同）`,
    `- 策略替身达到参考线：${report.fixtureThresholdsMet ? '是' : '否'}。发布状态为 hold。`,
    ''
  ].join('\n');
}

export function writeMultiReport(report: MultiEvaluationReport, outputDir: string) {
  mkdirSync(resolve(outputDir), { recursive: true });
  const json = resolve(outputDir, 'multi-policy.json');
  const markdown = resolve(outputDir, 'multi-policy.md');
  writeFileSync(json, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  writeFileSync(markdown, formatMultiReport(report), 'utf8');
  return { json, markdown };
}

async function main() {
  const output = process.argv.find((arg) => arg.startsWith('--out='))?.slice('--out='.length)
    ?? 'reports/eval/multi-policy';
  const subsetArg = process.argv.find((arg) => arg.startsWith('--subset='))?.slice('--subset='.length)
    ?? 'all';
  const datasetArg = process.argv.find((arg) => arg.startsWith('--dataset='))?.slice('--dataset='.length)
    ?? DEFAULT_MULTI_DATASET;
  if (subsetArg !== 'all' && subsetArg !== 'dev' && subsetArg !== 'holdout') {
    throw new Error('--subset 只支持 all、dev 或 holdout。');
  }
  const dataset = readMultiDataset(datasetArg);
  const report = await runMultiEvaluation(dataset, { subset: subsetArg });
  const paths = writeMultiReport(report, output);
  process.stdout.write(`双诉求复评：${paths.markdown}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`双诉求复评失败：${message}\n`);
    process.exitCode = 1;
  });
}
