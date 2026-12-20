import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, appendFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import type { ApiProvider, EvaluateResult, EvaluateTestSuite } from 'promptfoo';
import { codeCommit } from '../promptfoo/code-version.js';
import { createRecordingTracer } from '../../../src/server/tracing/index.js';
import { createLangfuseExporter } from '../../../src/server/tracing/langfuse.js';
import { planTasks, reconcile, summarize, type Observation } from './metrics.js';
import { scenarios, runScenario } from './scenarios.js';
import { createMeter } from './meter.js';

const args = process.argv.slice(2);
const real = args.length === 1 && args[0] === '--real';
if (args.length && !real) throw Error('仅支持无参数或 --real');
if (real) createMeter(0).options(); // 只核对开发凭证和配置，尚不外呼
const plan = planTasks(scenarios, real);
const dir = resolve('reports/eval/tasks', randomUUID());
mkdirSync(dir, { recursive: true });
const save = (name: string, data: unknown) =>
  writeFileSync(resolve(dir, name), JSON.stringify(data, null, 2));
const hash = createHash('sha256');
for (const file of readdirSync('scripts/eval/tasks').sort()) {
  if (file.endsWith('.ts')) hash.update(file).update(readFileSync('scripts/eval/tasks/' + file));
}
const identity = {
  suite: 'shopcare-tasks-v1',
  commit: codeCommit(),
  suiteHash: hash.digest('hex'),
  started: new Date().toISOString(),
  limit: real ? 240 : 0,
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
let remaining = identity.limit;

// 复用 Langfuse 原生阶段映射，导出到内存。只保留阶段与数值，不记录问句、访客标识或回执。
function localTrace() {
  const stages: string[] = [];
  const apiMs: number[] = [];
  const trace = createLangfuseExporter({
    publicKey: 'pk-lf-local',
    secretKey: 'sk-lf-local',
    baseUrl: 'http://127.0.0.1:9',
    exporter: {
      export(items, done) {
        for (const span of items) {
          stages.push(span.name);
          if (span.name === 'shopcare.request')
            apiMs.push(Math.round(span.duration[0] * 1000 + span.duration[1] / 1e6));
        }
        done({ code: 0 });
      },
      shutdown: async () => {},
      forceFlush: async () => {}
    }
  });
  return { tracer: createRecordingTracer({ sink: trace.sink }), stages, apiMs, close: trace.shutdown };
}

const provider: ApiProvider = {
  id: () => 'shopcare-tasks',
  async callApi(_prompt, context) {
    const key = String(context?.vars.key);
    const task = plan.find((x) => x.key === key);
    if (!task || seen.has(key)) throw Error('任务不在清单中或重复调度');
    seen.add(key);
    const meter = createMeter(task.mode === 'real' ? remaining : 0);
    const options = task.mode === 'real' ? meter.options() : {};
    const trace = localTrace();
    const start = performance.now();
    const result = await runScenario(task.id, { ...options, tracer: trace.tracer }).catch(() => ({
      pass: false,
      reason: 'execution_error',
      turns: 0,
      writes: -1,
      expectedWrites: -1,
      toolCalls: 0
    }));
    const ms = Math.round(performance.now() - start);
    const usage = meter.snapshot();
    remaining -= usage.calls;
    await trace.close();
    const row = { ...task, ...result, ms, ...usage, stages: trace.stages, apiMs: trace.apiMs };
    if (usage.denied) {
      row.pass = false;
      row.reason = 'budget_denied';
    }
    rows.push(row);
    appendFileSync(resolve(dir, 'attempts.jsonl'), JSON.stringify(row) + '\n');
    console.log(key, row.pass, row.reason, usage.calls, ms);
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
save('summary.json', { ...identity, groups, finished: new Date().toISOString() });
console.log(groups);
if (ordered.some((r) => !r.pass)) process.exitCode = 1;
