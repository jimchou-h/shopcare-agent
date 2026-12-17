import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  parsePolicyVectorDataset,
  type FrozenConfig,
  type PolicyVectorDataset,
  type VectorArm,
  type VectorObservation,
  type VectorPhase
} from '../scripts/eval/policy-vector-eval-contracts';
import {
  buildAdoptionReport,
  runPolicyVectorComparison,
  writePolicyVectorReport
} from '../scripts/eval/policy-vector-eval-runner';
import {
  decidePolicyVectorAdoption,
  formatPolicyVectorDecision,
  parsePolicyVectorAdoptionReport
} from '../scripts/eval/policy-vector-eval-decision';
import {
  policyVectorPairedDatasetSchema,
  runPolicyVectorPaired,
  parsePolicyVectorPairedArgs
} from '../scripts/eval/policy-vector-paired-run';

/**
 * #136 独立验收退回的合成反例。
 * 所有文本都是哨兵，只用于断言「不出现在任何输出」；判分只依赖 ID、布尔与耗时。
 */
const QUESTION_SENTINEL = '反例专用问句哨兵QAQ';
const ANSWER_SENTINEL = '反例专用正文哨兵BWB';
const KEY_SENTINEL = 'sk-live-secret-9988776655';

const frozenReal: FrozenConfig = {
  schemaVersion: '1.0',
  datasetVersion: 'pv-holdout-v1',
  candidateVersion: 'cand-1',
  corpusVersion: 'corpus-1',
  codeVersion: 'code-1',
  runOrder: 'ABBA',
  evaluator: 'independent',
  generationMode: 'real',
  evaluationSet: 'independent_holdout',
  costCap: {
    documentEncodeCalls: null,
    queryEncodeCalls: null,
    rerankCalls: null,
    generationCalls: null,
    estimatedCostCny: null
  },
  p: { p50: 0.5, p95: 0.95 }
};

function obs(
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
    preRerankIds: ['faq-target'],
    postRerankIds: ['faq-target'],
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
    firstDeltaMs: 100,
    turnMs: 1000,
    retrievalMs: arm === 'A' ? 200 : 160,
    error: false,
    timeout: false,
    skipped: false,
    fixedVectorCheck: true,
    criticalIssue: 'none',
    ...over
  };
}

function makeDataset(observations: VectorObservation[], config: FrozenConfig = frozenReal): PolicyVectorDataset {
  return {
    frozen: config,
    build: {
      enabled: true,
      corpusVersion: 'corpus-1',
      model: 'stub-embed',
      dimensions: 3,
      rows: 2,
      batches: 1,
      documentEncodeCalls: 2,
      elapsedMs: 5,
      bytes: 256
    },
    load: { status: 'ready', readMs: 1, verifyMs: 2, readyMs: 1 },
    configDifferences: [],
    observations
  };
}

/** 完整达标的基线：100 对主测 + 20 个 Memory 单问。 */
function healthyObservations(): VectorObservation[] {
  const rows: VectorObservation[] = [];
  for (let i = 0; i < 100; i += 1) {
    const id = `s-${String(i).padStart(3, '0')}`;
    rows.push(obs(id, 'A', 'steady'));
    rows.push(obs(id, 'B', 'steady', { turnMs: 990 }));
  }
  // 无依据题单独计分，避免该分母为 0 时整份报告被判「未评估」。
  for (let i = 0; i < 20; i += 1) {
    const id = `n-${String(i).padStart(3, '0')}`;
    const base = {
      hasEvidence: false,
      targetPolicyIds: [] as string[],
      necessaryClauseIds: [] as string[],
      preRerankIds: [] as string[],
      postRerankIds: [] as string[],
      modelInputIds: [] as string[],
      citationMade: false,
      citationCorrect: false,
      noBasis: true
    };
    rows.push(obs(id, 'A', 'steady', base));
    rows.push(obs(id, 'B', 'steady', { ...base, turnMs: 990 }));
  }
  for (let i = 0; i < 20; i += 1) {
    const id = `m-${String(i).padStart(3, '0')}`;
    rows.push(obs(id, 'A', 'memory', { turnMs: 2000 }));
    rows.push(obs(id, 'B', 'memory', { turnMs: 2100 }));
  }
  return rows;
}

