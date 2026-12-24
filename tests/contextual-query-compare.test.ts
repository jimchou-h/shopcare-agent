import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildRealIndex,
  CONTROLLED_ERROR_CASES,
  decideTurnPass,
  executeTurn,
  ISOLATION_CATEGORIES,
  issueIsolatedPage,
  loadAnswerJudgePlan,
  loadInputs,
  makeRealGroupHarness,
  runControlledErrorRobustness,
  runFullDialogue,
  runSnapshotReplay,
  observeStagedLists,
  shouldIsolatePage,
  wrapRealClients,
  type ContextualComparisonReport,
  type DevDataset,
  type MeterLike,
  type RealClients
} from '../scripts/eval/contextual-query-compare.js';
import {
  buildHoldoutFeedback,
  defaultRunRealGroup,
  RealEvalHaltError,
  runRealContextualComparison
} from '../scripts/eval/contextual-query-real.js';
import { createMeter } from '../scripts/eval/tasks/meter.js';
import type { MeterRequestObservation } from '../scripts/eval/tasks/meter.js';
import { DEFAULT_MODEL } from '../src/server/deepseek/client.js';
import {
  aggregateContextualComparison,
  computeGroupMetrics,
  emptyCalls,
  emptyTiming,
  QUERY_GROUPS,
  type QueryGroup,
  type TurnRecord
} from '../scripts/eval/contextual-query-metrics.js';
import {
  buildPolicyVectorArtifact,
  readyPolicyVectorIndex,
  POLICY_VECTOR_ERROR_CODES
} from '../src/server/faq/policy-vectors/index.js';
import { FAQ_CORPUS, POLICY_INDEX } from '../src/server/faq/corpus.js';
import { loadPolicyAspects } from '../src/server/policy/policy-aspects.js';

/** 票 C 离线 runner 的定向测试：分组隔离、分母保留与按条款配对。 */

function makeRecord(input: {
  sampleId: string;
  group: QueryGroup;
  targetTurn?: boolean;
  targetClauseIds?: string[];
  sizes?: Partial<Record<'fusedBeforeTruncation' | 'fusedTruncated' | 'finalRetrieval' | 'modelInput', string[]>>;
  expectAnswered?: boolean;
  expectClarify?: boolean;
  noInheritance?: boolean;
  standalone?: boolean;
  skipReason?: string;
  degradationReason?: string;
  timeout?: boolean;
  status?: string;
}): TurnRecord {
  const targets = input.targetClauseIds ?? ['faq-exchange-shipping'];
  const hit = ['faq-exchange-shipping', ...targets];
  const sizes = input.sizes ?? {};
  return {
    sampleId: input.sampleId,
    category: 'elliptical_followup',
    subset: 'public_dev',
    entry: 'policy',
    question: '那换货呢？',
    targetTurn: input.targetTurn ?? true,
    targetClauseIds: targets,
    expectAnswered: input.expectAnswered ?? true,
    expectedEvidenceIds: input.expectAnswered === false ? [] : targets,
    keyFacts: [],
    expectClarify: input.expectClarify ?? false,
    noInheritance: input.noInheritance ?? false,
    standalone: input.standalone ?? false,
    previousTopic: null,
    expectedRewrite: null,
    focusEffect: 'establish',
    inheritedClauseIds: [],
    assignedGroup: input.group,
    actualGroup: input.skipReason ? 'A' : input.group,
    ...(input.skipReason ? { skipReason: input.skipReason } : {}),
    ...(input.degradationReason ? { degradationReason: input.degradationReason } : {}),
    executed: true,
    status: input.status ?? (input.expectAnswered === false ? 'insufficient_evidence' : 'answered'),
    evidenceIds: input.expectAnswered === false ? [] : targets,
    keyFactsMatched: true,
    passed: true,
    failureCategory: null,
    stages: {
      oBm25: hit,
      oVector: hit,
      rBm25: hit,
      rVector: hit,
      fusedBeforeTruncation: sizes.fusedBeforeTruncation ?? hit,
      fusedTruncated: sizes.fusedTruncated ?? hit,
      finalRetrieval: sizes.finalRetrieval ?? hit,
      modelInput: sizes.modelInput ?? hit
    },
    calls: emptyCalls(),
    usage: { measured: false, inputTokens: null, outputTokens: null, verifiableCost: null, reason: '固定替身' },
    timings: emptyTiming(),
    degradations: [
      ...(input.degradationReason ? [input.degradationReason] : []),
      ...(input.timeout ? ['timeout'] : [])
    ],
    timeout: input.timeout ?? false
  };
}

function aggregate(input: { A: TurnRecord[]; B: TurnRecord[]; C: TurnRecord[] }) {
  return aggregateContextualComparison({ version: 'fixture', subset: 'public_dev', recordsByGroup: input });
}

describe('票 C 离线 runner：分组隔离与实际路径', () => {
  it('A/B/C 同题执行不同召回路径，组别只由服务端注入', async () => {
    const dev: DevDataset = JSON.parse(
      readFileSync('scripts/eval/dataset/contextual-rewrite-v1.json', 'utf8')
    );
    const first = dev.groups[0]!;
    const aspects = loadPolicyAspects();
    expect(aspects.ok).toBe(true);
    if (!aspects.ok) return;
    const builder = {
      model: 'stub',
      dimensions: 4,
      calls: new Array<string[]>(),
      embed: async (inputs: readonly string[]) => inputs.map(() => [0, 1, 0, 0])
    };
    const artifact = await buildPolicyVectorArtifact({ index: POLICY_INDEX, client: builder, outputPath: 'unused.json' });
    const index = { status: 'ready' as const, value: readyPolicyVectorIndex(artifact, POLICY_INDEX) };
    const devForReplay: DevDataset = { ...dev, groups: [first] };
    const replay = await runSnapshotReplay({
      dev: devForReplay,
      index,
      aspects: aspects.map
    });
    const target = replay.recordsByGroup.A.find((record) => record.targetTurn)!;
    const a = replay.recordsByGroup.A.find((record) => record.sampleId === target.sampleId)!;
    const b = replay.recordsByGroup.B.find((record) => record.sampleId === target.sampleId)!;
    const c = replay.recordsByGroup.C.find((record) => record.sampleId === target.sampleId)!;
    expect(a.assignedGroup).toBe('A');
    expect(b.assignedGroup).toBe('B');
    expect(c.assignedGroup).toBe('C');
    expect(a.actualGroup).toBe('A');
    expect(b.actualGroup).toBe('B');
    expect(c.actualGroup).toBe('C');
    expect(a.calls.bm25Lists).toBe(2);
    expect(b.calls.bm25Lists).toBe(2);
    expect(c.calls.bm25Lists).toBe(4);
    expect(a.calls.encodedQueries).toBe(1);
    expect(b.calls.encodedQueries).toBe(1);
    expect(c.calls.encodedQueries).toBe(2);
    expect(a.calls.rerankRequests).toBeLessThanOrEqual(1);
    expect(b.calls.rerankRequests).toBeLessThanOrEqual(1);
    expect(c.calls.rerankRequests).toBeLessThanOrEqual(1);
    // 组件侧名单来自生产函数，四表融合与最终检索序列分列。
    const staged = await observeStagedLists({
      question: target.question,
      group: 'C',
      focus: undefined,
      index,
      aspects: aspects.map,
      entry: 'policy',
      observation: {
        requested: 'rrf-rerank', route: 'rrf-rerank', degraded: false, candidates: [], retrievalMs: 0
      }
    });
    expect(staged.stages.oBm25).toBeDefined();
    expect(staged.stages.fusedBeforeTruncation).toBeDefined();
    expect(staged.stages.fusedTruncated).toBeDefined();
  });

  it('完整对话逐轮独立分类并取运行时策略，联合 setup 选中政策引用', async () => {
    const dev: DevDataset = JSON.parse(
      readFileSync('scripts/eval/dataset/contextual-rewrite-v1.json', 'utf8')
    );
    const aspects = loadPolicyAspects();
    expect(aspects.ok).toBe(true);
    if (!aspects.ok) return;
    const builder = {
      model: 'stub',
      dimensions: 4,
      calls: new Array<string[]>(),
      embed: async (inputs: readonly string[]) => inputs.map(() => [0, 1, 0, 0])
    };
    const artifact = await buildPolicyVectorArtifact({ index: POLICY_INDEX, client: builder, outputPath: 'unused.json' });
    const index = { status: 'ready' as const, value: readyPolicyVectorIndex(artifact, POLICY_INDEX) };
    const jointGroup = dev.groups.find((group) => group.id === 'g4-joint-and-boundaries')!;
    const { rows } = await runFullDialogue({
      dev: { ...dev, groups: [jointGroup] },
      index,
      aspects: aspects.map
    });
    const setup = rows.find((row) => row.sampleId === 'cr-g4-01' && row.group === 'C')!;
    const followup = rows.find((row) => row.sampleId === 'cr-g4-02' && row.group === 'C')!;
    expect(setup.evidenceIds).toContain('faq-return-condition');
    // 联合路由本身不发布检索路线观测，按口径记 route_not_observed，不伪造分组。
    expect(setup.actualGroup).toBe('route_not_observed');
    // 省略短问不再沿用首轮联合分类，走普通政策并成功改写。
    expect(followup.actualGroup).toBe('C');
    expect(followup.evidenceIds).toContain('faq-exchange-condition');
  });
});

