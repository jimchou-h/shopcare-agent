import type { FailureCategory } from './contracts.js';
import { POLICY_FAILURE_STAGES } from './diagnosis.js';

/**
 * 上下文改写 A/B/C 同题对照的纯汇总口径。
 *
 * 只做冻结口径的分子分母与配对统计，不执行任何问答、不外呼服务。
 * 未触发、降级与超时轮次一律留在原组原分母中，单列失败类别，不记成功也不移出分母。
 */

export type QueryGroup = 'A' | 'B' | 'C';
export const QUERY_GROUPS: readonly QueryGroup[] = ['A', 'B', 'C'];

export const STAGE_KEYS = [
  'oBm25',
  'oVector',
  'rBm25',
  'rVector',
  'fusedBeforeTruncation',
  'fusedTruncated',
  'finalRetrieval',
  'modelInput'
] as const;
export type StageKey = (typeof STAGE_KEYS)[number];

export const QUALITY_METRICS = [
  'completeAnswerAndCitations',
  'correctClarifyOrRefusal',
  'falseInheritance',
  'standaloneDegradation'
] as const;
export type QualityMetric = (typeof QUALITY_METRICS)[number];

export interface MetricCount {
  numerator: number;
  denominator: number;
}

export interface RatioMetric extends MetricCount {
  /** 空分母记 null（报告显示 N/A），不记 0。 */
  value: number | null;
}

export interface CallCounts {
  classify: number;
  generate: number;
  bm25Lists: number;
  vectorRequests: number;
  encodedQueries: number;
  rerankRequests: number;
  rerankCandidates: number;
}

export interface UsageCost {
  measured: boolean;
  inputTokens: number | null;
  outputTokens: number | null;
  verifiableCost: number | null;
  reason?: string;
}

export interface TimingRecord {
  e2eMs: number;
  /** 缺测记 null，不记零。 */
  retrievalMs: number | null;
  rerankMs: number | null;
  contextualRewriteMs: number | null;
  classifyMs: number | null;
  generateMs: number | null;
}

export interface TurnRecord {
  sampleId: string;
  category: string;
  subset: 'fixed_regression' | 'public_dev' | 'full_dialogue';
  entry: 'policy' | 'joint';
  question: string;
  targetTurn: boolean;
  targetClauseIds: string[];
  expectAnswered: boolean;
  expectedEvidenceIds: string[];
  keyFacts: string[];
  expectClarify: boolean;
  /** 预标禁止继承：不应沿用上轮维度或上轮已核验条款。 */
  noInheritance: boolean;
  /** 独立完整问法：A 答对的这类轮次构成退化分母。 */
  standalone: boolean;
  previousTopic: string | null;
  expectedRewrite: string | null;
  focusEffect: string;
  inheritedClauseIds: string[];
  assignedGroup: QueryGroup;
  /** 完整多轮对话未进入检索时记 route_not_observed，不伪造实际分组。 */
  actualGroup: QueryGroup | 'route_not_observed';
  skipReason?: string;
  degradationReason?: string;
  executed: boolean;
  /** 本轮是否进入检索并被 observeRoute 观测；false 表示未触发检索（业务分流/超时）。 */
  routeObserved?: boolean;
  status: string;
  evidenceIds: string[];
  keyFactsMatched: boolean;
  passed: boolean;
  failureCategory: FailureCategory | null;
  failureStage?: string;
  stages: Partial<Record<StageKey, string[]>>;
  calls: CallCounts;
  usage: UsageCost;
  timings: TimingRecord;
  degradations: string[];
  timeout: boolean;
}

export interface StageMetric {
  hitAt5: RatioMetric;
  mrrAt5: RatioMetric;
  /** 该阶段实际执行且有目标条款的轮数；与上面分母一致。 */
  denominator: number;
}

