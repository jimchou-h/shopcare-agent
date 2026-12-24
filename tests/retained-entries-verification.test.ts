import {
  existsSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import {
  authorizeExternalPlan,
  externalPlanDigest
} from '../scripts/eval/external-call-guard';
import { buildReleaseHoldoutPlan } from '../scripts/eval/release-holdout';
import { runPromptfooEval } from '../scripts/eval/promptfoo/run';
import { runProcess } from './support/async-process';
import { removeTempDir } from './support/temp';

/**
 * 6.2 保留入口复核：策略/链路/生成、三路对照、发布/留出/三路发布与旧查看器。
 * 只运行本地替身与文件输入，不读取 .env，不发起任何真实外呼。
 */

const tempDirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) removeTempDir(dir);
});

function runTsx(
  script: string,
  args: readonly string[],
  options: { cwd?: string } = {}
) {
  return runProcess(
    process.execPath,
    ['--import', 'tsx', resolve(script), ...args],
    {
      cwd: options.cwd ?? process.cwd(),
      timeoutMs: 120_000,
      env: {
        ...process.env,
        PROMPTFOO_DISABLE_TELEMETRY: '1',
        PROMPTFOO_DISABLE_UPDATE: '1'
      }
    }
  );
}

function releaseMetrics() {
  return {
    hitAt5: { numerator: 90, denominator: 100 },
    answeredAccuracy: { numerator: 86, denominator: 100 },
    baselineAnsweredAccuracy: { numerator: 60, denominator: 100 },
    noAnswerFalseAnswer: { numerator: 0, denominator: 10 },
    criticalRegressions: 0,
    newCriticalMistakes: 0,
    p95Ms: 120,
    p95BudgetMs: 200
  };
}

function releaseReport() {
  return {
    schemaVersion: '1.0',
    reportId: 'independent-2026-12-24',
    datasetVersion: 'independent-holdout-2',
    corpusVersion: '2026-12-02.1',
    codeVersion: '8a7040d',
    generatedAt: '2026-12-24T00:00:00Z',
    evaluator: '独立评测侧',
    strategy: 'candidate',
    answerMode: 'real',
    metrics: releaseMetrics()
  };
}

function threeWayReleaseReport() {
  const count = (numerator: number, denominator: number) => ({
    numerator,
    denominator,
    value: denominator === 0 ? null : numerator / denominator
  });
  const route = (accuracy: number, hit: number, falseAnswer: number) => ({
    answeredAccuracy: count(accuracy, 50),
    hitAt5: count(hit, 50),
    noAnswerFalseAnswer: count(falseAnswer, 5),
    evidenceRetention: count(45, 50),
    p95EndToEndMs: 120,
    upstreamFailures: 0
  });
  return {
    schemaVersion: '1.0',
    reportId: 'independent-2026-12-24',
    run: {
      datasetVersion: 'shadow-holdout-v1',
      corpusVersion: '2026-12-02.1',
      indexFingerprint: 'abc123',
      codeVersion: '8a7040d',
      evaluationSet: 'independent_holdout',
      generationMode: 'real',
      evaluator: 'independent-team',
      model: 'deepseek-chat',
      retrievalStrategy: 'rrf-rerank',
      answerChain: 'candidate',
      candidateBudget: 5,
      configDifferences: []
    },
    metrics: {
      A: route(40, 47, 0),
      B: route(45, 48, 0),
      C: route(46, 47, 0)
    },
    keyRegressions: { total: 8, passed: 8, failures: [] },
    newKeyErrors: 0
  };
}

