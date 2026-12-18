import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { FAQ_CORPUS_VERSION } from '../../src/server/faq/corpus.js';
import type { EvalSubset } from './contracts.js';
import { readEvaluationDataset, selectSamples } from './dataset.js';
import { compareStrategies, type StrategyComparison } from './strategy-compare.js';
import { ALL_COMPARE_STRATEGIES, type CompareStrategy } from './strategy-types.js';
import {
  checkCoverage,
  replayGenerations,
  type GenerationOutcome
} from './generation-replay.js';
import {
  formatStrategyComparison
} from './report.js';

/**
 * 11.2 旧专项能力的独立可复跑入口。
 *
 * 8.3 把 --strategies/--chains 与独立 test 子集下线后，只剩固定样例的局部测试，
 * 无法像旧入口那样按子集逐题对照策略与汇总。这里复用现有策略对照与生成回放模块，
 * 从公开 v1.json 选择 dev/test 子集，输出版本、分组与差异。全程离线、无 Key，
 * 不读独立留出集；策略未提供向量适配器时明确记为未执行，不冒充成功。
 */

export type SpecializedKind = 'strategies' | 'generation';

export interface SpecializedOptions {
  kind: SpecializedKind;
  subset: EvalSubset;
  outDir: string;
}

export interface SpecializedReport {
  kind: SpecializedKind;
  subset: EvalSubset;
  version: string;
  corpusVersion: string;
  planned: number;
  strategies?: StrategyComparison;
  generation?: {
    outcomes: GenerationOutcome[];
    required: ReturnType<typeof checkCoverage>['required'];
    diagnosis: ReturnType<typeof checkCoverage>['diagnosis'];
  };
  differences: string[];
}

export function parseSpecializedArgs(argv: readonly string[]): SpecializedOptions {
  let kind: SpecializedKind | undefined;
  let subset: EvalSubset = 'dev';
  let outDir = 'reports/eval/specialized';
  for (const arg of argv) {
    if (arg.startsWith('--kind=')) {
      const value = arg.slice('--kind='.length);
      if (value !== 'strategies' && value !== 'generation') throw new Error('--kind 只支持 strategies 或 generation');
      kind = value;
    } else if (arg.startsWith('--subset=')) {
      const value = arg.slice('--subset='.length);
      if (value !== 'dev' && value !== 'test' && value !== 'all') throw new Error('--subset 只支持 dev、test 或 all');
      subset = value;
    } else if (arg.startsWith('--out=')) {
      outDir = arg.slice('--out='.length);
      if (!outDir) throw new Error('--out 需要目录路径');
    } else {
      throw new Error('未知参数（已脱敏）');
    }
  }
  if (!kind) throw new Error('缺少 --kind=strategies|generation');
  return { kind, subset, outDir };
}

/** 运行专项对照；返回可断言的报告，并把 JSON/Markdown 写到 outDir。 */
export async function runSpecialized(options: SpecializedOptions): Promise<SpecializedReport> {
  const dataset = await readEvaluationDataset();
  const samples = selectSamples(dataset.samples, options.subset);
  const differences: string[] = [];
  let report: SpecializedReport['strategies'];
  let generation: SpecializedReport['generation'];

  if (options.kind === 'strategies') {
    report = compareStrategies(samples, {
      strategies: ALL_COMPARE_STRATEGIES,
      budget: 5,
      version: dataset.version
    });
    for (const [strategy, reason] of Object.entries(report.degraded)) {
      differences.push(`${strategy}: 未执行（${reason}）`);
    }
    for (const sample of report.samples) {
      diffsOfStrategies(sample).forEach((line) => differences.push(`${sample.sampleId}: ${line}`));
    }
  } else {
    const outcomes = await replayGenerations(options.subset);
    const coverage = checkCoverage(outcomes, outcomes.map((row) => row.sampleId));
    generation = {
      outcomes,
      required: coverage.required,
      diagnosis: coverage.diagnosis
    };
    coverage.required.failures.forEach((line) => differences.push(line));
    coverage.diagnosis.observed.forEach((line) => differences.push(`诊断 ${line}`));
  }

  const result: SpecializedReport = {
    kind: options.kind,
    subset: options.subset,
    version: dataset.version,
    corpusVersion: FAQ_CORPUS_VERSION,
    planned: samples.length,
    ...(report ? { strategies: report } : {}),
    ...(generation ? { generation } : {}),
    differences
  };
  mkdirSync(options.outDir, { recursive: true });
  writeFileSync(resolve(options.outDir, `${options.kind}-${options.subset}.json`), `${JSON.stringify(result, null, 2)}\n`, 'utf8');
  const markdown = options.kind === 'strategies' && report
    ? formatStrategyComparison(report)
    : renderGenerationMarkdown(result);
  writeFileSync(resolve(options.outDir, `${options.kind}-${options.subset}.md`), `${markdown}\n`, 'utf8');
  return result;
}

function diffsOfStrategies(sample: {
  sampleId: string;
  strategies?: unknown;
  candidates: Record<CompareStrategy, { ids: string[] }>;
  executed: Record<CompareStrategy, boolean>;
}): string[] {
  const lines: string[] = [];
  const active = ALL_COMPARE_STRATEGIES.filter((strategy) => sample.executed[strategy]);
  if (active.length < 2) return lines;
  const base = sample.candidates[active[0]!]?.ids.join('>') ?? '';
  for (const strategy of active.slice(1)) {
    const current = sample.candidates[strategy]?.ids.join('>') ?? '';
    if (current !== base) lines.push(`${active[0]}≠${strategy}`);
  }
  return lines;
}

function renderGenerationMarkdown(report: SpecializedReport): string {
  const generation = report.generation;
  if (!generation) return `# ${report.kind} ${report.subset}\n`;
  const lines = [
    `# 生成样本专项回放（${report.subset}）`,
    '',
    `- 数据集版本：${report.version}；语料版本：${report.corpusVersion}`,
    `- 必测：${generation.required.passed}/${generation.required.total} 通过`,
    `- 诊断样本：${generation.diagnosis.observed.join('，') || '无'}`,
    '',
    '| 样本 ID | 子集 | 状态 | 引用 | 结论 |',
    '| --- | --- | --- | --- | --- |'
  ];
  for (const row of generation.outcomes) {
    lines.push(`| ${row.sampleId} | ${row.subset} | ${row.status} | ${row.evidenceId ?? '无'} | ${row.passed ? '通过' : row.failures.join('；')} |`);
  }
  return lines.join('\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const options = parseSpecializedArgs(process.argv.slice(2));
    const result = await runSpecialized(options);
    const failed = result.generation && result.generation.required.passed !== result.generation.required.total;
    process.stdout.write(
      `专项 ${result.kind}（${result.subset}）：预定 ${result.planned}；差异 ${result.differences.length}\n`
    );
    if (failed) process.exitCode = 1;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`专项评测失败：${message}\n`);
    process.exitCode = 1;
  }
}
