import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  parseSpecializedArgs,
  runSpecialized
} from '../scripts/eval/specialized';
import { removeTempDir } from './support/temp';

describe('11.2 专项评测的独立复跑入口', () => {
  it('仅接受显式 kind 与公开子集，未知参数拒绝', () => {
    expect(parseSpecializedArgs(['--kind=strategies', '--subset=test'])).toMatchObject({
      kind: 'strategies', subset: 'test'
    });
    expect(parseSpecializedArgs(['--kind=generation', '--subset=dev'])).toMatchObject({
      kind: 'generation', subset: 'dev'
    });
    expect(() => parseSpecializedArgs([])).toThrow(/缺少 --kind/);
    expect(() => parseSpecializedArgs(['--kind=other'])).toThrow(/--kind/);
    expect(() => parseSpecializedArgs(['--kind=generation', '--subset=holdout'])).toThrow(/--subset/);
    expect(() => parseSpecializedArgs(['--hidden'])).toThrow(/未知参数/);
  });

  it('策略专项按 test 子集逐题对照，输出版本、未执行差异与报告', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shopcare-specialized-strategy-'));
    try {
      const out = join(dir, 'reports');
      const result = await runSpecialized({ kind: 'strategies', subset: 'test', outDir: out });
      expect(result.kind).toBe('strategies');
      expect(result.subset).toBe('test');
      expect(result.version).toMatch(/^v\d/);
      expect(result.planned).toBeGreaterThan(0);
      expect(result.strategies?.samples.length).toBeGreaterThan(0);
      expect(result.strategies?.summary.rule?.full.hitAt1.denominator).toBeGreaterThan(0);
      expect(result.strategies?.summary['rrf-rerank']?.full.executed).toBe(0);
      expect(result.strategies?.summary['rrf-rerank']?.degraded.executed).toBeGreaterThan(0);
      expect(result.strategies?.samples.every((sample) => sample.outcomes['rrf-rerank']?.route === 'rrf-rerank-fallback-bm25')).toBe(true);
      // 未提供向量适配器时明确记为未执行，不冒充成功。
      expect(result.strategies?.degraded.vector).toBeDefined();
      expect(result.differences.join()).toContain('vector');
      expect(existsSync(join(out, 'strategies-test.json'))).toBe(true);
      expect(readFileSync(join(out, 'strategies-test.md'), 'utf8')).toContain('Hit@1');
      expect(readFileSync(join(out, 'strategies-test.md'), 'utf8')).toContain(result.corpusVersion);
      expect(readFileSync(join(out, 'strategies-test.md'), 'utf8')).toContain('`strategies-test.json`');
    } finally {
      removeTempDir(dir);
    }
  }, 120_000);

  it('三条链路使用同一组政策题', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shopcare-chains-'));
    try {
      const result = await runSpecialized({ kind: 'chains', subset: 'test', outDir: dir });
      expect(result.chains?.chains).toEqual(['legacy', 'rewrite', 'candidate']);
      expect(result.chains?.samples).toBeGreaterThan(0);
      expect(readFileSync(join(dir, 'chains-test.md'), 'utf8')).toContain('`chains-test.json`');
      for (const chain of result.chains!.chains) {
        expect(result.chains!.evaluations[chain]!.samples).toHaveLength(result.chains!.samples);
        expect(result.chains!.evaluations[chain]!.samples.every((sample) => sample.outcomes['rrf-rerank']?.answerChain === chain)).toBe(true);
      }
    } finally { removeTempDir(dir); }
  }, 120_000);

  it('生成专项按 test 子集回放，必测项通过且诊断项单列', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shopcare-specialized-gen-'));
    try {
      const out = join(dir, 'reports');
      const result = await runSpecialized({ kind: 'generation', subset: 'test', outDir: out });
      expect(result.kind).toBe('generation');
      expect(result.subset).toBe('test');
      expect(result.generation?.required.total).toBe(1);
      expect(result.generation?.required.passed).toBe(1);
      expect(result.generation?.diagnosis.total).toBe(1);
      expect(result.generation?.outcomes.some((row) => row.sampleId === 'gen-upstream-error')).toBe(true);
      const markdown = readFileSync(join(out, 'generation-test.md'), 'utf8');
      expect(markdown).toContain('gen-upstream-error');
      expect(markdown).toContain('诊断样本');
    } finally {
      removeTempDir(dir);
    }
  }, 120_000);
});