/** 引用精确度口径：只统计政策条款（faq-*）去重后的引用，商品出处不计入。 */
export interface CitationMetrics {
  /** 预标可答且有目标条款的已执行轮次为分母；最终首条引用命中任一目标条款为分子。 */
  targetFirstCitationHit: RatioMetric;
  /** 微平均：已作答预标可答轮次中，命中期望引用数 / 去重政策引用总数；无引用时记 N/A。 */
  citationPrecision: RatioMetric;
  /** 平均引用条款数：去重政策引用总数 / 已作答预标可答轮次；空分母记 N/A。 */
  averageCitedClauses: RatioMetric;
  /** 已作答预标可答轮次中含有非期望政策引用的轮次比例。 */
  extraCitationTurns: RatioMetric;
  /** 已作答预标可答轮次中没有任何政策引用的轮次比例。 */
  uncitedAnsweredTurns: RatioMetric;
}

/** 改写实际触发与跳过/降级原因：只统计服务端分到 B/C 的可执行轮次。 */
export interface RewriteUsageMetrics {
  eligibleTurns: number;
  triggeredTurns: number;
  triggerRate: RatioMetric;
  /** 已执行轮次的实际分组分布（含 A 与 route_not_observed）。 */
  actualGroups: Record<string, number>;
  /** 仅统计 B/C 分母轮次中的 contextual 跳过原因。 */
  skipReasons: Record<string, number>;
  /** 仅统计 B/C 分母轮次中的 contextual 降级原因。 */
  degradationReasons: Record<string, number>;
}

export interface GroupMetrics {
  group: QueryGroup;
  executed: number;
  targetTurns: number;
  /** 预标需生成且有目标的轮数。 */
  needGenerationWithTarget: MetricCount;
  stages: Record<StageKey, StageMetric>;
  quality: Record<QualityMetric, RatioMetric>;
  citations: CitationMetrics;
  rewrite: RewriteUsageMetrics;
  calls: CallCounts;
  /** 每轮分类/生成/精排请求上限核验。 */
  maxPerTurn: { classify: number; generate: number; rerankRequests: number };
  usage: UsageCost;
  latency: {
    e2eP95Ms: number;
    retrievalP95Ms: number | null;
    rerankP95Ms: number | null;
    contextualRewriteP95Ms: number | null;
    classifyP95Ms: number | null;
    generateP95Ms: number | null;
    /** P95 包含超时轮次；该字段单列超时轮数。 */
    timeoutCount: number;
  };
  degradations: Record<string, number>;
  failureCategories: Record<string, number>;
  failureStages: Record<string, MetricCount>;
}

export interface ClausePairEntry {
  sampleId: string;
  clauseIds: string[];
  stage: StageKey;
}

export interface PairedLoss {
  stage: StageKey;
  /** A 命中且 C 首次丢失的轮数与该阶段 A 命中轮数。 */
  aHitCLost: RatioMetric;
  /** A 未命中而 C 新增命中的轮数与 A 未命中轮数。 */
  aMissCGained: RatioMetric;
  lostTurns: ClausePairEntry[];
  gainedTurns: ClausePairEntry[];
}

export interface PairwiseQuality {
  from: QueryGroup;
  to: QueryGroup;
  metric: QualityMetric;
  fromMetric: RatioMetric;
  toMetric: RatioMetric;
  /** 正向指标：比例提升（to-from）；负向指标（误继承、独立问法退化）：比例下降（from-to）。 */
  delta: number | null;
  improvedTurns: number;
  degradedTurns: number;
  comparableTurns: number;
}

export interface AggregatedReport {
  version: string;
  subset: 'fixed_regression' | 'public_dev' | 'full_dialogue';
  aggregation: '同题逐组独立请求；未触发/降级/超时保留原分母';
  groups: Record<QueryGroup, GroupMetrics>;
  /** 按条款 ID 配对，按 StageKey 分别列出 A→C 与 A→B 丢失/新增。 */
  paired: {
    aToC: PairedLoss[];
    aToB: PairedLoss[];
    /** A 已命中而 C 首次丢失的最早阶段，按轮次列表。 */
    aHitCFirstLost: {
      ratio: RatioMetric;
      turns: ClausePairEntry[];
    };
  };
  pairwiseQuality: PairwiseQuality[];
  samples: TurnRecord[];
}