it('发布入口：完整独立报告可切换，缺必测基线与缺报告均只判未评估', async () => {
  const dir = tempDir('shopcare-release-');

  const completePath = join(dir, 'complete.json');
  writeFileSync(completePath, JSON.stringify(releaseReport()), 'utf8');
  const completeOut = join(dir, 'complete-out');
  const complete = await runTsx('scripts/eval/release.ts', [
    `--report=${completePath}`,
    `--out=${completeOut}`
  ]);
  expect(complete.status, complete.stderr + complete.stdout).toBe(0);
  expect(complete.stdout).toContain('结论：switch_to_candidate');
  expect(complete.stdout).toContain('全部门槛达标');
  expect(readFileSync(join(completeOut, 'release-decision.md'), 'utf8')).toContain('switch_to_candidate');
  expect(JSON.parse(readFileSync(join(completeOut, 'release-decision.json'), 'utf8')))
    .toMatchObject({ status: 'switch_to_candidate', reasons: [] });

  // 缺必测的同版基线：不能证明收益，不得判为可采用。
  const missingBaselinePath = join(dir, 'missing-baseline.json');
  writeFileSync(missingBaselinePath, JSON.stringify({
    ...releaseReport(),
    metrics: { ...releaseMetrics(), baselineAnsweredAccuracy: { numerator: 0, denominator: 0 } }
  }), 'utf8');
  const incompleteOut = join(dir, 'incomplete-out');
  const incomplete = await runTsx('scripts/eval/release.ts', [
    `--report=${missingBaselinePath}`,
    `--out=${incompleteOut}`
  ]);
  expect(incomplete.status, incomplete.stderr + incomplete.stdout).toBe(0);
  expect(incomplete.stdout).toContain('结论：not_evaluated');
  expect(incomplete.stdout).toContain('baseline_not_evaluated');
  expect(incomplete.stdout).not.toContain('switch_to_candidate');
  expect(JSON.parse(readFileSync(join(incompleteOut, 'release-decision.json'), 'utf8')))
    .toMatchObject({ status: 'not_evaluated', reasons: ['baseline_not_evaluated'] });

  // 缺独立报告：只留未评估记录，不采用替身补位。
  const missingOut = join(dir, 'missing-out');
  const missing = await runTsx('scripts/eval/release.ts', [`--out=${missingOut}`]);
  expect(missing.status, missing.stderr + missing.stdout).toBe(0);
  expect(missing.stdout).toContain('结论：not_evaluated');
  expect(missing.stdout).toContain('no_independent_report');
  expect(missing.stdout).not.toContain('switch_to_candidate');
  expect(JSON.parse(readFileSync(join(missingOut, 'release-decision.json'), 'utf8')))
    .toMatchObject({ status: 'not_evaluated', reasons: ['no_independent_report'] });

  // 非法参数直接失败，不写决策。
  const unknown = await runTsx('scripts/eval/release.ts', ['--switch-default=candidate']);
  expect(unknown.status).toBe(1);
  expect(unknown.stderr).toContain('未知发布决策参数');
}, 90_000);

it('三路发布入口：完整报告给 ready 但默认策略仍为 rule；缺必测指标或报告不得判为可采用', async () => {
  const dir = tempDir('shopcare-three-way-release-');
  const completePath = join(dir, 'complete.json');
  writeFileSync(completePath, JSON.stringify(threeWayReleaseReport()), 'utf8');
  const complete = await runTsx('scripts/eval/three-way-release.ts', [`--report=${completePath}`]);
  expect(complete.status, complete.stderr + complete.stdout).toBe(0);
  expect(complete.stdout).toContain('结论：ready');
  expect(complete.stdout).toContain('默认策略：rule');
  expect(complete.stdout).toContain('原因码：无');

  const incompleteReport = threeWayReleaseReport();
  incompleteReport.metrics.C.hitAt5 = { numerator: 0, denominator: 0, value: null };
  const incompletePath = join(dir, 'incomplete.json');
  writeFileSync(incompletePath, JSON.stringify(incompleteReport), 'utf8');
  const incomplete = await runTsx('scripts/eval/three-way-release.ts', [`--report=${incompletePath}`]);
  expect(incomplete.status, incomplete.stderr + incomplete.stdout).toBe(0);
  expect(incomplete.stdout).toContain('结论：not_evaluated');
  expect(incomplete.stdout).not.toContain('结论：ready');
  expect(incomplete.stdout).toContain('incomplete_metrics');
  expect(incomplete.stdout).toContain('默认策略：rule');

  // 报告缺失/不可读在入口失败，不产生可采用结论。
  const missing = await runTsx('scripts/eval/three-way-release.ts', [`--report=${join(dir, 'absent.json')}`]);
  expect(missing.status).toBe(1);
  expect(missing.stderr).toContain('发布决策失败');
}, 90_000);

