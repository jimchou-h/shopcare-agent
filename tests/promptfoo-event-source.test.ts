import { describe, expect, it } from 'vitest';
import {
  createPolicyProvider,
  type PolicyFailureKind
} from '../scripts/eval/promptfoo/policy-provider';
import {
  createPolicyTransport,
  questionDigest,
  readPolicyFixtures,
  type PolicyFixtures,
  type PolicyFixtureEntry
} from '../scripts/eval/promptfoo/policy-fixtures';
import { readFrozenPolicySamples, type FrozenPolicySample } from '../scripts/eval/promptfoo/dataset';
import {
  createGuardedFetch,
  newBudget,
  runWithSampleScope,
  type RealModeRequest
} from '../scripts/eval/promptfoo/real-mode';
import { FAQ_CORPUS } from '../src/server/faq/corpus';

process.env.PROMPTFOO_DISABLE_TELEMETRY = '1';
process.env.PROMPTFOO_DISABLE_UPDATE = '1';

// 与本地替身约定的合成 key 一致，保证正式适配器与替身校验同一请求。
const API_KEY = 'fixture-key';

function realRequest(maxCalls = 2): RealModeRequest {
  return {
    suite: 'policy',
    step: 'generate',
    model: 'deepseek-chat',
    maxCalls,
    confirmBudget: true,
    apiKey: API_KEY,
    estimatedCalls: maxCalls
  };
}

/** 与验收探针 replay 同构：正式适配器包本地替身 fetch，全程不联网。 */
async function replay(
  sample: FrozenPolicySample,
  mode: 'fixture' | 'real',
  fixtures: PolicyFixtures,
  records?: PolicyFixtureEntry['records']
): Promise<{ observation: Record<string, unknown>; localEvents: number; budget: ReturnType<typeof newBudget> }> {
  const data = structuredClone(fixtures);
  if (records) {
    const digest = questionDigest(sample.question);
    const entry = data.responses.find((item) => item.match.questionDigest === digest);
    if (entry) entry.records = records;
  }
  const local = createPolicyTransport(data);
  const budget = newBudget(2);
  const guarded = createGuardedFetch(realRequest(), budget, local.fetchImpl);
  const provider = createPolicyProvider({
    samples: [sample],
    fixtures: data,
    mode,
    model: 'deepseek-chat',
    apiKey: API_KEY,
    timeoutMs: 500,
    ...(mode === 'real'
      ? {
          fetchImpl: guarded,
          upstreamCallCount: (id) => budget.callsBySample.get(id ?? '') ?? 0,
          upstreamFailure: (id) => budget.failuresBySample.get(id ?? '') as PolicyFailureKind | undefined
        }
      : {})
  });
  const context = { vars: { sampleId: sample.sampleId, question: sample.question } };
  const raw = await runWithSampleScope(sample.sampleId, () =>
    provider.callApi('', context as never));
  return {
    observation: JSON.parse(String(raw.output)) as Record<string, unknown>,
    localEvents: local.state.outputEvents.length,
    budget
  };
}

describe('10.1 统一事件采集入口', () => {
  const forged = { id: 'q1', status: 'answered', faqId: 'faq-synthetic-unknown', evidenceQuote: 'fake', answer: 'fake' } as const;
  const refusal = { id: 'q1', status: 'insufficient_evidence', reason: 'policy_detail_not_specified' } as const;

  it('真机适配器下先编造后拒答采集到两个输出事件，两种顺序一致', async () => {
    const fixtures = await readPolicyFixtures();
    const samples = await readFrozenPolicySamples();
    const none = samples.find((item) => item.sampleId === 'policy-none-01')!;
    for (const records of [[forged, refusal], [refusal, forged]]) {
      const viaFixture = await replay(none, 'fixture', fixtures, [...records] as Array<typeof forged>);
      const viaReal = await replay(none, 'real', fixtures, [...records] as Array<typeof forged>);
      const realEvents = viaReal.observation.outputEvents as Array<{ status: string }>;
      expect(realEvents).toHaveLength(2);
      expect(realEvents.map((event) => event.status).sort()).toEqual(['answered', 'insufficient_evidence']);
      expect(viaReal.observation.outputEvents).toEqual(viaFixture.observation.outputEvents);
    }
  });

  it('固定替身与真机适配器的单条正确引用事件一致', async () => {
    const fixtures = await readPolicyFixtures();
    const samples = await readFrozenPolicySamples();
    const window = samples.find((item) => item.sampleId === 'policy-window-01')!;
    const viaFixture = await replay(window, 'fixture', fixtures);
    const viaReal = await replay(window, 'real', fixtures);
    expect((viaFixture.observation.outputEvents as unknown[]).length).toBeGreaterThan(0);
    expect(viaReal.observation.outputEvents).toEqual(viaFixture.observation.outputEvents);
  });

  it('最终出处独立于替身内部状态记录，真机路径也保留', async () => {
    const fixtures = await readPolicyFixtures();
    const samples = await readFrozenPolicySamples();
    const window = samples.find((item) => item.sampleId === 'policy-window-01')!;
    const viaReal = await replay(window, 'real', fixtures);
    expect(viaReal.observation).toHaveProperty('finalSources');
    expect((viaReal.observation.finalSources as string[]).length).toBeGreaterThan(0);
  });

  it('两条路径逐条核验额外有效出处，而不是只核验主出处', async () => {
    const fixtures = structuredClone(await readPolicyFixtures());
    const samples = await readFrozenPolicySamples();
    const source = samples.find((item) => item.sampleId === 'policy-window-01')!;
    const window = {
      ...source,
      question: '换货期限是多久？如果方便，也可以顺便说说审核后的换货流程。'
    };
    const entry = fixtures.responses.find(
      (item) => item.match.questionDigest === questionDigest(source.question)
    )!;
    entry.match.questionDigest = questionDigest(window.question);
    const extra = FAQ_CORPUS.find((item) => item.id === 'faq-exchange-process')!;
    entry.records = [
      ...entry.records,
      {
        id: 'q1',
        status: 'answered',
        faqId: extra.id,
        evidenceQuote: extra.excerpt,
        answer: extra.excerpt
      }
    ];
    for (const mode of ['fixture', 'real'] as const) {
      const observation = await replay(window, mode, fixtures);
      expect(observation.observation.finalSources).toEqual(
        expect.arrayContaining(['faq-exchange-window', 'faq-exchange-process'])
      );
      expect(observation.observation.finalSourcesTraceable).toBe(true);
    }
  });
});
