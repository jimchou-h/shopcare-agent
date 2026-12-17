import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  nearestRank,
  VECTOR_ARMS,
  VECTOR_INDEX_SOURCES,
  VECTOR_PATH_CAUSES,
  VECTOR_PHASES,
  type FrozenConfig,
  type MetricCount,
  type PairingIntegrity,
  type PathCause,
  type PolicyVectorAdoptionReport,
  type PolicyVectorDataset,
  type VectorArm,
  type VectorIndexSource,
  type VectorObservation,
  type VectorPhase
} from './policy-vector-eval-contracts.js';

/**
 * 配对聚合：只接收已过 schema 的脱敏观测，按阶段与分组累加。
 *
 * 关键口径：
 * - 整轮分母含错误与超时（用实际截止耗时）；跳过样本单列，不计时。
 * - 检索耗时缺测留空并单列，不补零；首段只对有正文的响应计时。
 * - 只有 retrieval 路径且未降级、无错误超时、有首段的轮次计入提速样本。
 */
const CANDIDATE_BUDGET = 5;

function metric(numerator: number, denominator: number): MetricCount {
  return {
    numerator,
    denominator,
    value: denominator === 0 ? null : Number((numerator / denominator).toFixed(4))
  };
}

function emptyPathCauses(): Record<PathCause, number> {
  return Object.fromEntries(VECTOR_PATH_CAUSES.map((cause) => [cause, 0])) as Record<PathCause, number>;
}

function emptyIndexSources(): Record<VectorIndexSource, number> {
  return Object.fromEntries(
    VECTOR_INDEX_SOURCES.map((source) => [source, 0])
  ) as Record<VectorIndexSource, number>;
}

export interface ArmPhaseStats {
  /** 完整分母：本组本阶段全部观测，含错误、超时与跳过。 */
  sampleCount: number;
  executed: number;
  skipped: number;
  errors: number;
  timeouts: number;
  degraded: number;
  turn: { p50Ms: number | null; p95Ms: number | null; denominator: number };
  retrieval: { p50Ms: number | null; p95Ms: number | null; denominator: number; missingCount: number };
  firstDelta: {
    p95Ms: number | null;
    denominator: number;
    missingCount: number;
    missingReasons: Record<string, number>;
  };
  hitAt5PreRerank: MetricCount;
  hitAt5PostRerank: MetricCount;
  necessaryClauseInModel: MetricCount;
  citationCorrectness: MetricCount;
  missingCitation: number;
  turnPassRate: MetricCount;
  noBasisFalseAnswer: MetricCount;
  documentEncodeCalls: number;
  queryEncodeCalls: number;
  validIndexTurns: number;
  validIndexDocumentCalls: number;
  validIndexQueryOneCalls: number;
  indexSources: Record<VectorIndexSource, number>;
  pathCauses: Record<PathCause, number>;
  /** 可进入配对提速比较的轮次数。 */
  speedupEligible: number;
  /** 被缓存/降级/绕过/漏答/缺首段排除的轮次占比。 */
  excludedRatio: number;
  criticalIssues: number;
}

export interface PairingStats {
  totalPairs: number;
  comparedPairs: number;
  turn: { faster: number; equal: number; slower: number; diffs: number[] };
  retrieval: {
    faster: number;
    equal: number;
    slower: number;
    diffs: number[];
    /** 双方都有检索耗时的同题交集 P95，避免按各臂独立分布互相掩盖。 */
    p95A: number | null;
    p95B: number | null;
    denominator: number;
  };
  /** 双方都有首段的同题交集 P95：首段增幅必须按这批样本判定。 */
  firstDelta: { p95A: number | null; p95B: number | null; denominator: number };
  determinism: { pairs: number; consistent: boolean };
  /** 配对完整性计数，全部是数字，不含题集原文。 */
  integrity: PairingIntegrity;
}

export interface PolicyVectorComparison {
  schemaVersion: '1.0';
  phases: readonly VectorPhase[];
  arms: readonly VectorArm[];
  run: {
    id: string;
    startedAt: string;
    frozen: FrozenConfig;
    build: PolicyVectorDataset['build'];
    load: PolicyVectorDataset['load'];
    totalObservations: number;
    configDifferences: string[];
    comparable: boolean;
  };
  stats: Record<VectorPhase, Record<VectorArm, ArmPhaseStats>>;
  pairing: PairingStats;
}