it('留出入口：完整预算确认可授权；缺确认、缺摘要或预算不足均拒绝且 CLI 预检零外呼', async () => {
  const dataset = {
    version: 'synthetic-holdout-v1',
    evaluationSet: 'independent_holdout' as const,
    samples: [
      { id: 'h1', question: '合成一', expectation: { response: 'answered' as const, evidenceIds: [], keyFacts: [] } },
      { id: 'h2', question: '合成二', expectation: { response: 'answered' as const, evidenceIds: [], keyFacts: [] } }
    ]
  };
  const directSet = { version: 'direct-v1' };
  const built = buildReleaseHoldoutPlan(['--max-calls=2', '--confirm-budget'], dataset, directSet);
  expect(authorizeExternalPlan(built.plan, {
    ...built.confirmArgs,
    confirmDigest: externalPlanDigest(built.plan)
  }).maxCalls).toBe(2);
  expect(() => authorizeExternalPlan(built.plan, built.confirmArgs))
    .toThrowError(expect.objectContaining({ code: 'confirm_digest_required' }));
  const noConfirm = buildReleaseHoldoutPlan(['--max-calls=2'], dataset, directSet);
  expect(() => authorizeExternalPlan(noConfirm.plan, {
    ...noConfirm.confirmArgs,
    confirmDigest: externalPlanDigest(noConfirm.plan)
  })).toThrowError(expect.objectContaining({ code: 'confirm_budget_required' }));
  const tooLow = buildReleaseHoldoutPlan(['--max-calls=1', '--confirm-budget'], dataset, directSet);
  expect(() => authorizeExternalPlan(tooLow.plan, {
    ...tooLow.confirmArgs,
    confirmDigest: externalPlanDigest(tooLow.plan)
  })).toThrowError(expect.objectContaining({ code: 'budget_insufficient' }));

  const cli = await runTsx('scripts/eval/release-holdout.ts', []);
  expect(cli.status).toBe(1);
  expect(cli.stderr).toContain('--max-calls');
  expect(`${cli.stdout}${cli.stderr}`).not.toMatch(/DEEPSEEK_API_KEY|sk-[A-Za-z0-9]/);
}, 90_000);

