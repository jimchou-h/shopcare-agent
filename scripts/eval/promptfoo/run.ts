import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { EvaluateResult, EvaluateSummaryV2, EvaluateSummaryV3 } from 'promptfoo';
import type { IntentFailureKind, IntentLabel, PolicyGroup, Verdict } from './contracts.js';
import { readFrozenPolicySamples, readIntentDataset, type FrozenPolicySample } from './dataset.js';
import { readIntentFixtures } from './intent-fixtures.js';
import { buildIntentTestSuite } from './intent-suite.js';
import {
  INTENT_SUITE_VERSION,
  POLICY_SUITE_VERSION,
  PROMPTFOO_VERSION,
  PROMPTFOO_SUITES,
  type PromptfooSuite
} from './manifest.js';
import { readPolicyFixtures } from './policy-fixtures.js';
import { scorePolicyObservation, type PolicyFailureKind, type PolicyObservation } from './policy-provider.js';
import { buildPolicyTestSuite } from './policy-suite.js';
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

  if (!suite) throw new Error('必须显式指定 --suite intent 或 --suite policy');
  // 真实模式仍在开发中：在请求前退出，绝不隐式用替身冒充真机结果。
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

export interface PolicyPromptfooReport {
  suite: 'policy';
  suiteVersion: string;
  fixtureVersion: string;
  toolVersion: string;
  mode: 'fixture';
  node: string;
  planned: number;
  summary: ReturnType<typeof summarizeVerdicts>;
  groups: Record<PolicyGroup, ReturnType<typeof summarizeVerdicts>>;
  results: Array<{
    sampleId: string;
    group: PolicyGroup;
    expected: {
      response: string;
      evidenceIds: string[];
      keyFacts: string[];
    };
    actual: string;
    verdict: Verdict;
    failureKind?: PolicyFailureKind;
    observation: PolicyObservation;
  }>;
}

export type AnyPromptfooReport = PromptfooReport | PolicyPromptfooReport;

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
  return {
    suite: 'intent',
    suiteVersion: INTENT_SUITE_VERSION,
    fixtureVersion: 'intent-fixtures-v1',
    toolVersion: PROMPTFOO_VERSION,
    mode: 'fixture',
    node: process.version,
    planned: results.length,
    summary: summarizeVerdicts(results.map((result) => result.verdict)),
    results
  };
}

function parsePolicyObservation(output: string): PolicyObservation | undefined {
  try {
    const raw: unknown = JSON.parse(output);
    if (!raw || typeof raw !== 'object') return undefined;
    return raw as PolicyObservation;
  } catch {
    return undefined;
  }
}

function buildPolicyReport(
  summary: EvaluateSummaryV3 | EvaluateSummaryV2,
  samples: readonly FrozenPolicySample[]
): PolicyPromptfooReport {
  const byId = new Map(samples.map((sample) => [sample.sampleId, sample]));
  const groupVerdicts: Record<PolicyGroup, Verdict[]> = {
    answered: [],
    no_evidence: [],
    diagnosis: []
  };
  const results = summary.results.map((result: EvaluateResult) => {
    const sampleId = String(result.vars?.sampleId ?? '');
    const sample = byId.get(sampleId);
    if (!sample) throw new Error(`结果出现未冻结的政策样本 ID：${sampleId}`);
    const output = String(result.response?.output ?? '');
    const observation = parsePolicyObservation(output);
    if (!observation) {
      groupVerdicts[sample.group].push('execution_error');
      return {
        sampleId,
        group: sample.group,
        expected: sample.expectation,
        actual: output,
        verdict: 'execution_error' as Verdict,
        failureKind: 'invalid_structure' as PolicyFailureKind,
        observation: {
          status: 'invalid_structure',
          httpStatus: 0,
          quoteLocatable: false,
          generationCalls: 0,
          candidates: [],
          modelInputCandidates: [],
          degraded: true,
          failure: 'invalid_structure'
        } satisfies PolicyObservation
      };
    }
    const score = scorePolicyObservation(sample, observation);
    const verdict: Verdict = observation.failure
      ? 'execution_error'
      : sample.group === 'diagnosis'
        ? 'needs_review'
        : score.pass
          ? 'passed'
          : 'failed';
    groupVerdicts[sample.group].push(verdict);
    return {
      sampleId,
      group: sample.group,
      expected: sample.expectation,
      actual: `${observation.status}|出处=${observation.sourceId ?? 'none'}|生成=${observation.generationCalls}`,
      verdict,
      ...(observation.failure ? { failureKind: observation.failure } : {}),
      observation
    };
  });
  return {
    suite: 'policy',
    suiteVersion: POLICY_SUITE_VERSION,
    fixtureVersion: 'policy-fixtures-v1',
    toolVersion: PROMPTFOO_VERSION,
    mode: 'fixture',
    node: process.version,
    planned: results.length,
    summary: summarizeVerdicts(results.map((result) => result.verdict)),
    groups: {
      answered: summarizeVerdicts(groupVerdicts.answered),
      no_evidence: summarizeVerdicts(groupVerdicts.no_evidence),
      diagnosis: summarizeVerdicts(groupVerdicts.diagnosis)
    },
    results
  };
}

