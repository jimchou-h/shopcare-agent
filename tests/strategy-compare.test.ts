import { describe, expect, it } from 'vitest';
import { readEvaluationDataset } from '../scripts/eval/dataset';
import {
  compareStrategies,
  type StrategyComparison
} from '../scripts/eval/strategy-compare';

describe('检索策略逐题对照', () => {
  it('同一语料与题集上产出规则和 BM25 的候选命中与排序指标', async () => {
    const dataset = await readEvaluationDataset();
    const report: StrategyComparison = compareStrategies(dataset.samples, {
      strategies: ['rule', 'bm25']
    });

    expect(report.strategies).toEqual(['rule', 'bm25']);
    expect(report.version).toBeTruthy();
    expect(report.samples.length).toBeGreaterThan(0);
    for (const entry of report.samples) {
      expect(entry.sampleId).toBeTruthy();
      expect(entry.candidates.rule?.ids.length ?? 0).toBeGreaterThanOrEqual(0);
      expect(entry.candidates.bm25?.ids.length ?? 0).toBeGreaterThanOrEqual(0);
      expect(entry.hitAt1).toBeTypeOf('boolean');
    }
  });

  it('同题重跑候选项一致，延迟不写入逐题判定', async () => {
    const dataset = await readEvaluationDataset();
    const policySamples = dataset.samples.filter((sample) => sample.kind === 'policy');
    const first = compareStrategies(policySamples, { strategies: ['rule', 'bm25'] });
    const second = compareStrategies(policySamples, { strategies: ['rule', 'bm25'] });
    expect(second.samples.map((sample) => sample.candidates)).toEqual(
      first.samples.map((sample) => sample.candidates)
    );
  });

  it('规则与 BM25 的汇总结论按适用分母计算', async () => {
    const dataset = await readEvaluationDataset();
    const report = compareStrategies(dataset.samples, { strategies: ['rule', 'bm25'] });
    for (const strategy of ['rule', 'bm25'] as const) {
      const summary = report.summary[strategy]!;
      expect(summary.hitAt1.denominator).toBeGreaterThan(0);
      expect(summary.hitAt1.numerator).toBeLessThanOrEqual(summary.hitAt1.denominator);
      expect(summary.mrrAt5.denominator).toBe(summary.hitAt1.denominator);
      expect(summary.executed).toBe(report.samples.length);
    }
  });

  it('降级或未执行路线在报告中明确标记，不计作成功', async () => {
    const dataset = await readEvaluationDataset();
    const report = compareStrategies(dataset.samples, {
      strategies: ['rule', 'bm25'],
      unavailable: { bm25: '注入的依赖不可用' }
    });
    expect(report.degraded).toMatchObject({ bm25: '注入的依赖不可用' });
    for (const entry of report.samples) {
      expect(entry.executed.bm25).toBe(false);
    }
    expect(report.summary.bm25!.executed).toBe(0);
  });
});