export interface PolicyVectorComparisonOptions {
  dataset: PolicyVectorDataset;
  /** 额外冻结差异；与数据集内的差异合并，非空即不可直接用于发布判断。 */
  configDifferences?: readonly string[];
  now?: () => number;
}

function emptyStats(): ArmPhaseStats {
  return {
    sampleCount: 0,
    executed: 0,
    skipped: 0,
    errors: 0,
    timeouts: 0,
    degraded: 0,
    turn: { p50Ms: null, p95Ms: null, denominator: 0 },
    retrieval: { p50Ms: null, p95Ms: null, denominator: 0, missingCount: 0 },
    firstDelta: { p95Ms: null, denominator: 0, missingCount: 0, missingReasons: {} },
    hitAt5PreRerank: metric(0, 0),
    hitAt5PostRerank: metric(0, 0),
    necessaryClauseInModel: metric(0, 0),
    citationCorrectness: metric(0, 0),
    missingCitation: 0,
    turnPassRate: metric(0, 0),
    noBasisFalseAnswer: metric(0, 0),
    documentEncodeCalls: 0,
    queryEncodeCalls: 0,
    validIndexTurns: 0,
    validIndexDocumentCalls: 0,
    validIndexQueryOneCalls: 0,
    indexSources: emptyIndexSources(),
    pathCauses: emptyPathCauses(),
    speedupEligible: 0,
    excludedRatio: 0,
    criticalIssues: 0
  };
}

/** 是否计入提速样本：真实向量路径、未降级、无错误超时、且有首段正文计时。 */
function speedupEligible(item: VectorObservation): boolean {
  return (
    !item.skipped &&
    !item.degraded &&
    !item.error &&
    !item.timeout &&
    item.pathCause === 'retrieval' &&
    item.firstDeltaMs !== null
  );
}

function hitAt5(item: VectorObservation, ids: readonly string[]): boolean {
  return item.targetPolicyIds.some((id) => ids.slice(0, CANDIDATE_BUDGET).includes(id));
}

function addObservation(stats: ArmPhaseStats, item: VectorObservation): void {
  stats.sampleCount += 1;
  stats.indexSources[item.indexSource] += 1;

  // 缺测统计包含跳过样本：漏样本同样没有检索耗时和首段，必须如实计入缺失，
  // 不能靠"少一个人"抬高命中或提速。
  if (item.retrievalMs !== null) stats.retrieval.denominator += 1;
  else stats.retrieval.missingCount += 1;
  if (item.firstDeltaMs !== null) stats.firstDelta.denominator += 1;
  else {
    stats.firstDelta.missingCount += 1;
    const reason = item.firstDeltaMissingReason ?? 'unknown';
    stats.firstDelta.missingReasons[reason] = (stats.firstDelta.missingReasons[reason] ?? 0) + 1;
  }

  if (item.skipped) {
    stats.skipped += 1;
    // 漏样本按未通过计入完整分母，命中也不给分，不能靠少一个人制造假通过。
    stats.turnPassRate.denominator += 1;
    if (item.hasEvidence) {
      stats.hitAt5PreRerank.denominator += 1;
      stats.hitAt5PostRerank.denominator += 1;
    }
    return;
  }
  stats.executed += 1;
  if (item.error) stats.errors += 1;
  if (item.timeout) stats.timeouts += 1;
  if (item.degraded) stats.degraded += 1;
  if (item.criticalIssue !== 'none') stats.criticalIssues += 1;

  if (item.turnMs !== null) stats.turn.denominator += 1;

  stats.pathCauses[item.pathCause] += 1;
  if (speedupEligible(item)) stats.speedupEligible += 1;

  // 只有真实走向量检索的轮次才核对编码调用；缓存/降级/绕过不冒充向量样本。
  if (item.indexSource === 'snapshot' && !item.degraded && item.pathCause === 'retrieval') {
    stats.validIndexTurns += 1;
    stats.validIndexDocumentCalls += item.documentEncodeCalls;
    if (item.queryEncodeCalls === 1) stats.validIndexQueryOneCalls += 1;
  }
  stats.documentEncodeCalls += item.documentEncodeCalls;
  stats.queryEncodeCalls += item.queryEncodeCalls;

  if (item.hasEvidence) {
    if (hitAt5(item, item.preRerankIds)) stats.hitAt5PreRerank.numerator += 1;
    stats.hitAt5PreRerank.denominator += 1;
    if (hitAt5(item, item.postRerankIds)) stats.hitAt5PostRerank.numerator += 1;
    stats.hitAt5PostRerank.denominator += 1;

    const necessary = new Set(item.necessaryClauseIds);
    stats.necessaryClauseInModel.denominator += necessary.size;
    for (const id of new Set(item.modelInputIds)) {
      if (necessary.has(id)) stats.necessaryClauseInModel.numerator += 1;
    }
  }

  if (item.citationMade) {
    stats.citationCorrectness.denominator += 1;
    if (item.citationCorrect) stats.citationCorrectness.numerator += 1;
  } else if (item.hasEvidence) {
    stats.missingCitation += 1;
  }

  stats.turnPassRate.denominator += 1;
  if (item.turnPassed) stats.turnPassRate.numerator += 1;
  if (item.noBasis) {
    stats.noBasisFalseAnswer.denominator += 1;
    if (item.falseAnswered) stats.noBasisFalseAnswer.numerator += 1;
  }
}