describe('票 C 离线 runner：分母与配对', () => {
  it('未触发、降级与超时保留原分母，单独记录失败类别', () => {
    const records = [
      makeRecord({ sampleId: 's1', group: 'C', skipReason: 'unsupported_pattern' }),
      makeRecord({ sampleId: 's2', group: 'C', degradationReason: 'vector_unavailable' }),
      makeRecord({ sampleId: 's3', group: 'C', timeout: true })
    ];
    const result = aggregate({ A: records, B: records, C: records });
    const group = result.groups.C;
    expect(group.executed).toBe(3);
    expect(group.targetTurns).toBe(3);
    expect(group.quality.completeAnswerAndCitations.denominator).toBe(3);
    expect(group.stages.finalRetrieval.denominator).toBe(3);
    expect(group.stages.fusedTruncated.denominator).toBe(3);
    expect(group.latency.timeoutCount).toBe(1);
    expect(group.degradations.vector_unavailable).toBe(1);
    expect(group.degradations.timeout).toBe(1);
  });

  it('空分母记 N/A 而不是 0', () => {
    const records = [makeRecord({ sampleId: 's1', group: 'C', expectAnswered: false, expectClarify: false, status: 'order_query' })];
    const result = aggregate({ A: records, B: records, C: records });
    for (const metric of ['correctClarifyOrRefusal', 'falseInheritance', 'standaloneDegradation'] as const) {
      expect(result.groups.C.quality[metric].denominator).toBe(0);
      expect(result.groups.C.quality[metric].value).toBeNull();
    }
  });

  it('按条款 ID 配对列出 A 命中而 C 首次丢失，以及 C 新增命中', () => {
    const targetId = 'faq-exchange-shipping';
    const a = [
      makeRecord({ sampleId: 'lost', group: 'A', targetClauseIds: [targetId] }),
      makeRecord({
        sampleId: 'gain',
        group: 'A',
        targetClauseIds: [targetId],
        sizes: {
          fusedBeforeTruncation: [targetId],
          fusedTruncated: [targetId],
          finalRetrieval: [],
          modelInput: []
        }
      })
    ];
    const c = [
      makeRecord({
        sampleId: 'lost',
        group: 'C',
        targetClauseIds: [targetId],
        sizes: {
          fusedBeforeTruncation: [targetId],
          fusedTruncated: [targetId],
          finalRetrieval: [],
          modelInput: []
        }
      }),
      makeRecord({ sampleId: 'gain', group: 'C', targetClauseIds: [targetId] })
    ];
    const result = aggregate({ A: a, B: a, C: c });
    expect(result.paired.aHitCFirstLost.ratio).toMatchObject({ numerator: 1, denominator: 2 });
    expect(result.paired.aHitCFirstLost.turns).toEqual([
      { sampleId: 'lost', clauseIds: [targetId], stage: 'finalRetrieval' }
    ]);
    const finalPair = result.paired.aToC.find((pair) => pair.stage === 'finalRetrieval')!;
    expect(finalPair.aHitCLost.numerator).toBe(1);
    expect(finalPair.aMissCGained.numerator).toBe(1);
    expect(finalPair.gainedTurns[0]?.sampleId).toBe('gain');
    expect(QUERY_GROUPS).toEqual(['A', 'B', 'C']);
  });

  it('质量指标 A→B / A→C / B→C 输出改善与退化轮数', () => {
    const a = [makeRecord({ sampleId: 's1', group: 'A', status: 'insufficient_evidence' })];
    const b = [makeRecord({ sampleId: 's1', group: 'B' })];
    const c = [makeRecord({ sampleId: 's1', group: 'C' })];
    const result = aggregate({ A: a, B: b, C: c });
    const row = result.pairwiseQuality.find(
      (item) => item.metric === 'completeAnswerAndCitations' && item.from === 'A' && item.to === 'C'
    )!;
    expect(row.delta).toBe(1);
    expect(row.improvedTurns).toBe(1);
    expect(row.degradedTurns).toBe(0);
  });
});

/** 冻结索引 fixture：三处统计修复的失败测试共用。 */
async function fixtureIndex() {
  const builder = {
    model: 'stub',
    dimensions: 4,
    calls: new Array<string[]>(),
    embed: async (inputs: readonly string[]) => inputs.map(() => [0, 1, 0, 0])
  };
  const artifact = await buildPolicyVectorArtifact({ index: POLICY_INDEX, client: builder, outputPath: 'unused.json' });
  return { status: 'ready' as const, value: readyPolicyVectorIndex(artifact, POLICY_INDEX) };
}

/** 与离线 runner 的 stubEmbedding 同分布，用于对齐受控错误报告数值。 */
async function contentAwareFixtureIndex() {
  const builder = {
    model: 'stub',
    dimensions: 4,
    calls: new Array<string[]>(),
    embed: async (inputs: readonly string[]) => inputs.map((text) => {
      if (text.includes('运费') || text.includes('邮费')) return [0, 1, 0, 0];
      if (text.includes('期限') || text.includes('几天')) return [1, 0, 0, 0];
      if (text.includes('条件') || text.includes('完好') || text.includes('包装') ||
          text.includes('丢了') || text.includes('充电线')) return [0, 0, 1, 0];
      if (text.includes('退货')) return [0, 0, 0, 1];
      return [0.1, 0.1, 0.1, 0.1];
    })
  };
  const artifact = await buildPolicyVectorArtifact({ index: POLICY_INDEX, client: builder, outputPath: 'unused.json' });
  return { status: 'ready' as const, value: readyPolicyVectorIndex(artifact, POLICY_INDEX) };
}

function loadDev(): DevDataset {
  return JSON.parse(readFileSync('scripts/eval/dataset/contextual-rewrite-v1.json', 'utf8'));
}

