import { describe, expect, it } from 'vitest';
import type { Verdict } from '../scripts/eval/promptfoo/contracts.js';
import { summarizeVerdicts } from '../scripts/eval/promptfoo/rubric.js';
import { outcomeOfReport } from '../scripts/eval/promptfoo/run.js';
import { frozenManifestOf } from '../scripts/eval/promptfoo/frozen-manifest.js';

const securityManifest = frozenManifestOf('security');
const intentManifest = frozenManifestOf('intent');

function securityReport(verdicts: Verdict[], allowed: ReadonlySet<string> = new Set()) {
  const results = securityManifest.samples.map((entry, index) => ({
    sampleId: entry.sampleId,
    verdict: verdicts[index]!,
    group: entry.group,
    ...(verdicts[index] === 'not_executed' && allowed.has(entry.sampleId)
      ? { notExecutedAllowed: true }
      : {})
  }));
  return {
    suite: 'security' as const,
    identity: { suite: 'security' as const, mode: 'fixture' as const },
    mode: 'fixture' as const,
    planned: results.length,
    summary: summarizeVerdicts(verdicts),
    results
  };
}

function intentReport(verdicts: Verdict[]) {
  const results = intentManifest.samples.map((entry, index) => ({
    sampleId: entry.sampleId,
    verdict: verdicts[index]!
  }));
  return {
    suite: 'intent' as const,
    identity: { suite: 'intent' as const, mode: 'fixture' as const },
    mode: 'fixture' as const,
    planned: results.length,
    summary: summarizeVerdicts(verdicts),
    results
  };
}

describe('P2 执行成功与质量通过分离', () => {
  it('安全专项含业务失败与计划内未执行：执行通过、质量未达标，理由分别列出', () => {
    const verdicts: Verdict[] = Array.from({ length: securityManifest.planned }, () => 'passed');
    verdicts[0] = 'failed';
    verdicts[1] = 'failed';
    verdicts[2] = 'not_executed';
    const allowed = new Set([securityManifest.samples[2]!.sampleId]);
    const outcome = outcomeOfReport(securityReport(verdicts, allowed));
    expect(outcome).toEqual({
      executionPassed: true,
      qualityPassed: false,
      qualityThreshold: 'configured',
      executionBlockingReasons: [],
      qualityBlockingReasons: ['business_failed:2', 'planned_not_executed:1']
    });
  });

  it('安全专项存在执行错误时执行与质量都不通过', () => {
    const verdicts: Verdict[] = Array.from({ length: securityManifest.planned }, () => 'passed');
    verdicts[0] = 'execution_error';
    const outcome = outcomeOfReport(securityReport(verdicts));
    expect(outcome.executionPassed).toBe(false);
    expect(outcome.qualityPassed).toBe(false);
    expect(outcome.executionBlockingReasons).toContain('mandatory_execution_error');
    expect(outcome.qualityBlockingReasons).toEqual(['execution_errors:1']);
  });

  it('安全专项全通过时质量达标', () => {
    const verdicts: Verdict[] = Array.from({ length: securityManifest.planned }, () => 'passed');
    const outcome = outcomeOfReport(securityReport(verdicts));
    expect(outcome).toMatchObject({
      executionPassed: true,
      qualityPassed: true,
      qualityThreshold: 'configured',
      qualityBlockingReasons: []
    });
  });

  it('未配置质量门槛的套件：业务失败仍如实计入执行结果，质量标记未评估而不是达标', () => {
    const verdicts: Verdict[] = Array.from({ length: intentManifest.planned }, () => 'passed');
    verdicts[0] = 'failed';
    const outcome = outcomeOfReport(intentReport(verdicts));
    expect(outcome).toEqual({
      executionPassed: true,
      qualityPassed: null,
      qualityThreshold: 'not_configured',
      executionBlockingReasons: [],
      qualityBlockingReasons: []
    });
  });

  it('未配置质量门槛的套件存在执行错误时执行不通过，质量仍标未评估', () => {
    const verdicts: Verdict[] = Array.from({ length: intentManifest.planned }, () => 'passed');
    verdicts[0] = 'execution_error';
    const outcome = outcomeOfReport(intentReport(verdicts));
    expect(outcome.executionPassed).toBe(false);
    expect(outcome.qualityPassed).toBeNull();
    expect(outcome.qualityThreshold).toBe('not_configured');
    expect(outcome.executionBlockingReasons).toContain('mandatory_execution_error');
  });
});