function finishStats(stats: ArmPhaseStats, source: readonly VectorObservation[], p50: number, p95: number): void {
  const turns = source.filter((item) => !item.skipped && item.turnMs !== null).map((item) => item.turnMs!);
  const retrievals = source
    .filter((item) => !item.skipped && item.retrievalMs !== null)
    .map((item) => item.retrievalMs!);
  const deltas = source
    .filter((item) => !item.skipped && item.firstDeltaMs !== null)
    .map((item) => item.firstDeltaMs!);
  stats.turn.p50Ms = nearestRank(turns, p50);
  stats.turn.p95Ms = nearestRank(turns, p95);
  stats.retrieval.p50Ms = nearestRank(retrievals, p50);
  stats.retrieval.p95Ms = nearestRank(retrievals, p95);
  stats.firstDelta.p95Ms = nearestRank(deltas, p95);
  for (const value of [
    stats.hitAt5PreRerank,
    stats.hitAt5PostRerank,
    stats.necessaryClauseInModel,
    stats.citationCorrectness,
    stats.turnPassRate,
    stats.noBasisFalseAnswer
  ]) {
    value.value = value.denominator === 0 ? null : Number((value.numerator / value.denominator).toFixed(4));
  }
  stats.excludedRatio =
    stats.sampleCount === 0
      ? 0
      : Number(((stats.sampleCount - stats.speedupEligible) / stats.sampleCount).toFixed(4));
}

function diffSummary(left: readonly number[], right: readonly number[]) {
  const result = { faster: 0, equal: 0, slower: 0, diffs: [] as number[] };
  for (let index = 0; index < left.length; index += 1) {
    const diff = Number((right[index]! - left[index]!).toFixed(3));
    result.diffs.push(diff);
    if (diff < 0) result.faster += 1;
    else if (diff > 0) result.slower += 1;
    else result.equal += 1;
  }
  return result;
}

function sameIds(left: readonly string[], right: readonly string[]): boolean {
  return JSON.stringify([...left]) === JSON.stringify([...right]);
}

