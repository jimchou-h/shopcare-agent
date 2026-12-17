import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  parsePolicyVectorDataset,
  parseVectorEvalArgs
} from './policy-vector-eval-contracts.js';
import {
  buildAdoptionReport,
  runPolicyVectorComparison,
  writePolicyVectorReport
} from './policy-vector-eval-runner.js';
import {
  decidePolicyVectorAdoption,
  formatPolicyVectorDecision,
  parsePolicyVectorAdoptionReport
} from './policy-vector-eval-decision.js';

/**
 * #136 配对评测替身入口。
 *
 * 读固定观测聚合数据，产出分阶段报告与采用判据输入；本入口不发任何真实请求，
 * 真机对照由独立评测方在批准预算后另行执行。
 */
export async function main(): Promise<void> {
  const options = parseVectorEvalArgs(process.argv.slice(2));
  const raw: unknown = JSON.parse(await readFile(options.datasetPath, 'utf8'));
  const dataset = parsePolicyVectorDataset(raw);
  const comparison = runPolicyVectorComparison({ dataset });
  const paths = writePolicyVectorReport(comparison, resolve(options.outputDir));

  // 判据输入经同一 strict schema 回读，确保替身与独立真机报告走同一套结论逻辑。
  const adoption = buildAdoptionReport(comparison, comparison.run.id);
  const parsed = parsePolicyVectorAdoptionReport(adoption);
  if (!parsed.success) {
    throw new Error('聚合结果未通过采用判据契约校验，不能给出结论。');
  }
  const decision = decidePolicyVectorAdoption(parsed.data);

  process.stdout.write(`聚合报告：${paths.markdown}\n`);
  process.stdout.write(`汇总数据：${paths.json}\n`);
  process.stdout.write(`判据输入：${paths.adoption}\n`);
  // 替身数据必然未评估；明确提示真机对照尚未执行，需确认预算后由独立方运行。
  if (decision.status === 'not_evaluated') {
    process.stdout.write('提示：真机评测未运行，需用户确认预算后由独立评测方执行。\n');
  }
  process.stdout.write(`${formatPolicyVectorDecision(decision)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`配对评测失败：${message}\n`);
    process.exitCode = 1;
  });
}