it('策略、链路与生成专项：旧参数 test 子集的分组报告可读回，成功与参数失败退出码明确', async () => {
  const out = tempDir('shopcare-specialized-');
  const strategies = await runTsx('scripts/eval/specialized.ts', [
    '--kind=strategies',
    '--subset=test',
    `--out=${out}`
  ]);
  expect(strategies.status, strategies.stderr + strategies.stdout).toBe(0);
  expect(strategies.stdout).toContain('专项 strategies（test）：预定');
  const strategyReport = JSON.parse(readFileSync(join(out, 'strategies-test.json'), 'utf8'));
  expect(strategyReport).toMatchObject({ kind: 'strategies', subset: 'test' });
  expect(strategyReport.strategies.summary.rule.full.hitAt1.denominator).toBeGreaterThan(0);
  expect(strategyReport.strategies.summary['rrf-rerank'].degraded.executed).toBeGreaterThan(0);
  expect(strategyReport.strategies.degraded.vector).toBeDefined();
  expect(strategyReport.differences.join()).toContain('vector');
  const strategyMarkdown = readFileSync(join(out, 'strategies-test.md'), 'utf8');
  expect(strategyMarkdown).toContain('Hit@1');
  expect(strategyMarkdown).toContain('strategies-test.json');

  const chains = await runTsx('scripts/eval/specialized.ts', [
    '--kind=chains',
    '--subset=test',
    `--out=${out}`
  ]);
  expect(chains.status, chains.stderr + chains.stdout).toBe(0);
  expect(chains.stdout).toContain('专项 chains（test）：预定');
  const chainReport = JSON.parse(readFileSync(join(out, 'chains-test.json'), 'utf8'));
  expect(chainReport.chains.chains).toEqual(['legacy', 'rewrite', 'candidate']);
  expect(chainReport.chains.samples).toBeGreaterThan(0);
  for (const chain of chainReport.chains.chains) {
    expect(chainReport.chains.evaluations[chain].samples).toHaveLength(chainReport.chains.samples);
    expect(chainReport.chains.evaluations[chain].samples.every(
      (sample: { outcomes: Record<string, { answerChain?: string }> }) =>
        sample.outcomes['rrf-rerank']?.answerChain === chain
    )).toBe(true);
  }
  expect(readFileSync(join(out, 'chains-test.md'), 'utf8')).toContain('chains-test.json');

  const generation = await runTsx('scripts/eval/specialized.ts', [
    '--kind=generation',
    '--subset=test',
    `--out=${out}`
  ]);
  expect(generation.status, generation.stderr + generation.stdout).toBe(0);
  expect(generation.stdout).toContain('专项 generation（test）：预定');
  expect(generation.stdout).toContain('必测 1/1');
  const generationReport = JSON.parse(readFileSync(join(out, 'generation-test.json'), 'utf8'));
  expect(generationReport.generation.required).toMatchObject({ total: 1, passed: 1 });
  expect(generationReport.generation.diagnosis.total).toBe(1);
  expect(generationReport.generation.outcomes.some(
    (row: { sampleId: string }) => row.sampleId === 'gen-upstream-error'
  )).toBe(true);
  const generationMarkdown = readFileSync(join(out, 'generation-test.md'), 'utf8');
  expect(generationMarkdown).toContain('gen-upstream-error');
  expect(generationMarkdown).toContain('诊断样本');

  const invalid = await runTsx('scripts/eval/specialized.ts', ['--kind=other', '--subset=test', `--out=${out}`]);
  expect(invalid.status).toBe(1);
  expect(invalid.stderr).toContain('专项评测失败');
}, 120_000);

it('三路对照：旧参数在本地替身下输出 A/B/C 分组报告，非法参数非零退出', async () => {
  const dir = tempDir('shopcare-three-way-');
  // 在临时工作目录运行，避免脚本读取仓库根目录 .env；只为 tsx 加载器与公开语料提供链接。
  symlinkSync(resolve('node_modules'), join(dir, 'node_modules'), 'junction');
  symlinkSync(resolve('content'), join(dir, 'content'), 'junction');
  const out = join(dir, 'out');
  const result = await runTsx('scripts/eval/three-way.ts', [
    `--dataset=${resolve('scripts/eval/dataset/shadow-v1.json')}`,
    '--subset=test',
    '--set=public_dev',
    '--evaluator=local',
    `--out=${out}`
  ], { cwd: dir });
  expect(result.status, result.stderr + result.stdout).toBe(0);
  expect(result.stdout).toContain('聚合报告：');
  const report = JSON.parse(readFileSync(join(out, 'three-way-comparison.json'), 'utf8'));
  expect(report.run).toMatchObject({
    datasetVersion: 'shadow-v1',
    subset: 'test',
    executed: 7,
    config: { evaluationSet: 'public_dev', generationMode: 'stub', evaluator: 'local' }
  });
  for (const route of ['A', 'B', 'C']) {
    expect(report.metrics[route].answeredAccuracy.denominator).toBeGreaterThan(0);
    expect(report.metrics[route].hitAt5.denominator).toBeGreaterThan(0);
    expect(report.metrics[route].p95EndToEndMs).not.toBeNull();
  }
  expect(report.defaultStrategy).toBe('rule');
  expect(report.comparable).toBe(true);
  const markdown = readFileSync(join(out, 'three-way-comparison.md'), 'utf8');
  expect(markdown).toContain('A/B/C 三路对照聚合报告');
  expect(markdown).toContain('| 指标 | A | B | C |');
  const dataset = JSON.parse(readFileSync(resolve('scripts/eval/dataset/shadow-v1.json'), 'utf8'));
  const firstQuestion = String(dataset.samples[0].question);
  expect(`${result.stdout}${markdown}${JSON.stringify(report)}`).not.toContain(firstQuestion);

  const invalid = await runTsx('scripts/eval/three-way.ts', ['--budget-ms=300'], { cwd: dir });
  expect(invalid.status).toBe(1);
  expect(invalid.stderr).toContain('三路评测失败');
}, 90_000);

