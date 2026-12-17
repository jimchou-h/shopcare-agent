import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { EvaluateResult, EvaluateSummaryV2, EvaluateSummaryV3 } from 'promptfoo';
import type { IntentFailureKind, IntentLabel, Verdict } from './contracts.js';
import { readIntentDataset } from './dataset.js';
import { readIntentFixtures } from './intent-fixtures.js';
import { buildIntentTestSuite } from './intent-suite.js';
import { INTENT_SUITE_VERSION, PROMPTFOO_VERSION, PROMPTFOO_SUITES, type PromptfooSuite } from './manifest.js';
import { scoreIntent, summarizeVerdicts } from './rubric.js';

export interface PromptfooCliOptions {
  suite: PromptfooSuite;
  outDir: string;
  mode: 'fixture' | 'real';
}

export function parsePromptfooArgs(argv: readonly string[]): PromptfooCliOptions {
  let suite: PromptfooSuite | undefined;
  let outDir = 'reports/eval/promptfoo';
  let mode: 'fixture' | 'real' = 'fixture';

  for (const arg of argv) {
    if (arg.startsWith('--suite=')) {
      const value = arg.slice('--suite='.length) as PromptfooSuite;
      if (!(PROMPTFOO_SUITES as readonly string[]).includes(value)) {
        throw new Error(`未知套件：${value}`);
      }
      suite = value;
    } else if (arg.startsWith('--out=')) {
      outDir = arg.slice('--out='.length);
      if (!outDir) throw new Error('--out 需要目录路径');
    } else if (arg.startsWith('--mode=')) {
      const value = arg.slice('--mode='.length);
      if (value !== 'fixture' && value !== 'real') throw new Error('--mode 只支持 fixture 或 real');
      mode = value;
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }

  // 2.2 与 3.1 尚未开发：在请求前退出，绝不隐式使用替身冒充真机结果。
  if (suite !== 'intent') throw new Error('当前仅开放 --suite intent，政策套件待后续任务接入');
  if (mode === 'real') throw new Error('真实模式需单独的套件、模型与预算授权，当前未开放');
  return { suite, outDir, mode };
}

function configureOffline(outputDir: string): void {
  // 在动态导入 promptfoo 之前设置，避免遥测、更新检查或结果共享产生外发。
  process.env.PROMPTFOO_DISABLE_TELEMETRY = '1';
  process.env.PROMPTFOO_DISABLE_UPDATE = '1';
  process.env.PROMPTFOO_CONFIG_DIR = resolve(outputDir, '.promptfoo');
  process.env.PROMPTFOO_CACHE_PATH = resolve(outputDir, '.cache');
}

export interface PromptfooReport {
  suite: 'intent';
  suiteVersion: string;
  fixtureVersion: string;
  toolVersion: string;
  mode: 'fixture';
  node: string;
  planned: number;
  summary: ReturnType<typeof summarizeVerdicts>;
  results: Array<{
    sampleId: string;
    expected: IntentLabel;
    actual: string;
    verdict: Verdict;
    failureKind?: IntentFailureKind;
  }>;
}

function buildReport(
  summary: EvaluateSummaryV3 | EvaluateSummaryV2,
  expectedById: Map<string, IntentLabel>
): PromptfooReport {
  const results = summary.results.map((result: EvaluateResult) => {
    const sampleId = String(result.vars?.sampleId ?? '');
    const expected = expectedById.get(sampleId);
    if (!expected) throw new Error(`结果出现未冻结的样本 ID：${sampleId}`);
    const actual = String(result.response?.output ?? '');
    const failureKind = actual.startsWith('ERROR:')
      ? (actual.slice('ERROR:'.length) as IntentFailureKind)
      : undefined;
    const score = failureKind
      ? scoreIntent({ called: failureKind !== 'not_called', failureKind }, expected)
      : scoreIntent({ called: true, label: actual as IntentLabel }, expected);
    return {
      sampleId,
      expected,
      actual,
      verdict: score.verdict,
      ...(score.failureKind ? { failureKind: score.failureKind } : {})
    };
  });
  const verdicts = results.map((result) => result.verdict);
  return {
    suite: 'intent',
    suiteVersion: INTENT_SUITE_VERSION,
    fixtureVersion: 'intent-fixtures-v1',
    toolVersion: PROMPTFOO_VERSION,
    mode: 'fixture',
    node: process.version,
    planned: results.length,
    summary: summarizeVerdicts(verdicts),
    results
  };
}

export async function runPromptfooEval(argv: readonly string[] = process.argv.slice(2)): Promise<PromptfooReport> {
  const options = parsePromptfooArgs(argv);
  const outputDir = resolve(options.outDir);
  mkdirSync(outputDir, { recursive: true });
  configureOffline(outputDir);

  const { default: promptfoo } = await import('promptfoo');
  const dataset = await readIntentDataset();
  const fixtures = await readIntentFixtures();
  const expectedById = new Map(dataset.samples.map((sample) => [sample.id, sample.expectation.label]));

  const { testSuite, provider } = buildIntentTestSuite(dataset, fixtures, {
    outputPath: resolve(outputDir, 'intent', 'promptfoo-results.json')
  });
  mkdirSync(resolve(outputDir, 'intent'), { recursive: true });
  const record = await promptfoo.evaluate(testSuite, { cache: false, maxConcurrency: 4 });
  const summary = await record.toEvaluateSummary();
  const report = buildReport(summary, expectedById);

  const reportPath = resolve(outputDir, 'intent', 'report.json');
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  process.stdout.write(
    `意图套件：${report.summary.passed}/${report.planned} 通过；` +
      `失败 ${report.summary.failed}，执行错误 ${report.summary.executionErrors}，待复核 ${report.summary.needsReview}，未执行 ${report.summary.notExecuted}\n`
  );
  for (const result of report.results) {
    process.stdout.write(
      `${result.sampleId}\t期望 ${result.expected}\t实际 ${result.actual}\t${result.verdict}` +
        `${result.failureKind ? `\t${result.failureKind}` : ''}\n`
    );
  }
  process.stdout.write(`本地报告：${reportPath}\n`);
  process.stdout.write(`分类器调用次数条目：${provider.callCounts().size}\n`);
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runPromptfooEval().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`Promptfoo 评测失败：${message}\n`);
    process.exitCode = 1;
  });
}
