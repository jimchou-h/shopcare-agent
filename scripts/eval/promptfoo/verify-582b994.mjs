// 本地验收复现：只读公开开发集、本地传输替身与合成故障，不发外部请求。
// 对应 reports/local-verification/eval-582b994-43ed/acceptance.md 的五个 P1 与一个 P2。
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
const load = (name) => import(new URL(`./${name}.ts`, import.meta.url).href);
const { installOfflineFetchGuard } = await load('offline-guard');
installOfflineFetchGuard('fixture');
process.env.PROMPTFOO_DISABLE_TELEMETRY = '1';
process.env.PROMPTFOO_DISABLE_UPDATE = '1';

const { readFrozenPolicySamples, readIntentDataset } = await load('dataset');
const { readPolicyFixtures, questionDigest, createPolicyTransport } = await load('policy-fixtures');
const { createPolicyProvider, policyAssertion } = await load('policy-provider');
const { gradePolicyObservation } = await load('scoring');
const { compareReports } = await load('comparison');
const { runPromptfooEval } = await load('run');
const { intentScoreFromProvider } = await load('intent-provider');
const { newBudget, createGuardedFetch, runWithSampleScope } = await load('real-mode');
const { readIntentFixtures } = await load('intent-fixtures');

const result = { policy: {}, budget: {}, comparison: {}, counts: {}, fixtures: {}, unknownInput: {} };
const samples = await readFrozenPolicySamples();
const fixtures = await readPolicyFixtures();
const none = samples.find((s) => s.sampleId === 'policy-none-01');
const win = samples.find((s) => s.sampleId === 'policy-window-01');
const refusal = { id: 'q1', status: 'insufficient_evidence', reason: 'policy_detail_not_specified' };
const forged = {
  id: 'q1',
  status: 'answered',
  faqId: 'faq-synthetic-unknown',
  evidenceQuote: '合成条款',
  answer: '支持分期付款。'
};

for (const [name, sample, records] of [
  ['refuse', none, [refusal]],
  ['fake', none, [forged]],
  ['fakeThenRefuse', none, [forged, refusal]],
  ['refuseThenFake', none, [refusal, forged]],
  ['falseRefusal', win, [refusal]]
]) {
  const copy = structuredClone(fixtures);
  copy.responses.find((row) => row.match.questionDigest === questionDigest(sample.question)).records = records;
  const provider = createPolicyProvider({ samples, fixtures: copy });
  const output = String(
    (await provider.callApi('', { vars: { sampleId: sample.sampleId, question: sample.question } })).output
  );
  const observation = JSON.parse(output);
  const score = gradePolicyObservation(sample, observation);
  const native = await policyAssertion(sample)(output, {});
  result.policy[name] = {
    verdict: score.verdict,
    model: score.modelVerdict,
    citation: score.citationVerdict,
    endToEnd: score.endToEnd,
    nativePass: typeof native === 'object' ? native.pass : Boolean(native)
  };
}

const mock = 'local-fixture';
const model = 'deepseek-chat';
const request = {
  model,
  apiKey: mock,
  maxCalls: 3,
  suite: 'policy',
  step: 'generate',
  confirmBudget: true,
  estimatedCalls: 3
};
const budget = newBudget(3);
for (const [name, raw] of [
  ['timeout', async (_, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new DOMException('expired', 'AbortError')), { once: true }))],
  ['abort', async () => { throw new DOMException('cancel', 'AbortError'); }],
  ['service503', async () => new Response('', { status: 503 })],
  ['overBudget', async () => { throw new Error('unexpected call'); }]
]) {
  const guarded = createGuardedFetch(request, budget, raw);
  const provider = createPolicyProvider({
    samples,
    fixtures,
    fetchImpl: guarded,
    mode: 'real',
    model,
    apiKey: mock,
    timeoutMs: 35,
    upstreamCallCount: (id) => budget.callsBySample.get(id) ?? 0,
    upstreamFailure: (id) => budget.failuresBySample.get(id)
  });
  const output = await runWithSampleScope(win.sampleId, () =>
    provider.callApi('', { vars: { sampleId: win.sampleId, question: win.question } })
  );
  const observation = JSON.parse(String(output.output));
  result.budget[name] = {
    failure: observation.failure,
    calls: observation.generationCalls,
    observed: observation.modelInputObserved,
    inputLength: observation.modelInputCandidates.length
  };
}
result.budget.intentBudgetReason = intentScoreFromProvider('ERROR:budget_exhausted', 'policy', {
  calls: 0,
  failureKind: 'budget_exhausted'
}).failureKind;

const root = 'reports/eval/promptfoo/verify-582b994/controlled';
const read = (side) => JSON.parse(readFileSync(resolve(root, side, 'intent', 'report.json'), 'utf8'));
const base = read('base');
const candidate = read('candidate');
const probe = (name, change) => {
  const a = structuredClone(base);
  const b = structuredClone(candidate);
  change(a, b);
  const compared = compareReports(a, b);
  result.comparison[name] = {
    comparable: compared.comparable,
    reasons: compared.reasons,
    unknownEcho: JSON.stringify(compared).includes('synthetic-marker')
  };
};
probe('bothMissing', (a, b) => { a.results.pop(); b.results.pop(); });
probe('withoutIdentity', (a, b) => { delete a.identity; delete b.identity; });
probe('modeConflict', (a, b) => { b.mode = 'real'; });
probe('unknownId', (a, b) => { a.results[0].sampleId = 'synthetic-marker'; });
probe('differentModel', (a, b) => { b.identity.model = 'another-model'; });
probe('changedFixtures', (a, b) => { b.identity.fixturesDigest = 'changed'; });

// 分母：用本地替身让框架漏掉首题，确认报告仍以冻结清单为主表。
const { default: promptfoo } = await import('promptfoo');
const original = promptfoo.evaluate;
promptfoo.evaluate = async (suite) => {
  const results = [];
  const providers = suite.providers;
  const provider = Array.isArray(providers) ? providers[0] : providers;
  for (const test of suite.tests.slice(1)) {
    results.push({ vars: test.vars, response: await provider('', { vars: test.vars }) });
  }
  return { toEvaluateSummary: async () => ({ results }) };
};
try {
  for (const suite of ['intent', 'policy']) {
    const report = await runPromptfooEval([
      `--suite=${suite}`,
      '--run-id=verify-missing',
      '--out=reports/eval/promptfoo/verify-582b994/missing'
    ]);
    result.counts[suite] = { planned: report.planned, summary: report.summary };
  }
} finally {
  promptfoo.evaluate = original;
}

// 调用边界与固定响应变更指纹：以审计脚本的口径核对。
const marker = 'local-synthetic-marker';
let attempts = 0;
const preflightArgs = ['--mode=real', '--model=deepseek-chat', '--max-calls=15', '--confirm-budget'];
for (const option of [[], ['--suite=all']]) {
  try {
    await runPromptfooEval([...preflightArgs, ...option, '--out=reports/eval/promptfoo/verify-582b994/preflight'], {
      env: { DEEPSEEK_API_KEY: marker },
      fetchImpl: async () => { attempts += 1; throw new Error('unexpected call'); }
    });
  } catch {
    result.counts[option[0] ?? 'omitted'] = { attempts, rejected: true };
  }
}
result.counts.attempts = attempts;

console.log(JSON.stringify(result, null, 2));