it('旧查看器：对照预检按同一报告读回原生结果，缺测或身份不一致时不可比并退出非零', async () => {
  const dir = tempDir('shopcare-view-compare-');
  const written: string[] = [];
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => {
    written.push(String(chunk));
    return true;
  }) as typeof process.stdout.write);
  const originalConfig = process.env.PROMPTFOO_CONFIG_DIR;
  try {
    await runPromptfooEval(['--suite=intent', '--run-id=baseline', `--out=${dir}`], { env: {} });
    await runPromptfooEval(['--suite=intent', '--run-id=candidate', `--out=${dir}`], { env: {} });
  } finally {
    spy.mockRestore();
    if (originalConfig === undefined) delete process.env.PROMPTFOO_CONFIG_DIR;
    else process.env.PROMPTFOO_CONFIG_DIR = originalConfig;
  }
  expect(written.join('')).toContain('intent 套件');

  const baseline = join(dir, 'baseline', 'intent', 'report.json');
  const candidate = join(dir, 'candidate', 'intent', 'report.json');
  const comparable = await runTsx('scripts/eval/promptfoo/view.ts', [
    `--baseline=${baseline}`,
    `--candidate=${candidate}`
  ]);
  expect(comparable.status, comparable.stderr + comparable.stdout).toBe(0);
  expect(JSON.parse(comparable.stdout)).toMatchObject({
    comparable: true,
    reasons: [],
    baseline: { planned: 15, executed: 15, notExecuted: 0 },
    candidate: { planned: 15, executed: 15, notExecuted: 0 }
  });

  // 候选报告声明有未执行题：即使总分相同也不可比且非零退出。
  const damaged = join(dir, 'candidate', 'intent', 'damaged.json');
  const candidateReport = JSON.parse(readFileSync(candidate, 'utf8'));
  candidateReport.summary.notExecuted = 1;
  writeFileSync(damaged, JSON.stringify(candidateReport), 'utf8');
  const incomplete = await runTsx('scripts/eval/promptfoo/view.ts', [
    `--baseline=${baseline}`,
    `--candidate=${damaged}`
  ]);
  expect(incomplete.status).toBe(1);
  const incompleteOutput = JSON.parse(incomplete.stdout);
  expect(incompleteOutput.comparable).toBe(false);
  expect(incompleteOutput.reasons).toContain('candidate_coverage_incomplete');

  // 查看器源的隔离约束：绑定回环地址并在加载前安装离线守卫。
  const viewSource = readFileSync(resolve('scripts/eval/promptfoo/view.ts'), 'utf8');
  expect(viewSource).toContain("'127.0.0.1'");
  expect(viewSource).toContain("installOfflineFetchGuard('fixture')");
  expect(viewSource).toContain('promptfooProjectDir');
  expect(existsSync(resolve('scripts/eval/promptfoo/view.ts'))).toBe(true);
}, 180_000);
