import { describe, expect, it } from 'vitest';
import {
  compareParity,
  countVerdicts,
  conserved,
  parityDetailDigest,
  type ParitySnapshot
} from '../scripts/eval/parity';
import { summarizeVerdicts } from '../scripts/eval/promptfoo/rubric';
import { evaluateNativeGate } from '../scripts/eval/promptfoo/native-gate';
import { ratioOf } from '../scripts/eval/contextual-query-metrics';

/**
 * 票 A（1.2）迁移前基线不变量：五类守恒、逐键差异可检出、门槛后果分明。
 * 样例均为合成键名；不读取私有题或真实运行内容。
 */
function fiveWaySnapshot(): ParitySnapshot {
  return {
    plan: [
      { key: 'case-pass', group: 'core' },
      { key: 'case-fail', group: 'core' },
      { key: 'case-error', group: 'core' },
      { key: 'case-review', group: 'diagnosis' },
      { key: 'case-skip', group: 'core' }
    ],
    rows: [
      { key: 'case-pass', verdict: 'passed', group: 'core', detail: { calls: 1, path: 'ok' } },
      { key: 'case-fail', verdict: 'failed', group: 'core', detail: { calls: 1, reason: 'wrong_label' } },
      { key: 'case-error', verdict: 'execution_error', group: 'core', detail: { calls: 1, reason: 'timeout' } },
      { key: 'case-review', verdict: 'needs_review', group: 'diagnosis', detail: { calls: 1 } },
      { key: 'case-skip', verdict: 'not_executed', group: 'core' }
    ],
    exitCode: 0
  };
}

describe('A 1.2 迁移基线：逐键守恒与差异检出', () => {
  it('五类各一例时五类守恒且总数等于计划数', () => {
    const snapshot = fiveWaySnapshot();
    const counts = countVerdicts(snapshot.rows);
    expect(counts).toEqual({
      planned: 5,
      passed: 1,
      failed: 1,
      executionErrors: 1,
      needsReview: 1,
      notExecuted: 1
    });
    expect(conserved(counts)).toBe(true);
    expect(summarizeVerdicts(snapshot.rows.map((row) => row.verdict))).toEqual({
      planned: 5,
      passed: 1,
      failed: 1,
      executionErrors: 1,
      needsReview: 1,
      notExecuted: 1
    });
    expect(compareParity(snapshot, snapshot)).toMatchObject({ equivalent: true, issues: [], differences: [] });
  });

  it('总分相同但交换两题结果时逐键指出两处判定差异', () => {
    const baseline = fiveWaySnapshot();
    const swapped: ParitySnapshot = {
      ...baseline,
      rows: baseline.rows.map((row) => {
        if (row.key === 'case-pass') return { ...row, verdict: 'failed' as const };
        if (row.key === 'case-fail') return { ...row, verdict: 'passed' as const };
        return row;
      })
    };
    const result = compareParity(baseline, swapped);
    expect(result.equivalent).toBe(false);
    expect(result.baseline).toEqual(result.candidate);
    expect(result.differences).toEqual([
      { key: 'case-fail', field: 'verdict' },
      { key: 'case-pass', field: 'verdict' }
    ]);
  });

  it('双方同时缺少同一键仍按缺测检出，不因对称而视为等价', () => {
    const missing: ParitySnapshot = {
      plan: fiveWaySnapshot().plan,
      rows: fiveWaySnapshot().rows.filter((row) => row.key !== 'case-skip')
    };
    const result = compareParity(missing, missing);
    expect(result.equivalent).toBe(false);
    expect(result.issues.filter((issue) => issue.kind === 'missing_result_key')).toHaveLength(2);
    expect(result.issues.some((issue) => issue.kind === 'conservation_mismatch')).toBe(true);
  });

  it('重复一键、未知键或错组均被检出', () => {
    const baseline = fiveWaySnapshot();
    const duplicate: ParitySnapshot = {
      ...baseline,
      rows: [...baseline.rows, baseline.rows[0]!]
    };
    expect(compareParity(baseline, duplicate).issues).toContainEqual({
      kind: 'duplicate_result_key',
      side: 'candidate',
      key: 'case-pass'
    });
    const wrongGroup: ParitySnapshot = {
      ...baseline,
      rows: baseline.rows.map((row) =>
        (row.key === 'case-review' ? { ...row, group: 'core' } : row))
    };
    expect(compareParity(baseline, wrongGroup).issues).toContainEqual({
      kind: 'group_mismatch',
      side: 'candidate',
      key: 'case-review'
    });
    const unknown: ParitySnapshot = {
      ...baseline,
      rows: [...baseline.rows, { key: 'case-extra', verdict: 'passed', group: 'core' }]
    };
    expect(compareParity(baseline, unknown).issues).toContainEqual({
      kind: 'unknown_result_key',
      side: 'candidate',
      key: 'case-extra'
    });
  });

  it('同判定但观测归因或退出码不同也阻止切换', () => {
    const baseline = fiveWaySnapshot();
    const changed: ParitySnapshot = {
      ...baseline,
      exitCode: 1,
      rows: baseline.rows.map((row) => {
        if (row.key === 'case-error') return { ...row, detail: { calls: 1, reason: 'upstream_error' } };
        return row;
      })
    };
    const result = compareParity(baseline, changed);
    expect(result.equivalent).toBe(false);
    expect(result.issues).toContainEqual({ kind: 'exit_code_mismatch', side: 'both' });
    expect(result.differences).toEqual([{ key: 'case-error', field: 'detail' }]);
    expect(parityDetailDigest({ calls: 1, reason: 'timeout' })).toBe(
      parityDetailDigest({ reason: 'timeout', calls: 1 })
    );
    expect(JSON.stringify(result)).not.toContain('upstream_error');
  });

  it('带回路的零分母记 N/A，必测待复核非零、诊断待复核与可选缺测不阻断', () => {
    expect(ratioOf(0, 0)).toEqual({ numerator: 0, denominator: 0, value: null });
    expect(summarizeVerdicts([]).planned).toBe(0);

    const shared = {
      suite: 'intent' as const,
      mode: 'fixture' as const,
      planned: 2,
      expectedIds: ['synthetic-required', 'synthetic-diagnosis'],
      diagnosisIds: ['synthetic-diagnosis']
    };
    const mandatoryReview = evaluateNativeGate({
      ...shared,
      results: [
        { sampleId: 'synthetic-required', verdict: 'needs_review', group: 'core' },
        { sampleId: 'synthetic-diagnosis', verdict: 'passed', group: 'diagnosis' }
      ]
    });
    expect(mandatoryReview).toMatchObject({ ok: false, exitCode: 1, reasons: ['mandatory_needs_review'] });

    const diagnosisReview = evaluateNativeGate({
      ...shared,
      results: [
        { sampleId: 'synthetic-required', verdict: 'passed', group: 'core' },
        { sampleId: 'synthetic-diagnosis', verdict: 'needs_review', group: 'diagnosis' }
      ],
      semanticMissing: 3
    });
    expect(diagnosisReview).toMatchObject({ ok: true, exitCode: 0 });
    expect(diagnosisReview.notes).toEqual(
      expect.arrayContaining(['diagnosis_needs_review_allowed', 'semantic_missing_allowed'])
    );
  });
});
