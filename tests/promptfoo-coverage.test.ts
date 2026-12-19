import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import {
  COVERAGE_CLI,
  COVERAGE_ENV,
  COVERAGE_ENTRIES,
  coverageEntryById,
  legacyDevPresetIds,
  assertMigrationReady,
  REQUIRED_COVERAGE_COUNTS,
  type CoverageBasis
} from './support/eval-coverage-map';
import type { IntentLabel } from '../scripts/eval/promptfoo/contracts';
import { readIntentDataset, readFrozenPolicySamples } from '../scripts/eval/promptfoo/dataset';
import { toIntentModelInput } from '../scripts/eval/promptfoo/contracts';
import { DEFAULT_DATASET_PATH, readEvaluationDataset, selectSamples } from '../scripts/eval/dataset';

describe('6.1 旧检查到新入口的覆盖映射', () => {
  it('记录实际父版本与工具版本', () => {
    expect(COVERAGE_ENV.parent).toMatch(/^[0-9a-f]{7,40}$/);
    expect(COVERAGE_ENV.node).toMatch(/^v?\d+\.\d+\.\d+$/);
    expect(COVERAGE_ENV.pnpm).toMatch(/^\d+\.\d+\.\d+$/);
    expect(COVERAGE_ENV.promptfoo).toBe('0.120.0');
  });

  it('旧公开 dev 的 preset 40 题逐 ID 有唯一映射，generation 题另有承接', async () => {
    const dataset = await readEvaluationDataset();
    const dev = selectSamples(dataset.samples, 'dev');
    const presetIds = dev.filter((sample) => sample.kind !== 'generation').map((sample) => sample.id);
    const generationIds = dev.filter((sample) => sample.kind === 'generation').map((sample) => sample.id);

    expect(presetIds).toHaveLength(40);
    expect(generationIds).toHaveLength(4);
    expect(legacyDevPresetIds()).toEqual(presetIds);

    const mapped = COVERAGE_ENTRIES.map((entry) => entry.legacyId);
    expect(new Set(mapped).size).toBe(mapped.length);
    for (const id of [...presetIds, ...generationIds]) {
      const entry = coverageEntryById(id);
      expect(entry, `旧 dev 题 ${id} 缺少承接`).toBeDefined();
      expect(entry!.target).not.toBe('');
    }
  });

  it('政策 12 题与意图 15 题独立登记，政策分组 10/1/1', async () => {
    const frozen = await readFrozenPolicySamples();
    const intent = await readIntentDataset();
    const policyIds = frozen.map((sample) => sample.sampleId);

    expect(policyIds).toHaveLength(12);
    expect(new Set(policyIds).size).toBe(12);
    expect(COVERAGE_ENTRIES.filter((entry) => entry.legacyKind === 'policy')).toHaveLength(12);
    expect(intent.samples).toHaveLength(15);
    expect(new Set(intent.samples.map((sample) => sample.id)).size).toBe(15);

    const groups = frozen.reduce<Record<string, number>>((acc, sample) => {
      acc[sample.group] = (acc[sample.group] ?? 0) + 1;
      return acc;
    }, {});
    expect(groups).toEqual({ answered: 10, no_evidence: 1, diagnosis: 1 });
  });

  it('映射区分同口径、主动改变与需承接', () => {
    const bases = new Set<CoverageBasis>(COVERAGE_ENTRIES.map((entry) => entry.basis));
    expect(bases.has('same')).toBe(true);
    expect(bases.has('changed')).toBe(true);
    expect(bases.has('carry')).toBe(true);
    for (const entry of COVERAGE_ENTRIES) {
      expect(['same', 'changed', 'carry']).toContain(entry.basis);
      expect(entry.note.length).toBeGreaterThan(0);
    }
  });

  it('登记测试子集、strategies、chains、CI 产物与调用方', () => {
    expect(COVERAGE_CLI.subsets).toEqual(['dev', 'test', 'all']);
    expect(COVERAGE_CLI.strategies).toEqual(['rule', 'bm25', 'vector', 'rrf', 'rrf-rerank']);
    expect(COVERAGE_CLI.chains).toEqual(['legacy', 'rewrite', 'candidate']);
    // 11.2：专项用独立 CLI 按子集复跑；回答链路保留确定性单元回归。
    expect(COVERAGE_CLI.chainRegression).toBe('tests/policy-answer-chain.test.ts');
    expect(COVERAGE_CLI.specializedCommands.strategies).toContain('eval:strategies');
    expect(COVERAGE_CLI.specializedCommands.chains).toBe('pnpm eval:chains --subset=test');
    expect(COVERAGE_CLI.specializedCommands.generation).toContain('eval:generation');
    expect(COVERAGE_CLI.ciArtifact).toContain('reports/eval');
    expect(COVERAGE_CLI.consumers.length).toBeGreaterThan(0);
    expect(COVERAGE_CLI.consumers.some((item) => item.includes('.github/workflows/ci.yml'))).toBe(true);
  });

  it('8.1 专项入口与旧报告承接已登记，CI 产物与旧目录隔离', () => {
    assertMigrationReady();
    expect(COVERAGE_CLI.replacementCiArtifact).not.toBe(COVERAGE_CLI.ciArtifact);
    expect(COVERAGE_CLI.replacementCiArtifact).toBe('reports/eval/promptfoo/ci');
    for (const [name, command] of Object.entries(COVERAGE_CLI.specializedCommands)) {
      const file = COVERAGE_CLI.specializedFiles[name as keyof typeof COVERAGE_CLI.specializedFiles];
      expect(command.startsWith('pnpm eval:')).toBe(true);
      expect(file.startsWith('scripts/eval/')).toBe(true);
    }
  });

  it('8.1 遗漏任一旧断言类别或承接入口都阻止切换', () => {
    expect(() => assertMigrationReady(COVERAGE_ENTRIES.filter(
      (entry) => entry.legacyId !== COVERAGE_ENTRIES[0]!.legacyId
    ))).toThrow(/迁移覆盖未收口/);

    const broken = COVERAGE_ENTRIES.map((entry, index) =>
      index === 0 ? { ...entry, target: 'tests/does-not-exist.ts' } : entry
    );
    expect(() => assertMigrationReady(broken)).toThrow(/承接入口缺失/);

    const expected = Object.values(REQUIRED_COVERAGE_COUNTS).reduce((sum, count) => sum + count, 0);
    expect(COVERAGE_ENTRIES).toHaveLength(expected);
  });

  it('改期望断言不改变交给分类器的输入与替身匹配上下文', async () => {
    const dataset = await readIntentDataset();
    const changed = {
      ...dataset,
      samples: dataset.samples.map((sample, index) =>
        index === 0
          ? {
              ...sample,
              expectation: {
                label: (sample.expectation.label === 'policy' ? 'clarify' : 'policy') as IntentLabel
              }
            }
          : sample
      )
    };
    dataset.samples.forEach((sample, index) => {
      expect(JSON.stringify(toIntentModelInput(sample))).toBe(
        JSON.stringify(toIntentModelInput(changed.samples[index]!))
      );
    });
  });

  it('政策期望留在断言侧，改标注不改变冻结题面', async () => {
    const frozen = await readFrozenPolicySamples();
    const changed = frozen.map((sample) =>
      sample.sampleId === frozen[0]!.sampleId
        ? { ...sample, expectation: { ...sample.expectation, response: 'insufficient_evidence' as const } }
        : sample
    );
    // 被测请求只取 question；期望改在断言侧不影响冻结题干与分组。
    frozen.forEach((sample, index) => {
      expect(changed[index]!.question).toBe(sample.question);
      expect(changed[index]!.group).toBe(sample.group);
    });
  });

  it('映射只引用公开 dev 题与公开 v1 test 生成样本，不读取私有留出集', async () => {
    const dataset = await readEvaluationDataset();
    const devIds = new Set(selectSamples(dataset.samples, 'dev').map((sample) => sample.id));
    const publicTestGeneration = new Set(
      selectSamples(dataset.samples, 'test')
        .filter((sample) => sample.kind === 'generation')
        .map((sample) => sample.id)
    );
    for (const entry of COVERAGE_ENTRIES) {
      const isPublic = devIds.has(entry.legacyId) || publicTestGeneration.has(entry.legacyId);
      expect(isPublic, `${entry.legacyId} 不是公开样本`).toBe(true);
    }
    const raw = await readFile(new URL('./support/eval-coverage-map.ts', import.meta.url), 'utf8');
    expect(raw).not.toMatch(/independent[-_]holdout|independent-holdout/i);
  });
});
