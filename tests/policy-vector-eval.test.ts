import { describe, expect, it } from 'vitest';
import {
  nearestRank,
  parsePolicyVectorDataset,
  type FrozenConfig,
  type PathCause,
  type PolicyVectorDataset,
  type VectorArm,
  type VectorObservation,
  type VectorPhase
} from '../scripts/eval/policy-vector-eval-contracts';
import {
  buildAdoptionReport,
  formatPolicyVectorMarkdown,
  runPolicyVectorComparison
} from '../scripts/eval/policy-vector-eval-runner';
import {
  decidePolicyVectorAdoption,
  formatPolicyVectorDecision,
  parsePolicyVectorAdoptionReport
} from '../scripts/eval/policy-vector-eval-decision';
import type { PolicyVectorAdoptionReport } from '../scripts/eval/policy-vector-eval-contracts';

/**
 * 替身固定样本：所有文字都是哨兵，只用于断言「不出现在报告里」，
 * 真正的判分只依赖 ID、布尔与耗时。
 */
const QUESTION_SENTINEL = '替身专用问句哨兵XYZ';
const ANSWER_SENTINEL = '替身专用正文哨兵ABC';
const VECTOR_SENTINEL = 0.123456789;
const KEY_SENTINEL = 'sk-live-secret-1234567890';

const frozen: FrozenConfig = {
  schemaVersion: '1.0',
  datasetVersion: 'pv-stub-v1',
  candidateVersion: null,
  corpusVersion: 'corpus-test',
  codeVersion: 'code-test',
  runOrder: 'ABBA',
  evaluator: 'local-stub',
  generationMode: 'stub',
  evaluationSet: 'public_dev',
  costCap: {
    documentEncodeCalls: 16,
    queryEncodeCalls: 200,
    rerankCalls: 200,
    generationCalls: 200,
    estimatedCostCny: null
  },
  p: { p50: 0.5, p95: 0.95 }
};

function baseObs(
  sampleId: string,
  arm: VectorArm,
  phase: VectorPhase,
  over: Partial<VectorObservation> = {}
): VectorObservation {
  return {
    sampleId,
    arm,
    phase,
    category: 'policy',
    hasEvidence: true,
    targetPolicyIds: ['faq-target'],
    necessaryClauseIds: ['faq-target'],
    preRerankIds: ['faq-target', 'faq-other'],
    postRerankIds: ['faq-target', 'faq-other'],
    modelInputIds: ['faq-target'],
    citationMade: true,
    citationCorrect: true,
    noBasis: false,
    falseAnswered: false,
    turnPassed: true,
    route: 'rrf-rerank',
    degraded: false,
    pathCause: 'retrieval',
    indexSource: arm === 'A' ? 'online' : 'snapshot',
    documentEncodeCalls: arm === 'A' ? 1 : 0,
    queryEncodeCalls: 1,
    hasBody: true,
    firstDeltaMs: 10,
    firstDeltaMissingReason: undefined,
    turnMs: 100,
    retrievalMs: 50,
    error: false,
    timeout: false,
    skipped: false,
    fixedVectorCheck: false,
    criticalIssue: 'none',
    ...over
  };
}

function dataset(observations: VectorObservation[], configDifferences: string[] = []): PolicyVectorDataset {
  return {
    frozen,
    build: {
      enabled: true,
      corpusVersion: 'corpus-test',
      model: 'stub-embed',
      dimensions: 3,
      rows: 12,
      batches: 1,
      documentEncodeCalls: 12,
      elapsedMs: 25,
      bytes: 1024
    },
    load: { status: 'ready', code: undefined, readMs: 4, verifyMs: 6, readyMs: 2 },
    configDifferences,
    observations
  };
}

async function compare(observations: VectorObservation[], configDifferences: string[] = []) {
  return runPolicyVectorComparison({ dataset: dataset(observations, configDifferences) });
}