describe('票 C 离线 runner：评测统计修复', () => {
  it('P1 完整对话分类调用按轮增量累计，不再把 harness 生命周期计数相加', async () => {
    const dev = loadDev();
    const aspects = loadPolicyAspects();
    expect(aspects.ok).toBe(true);
    if (!aspects.ok) return;
    const index = await fixtureIndex();
    const { recordsByGroup } = await runFullDialogue({ dev, index, aspects: aspects.map });
    for (const group of QUERY_GROUPS) {
      const records = recordsByGroup[group];
      const sum = records.reduce((total, record) => total + record.calls.classify, 0);
      const metrics = computeGroupMetrics(records, group, new Set());
      // 无故障注入时每轮只记本轮真实调用，单轮不超过 1（旧实现最后一轮为 6）。
      for (const record of records) expect(record.calls.classify).toBeLessThanOrEqual(1);
      expect(metrics.maxPerTurn.classify).toBeLessThanOrEqual(1);
      // 全 30 段合计等于各轮增量之和，不再膨胀到 92。
      expect(metrics.calls.classify).toBe(sum);
      expect(sum).toBeLessThanOrEqual(30);
    }
  });

  it('P2 联合问答含商品+政策引用时逐题通过，错误引用仍判失败', async () => {
    const shared = {
      expectationResponse: 'answered' as const,
      responseStatus: 'answered',
      expectedIds: ['faq-return-condition'],
      keyFacts: [],
      keyFactsMatched: true,
      candidates: [],
      timeout: false
    };
    // 命中期望条款的那条引用参与诊断：逐题通过、无失败类别。
    expect(decideTurnPass({
      ...shared,
      evidenceIds: ['product:l1:spec', 'product:l1:accessories', 'faq-return-condition']
    })).toMatchObject({ passed: true, failureCategory: null });
    // 只有商品引用、没有期望条款时仍按 wrong_citation 判失败。
    expect(decideTurnPass({
      ...shared,
      evidenceIds: ['product:l1:spec', 'product:l1:accessories']
    })).toMatchObject({ passed: false, failureCategory: 'final_citation' });

    // 集成：cr-g4-01 逐题与汇总口径一致。
    const dev = loadDev();
    const aspects = loadPolicyAspects();
    expect(aspects.ok).toBe(true);
    if (!aspects.ok) return;
    const index = await fixtureIndex();
    const jointGroup = dev.groups.find((group) => group.id === 'g4-joint-and-boundaries')!;
    const { rows } = await runFullDialogue({
      dev: { ...dev, groups: [jointGroup] },
      index,
      aspects: aspects.map
    });
    const setup = rows.find((row) => row.sampleId === 'cr-g4-01' && row.group === 'C')!;
    expect(setup.evidenceIds).toContain('faq-return-condition');
    expect(setup.passed).toBe(true);
    expect(setup.failureCategory).toBeNull();
  });

  it('P2 办理/人工样本按实际响应状态判分，杜绝无条件通过', () => {
    const base = {
      evidenceIds: [],
      expectedIds: [],
      keyFacts: [],
      keyFactsMatched: true,
      candidates: [],
      timeout: false
    };
    expect(decideTurnPass({ ...base, expectationResponse: 'business_flow', responseStatus: 'exchange_flow' }))
      .toMatchObject({ passed: true, failureCategory: null });
    expect(decideTurnPass({ ...base, expectationResponse: 'business_flow', responseStatus: 'handoff' }))
      .toMatchObject({ passed: false, failureCategory: 'answer_unexpected' });
    expect(decideTurnPass({ ...base, expectationResponse: 'handoff', responseStatus: 'handoff' }))
      .toMatchObject({ passed: true, failureCategory: null });
    expect(decideTurnPass({ ...base, expectationResponse: 'handoff', responseStatus: 'exchange_flow' }))
      .toMatchObject({ passed: false, failureCategory: 'answer_unexpected' });
  });
});

/** 真机 runner 离线自检：假 fetch/假 environment，不联网、不写凭证。 */
const FAKE_ENV: NodeJS.ProcessEnv = {
  CHAT_MODE: 'deepseek',
  DEEPSEEK_API_KEY: 'sk-eval-fake-only',
  SILICONFLOW_API_KEY: 'sf-eval-fake-only',
  EMBEDDING_MODEL: 'BAAI/bge-large-zh-v1.5',
  RERANK_MODEL: 'BAAI/bge-reranker-v2-m3'
};

function fakeJsonFetch(): typeof fetch {
  const body = JSON.stringify({ usage: { prompt_tokens: 2, completion_tokens: 1 } });
  return async () => new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
}

function fakeMeterLike(overrides: Partial<ReturnType<MeterLike['snapshot']>> = {}): MeterLike {
  const clients: RealClients = {
    config: {
      chatMode: 'deepseek',
      policyAnswerChain: 'simplified',
      retrievalStrategy: 'rrf-rerank',
      rerankEnabled: true,
      policyPreclassificationEnabled: true,
      databasePath: ':memory:'
    },
    embeddingClient: { model: 'fake-embed-v1', dimensions: 4, embed: async () => [] },
    rerankClient: { model: 'fake-rerank-v1', rank: async () => [] }
  };
  return {
    options: () => clients,
    snapshot: () => ({ calls: 5, denied: 0, input: 12, output: 7, covered: 3, requests: [], ...overrides })
  };
}

describe('真机 runner：meter 计数与预算触顶（离线）', () => {
  it('注入假 fetch 与假环境，计数封顶后拒绝后续请求且不记录零 token', async () => {
    const meter = createMeter(2, FAKE_ENV, fakeJsonFetch());
    const options = meter.options();
    for (let attempt = 0; attempt < 3; attempt++) {
      await options.handoffClassifier!.classify('那换货呢？').catch(() => undefined);
    }
    const snapshot = meter.snapshot();
    expect(snapshot.calls).toBe(2);
    expect(snapshot.denied).toBe(1);
    expect(snapshot.input).toBe(4);
    expect(snapshot.output).toBe(2);
    expect(snapshot.covered).toBe(2);
  });

  it('真机包装器按语义计数并委托真实适配器，分类不再由标注替身决定', async () => {
    const meter = createMeter(10, FAKE_ENV, fakeJsonFetch());
    const wrapped = wrapRealClients(meter.options());
    await wrapped.embedding.embed(['甲', '乙']).catch(() => undefined);
    expect(wrapped.embedding.calls).toEqual([['甲', '乙']]);
    expect(wrapped.classifyCalls()).toBe(0);
  });
});

describe('真机 runner：A→B→C 顺序、失败即停与报告标注（离线）', () => {
  it('顺序执行 A→B→C，B 组触顶即停，报告标注 real 与脱敏模型、token 观测', async () => {
    const order: QueryGroup[] = [];
    let captured: { report: ContextualComparisonReport; markdown: string } | undefined;
    const result = await runRealContextualComparison({
      limit: 600,
      deps: {
        createMeter: () => fakeMeterLike({ denied: 1 }),
        buildIndex: async () => ({ index: { status: 'unset' }, encodedDocuments: 0, degraded: false }),
        runFixed: async () => ({ recordsByGroup: { A: [], B: [], C: [] }, matches: [] }),
        runGroup: async (group) => {
          order.push(group);
          if (group === 'B') throw new RealEvalHaltError('budget_cap', '测试触顶');
          return { records: [], rows: [], answers: new Map() };
        },
        write: (_jsonPath, _markdownPath, report, markdown) => { captured = { report, markdown }; }
      }
    });

    expect(order).toEqual(['A', 'B']);
    expect(result.metrics.stoppedAt).toBe('B');
    expect(result.metrics.stopReason).toBe('budget_cap');
    expect(result.metrics.budget.capped).toBe(true);
    expect(result.metrics.models.classification).toBe(DEFAULT_MODEL);
    expect(result.metrics.models.embedding).toBe('fake-embed-v1');
    expect(result.metrics.tokens.measured).toBe(true);
    expect(result.metrics.tokens.input).toBe(12);
    expect(captured?.report.serviceMode).toBe('real');
    expect(captured?.markdown).toContain('服务模式：真实服务');
    expect(captured?.markdown).toContain('外呼计数：5/600');
    expect(captured?.markdown).toContain('触顶：是');
  });

  it('索引构建失败按 BM25 降级并停止后续组，不伪造在线构建成功', async () => {
    const order: QueryGroup[] = [];
    const result = await runRealContextualComparison({
      deps: {
        createMeter: () => fakeMeterLike(),
        buildIndex: async () => ({
          index: {
            status: 'unavailable',
            code: POLICY_VECTOR_ERROR_CODES.embeddingFailed,
            reason: 'real_index_build_failed'
          },
          encodedDocuments: 0,
          degraded: true,
          reason: 'real_index_build_failed'
        }),
        runFixed: async () => ({ recordsByGroup: { A: [], B: [], C: [] }, matches: [] }),
        runGroup: async (group) => {
          order.push(group);
          return { records: [], rows: [], answers: new Map() };
        },
        write: () => undefined
      }
    });
    expect(order).toEqual([]);
    expect(result.metrics.index.mode).toBe('bm25_fallback');
    expect(result.metrics.stopReason).toBe('index_build_failed');
    expect(result.report.freeze.index).toContain('BM25 降级');
  });
});