function computePairing(
  byKey: Map<string, Partial<Record<VectorArm, VectorObservation>>>,
  p95: number
): PairingStats {
  const integrity: PairingStats['integrity'] = {
    pairedCount: 0,
    pairedSampleIds: 0,
    eligiblePairs: 0,
    unpairedA: 0,
    unpairedB: 0,
    steadyPairs: 0,
    memoryPairs: 0,
    retrievalMissingEligibleA: 0,
    retrievalMissingEligibleB: 0
  };
  const pairing: PairingStats = {
    totalPairs: 0,
    comparedPairs: 0,
    turn: { faster: 0, equal: 0, slower: 0, diffs: [] },
    retrieval: {
      faster: 0,
      equal: 0,
      slower: 0,
      diffs: [],
      p95A: null,
      p95B: null,
      denominator: 0
    },
    firstDelta: { p95A: null, p95B: null, denominator: 0 },
    determinism: { pairs: 0, consistent: true },
    integrity
  };
  const turnA: number[] = [];
  const turnB: number[] = [];
  const retrievalA: number[] = [];
  const retrievalB: number[] = [];
  const firstDeltaA: number[] = [];
  const firstDeltaB: number[] = [];

  for (const [key, pair] of byKey) {
    const a = pair.A;
    const b = pair.B;
    if (!a || !b) {
      // 单边缺失按漏样本处理，不配对、不计入提速证据；只记计数，不记题集原文。
      if (a) integrity.unpairedA += 1;
      if (b) integrity.unpairedB += 1;
      continue;
    }
    pairing.totalPairs += 1;
    integrity.pairedCount += 1;
    integrity.pairedSampleIds += 1;
    if (key.startsWith('steady:')) integrity.steadyPairs += 1;
    if (key.startsWith('memory:')) integrity.memoryPairs += 1;
    if (a.fixedVectorCheck && b.fixedVectorCheck) {
      pairing.determinism.pairs += 1;
      const consistent =
        sameIds(a.preRerankIds, b.preRerankIds) &&
        sameIds(a.postRerankIds, b.postRerankIds) &&
        sameIds(a.modelInputIds, b.modelInputIds);
      if (!consistent) pairing.determinism.consistent = false;
    }
    // 双方都走 retrieval、未降级、无错误超时、都有首段的同题交集才算可比样本。
    if (!speedupEligible(a) || !speedupEligible(b)) {
      continue;
    }
    pairing.comparedPairs += 1;
    integrity.eligiblePairs += 1;
    turnA.push(a.turnMs!);
    turnB.push(b.turnMs!);
    firstDeltaA.push(a.firstDeltaMs!);
    firstDeltaB.push(b.firstDeltaMs!);
    // 任一侧缺预标检索耗时就记为缺测，不能靠另一侧的分布掩盖。
    if (a.retrievalMs === null) integrity.retrievalMissingEligibleA += 1;
    if (b.retrievalMs === null) integrity.retrievalMissingEligibleB += 1;
    if (a.retrievalMs !== null && b.retrievalMs !== null) {
      retrievalA.push(a.retrievalMs);
      retrievalB.push(b.retrievalMs);
    }
  }
  pairing.turn = diffSummary(turnA, turnB);
  const retrievalDiff = diffSummary(retrievalA, retrievalB);
  pairing.retrieval = {
    ...retrievalDiff,
    p95A: nearestRank(retrievalA, p95),
    p95B: nearestRank(retrievalB, p95),
    denominator: retrievalA.length
  };
  pairing.firstDelta = {
    p95A: nearestRank(firstDeltaA, p95),
    p95B: nearestRank(firstDeltaB, p95),
    denominator: firstDeltaA.length
  };
  // 未做固定向量一致性检查时不能声称一致。
  if (pairing.determinism.pairs === 0) pairing.determinism.consistent = false;
  return pairing;
}

/** 运行配对聚合；数据集已由 schema 校验，这里只做汇总。 */
export function runPolicyVectorComparison(
  options: PolicyVectorComparisonOptions
): PolicyVectorComparison {
  const { dataset } = options;
  const now = options.now ?? Date.now;
  const p50 = dataset.frozen.p.p50;
  const p95 = dataset.frozen.p.p95;
  const configDifferences = [
    ...dataset.configDifferences,
    ...(options.configDifferences ?? [])
  ];

  const stats = Object.fromEntries(
    VECTOR_PHASES.map((phase) => [
      phase,
      Object.fromEntries(VECTOR_ARMS.map((arm) => [arm, emptyStats()])) as Record<VectorArm, ArmPhaseStats>
    ])
  ) as Record<VectorPhase, Record<VectorArm, ArmPhaseStats>>;
  const grouped = Object.fromEntries(
    VECTOR_PHASES.map((phase) => [
      phase,
      Object.fromEntries(VECTOR_ARMS.map((arm) => [arm, [] as VectorObservation[]])) as Record<
        VectorArm,
        VectorObservation[]
      >
    ])
  ) as Record<VectorPhase, Record<VectorArm, VectorObservation[]>>;
  const byKey = new Map<string, Partial<Record<VectorArm, VectorObservation>>>();

  for (const item of dataset.observations) {
    addObservation(stats[item.phase][item.arm], item);
    grouped[item.phase][item.arm].push(item);
    const key = `${item.phase}:${item.sampleId}`;
    const entry = byKey.get(key) ?? {};
    entry[item.arm] = item;
    byKey.set(key, entry);
  }

  for (const phase of VECTOR_PHASES) {
    for (const arm of VECTOR_ARMS) {
      finishStats(stats[phase][arm], grouped[phase][arm], p50, p95);
    }
  }

  return {
    schemaVersion: '1.0',
    phases: VECTOR_PHASES,
    arms: VECTOR_ARMS,
    run: {
      id: `pv-${new Date(now()).toISOString().replace(/[:.]/gu, '-')}`,
      startedAt: new Date(now()).toISOString(),
      frozen: dataset.frozen,
      build: dataset.build,
      load: dataset.load,
      totalObservations: dataset.observations.length,
      configDifferences,
      comparable: configDifferences.length === 0
    },
    stats,
    pairing: computePairing(byKey, p95)
  };
}

