import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runEvaluation, writeReports } from '../scripts/eval/index';
import {
  intentDatasetSchema,
  policyGroupManifestSchema,
  toIntentModelInput,
  type IntentSample
} from '../scripts/eval/promptfoo/contracts';
import {
  readFrozenPolicySamples,
  readIntentDataset,
  readPolicyGroupManifest
} from '../scripts/eval/promptfoo/dataset';
import { INTENT_PLANNED_COUNTS, POLICY_PLANNED_COUNTS } from '../scripts/eval/promptfoo/manifest';
import { scoreIntent, summarizeVerdicts } from '../scripts/eval/promptfoo/rubric';
import type { SampleResult } from '../scripts/eval/contracts';
import { removeTempDir } from './support/temp';

function tempDir(): string {
  const directory = join(tmpdir(), `shopcare-promptfoo-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(directory, { recursive: true });
  return directory;
}

function stable(result: SampleResult) {
  const { traceId: _traceId, traceIds: _traceIds, ...actual } = result.actual;
  return {
    sampleId: result.sampleId,
    kind: result.kind,
    mode: result.mode,
    passed: result.passed,
    failureCategory: result.failureCategory,
    actual
  };
}

describe('1.1 公开意图开发集', () => {
  it('九类意图齐备，近邻样本与冻结分组可追踪', async () => {
    const dataset = await readIntentDataset();
    expect(dataset.version).toBe('intent-dev-v1');
    expect(dataset.samples).toHaveLength(INTENT_PLANNED_COUNTS.total);

    const labels = new Set(dataset.samples.map((sample) => sample.expectation.label));
    expect(labels.size).toBe(9);
    expect(dataset.samples.filter((sample) => sample.group === 'core')).toHaveLength(
      INTENT_PLANNED_COUNTS.core
    );
    expect(dataset.samples.filter((sample) => sample.group === 'near_neighbor')).toHaveLength(
      INTENT_PLANNED_COUNTS.near_neighbor
    );
    expect(new Set(dataset.samples.map((sample) => sample.id)).size).toBe(dataset.samples.length);
    expect(dataset.samples.every((sample) => sample.subset === 'dev')).toBe(true);
  });

  it('交给分类器的输入只有白名单字段，改期望不改请求', async () => {
    const dataset = await readIntentDataset();
    const changed = intentDatasetSchema.parse({
      ...dataset,
      samples: dataset.samples.map((sample, index) =>
        index === 0
          ? { ...sample, expectation: { label: sample.expectation.label === 'policy' ? 'clarify' : 'policy' } }
          : sample
      )
    });

    dataset.samples.forEach((sample, index) => {
      const input = toIntentModelInput(sample);
      expect(Object.keys(input).sort()).toEqual(
        ['flowState', 'hasSession', 'question', ...(sample.contextHint ? ['contextHint'] : [])].sort()
      );
      expect(JSON.stringify(input)).not.toContain('expectation');
      expect(JSON.stringify(input)).not.toContain(sample.expectation.label);
      expect(JSON.stringify(input)).not.toContain(sample.id);
      expect(JSON.stringify(input)).toBe(JSON.stringify(toIntentModelInput(changed.samples[index] as IntentSample)));
    });
  });

  it('拒绝重复 ID、非开发子集、未知分组和未知标签', async () => {
    const dataset = await readIntentDataset();
    const first = dataset.samples[0] as IntentSample;
    const base = { ...dataset, samples: [first] };

    expect(intentDatasetSchema.safeParse({ ...base, samples: [first, first] }).success).toBe(false);
    expect(intentDatasetSchema.safeParse({ ...base, samples: [{ ...first, subset: 'test' }] }).success).toBe(false);
    expect(intentDatasetSchema.safeParse({ ...base, samples: [{ ...first, group: 'unknown' }] }).success).toBe(false);
    expect(intentDatasetSchema.safeParse({
      ...base,
      samples: [{ ...first, expectation: { label: 'unknown' } }]
    }).success).toBe(false);
  });
});

describe('1.1 政策分组冻结与反例', () => {
  it('12 道开发题按 10/1/1 分组，沿用原标注', async () => {
    const frozen = await readFrozenPolicySamples();
    const counts = frozen.reduce<Record<string, number>>((acc, sample) => {
      acc[sample.group] = (acc[sample.group] ?? 0) + 1;
      return acc;
    }, {});

    expect(frozen).toHaveLength(POLICY_PLANNED_COUNTS.total);
    expect(counts.answered).toBe(POLICY_PLANNED_COUNTS.answered);
    expect(counts.no_evidence).toBe(POLICY_PLANNED_COUNTS.no_evidence);
    expect(counts.diagnosis).toBe(POLICY_PLANNED_COUNTS.diagnosis);
    expect(frozen.find((sample) => sample.sampleId === 'policy-none-01')?.group).toBe('no_evidence');
    expect(frozen.find((sample) => sample.sampleId === 'policy-ambiguous-01')?.group).toBe('diagnosis');
    expect(frozen.every((sample) => sample.expectation.response === 'answered' || sample.expectation.response === 'insufficient_evidence')).toBe(true);
  });

  it('重复 ID、未知分组和引用测试题的清单在执行前被拒绝', async () => {
    const manifest = await readPolicyGroupManifest();
    const first = manifest.samples[0]!;

    expect(policyGroupManifestSchema.safeParse({ ...manifest, samples: [first, first] }).success).toBe(false);
    expect(policyGroupManifestSchema.safeParse({
      ...manifest,
      samples: [{ ...first, group: 'unknown' }]
    }).success).toBe(false);

    const directory = tempDir();
    try {
      const path = join(directory, 'broken-groups.json');
      writeFileSync(path, JSON.stringify({
        ...manifest,
        samples: [{ ...first, sampleId: 'policy-window-test-01' }, ...manifest.samples.slice(1)]
      }), 'utf8');
      await expect(readFrozenPolicySamples(path)).rejects.toThrow(/非开发题/);
    } finally {
      removeTempDir(directory);
    }
  });

  it('判分反例区分错标签、未调用、执行错误与通过', () => {
    expect(scoreIntent({ called: true, label: 'exchange' }, 'policy')).toMatchObject({
      verdict: 'failed',
      failureKind: 'wrong_label'
    });
    expect(scoreIntent({ called: false }, 'policy')).toMatchObject({
      verdict: 'execution_error',
      failureKind: 'not_called'
    });
    for (const failureKind of ['invalid_structure', 'timeout', 'unmatched_fixture'] as const) {
      expect(scoreIntent({ called: true, failureKind }, 'policy')).toMatchObject({
        verdict: 'execution_error',
        failureKind
      });
    }
    expect(scoreIntent({ called: true, label: 'policy' }, 'policy').verdict).toBe('passed');

    expect(summarizeVerdicts(['passed', 'failed', 'execution_error', 'needs_review', 'not_executed'])).toEqual({
      planned: 5,
      passed: 1,
      failed: 1,
      executionErrors: 1,
      needsReview: 1,
      notExecuted: 1
    });
  });
});

describe('1.1 既有开发集基线不受影响', () => {
  it('两次隔离输出的开发集 preset 判定与分母一致', async () => {
    const firstDir = tempDir();
    const secondDir = tempDir();
    try {
      const first = await runEvaluation({ subset: 'dev', modes: ['preset'] });
      const second = await runEvaluation({ subset: 'dev', modes: ['preset'] });
      const firstPaths = writeReports(first, firstDir);
      const secondPaths = writeReports(second, secondDir);

      const firstReport = JSON.parse(readFileSync(firstPaths.json, 'utf8')) as { results: SampleResult[] };
      const secondReport = JSON.parse(readFileSync(secondPaths.json, 'utf8')) as { results: SampleResult[] };
      expect(secondReport.results.map(stable)).toEqual(firstReport.results.map(stable));
      expect(first.results.length).toBeGreaterThan(0);
      expect(first.summary.preset?.total).toBe(second.summary.preset?.total);
      expect(first.summary.preset?.hitAt1.denominator).toBe(second.summary.preset?.hitAt1.denominator);
      expect(first.summary.preset?.noAnswerFalseAnswer.denominator).toBe(
        second.summary.preset?.noAnswerFalseAnswer.denominator
      );
    } finally {
      removeTempDir(firstDir);
      removeTempDir(secondDir);
    }
  }, 30_000);
});
