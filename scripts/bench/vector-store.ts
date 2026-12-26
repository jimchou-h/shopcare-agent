import { randomBytes } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { cleanupBenchInstance } from './vector-instance.js';
import { installBenchNetworkGuard } from './vector-offline.js';
import { parseBenchCommand } from './vector-plan.js';
import { renderBenchmarkReport } from './vector-report.js';
import { failureCode } from './vector-round.js';
import { persistJson, runBenchmark } from './vector-run.js';

const USAGE = [
  'pnpm bench:vector-store [--profile=smoke|standard|million] [--run-id=<16 lowercase hex>]',
  '  [--project=shopcare-bench-<run-id>] [--endpoint=127.0.0.1:<port>]',
  'pnpm bench:vector-store --recover-10k=<original-standard-run-id> [--run-id=<new-id>]',
  'pnpm bench:vector-store --cleanup=<run-id>',
  'Local synthetic data. Output directory is reports/vector-store-benchmark/<run-id>.'
].join('\n');

async function main(args: readonly string[]): Promise<void> {
  const command = parseBenchCommand(args);
  if (command.kind === 'help') {
    process.stdout.write(`${USAGE}\n`);
    return;
  }
  installBenchNetworkGuard();
  const root = resolve('reports/vector-store-benchmark');
  if (command.kind === 'cleanup') {
    const runDirectory = resolve(root, command.runId);
    const result = await cleanupBenchInstance({ runId: command.runId, runDirectory });
    // 恢复的清理结论单独记录，保留中断时的原始清单与状态。
    await persistJson(resolve(runDirectory, 'cleanup-recovery.json'), result);
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }

  const runId = command.runId ?? randomBytes(8).toString('hex');
  await mkdir(root, { recursive: true });
  const directory = resolve(root, runId);
  const controller = new AbortController();
  const stop = () => controller.abort(new Error('bench_interrupted'));
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  process.stdout.write(`${JSON.stringify({ runId, directory, profile: command.profile })}\n`);
  try {
    const result = await runBenchmark(directory, runId, command, controller.signal);
    try {
      const started = performance.now();
      const report = await renderBenchmarkReport(directory, result);
      result.report = { complete: report.complete, problems: report.problems, renderTimeMs: performance.now() - started };
      await persistJson(resolve(directory, 'run.json'), result);
      if (command.profile !== 'smoke' && !report.complete) {
        process.stdout.write(`${JSON.stringify({ runId, stage: 'report-incomplete', problems: report.problems })}\n`);
        process.exitCode = 1;
      }
    } catch (error) {
      const reportPath = resolve(directory, 'run.json');
      result.status = 'incomplete';
      result.errors.push(failureCode(error, 'bench_report_render_failed'));
      await persistJson(reportPath, result);
      process.exitCode = 1;
    }
    if (result.status !== 'complete') process.exitCode = 1;
    process.stdout.write(`${JSON.stringify({
      runId,
      status: process.exitCode ? 'incomplete' : result.status,
      cleanup: result.cleanup?.status,
      errors: result.errors
    })}\n`);
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}

main(process.argv.slice(2)).catch((error: unknown) => {
  process.stderr.write(`${failureCode(error, 'bench_cli_failed')}\n`);
  process.exitCode = 1;
});