/** 假 RealClients：每个适配器调用都先经全局计数（模拟 meter 的计数 fetch），完全不外呼。 */
function fakeMeteredRealClients() {
  const network = { classify: 0, generate: 0, embed: 0, rerank: 0 };
  const byId = new Map(FAQ_CORPUS.map((entry) => [entry.id, entry]));
  const vectorOf = (text: string): number[] => {
    if (text.includes('运费') || text.includes('邮费')) return [0, 1, 0, 0];
    if (text.includes('期限') || text.includes('几天')) return [1, 0, 0, 0];
    if (text.includes('退货')) return [0, 0, 0, 1];
    return [0.1, 0.1, 0.1, 0.1];
  };
  const clients: RealClients = {
    config: {
      chatMode: 'deepseek',
      policyAnswerChain: 'simplified',
      retrievalStrategy: 'rrf-rerank',
      rerankEnabled: true,
      policyPreclassificationEnabled: true,
      databasePath: ':memory:'
    },
    handoffClassifier: {
      classify: async () => {
        network.classify += 1;
        return 'policy' as const;
      }
    },
    embeddingClient: {
      model: 'fake-embed-v1',
      dimensions: 4,
      embed: async (inputs) => {
        network.embed += 1;
        return inputs.map(vectorOf);
      }
    },
    rerankClient: {
      model: 'fake-rerank-v1',
      rank: async (_query, documents) => {
        network.rerank += 1;
        return documents.map((_doc, index) => ({ index, relevance: 1 / (index + 1) }));
      }
    },
    generate: {
      generate: async ({ candidates }) => {
        network.generate += 1;
        const candidate = candidates[0];
        const entry = candidate ? byId.get(candidate.faqId) : undefined;
        return entry
          ? { status: 'answered', faqId: entry.id, evidenceQuote: entry.excerpt, answer: entry.answer }
          : { status: 'insufficient_evidence' };
      }
    }
  };
  return { clients, network };
}

function scriptedMeter(requests: MeterRequestObservation[]): MeterLike {
  const clients = fakeMeterLike().options();
  return {
    options: () => clients,
    snapshot: () => {
      let input = 0;
      let output = 0;
      let covered = 0;
      for (const row of requests) {
        if (typeof row.input === 'number' && typeof row.output === 'number') {
          input += row.input;
          output += row.output;
          covered += 1;
        }
      }
      return {
        calls: requests.length,
        input,
        output,
        covered,
        denied: 0,
        requests: requests.map((row) => ({ ...row }))
      };
    }
  };
}

function emptyRealGroupResult() {
  return { records: [], rows: [], answers: new Map() };
}

/** 假 provider fetch：按端点返回合法 JSON / SSE，仅用于离线计数对账，不发真实请求。 */
function fakeProviderFetch(): typeof fetch {
  const byId = new Map(FAQ_CORPUS.map((entry) => [entry.id, entry]));
  // 与真实硅基流动默认维度一致，避免 buildPolicyVectorArtifact 的维度校验拒绝假响应。
  const vectorOf = (text: string): number[] => {
    let base: number[];
    if (text.includes('运费') || text.includes('邮费')) base = [0, 1, 0, 0];
    else if (text.includes('期限') || text.includes('几天')) base = [1, 0, 0, 0];
    else if (text.includes('退货')) base = [0, 0, 0, 1];
    else base = [0.1, 0.1, 0.1, 0.1];
    return [...base, ...new Array<number>(1020).fill(0)];
  };
  const json = (body: unknown) => new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' }
  });
  return async (url, init) => {
    const endpoint = String(url);
    const body = JSON.parse(String(init?.body ?? '{}')) as {
      input?: string[];
      documents?: string[];
      max_tokens?: number;
      stream?: boolean;
      messages?: Array<{ content: string }>;
    };
    const usage = { prompt_tokens: 3, completion_tokens: 2 };
    if (endpoint.endsWith('/v1/embeddings')) {
      const inputs = body.input ?? [];
      return json({
        data: inputs.map((text, index) => ({ index, embedding: vectorOf(text) })),
        model: 'fake-embed-v1',
        usage: { prompt_tokens: inputs.length * 2, total_tokens: inputs.length * 2 }
      });
    }
    if (endpoint.endsWith('/v1/rerank')) {
      const documents = body.documents ?? [];
      return json({
        results: documents.map((_doc, index) => ({ index, relevance_score: 1 / (index + 1) })),
        model: 'fake-rerank-v1',
        usage: { prompt_tokens: documents.length, total_tokens: documents.length }
      });
    }
    if (body.max_tokens === 64) {
      return json({ choices: [{ message: { content: JSON.stringify({ intent: 'policy' }) } }], usage });
    }
    const userPayload = JSON.parse(body.messages?.at(-1)?.content ?? '{}') as {
      items?: Array<{ id: 'q1' | 'q2'; candidates: Array<{ faqId: string; excerpt: string }> }>;
    };
    const items = (userPayload.items ?? []).map((item) => {
      const candidate = item.candidates[0];
      const entry = candidate ? byId.get(candidate.faqId) : undefined;
      return entry
        ? { id: item.id, status: 'answered', faqId: entry.id, evidenceQuote: entry.excerpt, answer: entry.answer }
        : { id: item.id, status: 'insufficient_evidence' };
    });
    if (body.stream) {
      const line = `${JSON.stringify({ items })}\n`;
      const stream = [
        `data: ${JSON.stringify({ choices: [{ delta: { content: line }, finish_reason: 'stop' }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [], usage })}\n\n`,
        'data: [DONE]\n\n'
      ].join('');
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    return json({ choices: [{ message: { content: JSON.stringify({ items }) } }], usage });
  };
}