/** 从聚合比较抽取采用判据输入；只搬运聚合数字，不带任何题集原文。 */
export function buildAdoptionReport(
  comparison: PolicyVectorComparison,
  reportId: string
): PolicyVectorAdoptionReport {
  const { A, B } = comparison.stats.steady;
  const memoryA = comparison.stats.memory.A;
  const memoryB = comparison.stats.memory.B;
  return {
    schemaVersion: '1.0',
    reportId,
    generationMode: comparison.run.frozen.generationMode,
    evaluationSet: comparison.run.frozen.evaluationSet,
    configDifferences: comparison.run.configDifferences,
    determinism: comparison.pairing.determinism,
    pairing: comparison.pairing.integrity,
    calls: {
      validIndexTurnsB: B.validIndexTurns,
      documentEncodeCallsB: B.validIndexDocumentCalls,
      queryOneCallsB: B.validIndexQueryOneCalls
    },
    quality: {
      hitAt5PreRerank: { a: A.hitAt5PreRerank, b: B.hitAt5PreRerank },
      hitAt5PostRerank: { a: A.hitAt5PostRerank, b: B.hitAt5PostRerank },
      necessaryClauseInModel: { a: A.necessaryClauseInModel, b: B.necessaryClauseInModel },
      citationCorrectness: { a: A.citationCorrectness, b: B.citationCorrectness },
      turnPassRate: { a: A.turnPassRate, b: B.turnPassRate },
      noBasisFalseAnswer: { a: A.noBasisFalseAnswer, b: B.noBasisFalseAnswer },
      criticalIssuesB: B.criticalIssues,
      // Memory 保护组违规必须计入，任何一项跨访客/越权都是硬拒绝。
      memoryCriticalIssuesB: memoryB.criticalIssues
    },
    recall: {
      // 检索 P95 用双方都有检索耗时的同题交集，避免各臂独立分布互相掩盖。
      p95A: comparison.pairing.retrieval.p95A,
      p95B: comparison.pairing.retrieval.p95B,
      denominatorA: comparison.pairing.retrieval.denominator,
      denominatorB: comparison.pairing.retrieval.denominator,
      missingA: A.retrieval.missingCount,
      missingB: B.retrieval.missingCount,
      missingEligibleA: comparison.pairing.integrity.retrievalMissingEligibleA,
      missingEligibleB: comparison.pairing.integrity.retrievalMissingEligibleB,
      degradedA: A.degraded,
      degradedB: B.degraded,
      bypassA: A.pathCauses.bypass + A.pathCauses.cache,
      bypassB: B.pathCauses.bypass + B.pathCauses.cache,
      timeoutsA: A.timeouts,
      timeoutsB: B.timeouts,
      eligibleA: A.speedupEligible,
      eligibleB: B.speedupEligible
    },
    experience: {
      turnP95A: A.turn.p95Ms,
      turnP95B: B.turn.p95Ms,
      turnDenominatorA: A.turn.denominator,
      turnDenominatorB: B.turn.denominator,
      // 首段 P95 用双方都有首段的同题交集重算；原分组独立分布会掩盖同题劣化。
      firstDeltaP95A: comparison.pairing.firstDelta.p95A,
      firstDeltaP95B: comparison.pairing.firstDelta.p95B,
      firstDeltaDenominatorA: comparison.pairing.firstDelta.denominator,
      firstDeltaDenominatorB: comparison.pairing.firstDelta.denominator,
      firstDeltaMissingA: A.firstDelta.missingCount,
      firstDeltaMissingB: B.firstDelta.missingCount,
      memoryTurnP95A: memoryA.turn.p95Ms,
      memoryTurnP95B: memoryB.turn.p95Ms,
      memoryDenominatorA: memoryA.turn.denominator,
      memoryDenominatorB: memoryB.turn.denominator
    }
  };
}