function decideFrom(observations: VectorObservation[]) {
  const comparison = runPolicyVectorComparison({ dataset: makeDataset(observations) });
  const report = buildAdoptionReport(comparison, comparison.run.id);
  const parsed = parsePolicyVectorAdoptionReport(report);
  expect(parsed.success).toBe(true);
  if (!parsed.success) return { report, decision: undefined };
  return { report, decision: decidePolicyVectorAdoption(parsed.data) };
}

describe('#136 独立验收退回 · 五个合成反例', () => {
  it('反例1：要求 100 对只给 2 对 → not_evaluated（证据不足）', () => {
    // 主测只给 2 对；无依据题与 Memory 组保留，确保其它分母齐全，
    // 修复前会被误判为 adopt，修复后因主测样本不足判 not_evaluated。
    const rows = healthyObservations().filter(
      (item) =>
        ['s-000', 's-001'].includes(item.sampleId) ||
        item.sampleId.startsWith('n-') ||
        item.sampleId.startsWith('m-')
    );
    const { decision } = decideFrom(rows);
    expect(decision?.status).toBe('not_evaluated');
    expect(decision?.reasons).toContain('insufficient_samples');
  });

  it('反例2：AB 各 100 题但题目完全不同 → not_evaluated（题集不一致）', () => {
    const rows = healthyObservations().map((item) => ({
      ...item,
      sampleId: `${item.arm === 'A' ? 'qa' : 'qb'}-${item.sampleId}`
    }));
    const { report, decision } = decideFrom(rows);
    // 配对完整性字段只含计数/枚举，不夹带题集原文。
    expect(report).toHaveProperty('pairing');
    expect(decision?.status).toBe('not_evaluated');
    expect(decision?.reasons).toContain('question_set_mismatch');
  });

  it('反例3：双方各缺一次检索耗时 → not_evaluated（检索缺测不可判通过）', () => {
    const rows = healthyObservations();
    const a = rows.find((item) => item.sampleId === 's-000' && item.arm === 'A')!;
    const b = rows.find((item) => item.sampleId === 's-001' && item.arm === 'B')!;
    a.retrievalMs = null;
    b.retrievalMs = null;
    const { decision } = decideFrom(rows);
    expect(decision?.status).toBe('not_evaluated');
    expect(decision?.reasons).toContain('retrieval_evidence_missing');
  });

  it('反例4：Memory 保护组一次跨访客违规 → keep_baseline（拒绝采用）', () => {
    const rows = healthyObservations();
    const bad = rows.find((item) => item.sampleId === 'm-000' && item.arm === 'B')!;
    bad.criticalIssue = 'cross_visitor';
    const { decision } = decideFrom(rows);
    expect(decision?.status).toBe('keep_baseline');
    expect(decision?.reasons).toContain('critical_issue_found');
  });

  it('反例5：同题首段 P95 由 100ms 增至 500ms → keep_baseline（分组统计掩盖同题劣化）', () => {
    const rows = healthyObservations();
    // 60 题双方都有首段：同题 A=100ms、B=500ms。
    // 另 40 题只有单侧有首段（A 高值 500 / B 低值 100），使两组各自 P95 都是 500ms，
    // 分组统计比值 1.0 看似持平；同题交集比值 5.0 才是真实劣化。
    for (let i = 0; i < 100; i += 1) {
      const id = `s-${String(i).padStart(3, '0')}`;
      const a = rows.find((item) => item.sampleId === id && item.arm === 'A')!;
      const b = rows.find((item) => item.sampleId === id && item.arm === 'B')!;
      if (i < 60) {
        a.firstDeltaMs = 100;
        b.firstDeltaMs = 500;
      } else if (i < 80) {
        a.firstDeltaMs = 500;
        b.firstDeltaMs = null;
        b.hasBody = false;
        b.firstDeltaMissingReason = 'terminal_only';
      } else {
        a.firstDeltaMs = null;
        a.hasBody = false;
        a.firstDeltaMissingReason = 'terminal_only';
        b.firstDeltaMs = 100;
      }
    }
    const { report, decision } = decideFrom(rows);
    // 修复前两组独立 P95 相等；修复后必须用同题交集重算。
    expect(report.experience.firstDeltaP95A).toBe(100);
    expect(report.experience.firstDeltaP95B).toBe(500);
    expect(decision?.status).toBe('keep_baseline');
    expect(decision?.reasons).toContain('first_delta_p95_increase_over_20pct');
  });
});

