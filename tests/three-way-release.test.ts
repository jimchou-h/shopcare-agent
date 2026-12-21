import { describe, expect, it } from 'vitest';
import {
  decideThreeWayRelease,
  parseThreeWayReleaseReport,
  parseThreeWayReleaseArgs,
  type ThreeWayReleaseReport
} from '../scripts/eval/three-way-release';

function count(numerator: number, denominator: number) {
  return { numerator, denominator, value: denominator === 0 ? null : numerator / denominator };
}

function report(overrides: Record<string, unknown> = {}): ThreeWayReleaseReport {
  const base: ThreeWayReleaseReport = {
    schemaVersion: '1.0',
    reportId: 'independent-2026-12-06',
    run: {
      datasetVersion: 'shadow-holdout-v1',
      corpusVersion: '2026-12-02.1',
      indexFingerprint: 'abc123',
      codeVersion: '5827e44',
      evaluationSet: 'independent_holdout',
      generationMode: 'real',
      evaluator: 'independent-team',
      model: 'deepseek-chat',
      retrievalStrategy: 'rrf-rerank',
      answerChain: 'candidate',
      candidateBudget: 5,
      configDifferences: []
    },
    metrics: {
      A: {
        answeredAccuracy: count(40, 50),
        hitAt5: count(47, 50),
        noAnswerFalseAnswer: count(0, 5),
        evidenceRetention: count(45, 50),
        p95EndToEndMs: 120,
        upstreamFailures: 0
      },
      B: {
        answeredAccuracy: count(45, 50),
        hitAt5: count(48, 50),
        noAnswerFalseAnswer: count(0, 5),
        evidenceRetention: count(46, 50),
        p95EndToEndMs: 150,
        upstreamFailures: 0
      },
      C: {
        answeredAccuracy: count(46, 50),
        hitAt5: count(47, 50),
        noAnswerFalseAnswer: count(0, 5),
        evidenceRetention: count(46, 50),
        p95EndToEndMs: 180,
        upstreamFailures: 1
      }
    },
    keyRegressions: { total: 8, passed: 8, failures: [] },
    newKeyErrors: 0,
    ...overrides
  };
  return base;
}

describe('#45 独立真机发布决策', () => {
  it('逐项达标时给出 ready，但默认策略仍为 rule', () => {
    const decision = decideThreeWayRelease(report());
    expect(decision.status).toBe('ready');
    expect(decision.reasons).toEqual([]);
    expect(decision.defaultStrategy).toBe('rule');
    expect(decision.conditions.every((condition) => condition.passed)).toBe(true);
  });

  it('C 未超过 A 时记录稳定失败原因', () => {
    const invalid = report({
      metrics: {
        ...report().metrics,
        C: { ...report().metrics.C, answeredAccuracy: count(40, 50) }
      }
    });
    const decision = decideThreeWayRelease(invalid);
    expect(decision.status).toBe('not_ready');
    expect(decision.reasons).toContain('no_gain_over_a');
  });

  it('公开集、替身模式、配置差异与缺报告记未评估', () => {
    expect(decideThreeWayRelease(undefined).status).toBe('not_evaluated');
    expect(
      decideThreeWayRelease(
        report({ run: { ...report().run, evaluationSet: 'public_dev' } })
      ).status
    ).toBe('not_evaluated');
    expect(
      decideThreeWayRelease(report({ run: { ...report().run, generationMode: 'stub' } })).status
    ).toBe('not_evaluated');
    expect(
      decideThreeWayRelease(
        report({ run: { ...report().run, configDifferences: ['模型版本不同'] } })
      ).status
    ).toBe('not_evaluated');
  });

  it('严格 schema 拒绝题集、逐题答复和引文字段', () => {
    expect(parseThreeWayReleaseReport(report()).success).toBe(true);
    expect(parseThreeWayReleaseReport({ ...report(), samples: [] }).success).toBe(false);
    expect(parseThreeWayReleaseReport({ ...report(), answers: [] }).success).toBe(false);
    expect(parseThreeWayReleaseReport({ ...report(), quote: '原文' }).success).toBe(false);
  });

  it('CLI 只读取显式报告路径', () => {
    expect(parseThreeWayReleaseArgs(['--report=reports/independent.json'])).toEqual({
      reportPath: 'reports/independent.json'
    });
    expect(() => parseThreeWayReleaseArgs(['--switch-default=candidate'])).toThrow();
  });
});
