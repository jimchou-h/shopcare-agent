import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, appendFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import type { ApiProvider, EvaluateResult, EvaluateTestSuite } from 'promptfoo';
import { codeCommit } from '../promptfoo/code-version.js';
import { resolveDevelopmentEnvironment } from '../../../src/server/config.js';
import { DEEPSEEK_ENDPOINT } from '../../../src/server/deepseek/client.js';
import {
  authorizeExternalPlan,
  createBudgetedFetch,
  ExternalCallBudget
} from '../external-call-guard.js';
import { buildTasksRealPlan, parseTasksArgs, tasksRuntimeModels } from './authorization.js';
import { planTasks, reconcile, summarize, type Observation } from './metrics.js';
import { scenarios } from './scenarios.js';
import { createMeter } from './meter.js';
import { executeTask } from './runner.js';

const cli = parseTasksArgs(process.argv.slice(2));
const real = cli.real;
const hash = createHash('sha256');
for (const file of readdirSync('scripts/eval/tasks').sort()) {
  if (file.endsWith('.ts')) hash.update(file).update(readFileSync(`scripts/eval/tasks/${file}`));
}
const suiteHash = hash.digest('hex');
let externalBudget: ExternalCallBudget | undefined;
let budgetedFetch: typeof fetch | undefined;
let environment: NodeJS.ProcessEnv | undefined;
if (real) {
  // 参数、计划摘要与确认先于 .env 凭证读取；后续检索模型变化不得沿用旧确认。
  const built = buildTasksRealPlan(cli, suiteHash, process.env);
  const authorization = authorizeExternalPlan(built.plan, built.confirmArgs);
  environment = resolveDevelopmentEnvironment(resolve('.env'));
  const runtimeModels = tasksRuntimeModels(environment);
  if (
    runtimeModels.deepseek !== authorization.plan.models[0] ||
    runtimeModels.embedding !== authorization.plan.models[1] ||
    runtimeModels.rerank !== authorization.plan.models[2]
  ) {
    throw new Error('任务真机模型与已确认计划不一致（授权后环境发生变化）');
  }
  // 只核对开发凭证和配置，尚不外呼。
  createMeter(0, environment).options();
  externalBudget = new ExternalCallBudget(authorization.maxCalls);
  budgetedFetch = createBudgetedFetch({
    budget: externalBudget,
    routes: [
      { provider: 'deepseek', model: runtimeModels.deepseek, endpoints: [DEEPSEEK_ENDPOINT] },
      {
        provider: 'siliconflow',
        model: runtimeModels.embedding,
        endpoints: ['https://api.siliconflow.cn/v1/embeddings']
      },
      {
        provider: 'siliconflow',
        model: runtimeModels.rerank,
        endpoints: ['https://api.siliconflow.cn/v1/rerank']
      }
    ]
  });
}
const plan = planTasks(scenarios, real);
const dir = resolve('reports/eval/tasks', randomUUID());
mkdirSync(dir, { recursive: true });
const save = (name: string, data: unknown) =>
  writeFileSync(resolve(dir, name), JSON.stringify(data, null, 2));
const identity = {
  suite: 'shopcare-tasks-v1',
  commit: codeCommit(),
  suiteHash,
  started: new Date().toISOString(),
  limit: real ? externalBudget!.maxCalls : 0,
  plan
};
save('manifest.json', identity);
console.log(dir);
Object.assign(process.env, {
  PROMPTFOO_DISABLE_TELEMETRY: '1',
  PROMPTFOO_DISABLE_UPDATE: '1',
  PROMPTFOO_CONFIG_DIR: dir,
  PROMPTFOO_CACHE_PATH: resolve(dir, '.cache')
});
const { default: promptfoo } = await import('promptfoo');
const rows: Observation[] = [];
const seen = new Set<string>();

const provider: ApiProvider = {
  id: () => 'shopcare-tasks',
  async callApi(_prompt, context) {
    const key = String(context?.vars.key);
    const task = plan.find((x) => x.key === key);
    if (!task || seen.has(key)) throw Error('任务不在清单中或重复调度');
    seen.add(key);
    // 与 tasks 套件共用同一任务执行路径：只有 real 任务读取凭证并共享额度账本。
    const row = await executeTask(task, { externalBudget, environment, budgetedFetch });
    rows.push(row);
    appendFileSync(resolve(dir, 'attempts.jsonl'), `${JSON.stringify(row)}\n`);
    console.log(key, row.pass, row.reason, row.calls, row.ms);
    return { output: row.pass ? 'PASS' : 'FAIL', metadata: { key, reason: row.reason } };
  }
};
const suite: EvaluateTestSuite = {
  description: 'ShopCare 合成售后任务',
  prompts: [{ raw: '{{key}}', label: '任务编号' }],
  providers: [provider.callApi],
  sharing: false,
  writeLatestResults: false,
  outputPath: resolve(dir, 'promptfoo-results.json'),
  tests: plan.map(({ key }) => ({
    description: key,
    vars: { key },
    assert: [{ type: 'equals', value: 'PASS' }]
  }))
};
const evaluation = await promptfoo.evaluate(suite, { cache: false, maxConcurrency: 1 });
const native = (await evaluation.toEvaluateSummary()).results as EvaluateResult[];
const ordered = reconcile(
  plan,
  rows,
  native.map((r) => ({ key: String(r.vars.key), pass: r.success }))
);
const groups = Object.fromEntries(
  [...new Set(plan.map((p) => p.mode))].map((mode) => [
    mode,
    summarize(ordered.filter((r) => r.mode === mode))
  ])
);
save('summary.json', {
  ...identity,
  groups,
  ...(externalBudget ? { budget: externalBudget.snapshot() } : {}),
  finished: new Date().toISOString()
});
console.log(groups);
if (ordered.some((r) => !r.pass)) process.exitCode = 1;