const PAIR_STAGES: readonly StageKey[] = [
  'fusedBeforeTruncation',
  'fusedTruncated',
  'finalRetrieval',
  'modelInput'
];

export function emptyCalls(): CallCounts {
  return {
    classify: 0,
    generate: 0,
    bm25Lists: 0,
    vectorRequests: 0,
    encodedQueries: 0,
    rerankRequests: 0,
    rerankCandidates: 0
  };
}

export function emptyTiming(): TimingRecord {
  return {
    e2eMs: 0,
    retrievalMs: null,
    rerankMs: null,
    contextualRewriteMs: null,
    classifyMs: null,
    generateMs: null
  };
}

export function ratioOf(numerator: number, denominator: number): RatioMetric {
  return {
    numerator,
    denominator,
    value: denominator === 0 ? null : Number((numerator / denominator).toFixed(4))
  };
}

export function p95(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1);
  return Number((sorted[Math.max(0, index)] ?? 0).toFixed(3));
}

function nullableP95(values: readonly (number | null)[]): number | null {
  const present = values.filter((value): value is number => value !== null);
  return present.length > 0 ? p95(present) : null;
}

/** 任一目标条款在前五命中记 1，首个目标倒数排名；未命中记 0。 */
function hitAndMrr(list: readonly string[], targets: readonly string[]): { hit: boolean; mrr: number } {
  const rank = list.findIndex((id) => targets.includes(id));
  if (rank < 0 || rank >= 5) return { hit: false, mrr: 0 };
  return { hit: true, mrr: 1 / (rank + 1) };
}

function isStageHit(list: readonly string[] | undefined, targets: readonly string[], stage: StageKey): boolean {
  if (!list) return false;
  if (stage === 'modelInput') return targets.some((id) => list.includes(id));
  return hitAndMrr(list, targets).hit;
}

function completeAndCited(record: TurnRecord): boolean {
  return (
    record.status === 'answered' &&
    record.expectedEvidenceIds.every((id) => record.evidenceIds.includes(id)) &&
    record.keyFactsMatched
  );
}

function correctClarify(record: TurnRecord): boolean {
  return record.status === 'insufficient_evidence' && !record.timeout;
}

function falseInheritance(record: TurnRecord): boolean {
  const contextInjected = ['B', 'C'].includes(record.actualGroup) && !record.skipReason && !record.degradationReason;
  const inheritedWrongCitation =
    record.status === 'answered' &&
    record.inheritedClauseIds.some(
      (id) => record.evidenceIds.includes(id) && !record.expectedEvidenceIds.includes(id)
    );
  return contextInjected || inheritedWrongCitation;
}

/** 分子只统计分母集合内的轮次，避免分子大于分母。 */
function qualityBoolean(record: TurnRecord, metric: QualityMetric, standaloneIds: ReadonlySet<string>): boolean {
  switch (metric) {
    case 'completeAnswerAndCitations':
      return record.expectAnswered && completeAndCited(record);
    case 'correctClarifyOrRefusal':
      return record.expectClarify && correctClarify(record);
    case 'falseInheritance':
      return record.noInheritance && falseInheritance(record);
    case 'standaloneDegradation':
      return standaloneIds.has(record.sampleId) && !completeAndCited(record);
  }
}

function inQualityDenominator(record: TurnRecord, metric: QualityMetric, standaloneIds: ReadonlySet<string>): boolean {
  switch (metric) {
    case 'completeAnswerAndCitations':
      return record.expectAnswered;
    case 'correctClarifyOrRefusal':
      return record.expectClarify;
    case 'falseInheritance':
      return record.noInheritance;
    case 'standaloneDegradation':
      return standaloneIds.has(record.sampleId);
  }
}