describe('#136 预计算向量配对评测（替身）', () => {
  it('最近秩按 ceil(p×n) 取整并夹在有效范围内', () => {
    expect(nearestRank([10, 20, 30, 40], 0.5)).toBe(20);
    expect(nearestRank([10, 20, 30, 40], 0.95)).toBe(40);
    expect(nearestRank([10, 20, 30], 0.95)).toBe(30);
    expect(nearestRank([], 0.95)).toBeNull();
    expect(nearestRank([5], 1)).toBe(5);
  });

  it('完整分母含错误与超时，跳过样本单列；漏样本不会制造假快', async () => {
    const run = await compare([
      baseObs('s-ok', 'A', 'steady', { turnMs: 100, retrievalMs: 50 }),
      baseObs('s-ok', 'B', 'steady', { turnMs: 70, retrievalMs: 30 }),
      // A 错误、B 超时：仍进入整轮分母，用实际截止耗时计时。
      baseObs('s-err', 'A', 'steady', { turnMs: 600, retrievalMs: null, error: true, hasBody: false, firstDeltaMs: null, firstDeltaMissingReason: 'no_body', turnPassed: false, citationMade: false }),
      baseObs('s-err', 'B', 'steady', { turnMs: 700, retrievalMs: null, timeout: true, hasBody: false, firstDeltaMs: null, firstDeltaMissingReason: 'timeout', turnPassed: false, citationMade: false }),
      // B 漏样本：不计时，单列跳过。
      baseObs('s-skip', 'A', 'steady', { turnMs: 300, retrievalMs: 150 }),
      baseObs('s-skip', 'B', 'steady', { turnMs: null, retrievalMs: null, skipped: true, hasBody: false, firstDeltaMs: null, firstDeltaMissingReason: 'not_applicable', turnPassed: false, citationMade: false, pathCause: 'missed_answer', documentEncodeCalls: 0, queryEncodeCalls: 0, indexSource: 'unused' })
    ]);

    const a = run.stats.steady.A;
    const b = run.stats.steady.B;
    // 完整分母含错误与超时；跳过的 B 不计入计时分母，但计入样本数。
    expect(a.sampleCount).toBe(3);
    expect(a.executed).toBe(3);
    expect(a.errors).toBe(1);
    expect(a.turn.denominator).toBe(3);
    expect(b.sampleCount).toBe(3);
    expect(b.executed).toBe(2);
    expect(b.skipped).toBe(1);
    expect(b.timeouts).toBe(1);
    expect(b.turn.denominator).toBe(2);
    // 检索耗时缺测单列，不补零。
    expect(b.retrieval.missingCount).toBe(2);
    expect(b.retrieval.denominator).toBe(1);
    // 首段只对实际有正文的响应计时。
    expect(b.firstDelta.denominator).toBe(1);
    expect(b.firstDelta.missingCount).toBe(2);
    expect(b.firstDelta.missingReasons.timeout).toBe(1);
    expect(b.firstDelta.missingReasons.not_applicable).toBe(1);
  });

  it('同题配对差值分布与四类路径归因，提速样本排除缓存/降级/绕过/漏答/缺首段', async () => {
    const run = await compare([
      baseObs('p-fast', 'A', 'steady', { turnMs: 100, retrievalMs: 50, firstDeltaMs: 40 }),
      baseObs('p-fast', 'B', 'steady', { turnMs: 70, retrievalMs: 30, firstDeltaMs: 45 }),
      baseObs('p-equal', 'A', 'steady', { turnMs: 200, retrievalMs: 100, firstDeltaMs: 60 }),
      baseObs('p-equal', 'B', 'steady', { turnMs: 200, retrievalMs: 100, firstDeltaMs: 60 }),
      baseObs('p-slow', 'A', 'steady', { turnMs: 300, retrievalMs: 150, firstDeltaMs: 70 }),
      baseObs('p-slow', 'B', 'steady', { turnMs: 330, retrievalMs: 160, firstDeltaMs: 75 }),
      // 缓存旁路：B 看起来极快，但不能计入提速。
      baseObs('p-cache', 'A', 'steady', { turnMs: 400, retrievalMs: 200, firstDeltaMs: 80 }),
      baseObs('p-cache', 'B', 'steady', { turnMs: 20, retrievalMs: null, firstDeltaMs: null, hasBody: false, firstDeltaMissingReason: 'not_applicable', pathCause: 'cache', indexSource: 'unused', documentEncodeCalls: 0, queryEncodeCalls: 0 }),
      // 降级：不计入有效预计算样本。
      baseObs('p-fallback', 'A', 'steady', { turnMs: 500, retrievalMs: 250, firstDeltaMs: 90 }),
      baseObs('p-fallback', 'B', 'steady', { turnMs: 480, retrievalMs: null, firstDeltaMs: 92, degraded: true, pathCause: 'fallback', indexSource: 'unavailable', documentEncodeCalls: 0, queryEncodeCalls: 0, route: 'rrf-fallback-bm25' }),
      // 缺首段（仅终态）：首段比较不计入。
      baseObs('p-terminal', 'A', 'steady', { turnMs: 600, retrievalMs: 300, firstDeltaMs: 100 }),
      baseObs('p-terminal', 'B', 'steady', { turnMs: 580, retrievalMs: 290, firstDeltaMs: null, hasBody: false, firstDeltaMissingReason: 'terminal_only' })
    ]);

    expect(run.pairing.turn.faster).toBe(1);
    expect(run.pairing.turn.equal).toBe(1);
    expect(run.pairing.turn.slower).toBe(1);
    expect(run.pairing.comparedPairs).toBe(3);

    const b = run.stats.steady.B;
    expect(b.pathCauses.cache).toBe(1);
    expect(b.pathCauses.fallback).toBe(1);
    // 缓存、降级、缺首段都被排除；只有三段真实向量路径计入提速样本。
    expect(b.speedupEligible).toBe(3);
    // 四类路径归因占比（缓存/降级/绕过/漏答）在报告里可见。
    expect(b.excludedRatio).toBeGreaterThan(0);
    // 有效索引下文档外呼为 0，每个向量问段查询编码 1 次。
    expect(b.validIndexTurns).toBe(4);
    expect(b.validIndexDocumentCalls).toBe(0);
    expect(b.validIndexQueryOneCalls).toBe(4);
    // 缺首段被识别，未当作首段样本。
    expect(b.firstDelta.missingReasons.terminal_only).toBe(1);
    expect(b.firstDelta.missingReasons.not_applicable).toBe(1);
  });

  it('判据在达标与未达标两种输入下给出正确采用结论', () => {
    const goodReport: PolicyVectorAdoptionReport = {
      schemaVersion: '1.0',
      reportId: 'pv-report-good',
      generationMode: 'real',
      evaluationSet: 'independent_holdout',
      configDifferences: [],
      determinism: { pairs: 100, consistent: true },
      pairing: {
        pairedCount: 100,
        pairedSampleIds: 100,
        eligiblePairs: 90,
        unpairedA: 0,
        unpairedB: 0,
        steadyPairs: 100,
        memoryPairs: 20,
        retrievalMissingEligibleA: 0,
        retrievalMissingEligibleB: 0
      },
      calls: { validIndexTurnsB: 100, documentEncodeCallsB: 0, queryOneCallsB: 100 },
      quality: {
        hitAt5PreRerank: { a: { numerator: 90, denominator: 100, value: 0.9 }, b: { numerator: 90, denominator: 100, value: 0.9 } },
        hitAt5PostRerank: { a: { numerator: 92, denominator: 100, value: 0.92 }, b: { numerator: 93, denominator: 100, value: 0.93 } },
        necessaryClauseInModel: { a: { numerator: 80, denominator: 100, value: 0.8 }, b: { numerator: 82, denominator: 100, value: 0.82 } },
        citationCorrectness: { a: { numerator: 95, denominator: 100, value: 0.95 }, b: { numerator: 96, denominator: 100, value: 0.96 } },
        turnPassRate: { a: { numerator: 90, denominator: 100, value: 0.9 }, b: { numerator: 91, denominator: 100, value: 0.91 } },
        noBasisFalseAnswer: { a: { numerator: 1, denominator: 20, value: 0.05 }, b: { numerator: 1, denominator: 20, value: 0.05 } },
        criticalIssuesB: 0,
        memoryCriticalIssuesB: 0
      },
      recall: {
        p95A: 200, p95B: 160, denominatorA: 100, denominatorB: 100,
        missingA: 0, missingB: 0, missingEligibleA: 0, missingEligibleB: 0, degradedA: 2, degradedB: 2,
        bypassA: 1, bypassB: 1, timeoutsA: 1, timeoutsB: 1,
        eligibleA: 96, eligibleB: 96
      },
      experience: {
        turnP95A: 1000, turnP95B: 990, turnDenominatorA: 100, turnDenominatorB: 100,
        firstDeltaP95A: 500, firstDeltaP95B: 540, firstDeltaDenominatorA: 90, firstDeltaDenominatorB: 90,
        firstDeltaMissingA: 10, firstDeltaMissingB: 10,
        memoryTurnP95A: 2000, memoryTurnP95B: 2100, memoryDenominatorA: 20, memoryDenominatorB: 20
      }
    };

    const parsed = parsePolicyVectorAdoptionReport(goodReport);
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    const good = decidePolicyVectorAdoption(parsed.data);
    expect(good.status).toBe('adopt');
    expect(good.reasons).toEqual([]);

    // 召回 P95 只降 10%（未达 15%）且首段 P95 增幅超过 20% → 保留原配置。
    const badReport = structuredClone(goodReport);
    badReport.recall.p95B = 180;
    badReport.experience.firstDeltaP95B = 650;
    const bad = decidePolicyVectorAdoption(badReport);
    expect(bad.status).toBe('keep_baseline');
    expect(bad.reasons).toContain('recall_p95_improvement_below_15pct');
    expect(bad.reasons).toContain('first_delta_p95_increase_over_20pct');

    // 固定向量对照重排后逐题不一致（重排改动了结论）→ 保留原配置。
    const rerankChanged = structuredClone(goodReport);
    rerankChanged.determinism.consistent = false;
    const rerank = decidePolicyVectorAdoption(rerankChanged);
    expect(rerank.status).toBe('keep_baseline');
    expect(rerank.reasons).toContain('fixed_vector_mismatch');

    // 替身结果只能观察，不能据此采用。
    const stubReport = structuredClone(goodReport);
    stubReport.generationMode = 'stub';
    const stub = decidePolicyVectorAdoption(stubReport);
    expect(stub.status).toBe('not_evaluated');
    expect(stub.reasons).toContain('stub_generation');
    expect(formatPolicyVectorDecision(stub)).toContain('not_evaluated');
  });

  it('构建报告从替身数据汇总并脱敏，不含问句/正文/向量/凭证', async () => {
    const run = await compare([
      baseObs('s1', 'A', 'cold', { turnMs: 500, retrievalMs: 250, firstDeltaMs: 200 }),
      baseObs('s1', 'B', 'cold', { turnMs: 400, retrievalMs: 200, firstDeltaMs: 210 }),
      baseObs('m1', 'A', 'memory', { turnMs: 1000, retrievalMs: 500, firstDeltaMs: 300 }),
      baseObs('m1', 'B', 'memory', { turnMs: 1080, retrievalMs: 520, firstDeltaMs: 320 })
    ]);
    expect(run.phases).toEqual(['cold', 'steady', 'bypass', 'memory']);
    expect(run.stats.cold.A.turn.p95Ms).toBe(500);
    expect(run.stats.memory.B.turn.p95Ms).toBe(1080);

    const markdown = formatPolicyVectorMarkdown(run);
    const json = JSON.stringify(run);
    for (const text of [markdown, json]) {
      expect(text).not.toContain(QUESTION_SENTINEL);
      expect(text).not.toContain(ANSWER_SENTINEL);
      expect(text).not.toContain(String(VECTOR_SENTINEL));
      expect(text).not.toContain(KEY_SENTINEL);
    }
    expect(markdown).toContain('离线构建');
    expect(markdown).toContain('进程加载');
    expect(markdown).toContain('首问');
    expect(markdown).toContain('稳态');
    expect(markdown).toContain('旁路');
    expect(markdown).toContain('Memory');
    // 冻结模板缺失字段显式提示待真机前填写。
    expect(markdown).toContain('待真机前填写');

    const adoption = buildAdoptionReport(run, 'pv-agg');
    expect(adoption.generationMode).toBe('stub');
  });

  it('外部替身数据集经严格 schema 校验，夹带正文/凭证字段被拒绝', () => {
    const raw = dataset([baseObs('s1', 'A', 'steady')]);
    expect(() => parsePolicyVectorDataset(raw)).not.toThrow();
    const polluted = {
      ...raw,
      observations: [
        { ...raw.observations[0], question: QUESTION_SENTINEL, answer: ANSWER_SENTINEL, apiKey: KEY_SENTINEL, vector: [VECTOR_SENTINEL] }
      ]
    };
    expect(() => parsePolicyVectorDataset(polluted)).toThrow();
  });
});
