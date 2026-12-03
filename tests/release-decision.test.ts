import { describe, expect, it } from 'vitest';
import {
  decideDefaultStrategy,
  formatReleaseDecision,
  parseReleaseReport,
  type ReleaseDecisionInput
} from '../scripts/eval/release-decision';

const metrics = {
  hitAt5: { numerator: 90, denominator: 100 },
  answeredAccuracy: { numerator: 86, denominator: 100 },
  baselineAnsweredAccuracy: { numerator: 60, denominator: 100 },
  noAnswerFalseAnswer: { numerator: 0, denominator: 10 },
  criticalRegressions: 0,
  newCriticalMistakes: 0,
  p95Ms: 120,
  p95BudgetMs: 200
};

const report: ReleaseDecisionInput = {
  schemaVersion: '1.0',
  reportId: 'independent-2026-12-03',
  datasetVersion: 'independent-holdout-2',
  corpusVersion: '2026-12-02.1',
  codeVersion: 'abc1234',
  generatedAt: '2026-12-03T00:00:00Z',
  evaluator: '独立评测侧',
  strategy: 'candidate',
  answerMode: 'real',
  metrics
};

describe('独立聚合报告契约', () => {
  it('只接受聚合字段，逐题原文与问句字段被拒绝', () => {
    expect(parseReleaseReport(report)).toEqual(report);
    expect(() =>
      parseReleaseReport({
        ...report,
        samples: [{ question: '换货期限是多久？', answer: '7 天' }]
      })
    ).toThrow();
    expect(() => parseReleaseReport({ ...report, metrics: { ...metrics, p95Ms: '120' } })).toThrow();
    const { baselineAnsweredAccuracy: _baseline, ...withoutBaseline } = metrics;
    expect(() => parseReleaseReport({ ...report, metrics: withoutBaseline })).toThrow();
    expect(() =>
      parseReleaseReport({ ...report, reportId: '换货期限是多久？回答:由商家承担' })
    ).toThrow();
  });
});

describe('默认策略发布门槛', () => {
  it('全部达标且有明确收益时允许切换候选策略', () => {
    const decision = decideDefaultStrategy(report);
    expect(decision.status).toBe('switch_to_candidate');
    expect(decision.reasons).toEqual([]);
  });

  it('诊断集 19/24 未达 85% 时保留规则策略', () => {
    const decision = decideDefaultStrategy({
      ...report,
      metrics: {
        ...metrics,
        hitAt5: { numerator: 24, denominator: 24 },
        answeredAccuracy: { numerator: 19, denominator: 24 },
        baselineAnsweredAccuracy: { numerator: 6, denominator: 24 },
        noAnswerFalseAnswer: { numerator: 0, denominator: 3 },
        p95Ms: 3.807,
        p95BudgetMs: 200
      }
    });
    expect(decision.status).toBe('keep_rule');
    expect(decision.reasons).toContain('answered_accuracy_below_threshold');
  });

  it('同版规则基线缺失或分母不一致时不得切换', () => {
    const noBaseline = decideDefaultStrategy({
      ...report,
      metrics: { ...metrics, baselineAnsweredAccuracy: { numerator: 0, denominator: 0 } }
    });
    expect(noBaseline.status).toBe('not_evaluated');
    expect(noBaseline.reasons).toContain('baseline_not_evaluated');

    const differentSamples = decideDefaultStrategy({
      ...report,
      metrics: { ...metrics, baselineAnsweredAccuracy: { numerator: 6, denominator: 10 } }
    });
    expect(differentSamples.status).toBe('not_evaluated');
    expect(differentSamples.reasons).toContain('baseline_denominator_mismatch');
  });

  it('替身模式即使指标达标也不能作为发布依据', () => {
    const decision = decideDefaultStrategy({ ...report, answerMode: 'mock' });
    expect(decision.status).toBe('not_evaluated');
    expect(decision.reasons).toEqual(['real_model_not_evaluated']);
  });

  it('收益不足、关键回归或延迟超预算分别给出稳定原因', () => {
    expect(
      decideDefaultStrategy({
        ...report,
        metrics: { ...metrics, baselineAnsweredAccuracy: { numerator: 86, denominator: 100 } }
      }).reasons
    ).toContain('no_clear_gain_over_rule');
    expect(
      decideDefaultStrategy({
        ...report,
        metrics: { ...metrics, criticalRegressions: 1, newCriticalMistakes: 1 }
      }).reasons
    ).toEqual(expect.arrayContaining(['critical_regression', 'new_critical_mistake']));
    expect(
      decideDefaultStrategy({
        ...report,
        metrics: { ...metrics, p95Ms: 201 }
      }).reasons
    ).toContain('p95_over_budget');
  });

  it('没有独立报告或真机未评估时不作发布判断', () => {
    const missing = decideDefaultStrategy({ ...report, unavailable: 'no_independent_report' });
    expect(missing.status).toBe('not_evaluated');
    expect(missing.reasons).toEqual(['no_independent_report']);
    const mockOnly = decideDefaultStrategy({ ...report, unavailable: 'real_model_not_evaluated' });
    expect(mockOnly.status).toBe('not_evaluated');
    const markdown = formatReleaseDecision(missing);
    expect(markdown).toContain('not_evaluated');
    expect(markdown).toContain('no_independent_report');
  });
});