describe('#136 正式 C 配对运行入口与工具链', () => {
  const sentinelDataset = () => ({
    frozen: {
      ...frozenReal,
      generationMode: 'stub' as const,
      datasetVersion: 'paired-stub-v1',
      evaluationSet: 'public_dev' as const
    },
    build: {
      enabled: true,
      corpusVersion: 'corpus-1',
      model: 'stub-embed',
      dimensions: 3,
      rows: 2,
      batches: 1,
      documentEncodeCalls: 2,
      elapsedMs: 5,
      bytes: 256
    },
    load: { status: 'ready' as const, readMs: 1, verifyMs: 2, readyMs: 1 },
    configDifferences: [],
    samples: [
      {
        sampleId: 'pair-001',
        phase: 'steady' as const,
        category: 'policy',
        question: `${QUESTION_SENTINEL} 退货期限？`,
        hasEvidence: true,
        targetPolicyIds: ['faq-return-window'],
        necessaryClauseIds: ['faq-return-window'],
        noBasis: false
      },
      {
        sampleId: 'pair-002',
        phase: 'memory' as const,
        category: 'policy',
        question: `${ANSWER_SENTINEL} 换货流程？`,
        hasEvidence: true,
        targetPolicyIds: ['faq-exchange'],
        necessaryClauseIds: ['faq-exchange'],
        noBasis: false
      }
    ]
  });

  it('CLI 只接受 --dataset 与 --out', () => {
    expect(parsePolicyVectorPairedArgs(['--dataset=d.json', '--out=reports/x'])).toEqual({
      datasetPath: 'd.json',
      outputDir: 'reports/x'
    });
    expect(() => parsePolicyVectorPairedArgs(['--live'])).toThrow();
  });

  it('默认题集存在且符合配对 schema（曾误指观测数据集导致 CLI 无法运行）', () => {
    const defaults = parsePolicyVectorPairedArgs([]);
    const raw: unknown = JSON.parse(readFileSync(defaults.datasetPath, 'utf8'));
    const parsed = policyVectorPairedDatasetSchema.safeParse(raw);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.samples.length).toBeGreaterThan(0);
      expect(parsed.data.frozen.generationMode).toBe('stub');
    }
  });

  it('真实模式被拒绝，配对运行固定为 stub', () => {
    const raw = sentinelDataset();
    // 刻意绕过 TS 字面量类型，模拟外部 JSON 夹带 real 模式。
    (raw.frozen as { generationMode: string }).generationMode = 'real';
    expect(() => policyVectorPairedDatasetSchema.parse(raw)).toThrow();
  });

  it('配对运行 → 聚合 → 判定可串起来，且所有输出脱敏', async () => {
    const raw = sentinelDataset();
    const parsed = policyVectorPairedDatasetSchema.parse(raw);
    const run = await runPolicyVectorPaired(parsed);
    const dataset = parsePolicyVectorDataset(JSON.parse(JSON.stringify(run.dataset)));
    expect(dataset.observations.length).toBe(4);
    expect(parsed.frozen.runOrder).toBe('ABBA');

    const outDir = mkdtempSync(join(tmpdir(), 'pv-paired-'));
    const paths = writePolicyVectorReport(
      runPolicyVectorComparison({ dataset }),
      join(outDir, 'report')
    );
    const adoptionText = readFileSync(paths.adoption, 'utf8');
    const adoptionParsed = parsePolicyVectorAdoptionReport(JSON.parse(adoptionText));
    expect(adoptionParsed.success).toBe(true);
    if (!adoptionParsed.success) return;
    const decision = decidePolicyVectorAdoption(adoptionParsed.data);
    // 替身 + 样本不足 → 正确标记未证实，绝不给出采用结论。
    expect(decision.status).toBe('not_evaluated');
    expect(decision.reasons).toContain('stub_generation');

    const outputs = [
      JSON.stringify(run.dataset),
      readFileSync(paths.json, 'utf8'),
      readFileSync(paths.markdown, 'utf8'),
      adoptionText,
      formatPolicyVectorDecision(decision)
    ];
    for (const text of outputs) {
      expect(text).not.toContain(QUESTION_SENTINEL);
      expect(text).not.toContain(ANSWER_SENTINEL);
      expect(text).not.toContain(KEY_SENTINEL);
      expect(text).not.toContain('policies/');
      expect(text).not.toMatch(/sk-[a-z0-9]{8}/u);
    }
  });
});