function qualityDenominator(records: readonly TurnRecord[], metric: QualityMetric, standaloneIds: ReadonlySet<string>): number {
  return records.filter((record) => inQualityDenominator(record, metric, standaloneIds)).length;
}

/** 只统计政策条款 ID；同一轮重复出现同一出处只算一次引用。 */
export function uniquePolicyCitations(record: TurnRecord): string[] {
  return [...new Set(record.evidenceIds.filter((id) => id.startsWith('faq-')))];
}

/** 首条引用命中率与引用精确度；分母为空时返回 N/A，不记 0。 */
export function computeCitationMetrics(records: readonly TurnRecord[]): CitationMetrics {
  const targetTurns = records.filter(
    (record) => record.executed && record.expectAnswered && record.targetClauseIds.length > 0
  );
  let firstHits = 0;
  for (const record of targetTurns) {
    const first = record.evidenceIds[0];
    if (record.status === 'answered' && first !== undefined && record.targetClauseIds.includes(first)) {
      firstHits += 1;
    }
  }
  const answeredTurns = records.filter(
    (record) => record.executed && record.expectAnswered && record.status === 'answered'
  );
  let citedTotal = 0;
  let matchedTotal = 0;
  let extraTurns = 0;
  let uncitedTurns = 0;
  for (const record of answeredTurns) {
    const cited = uniquePolicyCitations(record);
    if (cited.length === 0) {
      uncitedTurns += 1;
      continue;
    }
    const expected = new Set(record.expectedEvidenceIds);
    const matched = cited.filter((id) => expected.has(id)).length;
    citedTotal += cited.length;
    matchedTotal += matched;
    if (matched < cited.length) extraTurns += 1;
  }
  return {
    targetFirstCitationHit: ratioOf(firstHits, targetTurns.length),
    citationPrecision: ratioOf(matchedTotal, citedTotal),
    averageCitedClauses: ratioOf(citedTotal, answeredTurns.length),
    extraCitationTurns: ratioOf(extraTurns, answeredTurns.length),
    uncitedAnsweredTurns: ratioOf(uncitedTurns, answeredTurns.length)
  };
}

/** B/C 分组的实际改写触发率与跳过/降级原因；A 组分母为 0 记 N/A。 */
export function computeRewriteUsage(records: readonly TurnRecord[]): RewriteUsageMetrics {
  const eligible = records.filter((record) => record.executed && record.assignedGroup !== 'A');
  let triggered = 0;
  const actualGroups: Record<string, number> = {};
  const skipReasons: Record<string, number> = {};
  const degradationReasons: Record<string, number> = {};
  for (const record of records) {
    if (!record.executed) continue;
    actualGroups[record.actualGroup] = (actualGroups[record.actualGroup] ?? 0) + 1;
  }
  for (const record of eligible) {
    if (record.actualGroup !== 'A' && record.actualGroup === record.assignedGroup) triggered += 1;
    if (record.skipReason) {
      skipReasons[record.skipReason] = (skipReasons[record.skipReason] ?? 0) + 1;
    }
    if (record.degradationReason) {
      degradationReasons[record.degradationReason] = (degradationReasons[record.degradationReason] ?? 0) + 1;
    }
  }
  return {
    eligibleTurns: eligible.length,
    triggeredTurns: triggered,
    triggerRate: ratioOf(triggered, eligible.length),
    actualGroups,
    skipReasons,
    degradationReasons
  };
}