function ratio(metricValue: MetricCount): string {
  return metricValue.value === null
    ? `N/A (0/${metricValue.denominator})`
    : `${(metricValue.value * 100).toFixed(1)}% (${metricValue.numerator}/${metricValue.denominator})`;
}

function nullableMs(value: number | null): string {
  return value === null ? 'N/A' : String(value);
}

function frozenValue(value: string | null): string {
  return value === null ? '待真机前填写' : value;
}

/** 报告只由聚合数据生成，不含问句、正文、向量或凭证。 */
export function formatPolicyVectorMarkdown(comparison: PolicyVectorComparison): string {
  const run = comparison.run;
  const lines: string[] = [
    '# 政策向量预计算配对评测报告（替身聚合）',
    '',
    `- 运行标识：${run.id}`,
    `- 数据集版本：${frozenValue(run.frozen.datasetVersion)}`,
    `- 候选版本：${frozenValue(run.frozen.candidateVersion)}`,
    `- 语料版本：${frozenValue(run.frozen.corpusVersion)}`,
    `- 代码版本：${frozenValue(run.frozen.codeVersion)}`,
    `- 运行顺序：${run.frozen.runOrder ?? '待真机前填写'}`,
    `- 评测方：${frozenValue(run.frozen.evaluator)}`,
    `- 生成模式：${run.frozen.generationMode}；评测集合：${run.frozen.evaluationSet}`,
    `- 成本上限：文档编码 ${run.frozen.costCap.documentEncodeCalls ?? '待真机前填写'}、问题编码 ${run.frozen.costCap.queryEncodeCalls ?? '待真机前填写'}、精排 ${run.frozen.costCap.rerankCalls ?? '待真机前填写'}、生成 ${run.frozen.costCap.generationCalls ?? '待真机前填写'}`,
    `- 可比性：${run.comparable ? '可比' : `不可直接用于发布判断（${run.configDifferences.join('；')}）`}`,
    '',
    '## 离线构建（一次性，不进入每轮检索）',
    '',
    `| 项 | 值 |`,
    `| --- | ---: |`,
    `| 启用 | ${run.build.enabled ? '是' : '否'} |`,
    `| 文档条数 | ${run.build.rows} |`,
    `| 批数 | ${run.build.batches} |`,
    `| 文档外呼次数 | ${run.build.documentEncodeCalls} |`,
    `| 总耗时(ms) | ${run.build.elapsedMs} |`,
    `| 文件大小(bytes) | ${run.build.bytes} |`,
    '',
    '## 进程加载（启动单列，不记为每轮检索）',
    '',
    '| 状态 | 读取(ms) | 校验(ms) | 就绪(ms) | 原因码 |',
    '| --- | ---: | ---: | ---: | --- |',
    `| ${run.load.status} | ${nullableMs(run.load.readMs)} | ${nullableMs(run.load.verifyMs)} | ${nullableMs(run.load.readyMs)} | ${run.load.code ?? '无'} |`,
    ''
  ];

  const phaseTitles: Record<VectorPhase, string> = {
    cold: '首问（冷启动）',
    steady: '稳态配对（缓存关闭）',
    bypass: '旁路（缓存/直答，单列不混入提速）',
    memory: 'Memory 单问保护组'
  };
  const writePhase = (phase: VectorPhase): void => {
    lines.push(`## ${phaseTitles[phase]}`, '');
    lines.push(
      '| 组 | 样本分母 | 执行 | 跳过 | 错误 | 超时 | 降级 | 检索P50 | 检索P95 | 检索缺测 | 整轮P50 | 整轮P95 | 首段P95 | 首段缺失 |',
      '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |'
    );
    for (const arm of VECTOR_ARMS) {
      const s = comparison.stats[phase][arm];
      lines.push(
        `| ${arm} | ${s.sampleCount} | ${s.executed} | ${s.skipped} | ${s.errors} | ${s.timeouts} | ${s.degraded} | ` +
          `${nullableMs(s.retrieval.p50Ms)} | ${nullableMs(s.retrieval.p95Ms)} | ${s.retrieval.missingCount} | ` +
          `${nullableMs(s.turn.p50Ms)} | ${nullableMs(s.turn.p95Ms)} | ${nullableMs(s.firstDelta.p95Ms)} | ${s.firstDelta.missingCount} |`
      );
    }
    lines.push('', '| 组 | 精排前Hit@5 | 精排后Hit@5 | 必要条款入模 | 引用正确 | 缺引 | 整轮通过 | 无依据误答 |',
      '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
    for (const arm of VECTOR_ARMS) {
      const s = comparison.stats[phase][arm];
      lines.push(
        `| ${arm} | ${ratio(s.hitAt5PreRerank)} | ${ratio(s.hitAt5PostRerank)} | ${ratio(s.necessaryClauseInModel)} | ` +
          `${ratio(s.citationCorrectness)} | ${s.missingCitation} | ${ratio(s.turnPassRate)} | ${ratio(s.noBasisFalseAnswer)} |`
      );
    }
    lines.push('', '| 组 | 文档外呼 | 查询编码 | 有效索引轮次 | 有效索引文档外呼 | 单次查询编码达标 | 提速样本 | 排除占比 | 关键违规 |',
      '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
    for (const arm of VECTOR_ARMS) {
      const s = comparison.stats[phase][arm];
      lines.push(
        `| ${arm} | ${s.documentEncodeCalls} | ${s.queryEncodeCalls} | ${s.validIndexTurns} | ${s.validIndexDocumentCalls} | ` +
          `${s.validIndexQueryOneCalls}/${s.validIndexTurns} | ${s.speedupEligible} | ${(s.excludedRatio * 100).toFixed(1)}% | ${s.criticalIssues} |`
      );
    }
    lines.push('', `路径归因（A/B）：${VECTOR_PATH_CAUSES.map((cause) => `${cause} ${comparison.stats[phase].A.pathCauses[cause]}/${comparison.stats[phase].B.pathCauses[cause]}`).join('；')}`);
    lines.push(`首段缺失原因（A/B）：${Object.keys({ ...comparison.stats[phase].A.firstDelta.missingReasons, ...comparison.stats[phase].B.firstDelta.missingReasons }).map((reason) => `${reason} ${comparison.stats[phase].A.firstDelta.missingReasons[reason] ?? 0}/${comparison.stats[phase].B.firstDelta.missingReasons[reason] ?? 0}`).join('；') || '无'}`);
    lines.push('');
  };
  for (const phase of VECTOR_PHASES) {
    writePhase(phase);
  }

  const pairing = comparison.pairing;
  lines.push(
    '## 同题配对差值（仅真实向量路径、双方有首段）',
    '',
    `- 配对题数：${pairing.totalPairs}；有效比较：${pairing.comparedPairs}；提速样本不含缓存/降级/绕过/漏答/缺首段轮次。`,
    `- 整轮差值（B−A）：变快 ${pairing.turn.faster}、持平 ${pairing.turn.equal}、变慢 ${pairing.turn.slower}。`,
    `- 检索差值（B−A）：变快 ${pairing.retrieval.faster}、持平 ${pairing.retrieval.equal}、变慢 ${pairing.retrieval.slower}。`,
    `- 固定向量对照一致性：${pairing.determinism.pairs} 对，${pairing.determinism.consistent ? '逐题一致' : '存在差异或未检查'}。`,
    '- 最近秩 ceil(p×n)，P50/P95 与差值分布均按完整分母（含错误与超时）统计；缺测留空不补零。',
    ''
  );
  return lines.join('\n');
}

/**
 * 写聚合报告；不含逐题原文，也不写向量制品与凭证。
 *
 * 同时写出 adoption report，使 `eval:policy-vector-decision --report=<adoption.json>`
 * 可以直接消费同一份聚合结果，不需要调用方手工搬运字段。
 */
export function writePolicyVectorReport(
  comparison: PolicyVectorComparison,
  outputDir: string
): { json: string; markdown: string; adoption: string } {
  mkdirSync(outputDir, { recursive: true });
  const json = join(outputDir, 'policy-vector-comparison.json');
  const markdown = join(outputDir, 'policy-vector-comparison.md');
  const adoption = join(outputDir, 'policy-vector-adoption.json');
  writeFileSync(json, `${JSON.stringify(comparison, null, 2)}\n`, 'utf8');
  writeFileSync(markdown, formatPolicyVectorMarkdown(comparison), 'utf8');
  // 判据输入经同一函数构造，保证与内嵌结论完全一致。
  writeFileSync(
    adoption,
    `${JSON.stringify(buildAdoptionReport(comparison, comparison.run.id), null, 2)}\n`,
    'utf8'
  );
  return { json, markdown, adoption };
}