function printReport(report: AnyPromptfooReport, reportPath: string, callEntries: number): void {
  process.stdout.write(
    `${report.suite} 套件：${report.summary.passed}/${report.planned} 通过；` +
      `失败 ${report.summary.failed}，执行错误 ${report.summary.executionErrors}，` +
      `待复核 ${report.summary.needsReview}，未执行 ${report.summary.notExecuted}\n`
  );
  for (const result of report.results) {
    process.stdout.write(
      `${result.sampleId}\t${JSON.stringify(result.expected)}\t实际 ${result.actual}\t${result.verdict}` +
        `${'failureKind' in result && result.failureKind ? `\t${result.failureKind}` : ''}\n`
    );
  }
  process.stdout.write(`本地报告：${reportPath}\n`);
  process.stdout.write(`被测调用次数条目：${callEntries}\n`);
}

export async function runPromptfooEval(argv: readonly string[] = process.argv.slice(2)): Promise<AnyPromptfooReport> {
  const options = parsePromptfooArgs(argv);
  const outputDir = resolve(options.outDir);
  mkdirSync(outputDir, { recursive: true });
  configureOffline(outputDir);

  const { default: promptfoo } = await import('promptfoo');

  if (options.suite === 'intent') {
    const dataset = await readIntentDataset();
    const fixtures = await readIntentFixtures();
    const expectedById = new Map(dataset.samples.map((sample) => [sample.id, sample.expectation.label]));
    const suiteDir = resolve(outputDir, 'intent');
    mkdirSync(suiteDir, { recursive: true });
    const { testSuite, provider } = buildIntentTestSuite(dataset, fixtures, {
      outputPath: resolve(suiteDir, 'promptfoo-results.json')
    });
    const record = await promptfoo.evaluate(testSuite, { cache: false, maxConcurrency: 4 });
    const report = buildReport(await record.toEvaluateSummary(), expectedById);
    const reportPath = resolve(suiteDir, 'report.json');
    writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    printReport(report, reportPath, provider.callCounts().size);
    return report;
  }

  const samples = await readFrozenPolicySamples();
  const fixtures = await readPolicyFixtures();
  const suiteDir = resolve(outputDir, 'policy');
  mkdirSync(suiteDir, { recursive: true });
  const { testSuite, provider } = buildPolicyTestSuite(samples, fixtures, {
    outputPath: resolve(suiteDir, 'promptfoo-results.json')
  });
  const record = await promptfoo.evaluate(testSuite, { cache: false, maxConcurrency: 1 });
  const report = buildPolicyReport(await record.toEvaluateSummary(), samples);
  const reportPath = resolve(suiteDir, 'report.json');
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  printReport(report, reportPath, provider.callCounts().size);
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runPromptfooEval().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`Promptfoo 评测失败：${message}\n`);
    process.exitCode = 1;
  });
}