/** 计算单组全部冻结指标；任何分母为 0 时返回 N/A，不填 0。 */
export function computeGroupMetrics(
  records: readonly TurnRecord[],
  group: QueryGroup,
  standaloneIds: ReadonlySet<string>
): GroupMetrics {
  const executedRecords = records.filter((record) => record.executed);
  const targetRecords = executedRecords.filter((record) => record.targetClauseIds.length > 0);
  const emptyStage = (): StageMetric => ({
    hitAt5: { numerator: 0, denominator: 0, value: null },
    mrrAt5: { numerator: 0, denominator: 0, value: null },
    denominator: 0
  });
  const stages: Record<StageKey, StageMetric> = {
    oBm25: emptyStage(),
    oVector: emptyStage(),
    rBm25: emptyStage(),
    rVector: emptyStage(),
    fusedBeforeTruncation: emptyStage(),
    fusedTruncated: emptyStage(),
    finalRetrieval: emptyStage(),
    modelInput: emptyStage()
  };
  for (const stage of STAGE_KEYS) {
    const withStage = targetRecords.filter((record) => record.stages[stage] !== undefined);
    let hit = 0;
    let mrr = 0;
    for (const record of withStage) {
      const result = hitAndMrr(record.stages[stage]!, record.targetClauseIds);
      if (result.hit) hit += 1;
      mrr += result.mrr;
    }
    stages[stage] = {
      hitAt5: ratioOf(hit, withStage.length),
      mrrAt5: ratioOf(Number(mrr.toFixed(4)), withStage.length),
      denominator: withStage.length
    };
  }

  const quality: Record<QualityMetric, RatioMetric> = {
    completeAnswerAndCitations: { numerator: 0, denominator: 0, value: null },
    correctClarifyOrRefusal: { numerator: 0, denominator: 0, value: null },
    falseInheritance: { numerator: 0, denominator: 0, value: null },
    standaloneDegradation: { numerator: 0, denominator: 0, value: null }
  };
  for (const metric of QUALITY_METRICS) {
    const denominator = qualityDenominator(executedRecords, metric, standaloneIds);
    const numerator = executedRecords.filter(
      (record) => qualityBoolean(record, metric, standaloneIds)
    ).length;
    quality[metric] = ratioOf(numerator, denominator);
  }

  const calls = emptyCalls();
  const degradations: Record<string, number> = {};
  const failureCategories: Record<string, number> = {};
  const failureStages: Record<string, MetricCount> = {};
  for (const stage of POLICY_FAILURE_STAGES) failureStages[stage] = { numerator: 0, denominator: 0 };
  for (const record of executedRecords) {
    calls.classify += record.calls.classify;
    calls.generate += record.calls.generate;
    calls.bm25Lists += record.calls.bm25Lists;
    calls.vectorRequests += record.calls.vectorRequests;
    calls.encodedQueries += record.calls.encodedQueries;
    calls.rerankRequests += record.calls.rerankRequests;
    calls.rerankCandidates += record.calls.rerankCandidates;
    for (const reason of record.degradations) {
      degradations[reason] = (degradations[reason] ?? 0) + 1;
    }
    const category = record.failureCategory ?? 'none';
    failureCategories[category] = (failureCategories[category] ?? 0) + 1;
    if (record.expectAnswered) {
      for (const stage of POLICY_FAILURE_STAGES) {
        failureStages[stage]!.denominator += 1;
        if (record.failureStage === stage) failureStages[stage]!.numerator += 1;
      }
    }
  }

  const allMeasured = executedRecords.length > 0 && executedRecords.every((record) => record.usage.measured);
  const usage: UsageCost = allMeasured
    ? {
        measured: true,
        inputTokens: executedRecords.reduce((sum, record) => sum + (record.usage.inputTokens ?? 0), 0),
        outputTokens: executedRecords.reduce((sum, record) => sum + (record.usage.outputTokens ?? 0), 0),
        verifiableCost: executedRecords.reduce((sum, record) => sum + (record.usage.verifiableCost ?? 0), 0)
      }
    : {
        measured: false,
        inputTokens: null,
        outputTokens: null,
        verifiableCost: null,
        reason: executedRecords[0]?.usage.reason ?? '实际用量与计费未测，不记零'
      };

  const needGenerationWithTarget = ratioOf(
    targetRecords.filter((record) => record.expectAnswered && record.stages.modelInput?.some((id) => record.targetClauseIds.includes(id))).length,
    targetRecords.filter((record) => record.expectAnswered).length
  );

  return {
    group,
    executed: executedRecords.length,
    targetTurns: targetRecords.length,
    needGenerationWithTarget,
    stages,
    quality,
    citations: computeCitationMetrics(executedRecords),
    rewrite: computeRewriteUsage(executedRecords),
    calls,
    maxPerTurn: {
      classify: Math.max(0, ...executedRecords.map((record) => record.calls.classify)),
      generate: Math.max(0, ...executedRecords.map((record) => record.calls.generate)),
      rerankRequests: Math.max(0, ...executedRecords.map((record) => record.calls.rerankRequests))
    },
    usage,
    latency: {
      e2eP95Ms: p95(executedRecords.map((record) => record.timings.e2eMs)),
      retrievalP95Ms: nullableP95(executedRecords.map((record) => record.timings.retrievalMs)),
      rerankP95Ms: nullableP95(executedRecords.map((record) => record.timings.rerankMs)),
      contextualRewriteP95Ms: nullableP95(executedRecords.map((record) => record.timings.contextualRewriteMs)),
      classifyP95Ms: nullableP95(executedRecords.map((record) => record.timings.classifyMs)),
      generateP95Ms: nullableP95(executedRecords.map((record) => record.timings.generateMs)),
      timeoutCount: executedRecords.filter((record) => record.timeout).length
    },
    degradations,
    failureCategories,
    failureStages
  };
}