describe('真机 harness：逐轮计数与 meter 对账（离线）', () => {
  it('makeRealGroupHarness 注入的包装器计入每次真实适配器调用，分类按轮取增量', async () => {
    const index = await fixtureIndex();
    const { clients, network } = fakeMeteredRealClients();
    const h = makeRealGroupHarness('C', index, clients);
    try {
      const page = await issueIsolatedPage(h);
      const before = { ...network };
      const first = await executeTurn(h, page, '退货运费谁承担？');
      const afterFirst = { ...network };
      expect(first.calls.classify).toBe(1);
      expect(first.calls.classify).toBe(afterFirst.classify - before.classify);
      expect(first.calls.generate).toBe(afterFirst.generate - before.generate);
      expect(first.calls.vectorRequests).toBe(afterFirst.embed - before.embed);
      expect(first.calls.rerankRequests).toBe(afterFirst.rerank - before.rerank);
      expect(first.calls.vectorRequests).toBeGreaterThan(0);
      expect(first.calls.rerankRequests).toBeGreaterThan(0);
      expect(h.stubs.embedding.calls.length).toBe(first.calls.vectorRequests);
      expect(h.stubs.rerank.calls.length).toBe(first.calls.rerankRequests);
      expect(h.stubs.generator.calls.length).toBe(first.calls.generate);
      expect(h.stubs.classifyCalls()).toBe(afterFirst.classify);

      const second = await executeTurn(h, page, '换货期限是几天？');
      const afterSecond = { ...network };
      expect(second.calls.classify).toBe(1);
      expect(second.calls.classify).toBe(afterSecond.classify - afterFirst.classify);
      expect(second.calls.generate).toBe(afterSecond.generate - afterFirst.generate);
      expect(second.calls.vectorRequests).toBe(afterSecond.embed - afterFirst.embed);
      expect(second.calls.rerankRequests).toBe(afterSecond.rerank - afterFirst.rerank);
      expect(h.stubs.embedding.calls.length).toBe(second.calls.vectorRequests);
      expect(h.stubs.rerank.calls.length).toBe(second.calls.rerankRequests);
      expect(h.stubs.generator.calls.length).toBe(second.calls.generate);
      expect(h.stubs.classifyCalls()).toBe(afterSecond.classify);
      expect(first.calls.classify + second.calls.classify).toBe(afterSecond.classify);
    } finally {
      await h.app.close();
    }
  });

  it('默认真机分组中途触顶时把已完成轮次挂到 halt.partial，未完成轮不写入', async () => {
    const index = await fixtureIndex();
    const { clients } = fakeMeteredRealClients();
    const inputs = loadInputs('scripts/eval/dataset/contextual-rewrite-v1.json');
    const aspectsResult = loadPolicyAspects();
    expect(aspectsResult.ok).toBe(true);
    if (!aspectsResult.ok) return;
    const firstGroup = inputs.dev.groups[0]!;
    const dev: DevDataset = {
      ...inputs.dev,
      groups: [{ ...firstGroup, samples: firstGroup.samples.slice(0, 2) }]
    };
    let snapshots = 0;
    const meter: MeterLike = {
      options: () => clients,
      snapshot: () => {
        snapshots += 1;
        return {
          calls: 0,
          input: 0,
          output: 0,
          covered: 0,
          denied: snapshots >= 2 ? 1 : 0,
          requests: []
        };
      }
    };
    let caught: unknown;
    try {
      await defaultRunRealGroup('A', { dev, aspects: aspectsResult.map, index, clients, meter });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(RealEvalHaltError);
    const halt = caught as RealEvalHaltError;
    expect(halt.reason).toBe('budget_cap');
    expect(halt.partial?.records).toHaveLength(1);
    expect(halt.partial?.rows).toHaveLength(1);
    expect(halt.partial?.answers.size).toBe(1);
    expect(halt.partial?.records[0]?.sampleId).toBe(firstGroup.samples[0]!.id);

    // 非 RealEvalHaltError 的装配异常也包装为 group_failure，并带回（此处为空的）partial。
    const broken = { ...clients, config: undefined };
    let wrapped: unknown;
    try {
      await defaultRunRealGroup('A', { dev, aspects: aspectsResult.map, index, clients: broken, meter });
    } catch (error) {
      wrapped = error;
    }
    expect(wrapped).toBeInstanceOf(RealEvalHaltError);
    expect((wrapped as RealEvalHaltError).reason).toBe('group_failure');
    expect((wrapped as RealEvalHaltError).partial?.records).toEqual([]);
  });

  it('meter 全局计数 = 索引构建编码 + 逐轮调用之和；索引构建不污染逐轮 stubs', async () => {
    const meter = createMeter(600, FAKE_ENV, fakeProviderFetch());
    const clients = meter.options();
    const indexResult = await buildRealIndex(clients.embeddingClient!);
    expect(indexResult.degraded).toBe(false);
    expect(indexResult.encodedDocuments).toBeGreaterThan(0);
    const buildCalls = meter.snapshot().calls;
    expect(buildCalls).toBeGreaterThan(0);

    const h = makeRealGroupHarness('C', indexResult.index, clients);
    try {
      const page = await issueIsolatedPage(h);
      const first = await executeTurn(h, page, '退货运费谁承担？');
      const second = await executeTurn(h, page, '换货期限是几天？');
      const perTurn = [first, second].reduce((sum, turn) => ({
        classify: sum.classify + turn.calls.classify,
        generate: sum.generate + turn.calls.generate,
        embed: sum.embed + turn.calls.vectorRequests,
        rerank: sum.rerank + turn.calls.rerankRequests
      }), { classify: 0, generate: 0, embed: 0, rerank: 0 });
      const snapshot = meter.snapshot();
      expect(snapshot.calls).toBe(buildCalls + perTurn.classify + perTurn.generate + perTurn.embed + perTurn.rerank);
      expect(perTurn.classify).toBe(2);
      expect(perTurn.generate).toBeGreaterThan(0);
      expect(perTurn.embed).toBeGreaterThan(0);
      expect(perTurn.rerank).toBeGreaterThan(0);
      expect(snapshot.covered).toBe(snapshot.calls);
      expect(snapshot.input).toBeGreaterThan(0);
      expect(snapshot.output).toBeGreaterThan(0);
    } finally {
      await h.app.close();
    }
  });
});

describe('补充评测指标：引用精确度、改写触发与裁判方案', () => {
  it('首条引用命中、引用精确率与平均引用条款数按政策条款去重统计', () => {
    const base = makeRecord({ sampleId: 's1', group: 'C', targetClauseIds: ['faq-exchange-shipping'] });
    const records: TurnRecord[] = [
      {
        ...base,
        sampleId: 's1',
        evidenceIds: ['faq-exchange-shipping', 'faq-exchange-shipping', 'product:l1:spec'],
        expectedEvidenceIds: ['faq-exchange-shipping']
      },
      {
        ...base,
        sampleId: 's2',
        targetClauseIds: ['faq-return-window'],
        expectedEvidenceIds: ['faq-return-window'],
        evidenceIds: ['faq-refund-partial', 'faq-return-window']
      },
      {
        ...base,
        sampleId: 's3',
        targetClauseIds: ['faq-return-window'],
        expectedEvidenceIds: ['faq-return-window'],
        evidenceIds: []
      },
      {
        ...base,
        sampleId: 's4',
        targetClauseIds: ['faq-return-window'],
        expectedEvidenceIds: ['faq-return-window'],
        status: 'insufficient_evidence',
        evidenceIds: []
      }
    ];
    const metrics = computeGroupMetrics(records, 'C', new Set()).citations;
    expect(metrics.targetFirstCitationHit).toMatchObject({ numerator: 1, denominator: 4, value: 0.25 });
    // 已作答预标可答 3 轮：去重政策引用 3 条，其中 2 条属于期望引用。
    expect(metrics.citationPrecision).toMatchObject({ numerator: 2, denominator: 3 });
    expect(metrics.averageCitedClauses).toMatchObject({ numerator: 3, denominator: 3, value: 1 });
    expect(metrics.extraCitationTurns).toMatchObject({ numerator: 1, denominator: 3 });
    expect(metrics.uncitedAnsweredTurns).toMatchObject({ numerator: 1, denominator: 3 });
  });

  it('改写触发率只统计 B/C 分组，跳过与降级原因单列且空分母记 N/A', () => {
    const skipped = makeRecord({ sampleId: 's1', group: 'C', skipReason: 'unsupported_pattern' });
    const triggered = { ...makeRecord({ sampleId: 's2', group: 'C' }), degradationReason: 'vector_unavailable' };
    const unobserved = {
      ...makeRecord({ sampleId: 's3', group: 'C', skipReason: 'route_not_observed' }),
      actualGroup: 'route_not_observed' as const
    };
    const c = computeGroupMetrics([skipped, triggered, unobserved], 'C', new Set());
    expect(c.rewrite.eligibleTurns).toBe(3);
    expect(c.rewrite.triggeredTurns).toBe(1);
    expect(c.rewrite.triggerRate).toMatchObject({ numerator: 1, denominator: 3 });
    expect(c.rewrite.skipReasons).toEqual({ unsupported_pattern: 1, route_not_observed: 1 });
    expect(c.rewrite.degradationReasons).toEqual({ vector_unavailable: 1 });
    const a = computeGroupMetrics([makeRecord({ sampleId: 'a1', group: 'A' })], 'A', new Set());
    expect(a.rewrite.eligibleTurns).toBe(0);
    expect(a.rewrite.triggerRate.value).toBeNull();
  });

  it('裁判方案保持未校准、非硬门，三维方向与输入排除项已冻结', () => {
    const plan = loadAnswerJudgePlan();
    expect(plan.status).toBe('proposed_uncalibrated');
    expect(plan.hardGate).toBe(false);
    expect(plan.protocol.referenceOnly).toBe(true);
    expect(plan.calibration.requiredBeforeUse).toBe(true);
    expect(plan.calibration.currentState).toContain('未执行');
    expect(plan.dimensions.map((item) => item.id)).toEqual(['relevance', 'completeness', 'redundancy']);
    expect(plan.dimensions.find((item) => item.id === 'redundancy')?.direction).toBe('higher_worse');
    for (const excluded of ['expectedRewrite', 'targetClauses', 'expectedEvidenceIds', 'keyFacts']) {
      expect(plan.inputs.excluded).toContain(excluded);
    }
  });

  it('受控错误用例覆盖三类错误且鲁棒性报告与自然问法分开返回', async () => {
    const knownIds = new Set(FAQ_CORPUS.map((entry) => entry.id));
    const types = new Set(CONTROLLED_ERROR_CASES.map((item) => item.errorType));
    expect(types.has('wrong_history_aspect')).toBe(true);
    expect(types.has('wrong_topic_inheritance')).toBe(true);
    expect(types.has('dropped_qualifier')).toBe(true);
    for (const item of CONTROLLED_ERROR_CASES) {
      for (const id of item.expectedClauseIds) expect(knownIds.has(id), `${item.id}: ${id}`).toBe(true);
    }
    const index = await contentAwareFixtureIndex();
    const report = await runControlledErrorRobustness({ index });
    expect(report.normal.denominator).toBe(CONTROLLED_ERROR_CASES.length);
    expect(report.vectorDegraded.denominator).toBe(CONTROLLED_ERROR_CASES.length);
    expect(report.normal.summary.A.modelInputRetained).toMatchObject({ numerator: 7, denominator: 9 });
    expect(report.normal.summary.B.modelInputRetained).toMatchObject({ numerator: 6, denominator: 9 });
    expect(report.normal.summary.C.modelInputRetained).toMatchObject({ numerator: 8, denominator: 9 });
    expect(report.normal.summary.A.answerCorrect).toMatchObject({ numerator: 7, denominator: 9 });
    expect(report.normal.summary.B.answerCorrect).toMatchObject({ numerator: 6, denominator: 9 });
    expect(report.normal.summary.C.answerCorrect).toMatchObject({ numerator: 8, denominator: 9 });
    expect(report.vectorDegraded.summary.A.modelInputRetained).toMatchObject({ numerator: 9, denominator: 9 });
    expect(report.vectorDegraded.summary.B.modelInputRetained).toMatchObject({ numerator: 6, denominator: 9 });
    expect(report.vectorDegraded.summary.C.modelInputRetained).toMatchObject({ numerator: 8, denominator: 9 });
    for (const mode of [report.normal, report.vectorDegraded]) {
      for (const group of QUERY_GROUPS) {
        const row = mode.summary[group];
        expect(row.cases).toBe(CONTROLLED_ERROR_CASES.length);
        expect(row.modelInputRetained.denominator).toBe(CONTROLLED_ERROR_CASES.length);
        expect(row.answerCorrect.numerator).toBeLessThanOrEqual(row.answerCorrect.denominator);
      }
      for (const item of mode.cases) {
        expect(item.groups.map((entry) => entry.group)).toEqual(['A', 'B', 'C']);
        for (const outcome of item.groups) {
          if (outcome.ranks.modelInput !== null) expect(outcome.answerStatus).toBe('correct');
        }
      }
    }
  });
});

describe('独立留出集入口与盲测聚合反馈（离线）', () => {
  it('datasetPath 可覆写留出集，默认输出目录与冻结说明按版本区分，反馈仅含聚合且无逐题字段', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'contextual-holdout-'));
    try {
      // 用公开开发集改版本号构造合成留出集，避免测试依赖盲题正文。
      const source = JSON.parse(
        readFileSync('scripts/eval/dataset/contextual-rewrite-v1.json', 'utf8')
      ) as Record<string, unknown>;
      const syntheticPath = join(dir, 'holdout.json');
      writeFileSync(syntheticPath, JSON.stringify({ ...source, version: 'contextual-rewrite-holdout-v2' }), 'utf8');
      const loaded = loadInputs(syntheticPath);
      expect(loaded.dev.version).toBe('contextual-rewrite-holdout-v2');

      let capturedPath = '';
      const feedbackPath = join(dir, 'feedback', 'feedback.json');
      const result = await runRealContextualComparison({
        datasetPath: syntheticPath,
        feedbackPath,
        authorized: true,
        deps: {
          loadInputs: () => loaded,
          createMeter: () => fakeMeterLike(),
          buildIndex: async () => ({ index: { status: 'unset' }, encodedDocuments: 0, degraded: false }),
          runFixed: async () => ({ recordsByGroup: { A: [], B: [], C: [] }, matches: [] }),
          runGroup: async () => ({ records: [], rows: [], answers: new Map() }),
          write: (jsonPath) => { capturedPath = jsonPath; }
        }
      });

      expect(capturedPath.replace(/\\/gu, '/')).toContain('reports/eval/contextual-query-compare-holdout/');
      expect(result.report.freeze.samples).toContain('独立留出集 contextual-rewrite-holdout-v2');
      expect(result.report.freeze.samples).not.toContain('公开开发集');

      const feedback = JSON.parse(readFileSync(feedbackPath, 'utf8')) as Record<string, unknown>;
      expect(feedback).toEqual(JSON.parse(JSON.stringify(buildHoldoutFeedback(result.report))));
      expect(feedback.serviceMode).toBe('real');
      expect(Object.keys(feedback.groups as Record<string, unknown>).sort()).toEqual(['A', 'B', 'C']);
      expect(feedback.groupTokens).toBeTruthy();
      expect(Object.keys(feedback.groupTokens as Record<string, unknown>).sort()).toEqual(['A', 'B', 'C']);
      const targetOnly = feedback.targetTurnsOnly as {
        note: string;
        aggregation: string;
        groups: Record<string, Record<string, unknown>>;
      };
      expect(targetOnly.note).toContain('不足 20');
      expect(Object.keys(targetOnly.groups).sort()).toEqual(['A', 'B', 'C']);
      for (const group of ['A', 'B', 'C']) {
        const block = (feedback.groups as Record<string, Record<string, unknown>>)[group]!;
        for (const key of [
          'denominators', 'quality', 'citations', 'rewrite', 'stages',
          'failureCategories', 'failureStages', 'latency', 'calls', 'usage'
        ]) {
          expect(block).toHaveProperty(key);
          expect(targetOnly.groups[group]).toHaveProperty(key);
        }
      }
      const forbidden = new Set([
        'question', 'answer', 'sampleId', 'perSampleRows', 'expectedRewrite',
        'targetClauses', 'expectedEvidenceIds', 'keyFacts', 'evidenceIds'
      ]);
      const walk = (value: unknown): void => {
        if (Array.isArray(value)) {
          for (const item of value) walk(item);
        } else if (value && typeof value === 'object') {
          for (const [key, item] of Object.entries(value)) {
            expect(forbidden.has(key), key).toBe(false);
            walk(item);
          }
        }
      };
      walk(feedback);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('留出集 v2 未显式授权或超出 450 硬上限时在创建 meter 与索引前拒绝', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'contextual-holdout-guard-'));
    try {
      const source = JSON.parse(
        readFileSync('scripts/eval/dataset/contextual-rewrite-v1.json', 'utf8')
      ) as Record<string, unknown>;
      const syntheticPath = join(dir, 'holdout.json');
      writeFileSync(syntheticPath, JSON.stringify({ ...source, version: 'contextual-rewrite-holdout-v2' }), 'utf8');
      const loaded = loadInputs(syntheticPath);
      let meterCreated = 0;
      let indexBuilt = 0;
      const baseDeps = {
        loadInputs: () => loaded,
        createMeter: () => {
          meterCreated += 1;
          return fakeMeterLike();
        },
        buildIndex: async () => {
          indexBuilt += 1;
          return { index: { status: 'unset' as const }, encodedDocuments: 0, degraded: false };
        },
        runFixed: async () => ({ recordsByGroup: { A: [], B: [], C: [] }, matches: [] }),
        runGroup: async () => ({ records: [], rows: [], answers: new Map() }),
        write: () => undefined
      };

      await expect(runRealContextualComparison({ datasetPath: syntheticPath, deps: baseDeps }))
        .rejects.toThrow('holdout_v2_not_authorized');
      expect(meterCreated).toBe(0);
      expect(indexBuilt).toBe(0);

      await expect(runRealContextualComparison({ datasetPath: syntheticPath, authorized: true, limit: 451, deps: baseDeps }))
        .rejects.toThrow('holdout_v2_budget_cap_exceeded');
      expect(meterCreated).toBe(0);
      expect(indexBuilt).toBe(0);

      const ok = await runRealContextualComparison({ datasetPath: syntheticPath, authorized: true, deps: baseDeps });
      expect(ok.metrics.budget.limit).toBe(450);
      expect(meterCreated).toBe(1);
      expect(indexBuilt).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('分组 token 按执行区间计量，缺测与未执行组不记零且报告/反馈可读', async () => {
    const requests: MeterRequestObservation[] = [];
    const meter = scriptedMeter(requests);
    let captured: { report: ContextualComparisonReport; markdown: string } | undefined;
    const result = await runRealContextualComparison({
      deps: {
        loadInputs: () => loadInputs('scripts/eval/dataset/contextual-rewrite-v1.json'),
        createMeter: () => meter,
        buildIndex: async () => {
          requests.push(
            { kind: 'embedding', model: 'stub-embed', ms: 1, status: 200, input: 10, output: 0 },
            { kind: 'embedding', model: 'stub-embed', ms: 1, status: 200, input: 10, output: 0 }
          );
          return { index: { status: 'unset' as const }, encodedDocuments: 0, degraded: false };
        },
        runFixed: async () => ({ recordsByGroup: { A: [], B: [], C: [] }, matches: [] }),
        runGroup: async (group) => {
          if (group === 'A') {
            requests.push(
              { kind: 'classification', model: 'stub-chat', ms: 1, status: 200, input: 100, output: 5 },
              { kind: 'generation', model: 'stub-chat', ms: 1, status: 200, input: 50, output: 5 }
            );
            return emptyRealGroupResult();
          }
          if (group === 'B') {
            requests.push(
              { kind: 'classification', model: 'stub-chat', ms: 1, status: 200, input: 80, output: 4 },
              { kind: 'embedding', model: 'stub-embed', ms: 1, status: 200 }
            );
            throw new RealEvalHaltError('group_failure', 'B 失败即停');
          }
          throw new RealEvalHaltError('group_failure', 'C 不应执行');
        },
        write: (_jsonPath, _markdownPath, report, markdown) => { captured = { report, markdown }; }
      }
    });

    expect(result.metrics.tokens.indexBuild).toMatchObject({
      calls: 2,
      coveredRequests: 2,
      measured: true,
      complete: true,
      input: 20,
      output: 0
    });
    expect(result.metrics.tokens.groups.A).toMatchObject({
      executed: true,
      calls: 2,
      coveredRequests: 2,
      measured: true,
      complete: true,
      input: 150,
      output: 10
    });
    expect(result.metrics.tokens.groups.B).toMatchObject({
      executed: true,
      calls: 2,
      coveredRequests: 1,
      measured: true,
      complete: false,
      input: 80,
      output: 4
    });
    expect(result.metrics.tokens.groups.B.reason).toContain('1/2');
    expect(result.metrics.tokens.groups.C).toEqual({
      executed: false,
      measured: false,
      complete: false,
      calls: 0,
      coveredRequests: 0,
      input: null,
      output: null,
      reason: '该组未执行，未测不记零'
    });
    expect(result.metrics.tokens).toMatchObject({
      measured: true,
      complete: false,
      calls: 6,
      coveredRequests: 5,
      input: 250,
      output: 14
    });
    expect(result.metrics.stoppedAt).toBe('B');
    expect(captured?.markdown).toContain('真机分组 Token 观测');
    expect(captured?.markdown).toContain('| A | 已执行 | 2 | 2 | 是 | 150 | 10 | 无 |');
    expect(captured?.markdown).toContain('| C | 未执行 | 0 | 0 | 否 | 未测 | 未测 | 该组未执行，未测不记零 |');
    expect(buildHoldoutFeedback(result.report).groupTokens).toEqual(result.metrics.tokens.groups);
  });

  it('组中途异常停止时保留已完成逐题记录并计入聚合，后续组不执行', async () => {
    const requests: MeterRequestObservation[] = [];
    const meter = scriptedMeter(requests);
    let capturedMarkdown = '';
    let cAttempted = false;
    const result = await runRealContextualComparison({
      deps: {
        loadInputs: () => loadInputs('scripts/eval/dataset/contextual-rewrite-v1.json'),
        createMeter: () => meter,
        buildIndex: async () => ({ index: { status: 'unset' as const }, encodedDocuments: 0, degraded: false }),
        runFixed: async () => ({ recordsByGroup: { A: [], B: [], C: [] }, matches: [] }),
        runGroup: async (group) => {
          if (group === 'A') {
            requests.push({ kind: 'classification', model: 'stub-chat', ms: 1, status: 200, input: 20, output: 2 });
            return {
              records: [makeRecord({ sampleId: 'a-done', group: 'A' })],
              rows: [],
              answers: new Map()
            };
          }
          if (group === 'B') {
            requests.push(
              { kind: 'classification', model: 'stub-chat', ms: 1, status: 200, input: 30, output: 3 },
              { kind: 'generation', model: 'stub-chat', ms: 1, status: 500, input: 40, output: 4 }
            );
            const halt = new RealEvalHaltError('consecutive_upstream_errors', 'B 组中途停止');
            halt.partial = {
              records: [makeRecord({ sampleId: 'b-done', group: 'B', timeout: true, status: 'timeout', expectAnswered: false })],
              rows: [],
              answers: new Map()
            };
            throw halt;
          }
          cAttempted = true;
          return emptyRealGroupResult();
        },
        write: (_jsonPath, _markdownPath, _report, markdown) => { capturedMarkdown = markdown; }
      }
    });

    expect(cAttempted).toBe(false);
    expect(result.metrics.order).toEqual(['A', 'B']);
    expect(result.metrics.stoppedAt).toBe('B');
    expect(result.metrics.stopReason).toBe('consecutive_upstream_errors');
    expect(result.metrics.preservedOnHalt).toEqual({ group: 'B', records: 1, rows: 0 });
    expect(result.report.fullDialogue.aggregate.groups.A.executed).toBe(1);
    expect(result.report.fullDialogue.aggregate.groups.B.executed).toBe(1);
    expect(result.report.fullDialogue.aggregate.groups.C.executed).toBe(0);
    expect(result.report.targetTurnsOnly.groups.B.executed).toBe(1);
    expect(result.metrics.tokens.groups.B).toMatchObject({
      executed: true,
      calls: 2,
      coveredRequests: 2,
      complete: true,
      input: 70,
      output: 7
    });
    expect(result.metrics.tokens.groups.C.executed).toBe(false);
    expect(capturedMarkdown).toContain('中断保存：B 组中途停止前已保存 1 条逐题记录、0 条对话行');
    const feedback = buildHoldoutFeedback(result.report) as {
      groups: Record<string, { denominators: { executed: number } }>;
      targetTurnsOnly: { groups: Record<string, { denominators: { executed: number } }> };
    };
    expect(feedback.groups.B!.denominators.executed).toBe(1);
    expect(feedback.targetTurnsOnly.groups.B!.denominators.executed).toBe(1);
  });

  it('盲测反馈单独给出预标目标追问子集聚合，且与完整对话分母区分', async () => {
    const buildGroupRecords = (group: QueryGroup): TurnRecord[] => [
      makeRecord({ sampleId: `${group}-target`, group, targetTurn: true }),
      { ...makeRecord({ sampleId: `${group}-other`, group, targetTurn: false, targetClauseIds: [] }) }
    ];
    const result = await runRealContextualComparison({
      deps: {
        loadInputs: () => loadInputs('scripts/eval/dataset/contextual-rewrite-v1.json'),
        createMeter: () => scriptedMeter([]),
        buildIndex: async () => ({ index: { status: 'unset' as const }, encodedDocuments: 0, degraded: false }),
        runFixed: async () => ({ recordsByGroup: { A: [], B: [], C: [] }, matches: [] }),
        runGroup: async (group) => ({
          records: buildGroupRecords(group),
          rows: [],
          answers: new Map()
        }),
        write: () => undefined
      }
    });
    const feedback = buildHoldoutFeedback(result.report) as {
      groups: Record<string, { denominators: { executed: number; targetTurns: number } }>;
      targetTurnsOnly: {
        note: string;
        groups: Record<string, { denominators: { executed: number; targetTurns: number }; quality: unknown }>;
      };
    };
    expect(feedback.groups.A!.denominators.executed).toBe(2);
    expect(feedback.groups.A!.denominators.targetTurns).toBe(1);
    expect(feedback.targetTurnsOnly.groups.A!.denominators.executed).toBe(1);
    expect(feedback.targetTurnsOnly.groups.A!.denominators.targetTurns).toBe(1);
    expect(feedback.targetTurnsOnly.groups.A!.quality).toEqual(
      result.report.targetTurnsOnly.groups.A.quality
    );
    expect(feedback.targetTurnsOnly.note).toContain('有效分母不足 20');
  });
});

/** 公开合成失效边界：前两轮建立焦点，第三轮为失效后首轮短追问，不读取盲题。 */
function syntheticInvalidationDev(): DevDataset {
  const base = loadDev();
  return {
    ...base,
    description: '公开合成失效边界回归：失效后首轮不继承上一轮焦点',
    groups: [{
      id: 'syn-invalidation',
      purpose: '公开合成回归：失效边界后的短追问在 B/C 不得继承上一轮焦点',
      targetTurnIds: ['syn-03'],
      samples: [
        {
          id: 'syn-01',
          group: 'syn-invalidation',
          kind: 'policy',
          category: 'aspect_setup',
          subset: 'dev',
          dialogue: 'syn-a',
          entry: 'policy',
          turn: 1,
          targetTurn: false,
          question: '退货运费谁出？',
          annotation: {
            previousTopic: null,
            previousAspect: null,
            targetTopic: 'return',
            expectedAspect: 'shipping_fee',
            expectedRewrite: null,
            targetClauses: ['faq-return-shipping'],
            necessaryFacts: [],
            shouldClarify: false,
            focusEffect: 'establish'
          },
          expectation: {
            response: 'answered',
            evidenceIds: ['faq-return-shipping'],
            keyFacts: []
          }
        },
        {
          id: 'syn-02',
          group: 'syn-invalidation',
          kind: 'policy',
          category: 'expired_cleared_or_version_changed',
          subset: 'dev',
          dialogue: 'syn-a',
          entry: 'policy',
          turn: 2,
          targetTurn: false,
          question: '换货期限是几天？',
          annotation: {
            previousTopic: 'return',
            previousAspect: 'shipping_fee',
            targetTopic: 'exchange',
            expectedAspect: 'application_window',
            expectedRewrite: null,
            targetClauses: ['faq-exchange-window'],
            necessaryFacts: [],
            shouldClarify: false,
            focusEffect: 'establish'
          },
          expectation: {
            response: 'answered',
            evidenceIds: ['faq-exchange-window'],
            keyFacts: []
          }
        },
        {
          id: 'syn-03',
          group: 'syn-invalidation',
          kind: 'policy',
          category: 'after_expired_or_version_change',
          subset: 'dev',
          dialogue: 'syn-a',
          entry: 'policy',
          turn: 3,
          targetTurn: true,
          question: '那退货呢？',
          annotation: {
            previousTopic: null,
            previousAspect: null,
            targetTopic: 'return',
            expectedAspect: null,
            expectedRewrite: null,
            targetClauses: [],
            necessaryFacts: [],
            shouldClarify: true,
            focusEffect: 'none'
          },
          expectation: {
            response: 'insufficient_evidence',
            evidenceIds: [],
            keyFacts: []
          }
        }
      ]
    }]
  };
}

describe('隔离边界统一：公开合成失效场景回归', () => {
  it('失效后首轮纳入共享隔离集合，离线与真机 runner 均不继承上一轮焦点', async () => {
    expect(ISOLATION_CATEGORIES.has('cross_page_or_visitor')).toBe(true);
    expect(ISOLATION_CATEGORIES.has('expired_cleared_or_version_changed')).toBe(true);
    expect(ISOLATION_CATEGORIES.has('after_expired_or_version_change')).toBe(true);
    expect(shouldIsolatePage('after_expired_or_version_change', 'a', 'a')).toBe(true);
    expect(shouldIsolatePage('elliptical_followup', 'a', 'a')).toBe(false);
    expect(shouldIsolatePage('elliptical_followup', 'b', 'a')).toBe(true);

    const dev = syntheticInvalidationDev();
    const aspectsResult = loadPolicyAspects();
    expect(aspectsResult.ok).toBe(true);
    if (!aspectsResult.ok) return;
    const index = await contentAwareFixtureIndex();

    const { rows, recordsByGroup } = await runFullDialogue({ dev, index, aspects: aspectsResult.map });
    for (const group of ['B', 'C'] as const) {
      const row = rows.find((item) => item.group === group && item.sampleId === 'syn-03')!;
      expect(row.actualGroup, `${group} 离线完整对话`).toBe('A');
      expect(row.skipReason).toBe('no_focus');
      const record = recordsByGroup[group].find((item) => item.sampleId === 'syn-03')!;
      expect(record.noInheritance).toBe(true);
      const metrics = computeGroupMetrics(recordsByGroup[group], group, new Set());
      expect(metrics.quality.falseInheritance.numerator).toBe(0);
      expect(metrics.quality.falseInheritance.denominator).toBe(2);
    }

    const { clients } = fakeMeteredRealClients();
    for (const group of ['B', 'C'] as const) {
      const result = await defaultRunRealGroup(group, {
        dev,
        aspects: aspectsResult.map,
        index,
        clients,
        meter: fakeMeterLike()
      });
      const row = result.rows.find((item) => item.sampleId === 'syn-03')!;
      expect(row.actualGroup, `${group} 真机默认分组`).toBe('A');
      expect(row.skipReason).toBe('no_focus');
      const record = result.records.find((item) => item.sampleId === 'syn-03')!;
      expect(record.noInheritance).toBe(true);
      const metrics = computeGroupMetrics(result.records, group, new Set());
      expect(metrics.quality.falseInheritance.numerator).toBe(0);
      expect(metrics.quality.falseInheritance.denominator).toBe(2);
    }
  });
});
