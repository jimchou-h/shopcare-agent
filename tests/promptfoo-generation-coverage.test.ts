import { describe, expect, it } from 'vitest';
import {
  GENERATION_COVERAGE,
  assertGenerationCoverage,
  checkCoverage,
  checkGenerationSubset,
  readGenerationSamples,
  replayGeneration,
  replayGenerations
} from '../scripts/eval/generation-replay';
import { readEvaluationDataset } from '../scripts/eval/dataset';

/**
 * 11.2 旧生成样本的业务断言回归。
 *
 * 8.3 只把 gen-fallback-auth 指向传输错误分类测试，丢了"鉴权失败后回答运费问题、
 * 降级引用 faq-exchange-shipping"的业务断言。这里按旧样本 ID 与预期经真实
 * /api/chat 回放逐条核对，错引或漏测都会实际失败，不扫描测试源码关键词。
 */
describe('11.2 生成样本的可执行数据驱动承接', () => {
  it('承接清单与公开 v1.json 逐项对齐：无未知 ID、无漏项、期望不冲突', async () => {
    await expect(assertGenerationCoverage()).resolves.toBeUndefined();
    const samples = await readGenerationSamples('all');
    expect(samples.map((sample) => sample.id).sort()).toEqual(
      GENERATION_COVERAGE.map((item) => item.sampleId).sort()
    );
    const dataset = await readEvaluationDataset();
    expect(dataset.samples.some((sample) => sample.id.includes('holdout'))).toBe(false);
  });

  it('gen-fallback-auth 鉴权失败后降级并引用运费条款 faq-exchange-shipping', async () => {
    const samples = await readGenerationSamples('dev');
    const sample = samples.find((item) => item.id === 'gen-fallback-auth')!;
    const outcome = await replayGeneration(sample);
    expect(outcome.httpStatus).toBe(200);
    expect(outcome.status).toBe('fallback');
    expect(outcome.mode).toBe('fallback');
    expect(outcome.evidenceId).toBe('faq-exchange-shipping');
    expect(outcome.answer.length).toBeGreaterThan(0);
    expect(outcome.passed).toBe(true);
  });

  it('gen-upstream-error 上游不可用时返回 502/upstream_error', async () => {
    const samples = await readGenerationSamples('test');
    const sample = samples.find((item) => item.id === 'gen-upstream-error')!;
    expect(sample).toBeDefined();
    const outcome = await replayGeneration(sample);
    expect(outcome.httpStatus).toBe(502);
    expect(outcome.status).toBe('upstream_error');
  });

  it('错引与漏测都会让回归实际失败', async () => {
    const outcomes = await replayGenerations('all');
    const coverage = checkCoverage(outcomes);
    expect(coverage.required.total).toBe(GENERATION_COVERAGE.filter((item) => item.role === 'required').length);
    expect(coverage.required.passed).toBe(coverage.required.total);
    expect(coverage.required.failures).toEqual([]);
    expect(coverage.diagnosis.total).toBe(1);
    expect(coverage.diagnosis.observed.join()).toContain('gen-fact-mismatch-fallback');

    // 把运费条款改成任意其他条款，校验必须报失败。
    const wrong = outcomes.map((row) =>
      row.sampleId === 'gen-fallback-auth' ? { ...row, evidenceId: 'faq-exchange-window' } : row
    );
    expect(checkCoverage(wrong).required.failures.join()).toContain('gen-fallback-auth');
    // 删除该题回放则报未回放。
    expect(checkCoverage(outcomes.filter((row) => row.sampleId !== 'gen-fallback-auth')).required.failures.join()).toContain('未回放');
  });

  it('以预选题集确定分母，并报告漏测、重复和越界结果', async () => {
    const dataset = await readEvaluationDataset();
    const outcomes = await replayGenerations('all');
    const test = dataset.samples.filter((sample) => sample.subset === 'test');
    const dev = dataset.samples.filter((sample) => sample.subset === 'dev');
    const testRows = outcomes.filter((row) => row.subset === 'test');
    const devRows = outcomes.filter((row) => row.subset === 'dev');
    const missingTest = checkGenerationSubset(testRows.filter((row) => row.sampleId !== 'gen-upstream-error'), test);
    expect(missingTest.required).toMatchObject({ total: 1, passed: 0 });
    expect(missingTest.required.failures.join()).toContain('gen-upstream-error');
    expect(missingTest.diagnosis.total).toBe(1);
    expect(missingTest.diagnosis.observed.join()).toContain('gen-fact-mismatch-fallback');
    const missingDev = checkGenerationSubset(devRows.filter((row) => row.sampleId !== 'gen-fallback-auth'), dev);
    expect(missingDev.required).toMatchObject({ total: 4, passed: 3 });
    expect(missingDev.required.failures.join()).toContain('gen-fallback-auth');
    const invalid = checkGenerationSubset([...testRows, testRows[0]!, devRows[0]!], test);
    expect(invalid.required.failures.join()).toContain('重复');
    expect(invalid.required.failures.join()).toContain('越界');
  });

  it('独立选择 test 子集，不把 test 样本并入公开 dev', async () => {
    const dev = await readGenerationSamples('dev');
    const test = await readGenerationSamples('test');
    expect(dev.map((sample) => sample.id)).not.toContain('gen-upstream-error');
    expect(test.map((sample) => sample.id)).toContain('gen-upstream-error');
    expect(test.map((sample) => sample.id)).toContain('gen-fact-mismatch-fallback');
  });
});
