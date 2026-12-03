import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  decideDefaultStrategy,
  formatReleaseDecision,
  parseReleaseReport,
  type ReleaseDecisionInput
} from './release-decision.js';

/** 没有独立聚合报告时也要留下可审计的未评估记录，不能用替身结果补位。 */
function missingReport(): ReleaseDecisionInput {
  return {
    schemaVersion: '1.0',
    reportId: 'independent-report-not-provided',
    datasetVersion: 'unknown',
    corpusVersion: 'unknown',
    codeVersion: 'unknown',
    generatedAt: new Date().toISOString(),
    evaluator: '未提供',
    strategy: 'candidate',
    answerMode: 'mock',
    metrics: {
      hitAt5: { numerator: 0, denominator: 0 },
      answeredAccuracy: { numerator: 0, denominator: 0 },
      baselineAnsweredAccuracy: { numerator: 0, denominator: 0 },
      noAnswerFalseAnswer: { numerator: 0, denominator: 0 },
      criticalRegressions: 0,
      newCriticalMistakes: 0,
      p95Ms: 0,
      p95BudgetMs: 200
    },
    unavailable: 'no_independent_report'
  };
}

function main(): void {
  const args = process.argv.slice(2);
  const reportArg = args.find((arg) => arg.startsWith('--report='));
  const outArg = args.find((arg) => arg.startsWith('--out='));
  const unknown = args.find((arg) => !arg.startsWith('--report=') && !arg.startsWith('--out='));
  if (unknown) {
    throw new Error(`未知发布决策参数：${unknown}`);
  }
  const raw = reportArg ? JSON.parse(readFileSync(reportArg.slice('--report='.length), 'utf8')) : undefined;
  const report = raw === undefined ? missingReport() : parseReleaseReport(raw);
  const decision = decideDefaultStrategy(report);
  const markdown = formatReleaseDecision(decision);
  process.stdout.write(`${markdown}\n`);

  if (outArg) {
    const outputDir = resolve(outArg.slice('--out='.length));
    mkdirSync(outputDir, { recursive: true });
    writeFileSync(resolve(outputDir, 'release-decision.json'), `${JSON.stringify(decision, null, 2)}\n`, 'utf8');
    writeFileSync(resolve(outputDir, 'release-decision.md'), markdown, 'utf8');
    process.stdout.write(`决策记录：${outputDir}\n`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`发布决策失败：${message}\n`);
    process.exitCode = 1;
  }
}