function pairedLossForStage(
  recordsA: readonly TurnRecord[],
  recordsOther: readonly TurnRecord[],
  stage: StageKey
): PairedLoss {
  const otherBySample = new Map(recordsOther.map((record) => [record.sampleId, record]));
  const lostTurns: ClausePairEntry[] = [];
  const gainedTurns: ClausePairEntry[] = [];
  let aHit = 0;
  let aMiss = 0;
  for (const recordA of recordsA) {
    if (recordA.targetClauseIds.length === 0 || !recordA.executed) continue;
    const recordOther = otherBySample.get(recordA.sampleId);
    if (!recordOther || !recordOther.executed) continue;
    const hitA = isStageHit(recordA.stages[stage], recordA.targetClauseIds, stage);
    const hitOther = isStageHit(recordOther.stages[stage], recordOther.targetClauseIds, stage);
    if (hitA) {
      aHit += 1;
      if (!hitOther) {
        lostTurns.push({
          sampleId: recordA.sampleId,
          clauseIds: [...recordA.targetClauseIds],
          stage
        });
      }
    } else {
      aMiss += 1;
      if (hitOther) {
        gainedTurns.push({
          sampleId: recordA.sampleId,
          clauseIds: [...recordA.targetClauseIds],
          stage
        });
      }
    }
  }
  return {
    stage,
    aHitCLost: ratioOf(lostTurns.length, aHit),
    aMissCGained: ratioOf(gainedTurns.length, aMiss),
    lostTurns,
    gainedTurns
  };
}

/** A 命中而 C 首次丢失的最早阶段，按条款 ID 配对。 */
function firstLostTurns(
  recordsA: readonly TurnRecord[],
  recordsC: readonly TurnRecord[]
): { ratio: RatioMetric; turns: ClausePairEntry[] } {
  const cBySample = new Map(recordsC.map((record) => [record.sampleId, record]));
  let aHit = 0;
  const turns: ClausePairEntry[] = [];
  for (const recordA of recordsA) {
    if (recordA.targetClauseIds.length === 0 || !recordA.executed) continue;
    const recordC = cBySample.get(recordA.sampleId);
    if (!recordC || !recordC.executed) continue;
    const earliest = PAIR_STAGES.find(
      (stage) =>
        isStageHit(recordA.stages[stage], recordA.targetClauseIds, stage) &&
        !isStageHit(recordC.stages[stage], recordC.targetClauseIds, stage)
    );
    const hitAnyA = PAIR_STAGES.some(
      (stage) => isStageHit(recordA.stages[stage], recordA.targetClauseIds, stage)
    );
    if (hitAnyA) aHit += 1;
    if (earliest) {
      turns.push({ sampleId: recordA.sampleId, clauseIds: [...recordA.targetClauseIds], stage: earliest });
    }
  }
  return { ratio: ratioOf(turns.length, aHit), turns };
}

