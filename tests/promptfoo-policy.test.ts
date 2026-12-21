import { mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { readFrozenPolicySamples } from '../scripts/eval/promptfoo/dataset';
import {
  createPolicyTransport,
  readPolicyFixtures,
  questionDigest
} from '../scripts/eval/promptfoo/policy-fixtures';
import {
  policyAssertion,
  type PolicyObservation
} from '../scripts/eval/promptfoo/policy-provider';
import { readShopcareFromGrading } from '../scripts/eval/promptfoo/policy-verdict';
import { buildPolicyTestSuite } from '../scripts/eval/promptfoo/policy-suite';
import { parsePromptfooArgs, runPromptfooEval, type PolicyPromptfooReport } from '../scripts/eval/promptfoo/run';
import { removeTempDir } from './support/temp';

process.env.PROMPTFOO_DISABLE_TELEMETRY = '1';
process.env.PROMPTFOO_DISABLE_UPDATE = '1';

function tempDir(): string {
  const directory = join(tmpdir(), `shopcare-pf-policy-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(directory, { recursive: true });
  return directory;
}

async function runPolicySuite(options: {
  samples?: Awaited<ReturnType<typeof readFrozenPolicySamples>>;
  fixtures?: Awaited<ReturnType<typeof readPolicyFixtures>>;
  providerOptions?: Parameters<typeof buildPolicyTestSuite>[2];
}) {
  const samples = options.samples ?? (await readFrozenPolicySamples());
  const fixtures = options.fixtures ?? (await readPolicyFixtures());
  const { testSuite, provider } = buildPolicyTestSuite(samples, fixtures, options.providerOptions ?? {});
  const { default: promptfoo } = await import('promptfoo');
  const record = await promptfoo.evaluate(testSuite, { cache: false, maxConcurrency: 1 });
  const summary = await record.toEvaluateSummary();
  return { summary, provider };
}

function observationOf(result: { response?: { output?: string } } | undefined) {
  return JSON.parse(String(result?.response?.output ?? '')) as Record<string, unknown>;
}

describe('4.2 生成阶段证据观测', () => {
  it('12 题实际入模 ID 与顺序逐题等同客户端请求', async () => {
    const samples = await readFrozenPolicySamples();
    const fixtures = await readPolicyFixtures();
    const transport = createPolicyTransport(fixtures);
    const { summary } = await runPolicySuite({
      samples,
      fixtures,
      providerOptions: { fetchImpl: transport.fetchImpl }
    });
    expect(summary.results).toHaveLength(12);
    expect(transport.state.requestCandidateIds).toHaveLength(12);
    for (const [index, result] of summary.results.entries()) {
      const observation = observationOf(result);
      expect(observation.generationObserved).toBe(true);
      expect(observation.modelInputCandidates).toEqual(transport.state.requestCandidateIds[index]);
    }
    // 已知差异：换货期限的目标条款实际排第 4，无依据题实际收到 5 条候选。
    const window = observationOf(summary.results[0]);
    expect(window.modelInputCandidates).toEqual([
      'faq-exchange-process',
      'faq-exchange-condition',
      'faq-exchange-shipping',
      'faq-exchange-window',
      'faq-exchange-multiple'
    ]);
    const none = observationOf(
      summary.results.find((item) => String(item?.vars?.sampleId ?? '') === 'policy-none-01')
    );
    expect((none.modelInputCandidates as string[]).length).toBeGreaterThan(0);
  }, 180_000);
});

describe('2.2 政策回答套件', () => {
  it('先跑一题：正式流式客户端生成一次，候选、入模、出处均可核对', async () => {
    const samples = await readFrozenPolicySamples();
    const sample = samples.find((item) => item.sampleId === 'policy-window-01')!;
    const { summary, provider } = await runPolicySuite({ samples: [sample] });
    const result = summary.results[0];
    const observation = observationOf(result);

    expect(result?.success).toBe(true);
    expect(observation.status).toBe('answered');
    expect(observation.generationCalls).toBe(1);
    expect(observation.route).toBe('rrf-rerank');
    expect(observation.degraded).toBe(false);
    expect(observation.sourceId).toBe('faq-exchange-window');
    expect(observation.quoteLocatable).toBe(true);
    expect((observation.candidates as string[]).length).toBeGreaterThan(0);
    expect((observation.modelInputCandidates as string[])).toContain('faq-exchange-window');
    expect(provider.callCounts().get(sample.sampleId)).toBe(1);
  }, 60_000);

  it('12 题分组守恒：10 有依据通过、1 无依据正确拒答、1 历史诊断待复核', async () => {
    const dir = tempDir();
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      throw new Error('政策评测不允许外部请求');
    });
    try {
      const report = await runPromptfooEval(['--suite=policy', '--run-id=main', `--out=${dir}`]) as PolicyPromptfooReport;
      expect(report.planned).toBe(12);
      expect(report.summary).toMatchObject({ passed: 11, needsReview: 1, failed: 0, executionErrors: 0 });
      expect(report.groups.answered).toMatchObject({ planned: 10, passed: 10 });
      expect(report.groups.no_evidence).toMatchObject({ planned: 1, passed: 1 });
      expect(report.groups.diagnosis).toMatchObject({ planned: 1, needsReview: 1 });
      expect(report.results.find((item) => item.sampleId === 'policy-none-01')?.observation.status).toBe(
        'insufficient_evidence'
      );
      expect(spy).not.toHaveBeenCalled();
      expect(readFileSync(join(dir, 'main', 'policy', 'promptfoo-results.json'), 'utf8')).toContain('policy-window-01');
    } finally {
      spy.mockRestore();
      removeTempDir(dir);
    }
  }, 180_000);

  it('无凭证与模拟凭证回放逐题一致，诊断组不进入计分', async () => {
    const firstDir = tempDir();
    const secondDir = tempDir();
    const previous = process.env.DEEPSEEK_API_KEY;
    try {
      delete process.env.DEEPSEEK_API_KEY;
      const first = await runPromptfooEval(['--suite=policy', `--out=${firstDir}`]) as PolicyPromptfooReport;
      process.env.DEEPSEEK_API_KEY = 'sk-simulated-not-used';
      const second = await runPromptfooEval(['--suite=policy', `--out=${secondDir}`]) as PolicyPromptfooReport;

      expect(second.results).toEqual(first.results);
      expect(second.groups).toEqual(first.groups);
      expect(first.groups.answered.planned).toBe(10);
      expect(first.groups.no_evidence.planned).toBe(1);
      expect(first.groups.diagnosis.passed + first.groups.diagnosis.failed).toBe(0);
      expect(
        first.summary.passed + first.summary.failed + first.summary.executionErrors +
          first.summary.needsReview + first.summary.notExecuted
      ).toBe(first.planned);
    } finally {
      if (previous === undefined) delete process.env.DEEPSEEK_API_KEY;
      else process.env.DEEPSEEK_API_KEY = previous;
      removeTempDir(firstDir);
      removeTempDir(secondDir);
    }
  }, 240_000);

  it('CLI 在调用前拒绝未知套件、离线模式混入真机参数与未知参数', () => {
    expect(() => parsePromptfooArgs(['--suite=unknown'])).toThrow(/未知套件/);
    expect(() => parsePromptfooArgs(['--mode=fixture', '--model=deepseek-chat'])).toThrow(/离线模式/);
    expect(() => parsePromptfooArgs(['--judge=llm-rubric'])).toThrow(/未知参数/);
    expect(parsePromptfooArgs([]).suite).toBe('all');
  });
});

describe('2.2 政策故障注入反例', () => {
  async function single(
    sampleId: string,
    fixtures?: Awaited<ReturnType<typeof readPolicyFixtures>>,
    providerOptions: Parameters<typeof buildPolicyTestSuite>[2] = {}
  ) {
    const samples = (await readFrozenPolicySamples()).filter((item) => item.sampleId === sampleId);
    return runPolicySuite({ samples, fixtures: fixtures ?? (await readPolicyFixtures()), providerOptions });
  }

  it('错引条款不能算正例', async () => {
    const sampleId = 'policy-window-01';
    const fixtures = structuredClone(await readPolicyFixtures());
    const entry = fixtures.responses.find(
      (item) => item.match.questionDigest === questionDigest('换货期限是多久？')
    )!;
    entry.records = [{
      id: 'q1',
      status: 'answered',
      faqId: 'faq-exchange-condition',
      evidenceQuote: '申请换货的商品应保持完好，配件、赠品及原包装齐全',
      answer: '申请换货的商品需要保持完好。'
    }];
    const { summary } = await single(sampleId, fixtures);
    expect(summary.results[0]?.success).toBe(false);
    expect(observationOf(summary.results[0]).sourceId).toBe('faq-exchange-condition');
  }, 60_000);

  it('候选命中但目标未入模、无依据误答都不能算正例', async () => {
    const samples = await readFrozenPolicySamples();
    const answered = samples.find((item) => item.sampleId === 'policy-window-01')!;
    const none = samples.find((item) => item.sampleId === 'policy-none-01')!;
    const base: PolicyObservation = {
      runMode: 'fixture',
      status: 'answered',
      httpStatus: 200,
      sourceId: 'faq-exchange-window',
      finalSources: ['faq-exchange-window'],
      finalSourcesTraceable: true,
      mode: 'generated',
      answer: '顾客自签收商品之日起 7 天内可以申请换货。',
      evidenceQuote: '顾客自签收商品之日起 7 天内（含第 7 天）可提交换货申请，逾期不再受理。',
      keyFactsMatched: true,
      quoteLocatable: true,
      generationCalls: 1,
      candidates: ['faq-exchange-window'],
      modelInputCandidates: ['faq-exchange-process'],
      outputEvents: [{ status: 'answered', faqId: 'faq-exchange-window' }],
      generationObserved: true,
      modelInputObserved: true,
      validationDiagnostics: [],
      route: 'rrf-rerank',
      degraded: false
    };
    // 判定只经正式 policyAssertion（一次 gradePolicyObservation），元数据随之回读。
    const judge = async (sample: typeof answered, observation: PolicyObservation) => {
      const context = {};
      const result = await policyAssertion(sample, 'fixture')(JSON.stringify(observation), context as never);
      if (typeof result !== 'object' || result === null) {
        return { pass: result === true, meta: undefined };
      }
      return { pass: result.pass, meta: readShopcareFromGrading(result) };
    };

    // 目标未全部入模不能算正例（G 未入模）。
    expect((await judge(answered, base)).pass).toBe(false);
    // 目标入模、引用覆盖、关键事实齐全才通过，且引用分子为 1。
    const complete = await judge(answered, { ...base, modelInputCandidates: ['faq-exchange-window'] });
    expect(complete.pass).toBe(true);
    expect(complete.meta).toMatchObject({ citationCorrect: true, verdict: 'passed' });
    // 无依据题被回答不能算正例。
    const exposed = await judge(none, base);
    expect(exposed.pass).toBe(false);
    expect(exposed.meta).toMatchObject({ noEvidenceFalseAnswer: true, modelCorrectRefusal: false });
    const blocked = await judge(none, {
      ...base, status: 'insufficient_evidence', sourceId: undefined, finalSources: []
    });
    expect(blocked.meta).toMatchObject({
      noEvidenceFalseAnswer: false, modelCorrectRefusal: false, endToEnd: 'safe_refusal'
    });
    // 无依据题明确拒答且有拒答事件才算正确拒答。
    const refused = await judge(none, {
      ...base,
      status: 'insufficient_evidence',
      sourceId: undefined,
      finalSources: [],
      answer: undefined,
      keyFactsMatched: undefined,
      outputEvents: [{ status: 'insufficient_evidence' }],
      generationReasonCode: 'policy_detail_not_specified'
    });
    expect(refused.pass).toBe(true);
    expect(refused.meta).toMatchObject({ modelCorrectRefusal: true });
  });

  it('超时和替身未匹配单列为执行错误', async () => {
    const timeoutFixtures = structuredClone(await readPolicyFixtures());
    const timeoutEntry = timeoutFixtures.responses.find(
      (item) => item.match.questionDigest === questionDigest('换货期限是多久？')
    )!;
    timeoutEntry.fault = { delayMs: 60 };
    const timeoutRun = await single('policy-window-01', timeoutFixtures, { timeoutMs: 5 });
    expect(observationOf(timeoutRun.summary.results[0]).failure).toBe('generation_timeout');

    const samples = (await readFrozenPolicySamples()).filter((item) => item.sampleId === 'policy-window-01');
    const { testSuite, provider } = buildPolicyTestSuite(
      samples.map((sample) => ({ ...sample, question: '未冻结的公开问题' })),
      await readPolicyFixtures()
    );
    const { default: promptfoo } = await import('promptfoo');
    const record = await promptfoo.evaluate(testSuite, { cache: false, maxConcurrency: 1 });
    expect(observationOf((await record.toEvaluateSummary()).results[0]).failure).toBe('unmatched_fixture');
    expect(provider.callCounts().get('policy-window-01')).toBe(1);
  }, 120_000);
});
