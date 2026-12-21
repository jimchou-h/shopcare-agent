import { describe, expect, it } from 'vitest';
import {
  evaluateNativeGate,
  type NativeGateReport
} from '../scripts/eval/promptfoo/native-gate';
import { gateRunResult } from '../scripts/eval/promptfoo/run';
import { frozenManifestOf } from '../scripts/eval/promptfoo/frozen-manifest';

/**
 * 7.4：CI 判定只读原生结果与运行前清单，不重跑请求、不另存逐题判分。
 * 必测缺题、重复、失败、异常、未执行、待复核或隔离违规 → 非零退出；
 * 仅历史诊断待复核或可选语义分缺测允许通过。
 */
describe('7.4 原生结果门禁', () => {
  const base: NativeGateReport = {
    suite: 'intent',
    mode: 'fixture',
    planned: 2,
    results: [
      { sampleId: 'intent-policy-01', verdict: 'passed', group: 'core' },
      { sampleId: 'intent-exchange-01', verdict: 'passed', group: 'core' }
    ],
    expectedIds: ['intent-policy-01', 'intent-exchange-01'],
    diagnosisIds: []
  };

  it('全部必测通过时零退出', () => {
    expect(evaluateNativeGate(base)).toMatchObject({ ok: true, exitCode: 0 });
  });

  it('必测失败、异常、未执行、待复核各自非零且有稳定原因', () => {
    const cases: Array<[import('../scripts/eval/promptfoo/native-gate').GateVerdict, string]> = [
      ['failed', 'mandatory_failed'],
      ['execution_error', 'mandatory_execution_error'],
      ['not_executed', 'mandatory_not_executed'],
      ['needs_review', 'mandatory_needs_review']
    ];
    for (const [verdict, reason] of cases) {
      const gate = evaluateNativeGate({
        ...base,
        results: [{ ...base.results[0]!, verdict }, base.results[1]!]
      });
      expect(gate.ok).toBe(false);
      expect(gate.exitCode).toBe(1);
      expect(gate.reasons).toContain(reason);
    }
  });

  it('缺题与重复题：缺题按未执行阻断，重复按隔离违规阻断', () => {
    const missing = evaluateNativeGate({ ...base, results: [base.results[0]!] });
    expect(missing.reasons).toContain('planned_mismatch');
    expect(missing.exitCode).toBe(1);

    const duplicate = evaluateNativeGate({ ...base, results: [base.results[0]!, base.results[0]!] });
    expect(duplicate.reasons).toContain('duplicate_sample');
    expect(duplicate.exitCode).toBe(1);
  });

  it('未知样本 ID 不回显原始标记，只报数量', () => {
    const unknown = evaluateNativeGate({
      ...base,
      results: [base.results[0]!, { sampleId: 'sk-secret-marker', verdict: 'passed', group: 'core' }]
    });
    expect(unknown.exitCode).toBe(1);
    expect(JSON.stringify(unknown)).not.toContain('sk-secret-marker');
    expect(unknown.reasons).toContain('unknown_sample');
  });

  it('模式混用视为隔离违规，非零退出', () => {
    const mixed = evaluateNativeGate({
      ...base,
      mode: 'fixture',
      results: [base.results[0]!, { ...base.results[1]!, mode: 'real' }]
    });
    expect(mixed.reasons).toContain('isolation_mixed_mode');
    expect(mixed.exitCode).toBe(1);
  });

  it('历史诊断待复核与可选语义分缺测允许通过', () => {
    const allowed = evaluateNativeGate({
      ...base,
      diagnosisIds: ['policy-ambiguous-01'],
      results: [
        base.results[0]!,
        { sampleId: 'policy-ambiguous-01', verdict: 'needs_review', group: 'diagnosis' },
        base.results[1]!
      ],
      expectedIds: [...base.expectedIds, 'policy-ambiguous-01'],
      planned: 3,
      semanticMissing: 10
    });
    expect(allowed.ok).toBe(true);
    expect(allowed.exitCode).toBe(0);
    expect(allowed.notes).toContain('diagnosis_needs_review_allowed');
    expect(allowed.notes).toContain('semantic_missing_allowed');
  });

  it('10.4 实际 observation.runMode 与声明模式冲突时阻断，行无 mode 也按实际观测核对', () => {
    const manifest = frozenManifestOf('policy');
    const mkReport = (runMode: 'fixture' | 'real', declared: 'fixture' | 'real') => ({
      suite: 'policy' as const,
      identity: { suite: 'policy' as const },
      mode: declared,
      planned: manifest.planned,
      results: manifest.samples.map((sample) => ({
        sampleId: sample.sampleId,
        group: sample.group,
        verdict: 'passed' as const,
        observation: { runMode }
      }))
    });
    // 报告声明 fixture 但实际观测 real：隔离违规，非零。
    const conflict = gateRunResult(mkReport('real', 'fixture') as never);
    expect(conflict.exitCode).toBe(1);
    expect(conflict.reasons).toContain('isolation_mixed_mode');
    // 声明与观测一致：通过；行为这里没有手填 mode 字段，仍按实际观测核对。
    expect(gateRunResult(mkReport('fixture', 'fixture') as never).exitCode).toBe(0);
  });

  it('10.4 缺实际模式和把必测改成诊断都阻断，不依赖报告自证分组', () => {
    const manifest = frozenManifestOf('policy');
    const mkReport = () => ({
      suite: 'policy' as const,
      identity: { suite: 'policy' as const },
      mode: 'fixture' as const,
      planned: manifest.planned,
      results: manifest.samples.map((sample) => ({
        sampleId: sample.sampleId,
        group: sample.group,
        verdict: 'passed' as const,
        observation: { runMode: 'fixture' }
      }))
    });

    const missingMode = mkReport();
    delete (missingMode.results[0] as Record<string, unknown>).observation;
    const modeGate = gateRunResult(missingMode as never);
    expect(modeGate.exitCode).toBe(1);
    expect(modeGate.reasons).toContain('isolation_mode_missing');

    const regrouped = mkReport();
    const row = regrouped.results[0] as Record<string, unknown>;
    row.group = 'diagnosis';
    row.verdict = 'needs_review';
    const groupGate = gateRunResult(regrouped as never);
    expect(groupGate.exitCode).toBe(1);
    expect(groupGate.reasons).toContain('group_mismatch');
  });

  it('对照不可比只由 comparison 处理，门禁不给出发布结论', () => {
    const gate = evaluateNativeGate({
      suite: 'intent',
mode: 'fixture',
planned: 1,
      results: [{ sampleId: 'intent-policy-01', verdict: 'failed' }],
      expectedIds: ['intent-policy-01'],
diagnosisIds: []
    });
    expect(gate.exitCode).toBe(1);
    expect(gate.reasons).toContain('mandatory_failed');
    expect(JSON.stringify(gate)).not.toMatch(/发布|上线|approve/i);
  });
});
