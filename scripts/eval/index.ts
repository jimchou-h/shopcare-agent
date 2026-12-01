import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readEvaluationDataset, selectSamples } from './dataset.js';
import { writeReports, formatMarkdown, writeStrategyComparison } from './report.js';
import { compareStrategies, type CompareStrategy } from './strategy-compare.js';
import { runEvaluation } from './runner.js';
import type { EvalMode, EvalSubset } from './contracts.js';

export { evaluationDatasetSchema } from './contracts.js';
export type {
  EvalMode,
  EvalSubset,
  EvalRun,
  EvalOptions,
  SampleResult,
  EvaluationDataset
} from './contracts.js';
export { DEFAULT_DATASET_PATH, readEvaluationDataset, selectSamples } from './dataset.js';
export { runEvaluation } from './runner.js';
export { writeReports, formatMarkdown, writeStrategyComparison } from './report.js';
export { compareStrategies } from './strategy-compare.js';
export type { StrategyComparison, CompareStrategy } from './strategy-compare.js';

interface CliOptions {
  subset: EvalSubset;
  modes: EvalMode[];
  outputDir: string;
  datasetPath?: string;
  strategies?: CompareStrategy[];
}

function parseArgs(argv: readonly string[]): CliOptions {
  let subset: EvalSubset = 'all';
  let modes: EvalMode[] = ['preset', 'mock'];
  let outputDir = 'reports/eval';
  let datasetPath: string | undefined;
  let strategies: CompareStrategy[] | undefined;
  let real = false;

  for (const arg of argv) {
    if (arg === '--real') {
      real = true;
    } else if (arg.startsWith('--subset=')) {
      const value = arg.slice('--subset='.length);
      if (value !== 'all' && value !== 'dev' && value !== 'test') {
        throw new Error('--subset 只支持 all、dev 或 test。');
      }
      subset = value;
    } else if (arg.startsWith('--modes=')) {
      const values = arg.slice('--modes='.length).split(',').filter(Boolean);
      if (values.length === 0 || values.some((value) => value !== 'preset' && value !== 'mock' && value !== 'real')) {
        throw new Error('--modes 只支持 preset、mock、real 的逗号分隔组合。');
      }
      modes = [...new Set(values)] as EvalMode[];
    } else if (arg.startsWith('--out=')) {
      outputDir = arg.slice('--out='.length);
    } else if (arg.startsWith('--dataset=')) {
      datasetPath = arg.slice('--dataset='.length);
    } else if (arg.startsWith('--strategies=')) {
      const values = arg.slice('--strategies='.length).split(',').filter(Boolean);
      const valid: CompareStrategy[] = ['rule', 'bm25', 'vector', 'rrf'];
      if (values.length === 0 || values.some((value) => !valid.includes(value as CompareStrategy))) {
        throw new Error('--strategies 只支持 rule、bm25、vector、rrf 的逗号分隔组合。');
      }
      strategies = [...new Set(values)] as CompareStrategy[];
    } else {
      throw new Error(`未知评测参数：${arg}`);
    }
  }

  if (real && !modes.includes('real')) {
    modes = [...modes, 'real'];
  }

  return { subset, modes, outputDir, datasetPath, strategies };
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const run = await runEvaluation({
    subset: options.subset,
    modes: options.modes,
    datasetPath: options.datasetPath,
    ...(options.modes.includes('real') ? { deepseekApiKey: process.env.DEEPSEEK_API_KEY } : {})
  });
  const paths = writeReports(run, resolve(options.outputDir));

  process.stdout.write(`${formatMarkdown(run)}\n`);
  process.stdout.write(`逐题结果：${paths.json}\n`);
  process.stdout.write(`摘要报告：${paths.markdown}\n`);

  if (options.strategies) {
    const dataset = await readEvaluationDataset(options.datasetPath);
    const comparison = compareStrategies(
      dataset.samples.filter((sample) => selectSamples([sample], options.subset).length > 0),
      { strategies: options.strategies }
    );
    const strategyPaths = writeStrategyComparison(comparison, resolve(options.outputDir));
    process.stdout.write(`策略对照：${strategyPaths.markdown}\n`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`评测失败：${message}\n`);
    process.exitCode = 1;
  });
}