function pairQuality(
  from: QueryGroup,
  to: QueryGroup,
  metric: QualityMetric,
  recordsByGroup: Record<QueryGroup, readonly TurnRecord[]>,
  standaloneIds: ReadonlySet<string>
): PairwiseQuality {
  const fromMetric = computeGroupMetrics(recordsByGroup[from], from, standaloneIds).quality[metric];
  const toMetric = computeGroupMetrics(recordsByGroup[to], to, standaloneIds).quality[metric];
  const negative = metric === 'falseInheritance' || metric === 'standaloneDegradation';
  const delta =
    fromMetric.value === null || toMetric.value === null
      ? null
      : Number(((negative ? fromMetric.value - toMetric.value : toMetric.value - fromMetric.value)).toFixed(4));
  const fromById = new Map(recordsByGroup[from].map((record) => [record.sampleId, record]));
  let improvedTurns = 0;
  let degradedTurns = 0;
  let comparableTurns = 0;
  for (const recordTo of recordsByGroup[to]) {
    const recordFrom = fromById.get(recordTo.sampleId);
    if (!recordFrom || !recordFrom.executed || !recordTo.executed) continue;
    const valueFrom = qualityBoolean(recordFrom, metric, standaloneIds);
    const valueTo = qualityBoolean(recordTo, metric, standaloneIds);
    if (valueFrom === valueTo) continue;
    comparableTurns += 1;
    if (negative ? !valueTo : valueTo) improvedTurns += 1;
    else degradedTurns += 1;
  }
  return { from, to, metric, fromMetric, toMetric, delta, improvedTurns, degradedTurns, comparableTurns };
}

/** 由三组逐轮记录聚合出完整对照报告；输入记录顺序不影响结果。 */
export function aggregateContextualComparison(input: {
  version: string;
  subset: 'fixed_regression' | 'public_dev' | 'full_dialogue';
  recordsByGroup: Record<QueryGroup, readonly TurnRecord[]>;
}): AggregatedReport {
  const aRecords = input.recordsByGroup.A;
  // 独立问法退化分母只取 A 答对的独立问法轮次，三组共用同一集合。
  const standaloneIds = new Set(
    aRecords
      .filter((record) => record.executed && record.standalone && completeAndCited(record))
      .map((record) => record.sampleId)
  );
  const groups: Record<QueryGroup, GroupMetrics> = {
    A: computeGroupMetrics(input.recordsByGroup.A, 'A', standaloneIds),
    B: computeGroupMetrics(input.recordsByGroup.B, 'B', standaloneIds),
    C: computeGroupMetrics(input.recordsByGroup.C, 'C', standaloneIds)
  };
  const pairwiseQuality: PairwiseQuality[] = [];
  for (const [from, to] of [['A', 'B'], ['A', 'C'], ['B', 'C']] as const) {
    for (const metric of QUALITY_METRICS) {
      pairwiseQuality.push(pairQuality(from, to, metric, input.recordsByGroup, standaloneIds));
    }
  }
  return {
    version: input.version,
    subset: input.subset,
    aggregation: '同题逐组独立请求；未触发/降级/超时保留原分母',
    groups,
    paired: {
      aToC: PAIR_STAGES.map((stage) => pairedLossForStage(aRecords, input.recordsByGroup.C, stage)),
      aToB: PAIR_STAGES.map((stage) => pairedLossForStage(aRecords, input.recordsByGroup.B, stage)),
      aHitCFirstLost: firstLostTurns(aRecords, input.recordsByGroup.C)
    },
    pairwiseQuality,
    samples: aRecords.map((record) => record)
  };
}
