import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { buildApp, type BuildAppOptions } from '../../src/server/app.js';
import { FAQ_CORPUS, FAQ_CORPUS_VERSION, POLICY_INDEX } from '../../src/server/faq/corpus.js';
import { POLICY_RERANK_POOL, reciprocalRankFusion, rerankCandidates } from '../../src/server/faq/hybrid.js';
import { selectCandidateEvidence } from '../../src/server/chat/candidate-evidence.js';
import { bm25Retrieve } from '../../src/server/faq/bm25.js';
import { vectorRetrieve, vectorRetrieveBatch, type EmbeddingClient } from '../../src/server/faq/vector.js';
import {
  buildPolicyVectorArtifact,
  readyPolicyVectorIndex,
  POLICY_VECTOR_ERROR_CODES,
  type PolicyVectorIndexLoad
} from '../../src/server/faq/policy-vectors/index.js';
import { rewritePolicyQuery } from '../../src/server/policy/query-rewrite.js';
import { loadPolicyAspects, POLICY_ASPECTS, type PolicyAspect, type PolicyAspectTopic, type PolicyAspectsMap } from '../../src/server/policy/policy-aspects.js';
import {
  contextualRerankQuery,
  planContextualQuery,
  type ContextualQueryContext
} from '../../src/server/policy/contextual-query-rewrite.js';
import { entryAnswersQuestion } from '../../src/server/faq/retrieve.js';
import { createChatContextStore, hashContextToken, type ChatFocus, type ChatContextStore } from '../../src/server/chat/context-store.js';
import { createSqliteDemoRepository } from '../../src/server/demo-session/repository.js';
import { createRecordingTracer, type TraceRecord } from '../../src/server/tracing/index.js';
import { productCatalog } from '../../src/server/products/corpus.js';
import type { ChatResponse } from '../../src/shared/chat.js';
import { CHAT_CONTEXT_HEADER } from '../../src/shared/context.js';
import type { DeepSeekGeneration, DeepSeekGenerator } from '../../src/server/deepseek/client.js';
import type { RerankClient } from '../../src/server/faq/hybrid.js';
import type { RetrievalObservation } from '../../src/server/chat/retrieval-route.js';
import { runStrategyEvaluation, type EvalQuestion, type StrategyEvaluation } from './strategy-runner.js';
import type { MeterRequestObservation } from './tasks/meter.js';
import { formatStrategyEvaluation } from './report.js';
import { keyFactsMatched } from './key-facts.js';
import { diagnosePolicyOutcome } from './diagnosis.js';
import type { FailureCategory } from './contracts.js';
import {
  aggregateContextualComparison,
  p95,
  QUERY_GROUPS,
  ratioOf,
  STAGE_KEYS,
  type AggregatedReport,
  type CallCounts,
  type QueryGroup,
  type RatioMetric,
  type StageKey,
  type TurnRecord,
  type UsageCost
} from './contextual-query-metrics.js';

/**
 * 上下文改写 A/B/C 同题对照离线 runner。
 *
 * 固定替身、预计算语料索引与冻结样本，三组各自独立建应用与页面；
 * 组别只由 BuildAppOptions.contextualQueryGroup 在服务端注入，不读客户端字段，
 * 每条生产等价请求只执行一组。无外呼、无真实模型/向量/重排服务。
 */

const HOST = 'eval.shopcare.test';
const ORIGIN = `http://${HOST}`;
const SAME_ORIGIN = { host: HOST, origin: ORIGIN };
const T0 = Date.UTC(2026, 11, 22, 10, 0, 0);
const RRF_WEIGHTS_FOUR = [1, 1, 0.5, 0.5] as const;
const RRF_WEIGHTS_TWO = [1, 1] as const;
const RRF_WEIGHTS_FALLBACK = [1, 0.5] as const;
const STUB_UNMEASURED_REASON = '分组级 token 未单独计量（缺测记未测，不记零）；费用无账单记未测';

/** 隔离页面的场景类别：跨页/访客变化、会话过期/清空/换版，以及失效或换版后的首轮追问。 */
export const ISOLATION_CATEGORIES: ReadonlySet<string> = new Set([
  'cross_page_or_visitor',
  'expired_cleared_or_version_changed',
  'after_expired_or_version_change'
]);

/** 离线与真机 runner 共用：对话段切换或当前轮属于隔离边界时重建页面，不沿用上一页焦点。 */
export function shouldIsolatePage(
  category: string,
  dialogue: string,
  previousDialogue: string | undefined
): boolean {
  return dialogue !== previousDialogue || ISOLATION_CATEGORIES.has(category);
}

const annotationSchema = z.object({
  previousTopic: z.enum(['return', 'exchange']).nullable(),
  previousAspect: z.enum(POLICY_ASPECTS).nullable(),
  targetTopic: z.enum(['return', 'exchange']).nullable(),
  expectedAspect: z.enum(POLICY_ASPECTS).nullable(),
  expectedRewrite: z.string().min(1).nullable(),
  targetClauses: z.array(z.string().regex(/^faq-[a-z0-9-]+$/u)),
  necessaryFacts: z.array(z.string().min(1)),
  shouldClarify: z.boolean(),
  focusEffect: z.enum(['establish', 'clear_aspect', 'clear_all', 'none'])
});

const devSampleSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/u),
  group: z.string().min(1),
  kind: z.literal('policy'),
  category: z.string().min(1),
  subset: z.enum(['dev', 'test']),
  /** 同一组内独立的对话段；省略时以所属组为一段。用于拆开同义变体的 setup。 */
  dialogue: z.string().min(1).optional(),
  entry: z.enum(['policy', 'joint']),
  turn: z.number().int().min(1),
  targetTurn: z.boolean(),
  question: z.string().min(1),
  annotation: annotationSchema,
  expectation: z.object({
    response: z.enum(['answered', 'insufficient_evidence', 'business_flow', 'handoff']),
    evidenceIds: z.array(z.string()),
    keyFacts: z.array(z.string())
  })
});

const devDatasetSchema = z.object({
  version: z.union([z.literal('contextual-rewrite-v1'), z.literal('contextual-rewrite-holdout-v2')]),
  description: z.string().min(1),
  corpusVersion: z.string().min(1),
  policyAspectVersion: z.string().min(1),
  groups: z.array(z.object({
    id: z.string().min(1),
    purpose: z.string().min(1),
    targetTurnIds: z.array(z.string().min(1)),
    samples: z.array(devSampleSchema).length(6)
  })).min(5).max(8)
});

const baselineSchema = z.object({
  version: z.literal('contextual-rewrite-baseline-v1'),
  recordedAt: z.string().min(1),
  description: z.string().min(1),
  corpusVersion: z.string().min(1),
  corpusFingerprint: z.string().regex(/^[0-9a-f]{16}$/u),
  policyAspectVersion: z.string().min(1),
  fixedDouble: z.string().min(1),
  cacheInitialState: z.string().min(1),
  calls: z.object({
    classify: z.number().int().nonnegative(),
    generate: z.number().int().nonnegative(),
    rerank: z.number().int().nonnegative(),
    queryEmbedding: z.number().int().nonnegative(),
    documentEmbedding: z.number().int().nonnegative()
  }),
  httpOrigin: z.string().min(1),
  questions: z.array(z.object({
    question: z.string().min(1),
    httpJson: z.object({
      statusCode: z.number().int(),
      responseStatus: z.string(),
      sourceId: z.string().nullable(),
      durationMs: z.number().nonnegative()
    })
  })).length(6)
});

export type DevSample = z.infer<typeof devSampleSchema>;
export type DevDataset = z.infer<typeof devDatasetSchema>;
export type BaselineDataset = z.infer<typeof baselineSchema>;

const answerJudgePlanSchema = z.object({
  version: z.literal('contextual-answer-judge-v1'),
  status: z.literal('proposed_uncalibrated'),
  hardGate: z.literal(false),
  applicableTo: z.string().min(1),
  existingJudgeReview: z.object({
    policyRubric: z.string().min(1),
    promptfooNative: z.string().min(1),
    conclusion: z.string().min(1)
  }).strict(),
  inputs: z.object({
    included: z.array(z.string().min(1)).min(1),
    excluded: z.array(z.string().min(1)).min(1)
  }).strict(),
  dimensions: z.array(z.object({
    id: z.enum(['relevance', 'completeness', 'redundancy']),
    name: z.string().min(1),
    scale: z.tuple([z.literal(0), z.literal(1), z.literal(2)]),
    direction: z.enum(['higher_better', 'higher_worse']),
    anchors: z.object({ 0: z.string().min(1), 1: z.string().min(1), 2: z.string().min(1) }).strict()
  }).strict()).length(3),
  protocol: z.object({
    unit: z.string().min(1),
    callsPerAnswer: z.literal(1),
    responseFormat: z.string().min(1),
    invalidHandling: z.string().min(1),
    aggregation: z.string().min(1),
    blindness: z.string().min(1),
    referenceOnly: z.literal(true)
  }).strict(),
  calibration: z.object({
    requiredBeforeUse: z.literal(true),
    plannedSamples: z.number().int().min(1),
    strata: z.string().min(1),
    labels: z.string().min(1),
    proposedThresholds: z.record(z.string(), z.number()),
    usageAfterCalibration: z.string().min(1),
    currentState: z.string().min(1)
  }).strict()
}).strict();

export type AnswerJudgePlan = z.infer<typeof answerJudgePlanSchema>;

/** 裁判方案属于外部冻结输入：从 unknown 校验，状态必须仍是未校准且非硬门。 */
export function loadAnswerJudgePlan(): AnswerJudgePlan {
  const raw: unknown = JSON.parse(readFileSync('scripts/eval/dataset/contextual-answer-judge-v1.json', 'utf8'));
  return answerJudgePlanSchema.parse(raw);
}

export interface FaultInjection {
  vector?: boolean;
  rerank?: boolean;
  timeoutMs?: number;
}

interface StubBundle {
  embedding: EmbeddingClient & { calls: string[][] };
  rerank: RerankClient & { calls: Array<{ query: string; documents: readonly string[] }> };
  generator: DeepSeekGenerator & { calls: Array<{ question: string; context?: ContextualQueryContext; candidateIds: string[] }> };
  classify: (input: unknown) => Promise<string>;
  classifyCalls: () => number;
  setCurrentSample: (sample: DevSample | undefined) => void;
}

/** 真机包装器结果：额外提供与 classify 共享计数的分类器，供 buildApp 直接注入。 */
export interface RealStubBundle extends StubBundle {
  handoffClassifier: NonNullable<BuildAppOptions['handoffClassifier']>;
}

function stubEmbedding(fault = false): EmbeddingClient & { calls: string[][] } {
  const calls: string[][] = [];
  return {
    model: 'stub-query-embed-v1',
    dimensions: 4,
    calls,
    embed: async (inputs) => {
      calls.push([...inputs]);
      if (fault) throw new Error('stub_vector_unavailable');
      return inputs.map((text) => {
        if (text.includes('运费') || text.includes('邮费')) return [0, 1, 0, 0];
        if (text.includes('期限') || text.includes('几天')) return [1, 0, 0, 0];
        // 合成「配件缺失」场景的查询向量落到商品条件维度；这只影响离线替身索引与召回。
        if (text.includes('条件') || text.includes('完好') || text.includes('包装') ||
            text.includes('丢了') || text.includes('充电线')) return [0, 0, 1, 0];
        if (text.includes('退货')) return [0, 0, 0, 1];
        return [0.1, 0.1, 0.1, 0.1];
      });
    }
  };
}

function stubRerank(fault = false): RerankClient & { calls: Array<{ query: string; documents: readonly string[] }> } {
  const calls: Array<{ query: string; documents: readonly string[] }> = [];
  return {
    model: 'stub-rerank-v1',
    calls,
    rank: async (query, documents) => {
      calls.push({ query, documents });
      if (fault) throw new Error('stub_rerank_unavailable');
      return documents.map((doc, index) => {
        let relevance = 0;
        if (query.includes('运费') && doc.includes('运费')) relevance += 10;
        if (query.includes('期限') && doc.includes('天内')) relevance += 10;
        if (query.includes('条件') && doc.includes('完好')) relevance += 10;
        if (query.includes('退货') && doc.includes('退货')) relevance += 3;
        if (query.includes('换货') && doc.includes('换货')) relevance += 3;
        return { index, relevance: relevance + (documents.length - index) / 1000 };
      });
    }
  };
}

interface StubCandidate {
  faqId: string;
  questionExamples?: readonly string[];
  excerpt?: string;
}

/** 证据绑定的固定生成替身：只用枚举槽位映射与本轮候选，不读取历史事实或标注答案。 */
function stubGenerator(aspects: PolicyAspectsMap): DeepSeekGenerator & {
  calls: Array<{ question: string; context?: ContextualQueryContext; candidateIds: string[] }>;
} {
  const calls: Array<{ question: string; context?: ContextualQueryContext; candidateIds: string[] }> = [];
  const byId = new Map(FAQ_CORPUS.map((entry) => [entry.id, entry]));
  const selectClauseIds = (
    question: string,
    candidates: readonly StubCandidate[],
    context?: ContextualQueryContext
  ): string[] => {
    const candidateIds = candidates.map((candidate) => candidate.faqId);
    if (context) {
      const mapped = aspects.lookupByTopicAspect(context.targetTopic, context.previousAspect);
      return mapped && candidateIds.includes(mapped.clauseId) ? [mapped.clauseId] : [];
    }
    // 联合 setup 替身装配：按本轮候选的 topic / questionExamples / excerpt 与明确主题匹配。
    // 只修评测替身的选择口径，不改生产 entryAnswersQuestion 或生成链；候选原文也不含标注答案。
    let topicWord: string | undefined;
    if (question.includes('退货')) topicWord = '退货';
    else if (question.includes('换货')) topicWord = '换货';
    const accessoryCue = /(?:丢了|缺失|少了|配件不齐|包装丢了|原装配件)/u.test(question);
    if (topicWord && accessoryCue) {
      const accessoryClause = candidates.filter((candidate) => {
        const entry = byId.get(candidate.faqId);
        if (!entry || entry.topic !== topicWord) return false;
        const examples = [...entry.questions, ...(candidate.questionExamples ?? [])].join(' ');
        const excerpt = candidate.excerpt ?? entry.excerpt;
        return /(?:配件|包装|赠品|完好)/u.test(excerpt) || /(?:条件|拆封|配件|包装)/u.test(examples);
      }).map((candidate) => candidate.faqId);
      if (accessoryClause.length > 0) return accessoryClause;
    }
    const literal = candidateIds.filter((id) => {
      const entry = byId.get(id);
      return !!entry && entryAnswersQuestion(entry, question);
    });
    return literal;
  };
  const toGeneration = (id: string): DeepSeekGeneration | undefined => {
    const entry = byId.get(id);
    return entry
      ? { status: 'answered', faqId: id, evidenceQuote: entry.excerpt, answer: entry.answer }
      : undefined;
  };
  const streamPolicy: DeepSeekGenerator['streamPolicy'] = async (input, onItem) => {
    const item = input.items[0];
    if (!item) return undefined;
    calls.push({
      question: item.question,
      ...(input.context ? { context: input.context } : {}),
      candidateIds: item.candidates.map((candidate) => candidate.faqId)
    });
    const selected = selectClauseIds(item.question, item.candidates, input.context);
    if (selected.length === 0) {
      onItem({ id: item.id, status: 'insufficient_evidence' });
      return undefined;
    }
    for (const id of selected) {
      const generation = toGeneration(id);
      if (generation) onItem({ id: item.id, ...generation });
    }
    return undefined;
  };
  const generate: DeepSeekGenerator['generate'] = async ({ question, candidates, context }) => {
    calls.push({
      question,
      ...(context ? { context } : {}),
      candidateIds: candidates.map((candidate) => candidate.faqId)
    });
    const selected = selectClauseIds(question, candidates, context);
    const first = selected[0] ? toGeneration(selected[0]) : undefined;
    return first ?? { status: 'insufficient_evidence' };
  };
  return { generate, streamPolicy, calls };
}

/** 逐轮可更新的分类替身：只按本轮问句与 entry 判定，不沿用首轮条件或预期改写。 */
function stubClassifier(initial: DevSample | undefined, fault?: FaultInjection) {
  let current = initial;
  let count = 0;
  const explicitProduct = (question: string): boolean =>
    /(?:L\d+(?:\s+Pro(?:\s+Max)?)?|这款|该商品|这个商品|原装配件)/iu.test(question);
  const classify = async (input: unknown): Promise<string> => {
    count += 1;
    if (fault?.timeoutMs) {
      await new Promise((done) => setTimeout(done, fault.timeoutMs));
      throw new Error('stub_classifier_timeout');
    }
    const question = typeof input === 'string'
      ? input
      : String((input as { question?: string }).question ?? '');
    if (question.includes('转人工')) return 'handoff';
    if (question.includes('帮我申请换货')) return 'exchange';
    // 联合入口只有本轮明确回指商品才走联合问答；省略短问保持普通政策路径。
    if (current?.entry === 'joint' && explicitProduct(question)) return 'product_policy_qa';
    return 'policy';
  };
  return {
    classify,
    calls: () => count,
    setCurrentSample: (sample: DevSample | undefined) => { current = sample; }
  };
}

export interface GroupHarness {
  app: ReturnType<typeof buildApp>;
  store: ChatContextStore;
  stubs: StubBundle;
  routes: RetrievalObservation[];
  traces: TraceRecord[];
  /** 端到端耗时的可注入时钟（测试用固定序列）；默认使用 performance.now。 */
  clock?: () => number;
}

/** 真机装配只依赖 meter 的脱敏观测契约，便于离线自检注入假计量器，不外呼。 */
export interface MeterLike {
  options: () => BuildAppOptions;
  snapshot: () => {
    calls: number;
    input: number;
    output: number;
    covered: number;
    denied: number;
    requests: readonly MeterRequestObservation[];
  };
}

export type RealClients = BuildAppOptions;

/**
 * 把真机适配器包一层与替身同形的调用计数，复用现有 executeTurn 的逐轮 CallCounts 口径。
 * 计数只在本进程内累计，不改变 meter 的外呼护栏与 token 观测；真机分类不再由样本标注决定。
 */
export function wrapRealClients(clients: RealClients): RealStubBundle {
  const embeddingSource = clients.embeddingClient;
  const rerankSource = clients.rerankClient;
  const generateSource = clients.generate;
  const classifierSource = clients.handoffClassifier;
  if (!embeddingSource || !rerankSource || !generateSource || !classifierSource) {
    throw new Error('real_clients_incomplete');
  }
  const embeddingCalls: string[][] = [];
  const rerankCalls: Array<{ query: string; documents: readonly string[] }> = [];
  const generatorCalls: Array<{
    question: string;
    context?: ContextualQueryContext;
    candidateIds: string[];
  }> = [];
  let classifyCount = 0;
  const recordGeneration = (input: {
    items: ReadonlyArray<{ question: string; candidates: ReadonlyArray<{ faqId: string }> }>;
    context?: ContextualQueryContext;
  }): void => {
    const first = input.items[0];
    if (!first) return;
    generatorCalls.push({
      question: first.question,
      ...(input.context ? { context: input.context } : {}),
      candidateIds: first.candidates.map((candidate) => candidate.faqId)
    });
  };
  const embedding: EmbeddingClient & { calls: string[][] } = {
    model: embeddingSource.model,
    dimensions: embeddingSource.dimensions,
    calls: embeddingCalls,
    embed: async (inputs) => {
      embeddingCalls.push([...inputs]);
      return embeddingSource.embed(inputs);
    }
  };
  const rerank: RerankClient & { calls: Array<{ query: string; documents: readonly string[] }> } = {
    model: rerankSource.model,
    calls: rerankCalls,
    rank: async (query, documents) => {
      rerankCalls.push({ query, documents });
      return rerankSource.rank(query, documents);
    }
  };
  const generate: DeepSeekGenerator & {
    calls: Array<{ question: string; context?: ContextualQueryContext; candidateIds: string[] }>;
  } = {
    calls: generatorCalls,
    generate: async (input) => {
      generatorCalls.push({
        question: input.question,
        ...(input.context ? { context: input.context } : {}),
        candidateIds: input.candidates.map((candidate) => candidate.faqId)
      });
      return generateSource.generate(input);
    },
    streamPolicy: generateSource.streamPolicy
      ? async (input, onItem, signal) => {
          recordGeneration(input);
          return generateSource.streamPolicy!(input, onItem, signal);
        }
      : undefined,
    ...(generateSource.generateMulti
      ? {
          generateMulti: async (input) => {
            recordGeneration(input);
            return generateSource.generateMulti!(input);
          }
        }
      : {})
  };
  const handoffClassifier: NonNullable<BuildAppOptions['handoffClassifier']> = {
    classify: async (input) => {
      classifyCount += 1;
      return classifierSource.classify(input);
    }
  };
  const classify = async (input: unknown): Promise<string> => {
    const result = await handoffClassifier.classify(input as never);
    // 真机分类器返回枚举意图或结构化对象；只取稳定标签，不读自由文本。
    if (typeof result === 'string') return result;
    if ('intent' in result && typeof result.intent === 'string') return result.intent;
    return 'policy';
  };
  return {
    embedding,
    rerank,
    generator: generate,
    handoffClassifier,
    classify,
    classifyCalls: () => classifyCount,
    setCurrentSample: () => undefined
  };
}

/** 真机分组 harness：真实 classifier/generate/embedding/rerank，保留页级焦点、组别注入、路线观测、追踪与限流。 */
export function makeRealGroupHarness(
  group: QueryGroup,
  index: PolicyVectorIndexLoad,
  clients: RealClients
): GroupHarness {
  const stubs = wrapRealClients(clients);
  const { config } = clients;
  if (!config) throw new Error('real_clients_incomplete');
  const store = createChatContextStore();
  const repository = createSqliteDemoRepository({ databasePath: ':memory:' });
  const routes: RetrievalObservation[] = [];
  const traces: TraceRecord[] = [];
  const tracer = createRecordingTracer({ sink: { record: (record) => traces.push(record) }, mode: 'local' });
  // 注入带 .calls 计数的包装器而非原始适配器；包装器只转发到 meter 计数 fetch 包裹的
  // 原始适配器，因此真实外呼、护栏与 token 观测不变，逐轮请求明细与 meter 可对账。
  const app = buildApp({
    ...clients,
    config: { ...config, traceMode: 'local' },
    now: () => T0,
    chatContextStore: store,
    repository,
    tracer,
    contextualQueryGroup: group,
    policyVectorIndex: index,
    embeddingClient: stubs.embedding,
    rerankClient: stubs.rerank,
    generate: stubs.generator,
    handoffClassifier: stubs.handoffClassifier,
    observeRoute: (observation) => routes.push(observation),
    rateLimit: { limit: 100_000, windowMs: 60_000 }
  });
  return { app, store, stubs, routes, traces };
}

export async function makeGroupHarness(
  group: QueryGroup,
  index: PolicyVectorIndexLoad,
  aspects: PolicyAspectsMap,
  options: {
    fault?: FaultInjection;
    sample?: DevSample;
    /** 固定计时序列注入：同一批输入下新旧聚合口径可逐毫秒核对。 */
    clock?: () => number;
  } = {}
): Promise<GroupHarness> {
  const fault = options.fault;
  const embedding = stubEmbedding(fault?.vector);
  const rerank = stubRerank(fault?.rerank);
  const generator = stubGenerator(aspects);
  const classifier = stubClassifier(options.sample, fault);
  const store = createChatContextStore();
  const repository = createSqliteDemoRepository({ databasePath: ':memory:' });
  const routes: RetrievalObservation[] = [];
  const traces: TraceRecord[] = [];
  const tracer = createRecordingTracer({ sink: { record: (record) => traces.push(record) }, mode: 'local' });
  const app = buildApp({
    config: {
      chatMode: 'deepseek',
      deepseekApiKey: 'sk-eval-stub',
      policyPreclassificationEnabled: true,
      policyAnswerChain: 'simplified',
      retrievalStrategy: 'rrf-rerank',
      rerankEnabled: true,
      databasePath: ':memory:',
      traceMode: 'local'
    },
    now: () => T0,
    chatContextStore: store,
    repository,
    tracer,
    contextualQueryGroup: group,
    embeddingClient: embedding,
    policyVectorIndex: index,
    rerankClient: rerank,
    generate: { generate: generator.generate, streamPolicy: generator.streamPolicy },
    handoffClassifier: { classify: classifier.classify as never },
    observeRoute: (observation) => routes.push(observation),
    rateLimit: { limit: 100_000, windowMs: 60_000 }
  });
  return {
    app,
    store,
    stubs: {
      embedding,
      rerank,
      generator,
      classify: classifier.classify,
      classifyCalls: classifier.calls,
      setCurrentSample: classifier.setCurrentSample
    },
    routes,
    traces,
    ...(options.clock ? { clock: options.clock } : {})
  };
}

function cookieTokenOf(response: { headers: Record<string, string | string[] | number | undefined> }): string {
  const raw = response.headers['set-cookie'];
  const first = Array.isArray(raw) ? raw[0] : raw;
  return (String(first ?? '').split(';')[0] ?? '').slice('shopcare_chat_context='.length);
}

interface PageWhere {
  contextId: string;
  cookie: string;
}

export async function issueIsolatedPage(h: GroupHarness, focus?: ChatFocus): Promise<PageWhere> {
  const response = await h.app.inject({
    method: 'POST',
    url: '/api/chat/context',
    headers: SAME_ORIGIN,
    payload: {}
  });
  const token = cookieTokenOf(response);
  const contextId = response.json<{ contextId: string }>().contextId;
  if (focus) {
    const snapshot = h.store.read({ contextId, cookieDigest: hashContextToken(token), now: T0 });
    if (!snapshot) throw new Error('隔离页面句柄未建立');
    const committed = h.store.commit(snapshot, { focus, now: T0 });
    if (!committed) throw new Error('隔离页面焦点写入失败');
  }
  return { contextId, cookie: `shopcare_chat_context=${token}` };
}

export function focusFromAnnotation(sample: DevSample, aspects: PolicyAspectsMap): ChatFocus | undefined {
  const { previousTopic, previousAspect } = sample.annotation;
  if (!previousTopic || !previousAspect) return undefined;
  const clause = aspects.lookupByTopicAspect(previousTopic as PolicyAspectTopic, previousAspect);
  if (!clause) throw new Error(`${sample.id}: 上轮维度映射缺失`);
  return {
    kind: sample.entry === 'joint' ? 'joint' : 'policy',
    ...(sample.entry === 'joint'
      ? { productId: 'l1', catalogFingerprint: productCatalog().fingerprint }
      : {}),
    policyTopic: previousTopic === 'return' ? '退货' : '换货',
    corpusVersion: FAQ_CORPUS_VERSION,
    verifiedPolicyId: clause.clauseId,
    policyAspectVersion: aspects.identity
  };
}

function evidenceIdsOf(response: ChatResponse): string[] {
  if (response.status !== 'answered') return [];
  return [response.source.id, ...(response.sources?.map((source) => source.id) ?? [])];
}

function toEvalQuestion(sample: DevSample): EvalQuestion {
  return {
    sampleId: sample.id,
    category: sample.category,
    question: sample.question,
    expectAnswered: sample.expectation.response === 'answered',
    evidenceIds: [...sample.expectation.evidenceIds],
    keyFacts: [...sample.expectation.keyFacts]
  };
}

export function toStrategyObservation(observation: RetrievalObservation | undefined) {
  if (!observation) {
    throw new Error('未观测到检索路线');
  }
  return {
    requested: observation.requested,
    route: observation.route,
    degraded: observation.degraded,
    ...(observation.reason ? { reason: observation.reason } : {}),
    candidates: [...observation.candidates],
    retrievalMs: observation.retrievalMs
  };
}

export interface TurnExecution {
  response: ChatResponse;
  statusCode: number;
  observation: RetrievalObservation;
  routeObserved: boolean;
  latencies: {
    e2eMs: number;
    retrievalMs: number | null;
    rerankMs: number | null;
    contextualRewriteMs: number | null;
    classifyMs: number | null;
    generateMs: number | null;
  };
  calls: CallCounts;
  usage: UsageCost;
  timeout: boolean;
}

/** 业务分流、超时等未进入检索的轮次没有路线观测；用空名单占位并标记 routeObserved=false，不伪造指标。 */
function unobservedRoute(): RetrievalObservation {
  return {
    requested: 'rrf-rerank',
    route: 'rule',
    degraded: false,
    candidates: [],
    retrievalMs: 0
  };
}

export async function executeTurn(
  h: GroupHarness,
  where: PageWhere,
  question: string
): Promise<TurnExecution> {
  h.stubs.embedding.calls.length = 0;
  h.stubs.rerank.calls.length = 0;
  h.stubs.generator.calls.length = 0;
  h.routes.length = 0;
  h.traces.length = 0;
  // 分类替身没有逐轮清零能力，记录本轮基线，结尾只取增量，避免把生命周期累计值相加。
  const classifyBefore = h.stubs.classifyCalls();
  const clock = h.clock ?? (() => performance.now());
  const started = clock();
  const response = await h.app.inject({
    method: 'POST',
    url: '/api/chat',
    headers: { ...SAME_ORIGIN, cookie: where.cookie, [CHAT_CONTEXT_HEADER]: where.contextId },
    payload: { question }
  });
  const e2eMs = Number((clock() - started).toFixed(3));
  const parsed = response.json<ChatResponse>();
  const observed = h.routes.at(-1);
  const routeObserved = Boolean(observed);
  const observation = observed ?? unobservedRoute();
  const spans = h.traces.flatMap((trace) => trace.spans);
  const generationSpan = spans.find((span) => span.name === 'generation.answer');
  const classifySpan = spans.find((span) => span.name === 'chat.intent_route');
  const calls: CallCounts = {
    classify: h.stubs.classifyCalls() - classifyBefore,
    generate: h.stubs.generator.calls.length,
    bm25Lists: observation.contextual?.listCount ?? 0,
    vectorRequests: h.stubs.embedding.calls.length,
    encodedQueries: h.stubs.embedding.calls.reduce((sum, call) => sum + call.length, 0),
    rerankRequests: h.stubs.rerank.calls.length,
    rerankCandidates: h.stubs.rerank.calls.reduce((sum, call) => sum + call.documents.length, 0)
  };
  const timeout = response.statusCode !== 200;
  return {
    response: parsed,
    statusCode: response.statusCode,
    observation,
    routeObserved,
    latencies: {
      e2eMs,
      retrievalMs: routeObserved ? observation.retrievalMs : null,
      rerankMs: routeObserved ? (observation.rerankMs ?? 0) : null,
      contextualRewriteMs: routeObserved ? (observation.contextual?.durationMs ?? 0) : null,
      classifyMs: classifySpan ? Number(classifySpan.durationMs.toFixed(3)) : null,
      generateMs: generationSpan ? Number(generationSpan.durationMs.toFixed(3)) : null
    },
    calls,
    usage: {
      measured: false,
      inputTokens: null,
      outputTokens: null,
      verifiableCost: null,
      reason: STUB_UNMEASURED_REASON
    },
    timeout
  };
}

export interface StagedLists {
  stages: Partial<Record<StageKey, string[]>>;
  rewrittenQuestion?: string;
  assignedGroup: QueryGroup;
  actualGroup: QueryGroup | 'route_not_observed';
  skipReason?: string;
  degradationReason?: string;
  targetClauseId?: string;
}

/**
 * 组件级每路名单：直接调用生产 bm25Retrieve / vectorRetrieve(Batch) / reciprocalRankFusion。
 * 与端到端观测分列；组件侧嵌入请求单独计数，不混入生产请求账单。
 */
export async function observeStagedLists(input: {
  question: string;
  group: QueryGroup;
  focus?: ChatFocus;
  index: PolicyVectorIndexLoad;
  aspects: PolicyAspectsMap;
  entry: 'policy' | 'joint';
  observation: RetrievalObservation;
  fault?: FaultInjection;
}): Promise<StagedLists> {
  const { question, group, focus, aspects, entry, observation, fault } = input;
  const plan = planContextualQuery({
    question,
    focus,
    assignedGroup: group,
    aspects,
    eligible: true
  });
  const stages: Partial<Record<StageKey, string[]>> = {};
  const oQuery = rewritePolicyQuery(question);
  const oBm25 = bm25Retrieve(oQuery, FAQ_CORPUS, FAQ_CORPUS_VERSION).map((item) => item.id);
  stages.oBm25 = oBm25;

  const componentEmbedding = stubEmbedding(fault?.vector);
  const readyIndex = input.index.status === 'ready' ? input.index.value.index : undefined;
  let oVector: string[] = [];
  let rBm25: string[] = [];
  let rVector: string[] = [];
  let fused: string[];
  const vectorReady = !!readyIndex && !fault?.vector;
  const rQuery = plan.rewrittenQuestion ? rewritePolicyQuery(plan.rewrittenQuestion) : undefined;
  try {
    if (vectorReady && readyIndex) {
      if (plan.actualGroup === 'C' && rQuery) {
        const batch = await vectorRetrieveBatch([oQuery, rQuery], readyIndex, componentEmbedding);
        oVector = (batch[0] ?? []).map((item) => item.id);
        rVector = (batch[1] ?? []).map((item) => item.id);
      } else {
        const active = plan.actualGroup === 'B' && rQuery ? rQuery : oQuery;
        const single = await vectorRetrieve(active, readyIndex, componentEmbedding);
        if (plan.actualGroup === 'B' && rQuery) rVector = single.map((item) => item.id);
        else oVector = single.map((item) => item.id);
      }
    }
  } catch {
    oVector = [];
    rVector = [];
  }
  if (rQuery && (plan.actualGroup === 'B' || plan.actualGroup === 'C')) {
    rBm25 = bm25Retrieve(rQuery, FAQ_CORPUS, FAQ_CORPUS_VERSION).map((item) => item.id);
  }

  const idsOf = (lists: readonly (readonly string[])[], weights: readonly number[]): string[] =>
    reciprocalRankFusion(
      lists.map((list) => list.map((id) => {
        const corpusEntry = FAQ_CORPUS.find((candidate) => candidate.id === id)!;
        return {
          id,
          title: corpusEntry.title,
          version: FAQ_CORPUS_VERSION,
          topic: corpusEntry.topic,
          excerpt: corpusEntry.excerpt,
          score: 0,
          strategy: 'bm25' as const
        };
      })),
      FAQ_CORPUS_VERSION,
      POLICY_RERANK_POOL,
      weights
    ).map((item) => item.id);

  const vectorDegraded = observation.degraded || !vectorReady;
  stages.oVector = vectorDegraded ? undefined : oVector;
  if (plan.actualGroup === 'C' && rQuery) {
    if (observation.contextual?.degradationReason === 'rewrite_side_failed') {
      stages.rBm25 = undefined;
      stages.rVector = undefined;
      fused = idsOf([oBm25, oVector], RRF_WEIGHTS_TWO);
    } else if (vectorDegraded) {
      fused = idsOf([oBm25, rBm25], RRF_WEIGHTS_FALLBACK);
      stages.rVector = undefined;
    } else {
      stages.rBm25 = rBm25;
      stages.rVector = rVector;
      fused = idsOf([oBm25, oVector, rBm25, rVector], RRF_WEIGHTS_FOUR);
    }
  } else if (plan.actualGroup === 'B' && rQuery) {
    stages.oBm25 = undefined;
    stages.oVector = undefined;
    fused = vectorDegraded ? rBm25 : idsOf([rBm25, rVector], RRF_WEIGHTS_TWO);
    if (vectorDegraded) stages.rVector = undefined;
  } else {
    stages.rBm25 = undefined;
    stages.rVector = undefined;
    fused = vectorDegraded ? oBm25 : idsOf([oBm25, oVector], RRF_WEIGHTS_TWO);
  }
  stages.fusedBeforeTruncation = fused;
  stages.fusedTruncated = fused.slice(0, entry === 'joint' ? 5 : POLICY_RERANK_POOL);
  stages.finalRetrieval = [...observation.candidates];
  stages.modelInput = [...(observation.modelInputCandidateIds ?? [])];
  return {
    stages,
    ...(plan.rewrittenQuestion ? { rewrittenQuestion: plan.rewrittenQuestion } : {}),
    assignedGroup: plan.assignedGroup,
    actualGroup: plan.actualGroup,
    ...(plan.skipReason ? { skipReason: plan.skipReason } : {}),
    ...(observation.contextual?.degradationReason ?? plan.degradationReason
      ? { degradationReason: observation.contextual?.degradationReason ?? plan.degradationReason }
      : {}),
    ...(plan.targetClauseId ? { targetClauseId: plan.targetClauseId } : {})
  };
}

/** 失败归因只重排既有判分结果，不新增判分口径。 */
export type FailureAttribution =
  | 'classification_not_routed'
  | 'not_rewritten'
  | 'recall_miss'
  | 'ranking_miss'
  | 'model_input_miss'
  | 'branch_error'
  | 'timeout'
  | 'none';

export interface FailureRecord {
  source: 'snapshot' | 'full_dialogue';
  group: QueryGroup;
  sampleId: string;
  actualGroup: QueryGroup | 'route_not_observed';
  status: string;
  evidenceIds: string[];
  failureCategory: FailureCategory | null;
  failureStage?: string;
  attribution: FailureAttribution;
}

/** 完整对话逐轮只取运行时观测：分组、跳过、降级、目标条款均来自 contextual 摘要。 */
export function stagedFromRuntime(input: { group: QueryGroup; execution: TurnExecution }): StagedLists {
  const { group, execution } = input;
  const contextual = execution.observation.contextual;
  const stages: Partial<Record<StageKey, string[]>> = {};
  if (execution.routeObserved) {
    stages.finalRetrieval = [...execution.observation.candidates];
    stages.modelInput = [...(execution.observation.modelInputCandidateIds ?? [])];
  }
  return {
    stages,
    assignedGroup: contextual?.assignedGroup ?? group,
    actualGroup: contextual?.actualGroup ?? group,
    ...(contextual?.skipReason ? { skipReason: contextual.skipReason } : {}),
    ...(contextual?.degradationReason ? { degradationReason: contextual.degradationReason } : {}),
    ...(contextual?.targetClauseId ? { targetClauseId: contextual.targetClauseId } : {})
  };
}

/** 未进入检索的轮次不重算策略，也不填 A。 */
export function unobservedStaged(group: QueryGroup): StagedLists {
  return {
    stages: {},
    assignedGroup: group,
    actualGroup: 'route_not_observed',
    skipReason: 'route_not_observed'
  };
}

export function attributeFailure(record: TurnRecord): FailureAttribution {
  if (record.timeout) return 'timeout';
  if (!record.routeObserved || record.skipReason === 'route_not_observed') return 'classification_not_routed';
  if (record.skipReason && record.skipReason !== 'group_a') return 'not_rewritten';
  if (record.failureCategory === 'recall_miss') return 'recall_miss';
  if (record.failureCategory === 'ranking_miss') return 'ranking_miss';
  const targetInFinal = record.stages.finalRetrieval?.some((id) => record.targetClauseIds.includes(id)) ?? false;
  const targetInInput = record.stages.modelInput?.some((id) => record.targetClauseIds.includes(id)) ?? false;
  if (record.failureCategory === 'evidence_rejected' || (targetInFinal && !targetInInput)) return 'model_input_miss';
  if (record.failureCategory === 'final_citation' || record.failureCategory === 'final_fact' ||
      record.failureCategory === 'answer_unexpected' || record.failureCategory === 'upstream_error') {
    return 'branch_error';
  }
  return 'none';
}

export function collectFailures(
  recordsByGroup: Record<QueryGroup, readonly TurnRecord[]>,
  source: FailureRecord['source']
): FailureRecord[] {
  const failures: FailureRecord[] = [];
  for (const group of QUERY_GROUPS) {
    for (const record of recordsByGroup[group] ?? []) {
      if (record.passed) continue;
      failures.push({
        source,
        group,
        sampleId: record.sampleId,
        actualGroup: record.actualGroup,
        status: record.status,
        evidenceIds: [...record.evidenceIds],
        failureCategory: record.failureCategory,
        ...(record.failureStage ? { failureStage: record.failureStage } : {}),
        attribution: attributeFailure(record)
      });
    }
  }
  return failures;
}

export interface TurnDecisionInput {
  expectationResponse: DevSample['expectation']['response'];
  responseStatus: string;
  evidenceIds: readonly string[];
  expectedIds: readonly string[];
  keyFacts: readonly string[];
  keyFactsMatched: boolean;
  candidates: readonly string[];
  timeout: boolean;
}

export interface TurnDecision {
  passed: boolean;
  failureCategory: FailureCategory | null;
  failureStage: string | null;
}

/**
 * 逐题判分口径：政策答复先取本轮引用中命中期望条款的一条给诊断，
 * 再由 every 核对全部期望引用是否都在 evidenceIds 中（与汇总 completeAndCited 一致）；
 * 办理/人工样本必须核对实际响应状态，不再无条件通过。
 */
export function decideTurnPass(input: TurnDecisionInput): TurnDecision {
  const diagnosis = diagnosePolicyOutcome({
    expectAnswered: input.expectationResponse === 'answered',
    expectedIds: input.expectedIds,
    keyFacts: input.keyFacts,
    status: input.responseStatus,
    ...(input.responseStatus === 'answered'
      ? { evidenceId: input.evidenceIds.find((id) => input.expectedIds.includes(id)) }
      : {}),
    candidates: input.candidates,
    keyFactsMatched: input.keyFactsMatched
  });
  let passed: boolean;
  if (input.expectationResponse === 'business_flow') {
    passed = input.responseStatus === 'exchange_flow';
  } else if (input.expectationResponse === 'handoff') {
    passed = input.responseStatus === 'handoff';
  } else if (input.expectationResponse === 'answered') {
    passed = diagnosis.failureCategory === null &&
      input.expectedIds.every((id) => input.evidenceIds.includes(id));
  } else {
    passed = input.responseStatus === 'insufficient_evidence';
  }
  let failureCategory = passed ? null : (diagnosis.failureCategory ?? 'answer_unexpected');
  if (input.timeout && !passed) failureCategory = 'upstream_error';
  return {
    passed,
    failureCategory,
    failureStage: diagnosis.stage ?? null
  };
}

export function buildTurnRecord(input: {
  sample: DevSample;
  group: QueryGroup;
  subset: TurnRecord['subset'];
  execution: TurnExecution;
  staged: StagedLists;
  aspects: PolicyAspectsMap;
}): TurnRecord {
  const { sample, subset, execution, staged, aspects } = input;
  const { observation, response } = execution;
  const evidenceIds = evidenceIdsOf(response);
  const answerText = response.status === 'answered' ? response.answer : '';
  const factsMatched = sample.expectation.response === 'answered'
    ? keyFactsMatched(sample.expectation.keyFacts, answerText)
    : true;
  const decision = decideTurnPass({
    expectationResponse: sample.expectation.response,
    responseStatus: response.status,
    evidenceIds,
    expectedIds: sample.expectation.evidenceIds,
    keyFacts: sample.expectation.keyFacts,
    keyFactsMatched: factsMatched,
    candidates: observation.candidates,
    timeout: execution.timeout
  });
  const { passed, failureCategory } = decision;

  const inheritedClauseIds: string[] = [];
  if (sample.annotation.previousTopic && sample.annotation.previousAspect) {
    const clause = aspects.lookupByTopicAspect(sample.annotation.previousTopic, sample.annotation.previousAspect);
    if (clause) inheritedClauseIds.push(clause.clauseId);
  }
  const degradations: string[] = [];
  if (observation.degraded && observation.reason) degradations.push(observation.reason);
  if (staged.degradationReason) degradations.push(staged.degradationReason);
  if (execution.timeout) degradations.push('timeout');

  return {
    sampleId: sample.id,
    category: sample.category,
    subset,
    entry: sample.entry,
    question: sample.question,
    targetTurn: sample.targetTurn,
    targetClauseIds: [...sample.annotation.targetClauses],
    expectAnswered: sample.expectation.response === 'answered',
    expectedEvidenceIds: [...sample.expectation.evidenceIds],
    keyFacts: [...sample.expectation.keyFacts],
    expectClarify: sample.expectation.response === 'insufficient_evidence',
    noInheritance: sample.annotation.expectedRewrite === null && (
      sample.annotation.previousTopic !== null || sample.annotation.focusEffect !== 'establish'
    ),
    standalone: ['registered_standalone', 'unregistered_complete'].includes(sample.category),
    previousTopic: sample.annotation.previousTopic,
    expectedRewrite: sample.annotation.expectedRewrite,
    focusEffect: sample.annotation.focusEffect,
    inheritedClauseIds,
    assignedGroup: staged.assignedGroup,
    actualGroup: staged.actualGroup,
    ...(staged.skipReason ? { skipReason: staged.skipReason } : {}),
    ...(staged.degradationReason ? { degradationReason: staged.degradationReason } : {}),
    executed: true,
    routeObserved: execution.routeObserved,
    status: response.status,
    evidenceIds,
    keyFactsMatched: factsMatched,
    passed,
    failureCategory,
    ...(decision.failureStage ? { failureStage: decision.failureStage } : {}),
    stages: staged.stages,
    calls: execution.calls,
    usage: execution.usage,
    timings: execution.latencies,
    degradations,
    timeout: execution.timeout
  };
}

export function loadInputs(
  datasetPath = 'scripts/eval/dataset/contextual-rewrite-v1.json'
): { dev: DevDataset; baseline: BaselineDataset } {
  const devRaw: unknown = JSON.parse(readFileSync(datasetPath, 'utf8'));
  const baselineRaw: unknown = JSON.parse(readFileSync('scripts/eval/dataset/contextual-rewrite-baseline-v1.json', 'utf8'));
  return {
    dev: devDatasetSchema.parse(devRaw),
    baseline: baselineSchema.parse(baselineRaw)
  };
}

export async function buildFrozenIndex(): Promise<PolicyVectorIndexLoad> {
  const builder = stubEmbedding();
  const artifact = await buildPolicyVectorArtifact({ index: POLICY_INDEX, client: builder, outputPath: 'unused.json' });
  return { status: 'ready', value: readyPolicyVectorIndex(artifact, POLICY_INDEX) };
}

export interface RealIndexResult {
  index: PolicyVectorIndexLoad;
  /** 在线构建一次实际编码的公开文档条数；构建失败记 0 并如实降级，不伪造成功。 */
  encodedDocuments: number;
  degraded: boolean;
  reason?: string;
}

/**
 * 真机进程启动时用真实 embedding 在线构建一次文档向量索引，后续请求只读复用。
 * 构建消耗计入 meter 预算（embedding 适配器已由计数 fetch 包裹）；失败统一降级为 BM25。
 */
export async function buildRealIndex(embedding: EmbeddingClient): Promise<RealIndexResult> {
  try {
    const artifact = await buildPolicyVectorArtifact({
      index: POLICY_INDEX,
      client: embedding,
      outputPath: 'unused.json'
    });
    return {
      index: { status: 'ready', value: readyPolicyVectorIndex(artifact, POLICY_INDEX) },
      encodedDocuments: artifact.count,
      degraded: false
    };
  } catch {
    return {
      index: {
        status: 'unavailable',
        code: POLICY_VECTOR_ERROR_CODES.embeddingFailed,
        reason: 'real_index_build_failed'
      },
      encodedDocuments: 0,
      degraded: true,
      reason: 'real_index_build_failed'
    };
  }
}

interface TargetReplayResult {
  recordsByGroup: Record<QueryGroup, TurnRecord[]>;
  strategyEvaluations: Record<QueryGroup, StrategyEvaluation>;
  stagedConsistency: Array<{ sampleId: string; group: QueryGroup; fusedMatchesFinalWhenNoRerank: boolean }>;
}

/** 每组每题独立重建隔离页面，从预标历史快照复放全部 30 段；每组每请求只执行一组。 */
export async function runSnapshotReplay(input: {
  dev: DevDataset;
  index: PolicyVectorIndexLoad;
  aspects: PolicyAspectsMap;
  fault?: FaultInjection;
  subset?: 'fixed_regression' | 'public_dev';
  /** 固定计时序列注入：按样本返回该轮使用的时钟，供新旧 P95/超时/缺测分母等价核对。 */
  clockForSample?: (sample: DevSample) => () => number;
}): Promise<TargetReplayResult> {
  const samples = input.dev.groups.flatMap((group) => group.samples);
  const recordsByGroup: Record<QueryGroup, TurnRecord[]> = { A: [], B: [], C: [] };
  const strategyEvaluations: Partial<Record<QueryGroup, StrategyEvaluation>> = {};
  const stagedConsistency: TargetReplayResult['stagedConsistency'] = [];
  const questions = samples.map(toEvalQuestion);
  const sampleById = new Map(samples.map((sample) => [sample.id, sample]));

  for (const group of QUERY_GROUPS) {
    strategyEvaluations[group] = await runStrategyEvaluation(questions, {
      strategies: ['rrf-rerank'],
      version: input.dev.version,
      answer: async (question) => {
        const sample = sampleById.get(question.sampleId)!;
        const focus = focusFromAnnotation(sample, input.aspects);
        const clock = input.clockForSample?.(sample);
        const h = await makeGroupHarness(group, input.index, input.aspects, {
          fault: input.fault,
          sample,
          ...(clock ? { clock } : {})
        });
        try {
          const page = await issueIsolatedPage(h, focus);
          const execution = await executeTurn(h, page, sample.question);
          const staged = execution.routeObserved
            ? await observeStagedLists({
                question: sample.question,
                group,
                focus,
                index: input.index,
                aspects: input.aspects,
                entry: sample.entry,
                observation: execution.observation,
                fault: input.fault
              })
            : {
                stages: {
                  fusedBeforeTruncation: [],
                  fusedTruncated: [],
                  finalRetrieval: [],
                  modelInput: []
                },
                assignedGroup: group,
                actualGroup: 'A' as QueryGroup
              };
          const noRerank = execution.observation.route.endsWith('fallback-bm25') ||
            execution.observation.route.endsWith('fallback-rrf') ||
            execution.calls.rerankRequests === 0;
          stagedConsistency.push({
            sampleId: sample.id,
            group,
            fusedMatchesFinalWhenNoRerank: !noRerank ||
              staged.stages.fusedTruncated?.join(',') === staged.stages.finalRetrieval?.join(',')
          });
          recordsByGroup[group]!.push(buildTurnRecord({
            sample,
            group,
            subset: input.subset ?? 'public_dev',
            execution,
            staged,
            aspects: input.aspects
          }));
          return {
            response: execution.response,
            observation: toStrategyObservation(execution.observation),
            latencyMs: execution.latencies.e2eMs
          };
        } finally {
          await h.app.close();
        }
      }
    });
  }
  return {
    recordsByGroup,
    strategyEvaluations: {
      A: strategyEvaluations.A!,
      B: strategyEvaluations.B!,
      C: strategyEvaluations.C!
    },
    stagedConsistency
  };
}

/** 固定回归：冻结原问基线 6 题，无焦点，三组均预期走 A，核对状态与条款。 */
export async function runFixedRegression(input: {
  baseline: BaselineDataset;
  index: PolicyVectorIndexLoad;
  aspects: PolicyAspectsMap;
}): Promise<{ recordsByGroup: Record<QueryGroup, TurnRecord[]>; matches: Array<{ question: string; group: QueryGroup; matched: boolean; status: string; sourceId: string | null }> }> {
  const recordsByGroup: Record<QueryGroup, TurnRecord[]> = { A: [], B: [], C: [] };
  const matches: Array<{ question: string; group: QueryGroup; matched: boolean; status: string; sourceId: string | null }> = [];
  for (const group of QUERY_GROUPS) {
    // 固定回归沿用冻结基线完全相同的 preset/bm25 条件与零生成替身口径。
    const embedding = stubEmbedding();
    const routes: RetrievalObservation[] = [];
    const traces: TraceRecord[] = [];
    const tracer = createRecordingTracer({ sink: { record: (record) => traces.push(record) }, mode: 'local' });
    const store = createChatContextStore();
    const app = buildApp({
      config: {
        chatMode: 'preset',
        retrievalStrategy: 'bm25',
        databasePath: ':memory:',
        traceMode: 'local'
      },
      now: () => T0,
      chatContextStore: store,
      repository: createSqliteDemoRepository({ databasePath: ':memory:' }),
      tracer,
      contextualQueryGroup: group,
      embeddingClient: embedding,
      observeRoute: (observation) => routes.push(observation),
      rateLimit: { limit: 100_000, windowMs: 60_000 }
    });
    const h: GroupHarness = {
      app,
      store,
      stubs: {
        embedding,
        rerank: stubRerank(),
        generator: stubGenerator(input.aspects),
        classify: async () => 'policy',
        classifyCalls: () => 0,
        setCurrentSample: () => undefined
      },
      routes,
      traces
    };
    try {
      for (const [index, item] of input.baseline.questions.entries()) {
        const page = await issueIsolatedPage(h);
        const execution = await executeTurn(h, page, item.question);
        const staged = await observeStagedLists({
          question: item.question,
          group,
          index: input.index,
          aspects: input.aspects,
          entry: 'policy',
          observation: execution.observation
        });
        const evidenceIds = evidenceIdsOf(execution.response);
        const synthetic: DevSample = {
          id: `cr-baseline-${String(index + 1).padStart(2, '0')}`,
          group: 'fixed_regression',
          kind: 'policy',
          category: 'frozen_baseline',
          subset: 'dev',
          entry: 'policy',
          turn: 1,
          targetTurn: false,
          question: item.question,
          annotation: {
            previousTopic: null,
            previousAspect: null,
            targetTopic: null,
            expectedAspect: null,
            expectedRewrite: null,
            targetClauses: [],
            necessaryFacts: [],
            shouldClarify: item.httpJson.responseStatus === 'insufficient_evidence',
            focusEffect: 'none'
          },
          expectation: {
            response: item.httpJson.responseStatus === 'answered' ? 'answered' : 'insufficient_evidence',
            evidenceIds: item.httpJson.sourceId ? [item.httpJson.sourceId] : [],
            keyFacts: []
          }
        };
        recordsByGroup[group]!.push(buildTurnRecord({
          sample: synthetic,
          group,
          subset: 'fixed_regression',
          execution,
          staged,
          aspects: input.aspects
        }));
        matches.push({
          question: item.question,
          group,
          matched: execution.response.status === item.httpJson.responseStatus &&
            (evidenceIds[0] ?? null) === item.httpJson.sourceId && staged.actualGroup === 'A',
          status: execution.response.status,
          sourceId: evidenceIds[0] ?? null
        });
      }
    } finally {
      await h.app.close();
    }
  }
  return { recordsByGroup, matches };
}

export interface FullDialogueRow {
  group: QueryGroup;
  groupId: string;
  sampleId: string;
  assignedGroup: QueryGroup;
  actualGroup: QueryGroup | 'route_not_observed';
  skipReason?: string;
  degradationReason?: string;
  targetClauseId?: string;
  listCount?: number;
  queryEncodeCount?: number;
  /** 生成替身本轮实际收到的历史槽位与候选，不用标注答案反推。 */
  generatorContext?: ContextualQueryContext | null;
  generatorCandidateIds?: string[];
  status: string;
  evidenceIds: string[];
  failureCategory: FailureCategory | null;
  failureStage?: string;
  passed: boolean;
}

/** 完整对话回放：按组逐轮推进同一页面，实际策略只取运行时观测，与固定快照复放分列。 */
export async function runFullDialogue(input: {
  dev: DevDataset;
  index: PolicyVectorIndexLoad;
  aspects: PolicyAspectsMap;
  /** 固定计时序列注入：按样本返回该轮使用的时钟。 */
  clockForSample?: (sample: DevSample) => () => number;
}): Promise<{ rows: FullDialogueRow[]; recordsByGroup: Record<QueryGroup, TurnRecord[]> }> {
  const rows: FullDialogueRow[] = [];
  const recordsByGroup: Record<QueryGroup, TurnRecord[]> = { A: [], B: [], C: [] };
  for (const group of QUERY_GROUPS) {
    for (const dialogGroup of input.dev.groups) {
      let currentClock: (() => number) | undefined;
      const h = await makeGroupHarness(group, input.index, input.aspects, {
        ...(input.clockForSample
          ? { clock: () => (currentClock ?? (() => performance.now()))() }
          : {})
      });
      try {
        let page = await issueIsolatedPage(h);
        let previousDialogue: string | undefined;
        for (const sample of dialogGroup.samples) {
          currentClock = input.clockForSample?.(sample);
          // 分类替身每轮重置，避免首轮 joint/setup 条件污染后续省略问。
          h.stubs.setCurrentSample(sample);
          const dialogue = sample.dialogue ?? dialogGroup.id;
          // 独立对话段、跨页与失效轮重建隔离页面，不沿用前一轮页级焦点。
          if (shouldIsolatePage(sample.category, dialogue, previousDialogue)) {
            page = await issueIsolatedPage(h);
          }
          previousDialogue = dialogue;
          const execution = await executeTurn(h, page, sample.question);
          const contextual = execution.routeObserved ? execution.observation.contextual : undefined;
          const staged = execution.routeObserved ? stagedFromRuntime({ group, execution }) : unobservedStaged(group);
          const record = buildTurnRecord({
            sample,
            group,
            subset: 'full_dialogue',
            execution,
            staged,
            aspects: input.aspects
          });
          recordsByGroup[group]!.push(record);
          const generationCall = h.stubs.generator.calls.at(-1);
          rows.push({
            group,
            groupId: dialogGroup.id,
            sampleId: sample.id,
            assignedGroup: staged.assignedGroup,
            actualGroup: staged.actualGroup,
            ...(staged.skipReason ? { skipReason: staged.skipReason } : {}),
            ...(staged.degradationReason ? { degradationReason: staged.degradationReason } : {}),
            ...(staged.targetClauseId ? { targetClauseId: staged.targetClauseId } : {}),
            ...(contextual ? {
              listCount: contextual.listCount,
              queryEncodeCount: contextual.queryEncodeCount
            } : {}),
            generatorContext: generationCall?.context ?? null,
            generatorCandidateIds: [...(generationCall?.candidateIds ?? [])],
            status: execution.response.status,
            evidenceIds: evidenceIdsOf(execution.response),
            failureCategory: record.failureCategory,
            ...(record.failureStage ? { failureStage: record.failureStage } : {}),
            passed: record.passed
          });
        }
      } finally {
        await h.app.close();
      }
    }
  }
  return { rows, recordsByGroup };
}

/** 受控错误槽位夹具：历史运费提示错误时，原问包装证据在各截断点的位置；不计入自然触发率。 */
async function runControlledErrorSlot(input: {
  index: PolicyVectorIndexLoad;
  aspects: PolicyAspectsMap;
}): Promise<unknown> {
  const wrongFocus: ChatFocus = {
    kind: 'policy',
    policyTopic: '退货',
    corpusVersion: FAQ_CORPUS_VERSION,
    verifiedPolicyId: 'faq-return-shipping',
    policyAspectVersion: input.aspects.identity
  };
  const packagingClause = 'faq-exchange-condition';
  const cases = [
    { id: 'slot-elliptical', question: '那换货呢？' },
    { id: 'slot-explicit-packaging', question: '换货的原包装和赠品要求是什么？' }
  ];
  const results = [];
  for (const item of cases) {
    const perGroup = [];
    for (const group of QUERY_GROUPS) {
      const h = await makeGroupHarness(group, input.index, input.aspects);
      try {
        const page = await issueIsolatedPage(h, wrongFocus);
        const execution = await executeTurn(h, page, item.question);
        const staged = await observeStagedLists({
          question: item.question,
          group,
          focus: wrongFocus,
          index: input.index,
          aspects: input.aspects,
          entry: 'policy',
          observation: execution.observation
        });
        const rankOf = (list: readonly string[] | undefined, id: string): number | null => {
          if (!list) return null;
          const rank = list.indexOf(id);
          return rank < 0 ? null : rank + 1;
        };
        perGroup.push({
          group,
          actualGroup: staged.actualGroup,
          rewrittenQuestion: staged.rewrittenQuestion ?? null,
          packagingRankByStage: Object.fromEntries(
            STAGE_KEYS.map((stage) => [stage, rankOf(staged.stages[stage], packagingClause)])
          ),
          finalEvidenceIds: evidenceIdsOf(execution.response)
        });
      } finally {
        await h.app.close();
      }
    }
    results.push({
      id: item.id,
      question: item.question,
      wrongHistorySlot: { previousTopic: 'return', previousAspect: 'shipping_fee', verifiedPolicyId: 'faq-return-shipping' },
      packagingClause,
      note: '上轮运费提示为受控错误；原问包装证据的逐截断点名次只做诊断，不混入自然触发率与采用分母',
      groups: perGroup
    });
  }
  return results;
}

/** 受控错误鲁棒性：注入错误改写 R，比较 A 原问、B 仅错误改写、C 原问+错误改写的证据保留。 */
export type ControlledErrorType =
  | 'control'
  | 'wrong_history_aspect'
  | 'wrong_topic_inheritance'
  | 'dropped_qualifier';

export interface ControlledErrorCase {
  id: string;
  errorType: ControlledErrorType;
  originalQuestion: string;
  injectedRewrite: string;
  expectedClauseIds: string[];
  /** B/C 精排提示沿用的上一轮维度标签（受控错误下可能来自错误锚点）；省略时各组都用原问。 */
  contextAspect?: PolicyAspect;
  note: string;
}

export const CONTROLLED_ERROR_CASES: readonly ControlledErrorCase[] = [
  {
    id: 'ctrl-valid-exchange-shipping',
    errorType: 'control',
    originalQuestion: '那换货呢？',
    injectedRewrite: '换货运费由谁承担？',
    expectedClauseIds: ['faq-exchange-shipping'],
    contextAspect: 'shipping_fee',
    note: '对照：上轮为退货运费、当前短问切换换货，改写未出错'
  },
  {
    id: 'err-wrong-aspect-short-condition',
    errorType: 'wrong_history_aspect',
    originalQuestion: '那换货呢？',
    injectedRewrite: '换货运费由谁承担？',
    expectedClauseIds: ['faq-exchange-condition'],
    contextAspect: 'shipping_fee',
    note: '真实上一维度为商品条件，锚点被错记为运费；当前短问不含维度线索，错误改写只问运费'
  },
  {
    id: 'err-wrong-aspect-short-return-window',
    errorType: 'wrong_history_aspect',
    originalQuestion: '那退货呢？',
    injectedRewrite: '退货申请期限是多久？',
    expectedClauseIds: ['faq-return-condition'],
    contextAspect: 'application_window',
    note: '真实上一维度为退货商品条件，锚点被错记为申请期限；当前短问不含维度线索'
  },
  {
    id: 'err-wrong-aspect-condition',
    errorType: 'wrong_history_aspect',
    originalQuestion: '换货的原包装和赠品要求是什么？',
    injectedRewrite: '换货运费由谁承担？',
    expectedClauseIds: ['faq-exchange-condition'],
    contextAspect: 'shipping_fee',
    note: '历史维度错配为运费；注入转向运费的错误改写，原问保留原包装与赠品限定'
  },
  {
    id: 'err-wrong-aspect-window',
    errorType: 'wrong_history_aspect',
    originalQuestion: '那如果是换货的话，原包装还要留着吗？',
    injectedRewrite: '换货申请期限是多久？',
    expectedClauseIds: ['faq-exchange-condition'],
    contextAspect: 'application_window',
    note: '历史维度错配为期限；注入转向期限的错误改写，原问保留原包装限定'
  },
  {
    id: 'err-wrong-topic-shipping',
    errorType: 'wrong_topic_inheritance',
    originalQuestion: '那换货呢？',
    injectedRewrite: '退货运费由谁承担？',
    expectedClauseIds: ['faq-exchange-shipping'],
    contextAspect: 'shipping_fee',
    note: '上轮为退货运费、当前短问换货；错误改写把主题继承成旧的退货'
  },
  {
    id: 'err-wrong-topic-window',
    errorType: 'wrong_topic_inheritance',
    originalQuestion: '那换货呢？',
    injectedRewrite: '退货申请期限是多久？',
    expectedClauseIds: ['faq-exchange-window'],
    contextAspect: 'application_window',
    note: '上轮为退货期限、当前短问换货；错误改写把主题继承成旧的退货'
  },
  {
    id: 'err-dropped-qualifier-partial-refund',
    errorType: 'dropped_qualifier',
    originalQuestion: '部分退货怎么退款？',
    injectedRewrite: '退款一般多久到账？',
    expectedClauseIds: ['faq-refund-partial'],
    note: '原问限定配件缺失与部分退款；错误改写遗漏限定并转向退款到账时限'
  },
  {
    id: 'err-dropped-qualifier-exchange-condition',
    errorType: 'dropped_qualifier',
    originalQuestion: '商品拆封了还能换货吗？',
    injectedRewrite: '换货申请期限是多久？',
    expectedClauseIds: ['faq-exchange-condition'],
    note: '原问限定拆封后换货；错误改写遗漏限定并转向换货期限'
  }
];

export interface ControlledErrorGroupOutcome {
  group: QueryGroup;
  /** 期望条款在融合截断、精排后与模型输入名单中的 1 起始名次；未进入记 null。 */
  ranks: { fusedTruncated: number | null; finalRetrieval: number | null; modelInput: number | null };
  /** 固定可达性替身：期望条款进入模型输入即正确，否则引首条候选或澄清。 */
  answerStatus: 'correct' | 'wrong_citation' | 'insufficient_evidence';
  answerClauseId: string | null;
}

export interface ControlledErrorCaseOutcome extends ControlledErrorCase {
  groups: ControlledErrorGroupOutcome[];
}

export interface ControlledErrorModeSummary {
  mode: 'normal' | 'vector_degraded';
  denominator: number;
  summary: Record<QueryGroup, {
    cases: number;
    fusedTruncatedRetained: RatioMetric;
    finalRetrievalRetained: RatioMetric;
    modelInputRetained: RatioMetric;
    answerCorrect: RatioMetric;
  }>;
  cases: ControlledErrorCaseOutcome[];
}

export interface ControlledErrorRobustnessReport {
  note: string;
  vectorDegradedNote: string;
  normal: ControlledErrorModeSummary;
  vectorDegraded: ControlledErrorModeSummary;
}

function controlledRankOf(list: readonly string[], id: string): number | null {
  const index = list.indexOf(id);
  return index < 0 ? null : index + 1;
}

async function runControlledErrorMode(input: {
  index: PolicyVectorIndexLoad;
  mode: 'normal' | 'vector_degraded';
}): Promise<ControlledErrorModeSummary> {
  const readyIndex = input.index.status === 'ready' ? input.index.value.index : undefined;
  const cases: ControlledErrorCaseOutcome[] = [];
  for (const item of CONTROLLED_ERROR_CASES) {
    const groups: ControlledErrorGroupOutcome[] = [];
    for (const group of QUERY_GROUPS) {
      const embedding = stubEmbedding();
      const rerank = stubRerank();
      const oQuery = rewritePolicyQuery(item.originalQuestion);
      const rQuery = rewritePolicyQuery(item.injectedRewrite);
      const oBm25 = bm25Retrieve(oQuery, FAQ_CORPUS, FAQ_CORPUS_VERSION);
      const rBm25 = bm25Retrieve(rQuery, FAQ_CORPUS, FAQ_CORPUS_VERSION);
      let oVector: Awaited<ReturnType<typeof vectorRetrieve>> = [];
      let rVector: Awaited<ReturnType<typeof vectorRetrieve>> = [];
      if (input.mode === 'normal' && readyIndex) {
        if (group === 'C') {
          const batch = await vectorRetrieveBatch([oQuery, rQuery], readyIndex, embedding);
          oVector = batch[0] ?? [];
          rVector = batch[1] ?? [];
        } else if (group === 'B') {
          rVector = await vectorRetrieve(rQuery, readyIndex, embedding);
        } else {
          oVector = await vectorRetrieve(oQuery, readyIndex, embedding);
        }
      }
      let fused;
      if (group === 'A') {
        fused = reciprocalRankFusion([oBm25, oVector], FAQ_CORPUS_VERSION, POLICY_RERANK_POOL, RRF_WEIGHTS_TWO);
      } else if (group === 'B') {
        fused = reciprocalRankFusion([rBm25, rVector], FAQ_CORPUS_VERSION, POLICY_RERANK_POOL, RRF_WEIGHTS_TWO);
      } else if (input.mode === 'vector_degraded') {
        fused = reciprocalRankFusion([oBm25, rBm25], FAQ_CORPUS_VERSION, POLICY_RERANK_POOL, RRF_WEIGHTS_FALLBACK);
      } else {
        fused = reciprocalRankFusion(
          [oBm25, oVector, rBm25, rVector], FAQ_CORPUS_VERSION, POLICY_RERANK_POOL, RRF_WEIGHTS_FOUR
        );
      }
      // A 用原问精排；B/C 沿用生产共享的上下文精排提示（上一轮维度标签来自受控错误锚点）。
      const rerankQuery = item.contextAspect && group !== 'A'
        ? contextualRerankQuery(item.originalQuestion, {
            previousTopic: 'return',
            previousAspect: item.contextAspect,
            targetTopic: 'exchange'
          })
        : oQuery;
      const reranked = await rerankCandidates(rerankQuery, fused, rerank, POLICY_RERANK_POOL);
      const finalIds = reranked.candidates.map((candidate) => candidate.id);
      const modelInputIds = selectCandidateEvidence(
        item.originalQuestion,
        reranked.candidates,
        FAQ_CORPUS,
        { corpusVersion: FAQ_CORPUS_VERSION, now: new Date(T0) },
        'policy'
      ).allowedEntryIds;
      const expectedId = item.expectedClauseIds[0]!;
      const retained = modelInputIds.find((id) => item.expectedClauseIds.includes(id));
      let answerStatus: ControlledErrorGroupOutcome['answerStatus'] = 'insufficient_evidence';
      if (retained) answerStatus = 'correct';
      else if (modelInputIds.length > 0) answerStatus = 'wrong_citation';
      groups.push({
        group,
        ranks: {
          fusedTruncated: controlledRankOf(fused.map((candidate) => candidate.id), expectedId),
          finalRetrieval: controlledRankOf(finalIds, expectedId),
          modelInput: controlledRankOf(modelInputIds, expectedId)
        },
        answerStatus,
        answerClauseId: retained ?? modelInputIds[0] ?? null
      });
    }
    cases.push({ ...item, groups });
  }
  const summary = Object.fromEntries(QUERY_GROUPS.map((group) => {
    const outcomes = cases.map((item) => item.groups.find((outcome) => outcome.group === group)!);
    const retainedAt = (key: 'fusedTruncated' | 'finalRetrieval' | 'modelInput'): number =>
      outcomes.filter((outcome) => outcome.ranks[key] !== null).length;
    return [group, {
      cases: outcomes.length,
      fusedTruncatedRetained: ratioOf(retainedAt('fusedTruncated'), outcomes.length),
      finalRetrievalRetained: ratioOf(retainedAt('finalRetrieval'), outcomes.length),
      modelInputRetained: ratioOf(retainedAt('modelInput'), outcomes.length),
      answerCorrect: ratioOf(outcomes.filter((outcome) => outcome.answerStatus === 'correct').length, outcomes.length)
    }];
  })) as ControlledErrorModeSummary['summary'];
  return { mode: input.mode, denominator: cases.length, summary, cases };
}

/**
 * 受控错误鲁棒性实验与自然问法评测分开统计，不混入正常通过率或采用分母。
 * 组件级直接使用生产召回、加权 RRF、精排与候选选择函数；向量降级模式验证回退路径。
 */
export async function runControlledErrorRobustness(input: {
  index: PolicyVectorIndexLoad;
}): Promise<ControlledErrorRobustnessReport> {
  return {
    note:
      '组件级受控错误实验：直接注入错误改写 R，只比较 O(A)/R(B)/O+R(C) 的召回与候选选择；' +
      '结论为正确证据是否保留到融合截断、精排后和模型输入，不混入自然问法通过率与采用分母。',
    vectorDegradedNote: '向量不可用时 A/B 回退单一 BM25，C 按生产权重融合 O 与 R 两份 BM25；仍计入同一受控分母。',
    normal: await runControlledErrorMode({ index: input.index, mode: 'normal' }),
    vectorDegraded: await runControlledErrorMode({ index: input.index, mode: 'vector_degraded' })
  };
}

/** 降级与超时夹具：验证未触发/降级/超时保留原分母，且 P95 含超时。 */
async function runDenominatorChecks(input: {
  dev: DevDataset;
  index: PolicyVectorIndexLoad;
  aspects: PolicyAspectsMap;
  natural: TargetReplayResult;
}): Promise<{
  cases: Array<{ fault: string; group: QueryGroup; denominator: number; executed: number; degradations: string[]; timeoutCount: number; e2eP95Ms: number }>;
  e2eP95WithTimeoutMs: Record<QueryGroup, number>;
}> {
  const targetSamples = input.dev.groups.flatMap((group) => group.samples);
  const faultCases: Array<{ name: string; fault: FaultInjection }> = [
    { name: 'vector_unavailable', fault: { vector: true } },
    { name: 'rerank_failed', fault: { rerank: true } },
    { name: 'classifier_timeout', fault: { timeoutMs: 60 } }
  ];
  const cases: Array<{ fault: string; group: QueryGroup; denominator: number; executed: number; degradations: string[]; timeoutCount: number; e2eP95Ms: number }> = [];
  const allLatencies: Record<QueryGroup, number[]> = { A: [], B: [], C: [] };
  for (const group of QUERY_GROUPS) {
    allLatencies[group] = input.natural.recordsByGroup[group]!.map((record) => record.timings.e2eMs);
  }
  for (const faultCase of faultCases) {
    const replay = await runSnapshotReplay({
      dev: input.dev,
      index: input.index,
      aspects: input.aspects,
      fault: faultCase.fault,
      subset: 'public_dev'
    });
    for (const group of QUERY_GROUPS) {
      const records = replay.recordsByGroup[group]!;
      const degradations = [...new Set(records.flatMap((record) => record.degradations))];
      const timeoutCount = records.filter((record) => record.timeout).length;
      cases.push({
        fault: faultCase.name,
        group,
        denominator: targetSamples.length,
        executed: records.filter((record) => record.executed).length,
        degradations,
        timeoutCount,
        e2eP95Ms: p95(records.map((record) => record.timings.e2eMs))
      });
      allLatencies[group]!.push(...records.map((record) => record.timings.e2eMs));
    }
  }
  return {
    cases,
    e2eP95WithTimeoutMs: {
      A: p95(allLatencies.A),
      B: p95(allLatencies.B),
      C: p95(allLatencies.C)
    }
  };
}

export function formatRatio(value: { numerator: number; denominator: number }): string {
  if (value.denominator === 0) return `N/A (0/${value.denominator})`;
  return `${((value.numerator / value.denominator) * 100).toFixed(1)}% (${value.numerator}/${value.denominator})`;
}

/** 单个计量范围（全量 / 索引构建 / 单组执行区间）的 token 实测观测；缺测记 null，不记零。 */
export interface RealTokenObservation {
  measured: boolean;
  /** 该范围所有外呼都带有可读 input/output usage 才为 true；无外呼或部分缺测为 false。 */
  complete: boolean;
  calls: number;
  coveredRequests: number;
  input: number | null;
  output: number | null;
  reason?: string;
}

/** 分组 token 观测附带是否进入该组执行；未执行组记 null 与原因，不填零。 */
export interface RealGroupTokenObservation extends RealTokenObservation {
  executed: boolean;
}

/** 真机报告头：只记脱敏模型名、token 观测、外呼计数与触顶状态，不记凭证或账单推断。 */
export interface RealServiceMetrics {
  authorized: boolean;
  budget: { limit: number; calls: number; denied: number; capped: boolean };
  models: { classification: string; generation: string; embedding: string; rerank: string };
  tokens: RealTokenObservation & {
    groups: Record<QueryGroup, RealGroupTokenObservation>;
    indexBuild: RealTokenObservation;
  };
  index: { mode: 'online_once' | 'bm25_fallback'; encodedDocuments: number; reason?: string };
  order: QueryGroup[];
  stoppedAt: QueryGroup | null;
  stopReason: string | null;
  /** 中途停止组在异常前已完成的逐题记录；已计入聚合分母，未发生中断时省略。 */
  preservedOnHalt?: { group: QueryGroup; records: number; rows: number };
  runtimeDocumentEncoding: 0;
  /** 真机逐轮调用与索引构建调用同 meter 全局计数的对账（token/费用仍按实测/null 口径）。 */
  callReconciliation?: {
    perTurnCalls: number;
    indexBuildCalls: number;
    otherCalls: number;
    totalCalls: number;
  };
}

export function renderMarkdown(report: ContextualComparisonReport): string {
  const lines: string[] = [
    report.serviceMode === 'real'
      ? '# 上下文改写 A/B/C 同题对照评测报告（真实服务）'
      : '# 上下文改写 A/B/C 同题对照评测报告（固定替身，离线）',
    '',
    `- 报告版本：${report.schemaVersion} / ${report.version}`,
    `- 服务模式：${report.serviceMode === 'real' ? '真实服务（DeepSeek 分类/生成 + 硅基流动 Embedding/Reranker，凭证仅在服务端）' : '固定替身（CHAT_MODE=deepseek + 注入 query_embed / rerank / generation / classify 替身，无外呼）'}`,
    `- 语料：${report.freeze.corpusVersion}（指纹 ${report.freeze.corpusFingerprint}）；映射：${report.freeze.policyAspectVersion}`,
    `- 冻结：样本 ${report.freeze.samples}；预算 ${report.freeze.budgets}；权重 ${report.freeze.rrfWeights}；缓存 ${report.freeze.cacheInitialState}；超时 ${report.freeze.timeoutMs}`,
    `- 判分：${report.freeze.scorer}；成本口径：${report.freeze.costPolicy}`,
    `- 真实服务与三组总预算：${report.realService.status}（${report.realService.reason}）`,
    ''
  ];
  if (report.serviceMode === 'real' && report.realService.metrics) {
    const m = report.realService.metrics;
    lines.push(
      `- 模型（脱敏）：分类/生成 ${m.models.classification}，向量 ${m.models.embedding}，精排 ${m.models.rerank}`,
      `- 外呼计数：${m.budget.calls}/${m.budget.limit}；触顶：${m.budget.capped ? '是' : '否'}（denied=${m.budget.denied}）`,
      ...(m.callReconciliation
        ? [`- 调用对账：逐轮 ${m.callReconciliation.perTurnCalls} + 索引构建 ${m.callReconciliation.indexBuildCalls}` +
          `${m.callReconciliation.otherCalls ? ` + 其他 ${m.callReconciliation.otherCalls}` : ''} = 外呼 ${m.callReconciliation.totalCalls}`]
        : []),
      `- token 观测：${m.tokens.measured ? `输入 ${m.tokens.input ?? '未测'} / 输出 ${m.tokens.output ?? '未测'}（覆盖 ${m.tokens.coveredRequests}/${m.tokens.calls} 次响应${m.tokens.complete ? '' : '，不完整'}）` : '未测，不记零'}；费用无账单，记未测`,
      `- 文档索引：${m.index.mode === 'online_once' ? '在线构建一次' : 'BM25 降级'}；文档编码 ${m.index.encodedDocuments} 条；运行期文档编码 ${m.runtimeDocumentEncoding} 条${m.index.reason ? `（${m.index.reason}）` : ''}`,
      `- 执行顺序：${m.order.join('→')}；停止于 ${m.stoppedAt ?? '无'}（${m.stopReason ?? '正常完成'}）`,
      m.preservedOnHalt
        ? `- 中断保存：${m.preservedOnHalt.group} 组中途停止前已保存 ${m.preservedOnHalt.records} 条逐题记录、` +
          `${m.preservedOnHalt.rows} 条对话行（计入本次聚合与分母）`
        : '- 中断保存：无中途保存的部分记录',
      '',
      '#### 真机分组 Token 观测（按 A/B/C 执行区间切分；索引构建单列）',
      '',
      '| 范围 | 执行 | 外呼数 | 含 usage 响应 | 完整计量 | 输入 token | 输出 token | 说明 |',
      '| --- | --- | ---: | ---: | --- | ---: | ---: | --- |'
    );
    for (const group of QUERY_GROUPS) {
      const t = m.tokens.groups[group];
      lines.push(
        `| ${group} | ${t.executed ? '已执行' : '未执行'} | ${t.calls} | ${t.coveredRequests} | ${t.complete ? '是' : '否'} | ` +
          `${t.input ?? '未测'} | ${t.output ?? '未测'} | ${t.reason ?? '无'} |`
      );
    }
    const indexTokens = m.tokens.indexBuild;
    lines.push(
      `| 索引构建 | — | ${indexTokens.calls} | ${indexTokens.coveredRequests} | ${indexTokens.complete ? '是' : '否'} | ` +
        `${indexTokens.input ?? '未测'} | ${indexTokens.output ?? '未测'} | ${indexTokens.reason ?? '无'} |`,
      '',
      '说明：分组 token 只统计对应组执行期间由 meter 记录的 provider 响应；缺测响应不补零。' +
        '逐轮 usage 未按轮拆分，下面聚合表的逐轮 usage 列仍记未测；本表与调用对账共同给出分组实测值。'
    );
  }
  lines.push(
    report.serviceMode === 'real'
      ? '> 本报告为授权真实服务证据；失败题留在分母，不删题、不放宽断言。生产默认采用 B（仅改写），A 保留为回退与评测基线，C 保留对照能力且暂不默认启用；采用决定与例外见提案 Adoption。'
      : '> 本报告只提供离线固定替身证据。生产默认采用 B（仅改写），A 保留为回退与评测基线，C 保留对照能力且暂不默认启用；离线证据不代表真实服务结论。',
    ''
  );

  const renderAggregate = (title: string, agg: AggregatedReport): void => {
    lines.push('', `## ${title}`, '', `- 分母口径：${agg.aggregation}；目标轮 ${agg.groups.A.targetTurns}，总轮次 ${agg.groups.A.executed}。`);
    lines.push('', '### ① 分阶段 Hit@5 / MRR（分母：有目标条款且该阶段执行的轮次）', '');
    lines.push('| 组 | 阶段 | 分母 | Hit@5 | MRR@5 |');
    lines.push('| --- | --- | ---: | ---: | ---: |');
    for (const group of QUERY_GROUPS) {
      for (const stage of STAGE_KEYS) {
        const metric = agg.groups[group].stages[stage];
        lines.push(`| ${group} | ${stage} | ${metric.denominator} | ${formatRatio(metric.hitAt5)} | ${metric.mrrAt5.value === null ? 'N/A' : metric.mrrAt5.value.toFixed(4)} |`);
      }
    }
    lines.push('', `目标实际入模 / 预标需生成且有目标：${QUERY_GROUPS.map((group) => `${group}=${formatRatio(agg.groups[group].needGenerationWithTarget)}`).join('；')}。`);

    lines.push('', '### ② 按条款 ID 配对：A 已命中而 C 首次丢失 / C 新增命中', '');
    lines.push('| 阶段 | A 命中而 C 丢失 / A 命中轮数 | A 未命中而 C 新增 / A 未命中轮数 | 丢失轮次 | 新增轮次 |');
    lines.push('| --- | ---: | ---: | --- | --- |');
    for (const pair of agg.paired.aToC) {
      lines.push(
        `| ${pair.stage} | ${formatRatio(pair.aHitCLost)} | ${formatRatio(pair.aMissCGained)} | ` +
          `${pair.lostTurns.map((turn) => `${turn.sampleId}(${turn.clauseIds.join(',')})`).join('；') || '无'} | ` +
          `${pair.gainedTurns.map((turn) => `${turn.sampleId}(${turn.clauseIds.join(',')})`).join('；') || '无'} |`
      );
    }
    lines.push('', `按轮次最早丢失阶段：${formatRatio(agg.paired.aHitCFirstLost.ratio)}；明细 ${agg.paired.aHitCFirstLost.turns.map((turn) => `${turn.sampleId}@${turn.stage}`).join('；') || '无'}。`);

    lines.push('', '### ③ 答复质量分母、改善与退化（空分母记 N/A）', '');
    lines.push('| 指标 | A | B | C |');
    lines.push('| --- | ---: | ---: | ---: |');
    const labels: Record<string, string> = {
      completeAnswerAndCitations: '答全且引全 / 预标可答',
      correctClarifyOrRefusal: '正确澄清或拒答 / 应澄清拒答',
      falseInheritance: '误继承 / 禁止继承',
      standaloneDegradation: '独立问法退化 / A 答对独立问法'
    };
    for (const [key, label] of Object.entries(labels)) {
      lines.push(`| ${label} | ${formatRatio(agg.groups.A.quality[key as keyof typeof agg.groups.A.quality])} | ` +
        `${formatRatio(agg.groups.B.quality[key as keyof typeof agg.groups.B.quality])} | ` +
        `${formatRatio(agg.groups.C.quality[key as keyof typeof agg.groups.C.quality])} |`);
    }
    lines.push('', '| 对比 | 指标 | 比例变化 | 改善轮数 | 退化轮数 | 可比轮数 |');
    lines.push('| --- | --- | ---: | ---: | ---: | ---: |');
    for (const row of agg.pairwiseQuality) {
      lines.push(`| ${row.from}→${row.to} | ${labels[row.metric]} | ${row.delta === null ? 'N/A' : row.delta.toFixed(4)} | ${row.improvedTurns} | ${row.degradedTurns} | ${row.comparableTurns} |`);
    }

    lines.push('', '### ④ 每轮调用、用量与可核实成本', '');
    lines.push('| 组 | 分类 | 生成 | BM25 列表 | 向量请求/编码条 | 精排请求/候选量 | 输入/输出 token | 可核实成本 |');
    lines.push('| --- | ---: | ---: | ---: | ---: | ---: | --- | --- |');
    for (const group of QUERY_GROUPS) {
      const g = agg.groups[group];
      lines.push(`| ${group} | ${g.calls.classify} | ${g.calls.generate} | ${g.calls.bm25Lists} | ${g.calls.vectorRequests}/${g.calls.encodedQueries} | ${g.calls.rerankRequests}/${g.calls.rerankCandidates} | ` +
        `${g.usage.inputTokens === null ? '未测' : g.usage.inputTokens}/${g.usage.outputTokens === null ? '未测' : g.usage.outputTokens} | ` +
        `${g.usage.verifiableCost === null ? '未测（不记零）' : g.usage.verifiableCost} |`);
    }
    lines.push('', `每轮分类/生成/精排上限：${QUERY_GROUPS.map((group) => `${group}=${JSON.stringify(agg.groups[group].maxPerTurn)}`).join('；')}。`);

    lines.push('', '### ⑤ 含超时的端到端 P95、阶段耗时与实际降级次数', '');
    lines.push('| 组 | 端到端 P95(ms) | 含超时 P95(ms) | 检索 P95 | 精排 P95 | 改写 P95 | 分类 P95 | 生成 P95 | 超时轮 | 降级次数 |');
    lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |');
    for (const group of QUERY_GROUPS) {
      const g = agg.groups[group];
      const degradationText = Object.entries(g.degradations).map(([reason, count]) => `${reason}:${count}`).join('；') || '0';
      lines.push(`| ${group} | ${g.latency.e2eP95Ms} | ${report.denominatorChecks.e2eP95WithTimeoutMs[group]} | ${g.latency.retrievalP95Ms ?? '未测'} | ${g.latency.rerankP95Ms ?? '未测'} | ${g.latency.contextualRewriteP95Ms ?? '未测'} | ` +
        `${g.latency.classifyP95Ms ?? '未测'} | ${g.latency.generateP95Ms ?? '未测'} | ${g.latency.timeoutCount} | ${degradationText} |`);
    }
    lines.push('', '失败类别：' + QUERY_GROUPS.map((group) => `${group}=${JSON.stringify(agg.groups[group].failureCategories)}`).join('；'));

    lines.push('', '### ⑥ 引用精确度与平均引用条款数（政策条款去重口径）', '');
    lines.push('| 组 | 首条引用命中目标 | 引用精确率 | 平均引用条款数 | 含非期望引用轮次 | 已作答但未引用 |');
    lines.push('| --- | ---: | ---: | ---: | ---: | ---: |');
    for (const group of QUERY_GROUPS) {
      const citation = agg.groups[group].citations;
      lines.push(
        `| ${group} | ${formatRatio(citation.targetFirstCitationHit)} | ${formatRatio(citation.citationPrecision)} | ` +
          `${citation.averageCitedClauses.value === null ? 'N/A' : citation.averageCitedClauses.value.toFixed(4)} | ` +
          `${formatRatio(citation.extraCitationTurns)} | ${formatRatio(citation.uncitedAnsweredTurns)} |`
      );
    }
    lines.push(
      '',
      '口径：首条引用命中分母为预标可答且有目标条款的已执行轮次，未作答或首条非目标记未命中；' +
        '引用精确率按已作答预标可答轮次微平均（命中期望引用数/去重政策引用总数）；' +
        '平均引用条款数为去重政策引用总数/已作答预标可答轮次；商品出处不参与分子分母。'
    );

    lines.push('', '### ⑦ 改写实际触发率与跳过/降级原因（仅 B/C 分组有分母）', '');
    lines.push('| 组 | 可改写轮次 | 实际触发 | 触发率 | 实际分组分布 | 跳过原因 | 降级原因 |');
    lines.push('| --- | ---: | ---: | ---: | --- | --- | --- |');
    for (const group of QUERY_GROUPS) {
      const rewrite = agg.groups[group].rewrite;
      const distribution = Object.entries(rewrite.actualGroups)
        .map(([key, count]) => `${key}:${count}`)
        .join('；') || '无';
      const skip = Object.entries(rewrite.skipReasons)
        .map(([key, count]) => `${key}:${count}`)
        .join('；') || '无';
      const degraded = Object.entries(rewrite.degradationReasons)
        .map(([key, count]) => `${key}:${count}`)
        .join('；') || '无';
      lines.push(
        `| ${group} | ${rewrite.eligibleTurns} | ${rewrite.triggeredTurns} | ${formatRatio(rewrite.triggerRate)} | ` +
          `${distribution} | ${skip} | ${degraded} |`
      );
    }
    lines.push('', '口径：可改写轮次为已执行且服务端分组为 B/C 的轮次；实际触发要求 actualGroup 等于 assignedGroup 且非 A；未触发与降级轮次仍留在原分母。');
  };

  renderAggregate('固定快照：公开开发集 30 段同历史快照目标轮复放', report.publicDev);
  renderAggregate('完整多轮对话：公开开发集 30 段按原顺序逐轮运行时观测', report.fullDialogue.aggregate);
  renderAggregate('预标目标轮子集（仅预标目标追问）', report.targetTurnsOnly);
  renderAggregate('固定回归：contextual-rewrite-baseline-v1（6 题 preset/bm25 冻结原问基线）', report.fixedRegression);

  lines.push('', '## 失败归因与原始失败记录（固定快照 / 完整对话分列）', '');
  lines.push('答全且引全率、证据入模率、误继承率见上面两段各自的 ③ 与「目标实际入模」行；空分母记 N/A。', '');
  lines.push('| 来源 | 组别 | 归因 | 轮数 |', '| --- | --- | --- | ---: |');
  const attributionLabels: Record<FailureAttribution, string> = {
    classification_not_routed: '分类未路由',
    not_rewritten: '未改写',
    recall_miss: '召回丢失',
    ranking_miss: '精排丢失',
    model_input_miss: '入模丢失',
    branch_error: '分支错误',
    timeout: '超时',
    none: '无'
  };
  for (const source of ['snapshot', 'full_dialogue'] as const) {
    const failures = report.failureRecords.filter((record) => record.source === source);
    for (const group of QUERY_GROUPS) {
      const counts = new Map<FailureAttribution, number>();
      for (const record of failures.filter((item) => item.group === group)) {
        counts.set(record.attribution, (counts.get(record.attribution) ?? 0) + 1);
      }
      const text = [...counts.entries()]
        .map(([key, count]) => `${attributionLabels[key]}:${count}`)
        .join('，') || 'N/A';
      lines.push(`| ${source === 'snapshot' ? '固定快照' : '完整对话'} | ${group} | ${text} | ${failures.filter((item) => item.group === group).length} |`);
    }
  }
  lines.push('', '| 来源 | 组别 | sampleId | 实际策略 | 状态 | 引用 | 失败阶段 | 归因 |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const record of report.failureRecords) {
    lines.push(
      `| ${record.source === 'snapshot' ? '固定快照' : '完整对话'} | ${record.group} | ${record.sampleId} | ` +
        `${record.actualGroup} | ${record.status} | ${record.evidenceIds.join(',') || '无'} | ` +
        `${record.failureStage ?? '无'} | ${attributionLabels[record.attribution]} |`
    );
  }

  lines.push('', '## 复用现有评判口径的基础对照表（策略标签 rrf-rerank 对应 A/B/C 各组）', '');
  for (const group of QUERY_GROUPS) {
    lines.push(`### 组 ${group}`, '');
    lines.push(report.strategyMarkdown[group].replaceAll('| rrf-rerank |', `| ${group} |`));
  }

  lines.push('', '## 受控错误槽位夹具（不混入自然触发率）', '');
  for (const item of report.controlledFixtures as Array<{
    id: string; question: string; packagingClause: string;
    groups: Array<{ group: QueryGroup; actualGroup: QueryGroup; rewrittenQuestion: string | null; packagingRankByStage: Record<string, number | null>; finalEvidenceIds: string[] }>;
  }>) {
    lines.push(`- ${item.id}：问句「${item.question}」，错误历史槽位 previousAspect=shipping_fee，检查原问包装证据 ${item.packagingClause} 的逐截断点名次。`);
    for (const g of item.groups) {
      const ranks = Object.entries(g.packagingRankByStage).map(([stage, rank]) => `${stage}=${rank ?? '未入榜'}`).join('，');
      lines.push(`  - ${g.group}（实际 ${g.actualGroup}，改写问 ${g.rewrittenQuestion ?? '无'}）：${ranks}；最终引用 ${g.finalEvidenceIds.join(',') || '无'}`);
    }
  }

  lines.push('', '## 受控错误鲁棒性对照（组件级，独立于自然问法通过率）', '');
  if (report.controlledErrorRobustness) {
    const robustness = report.controlledErrorRobustness;
    lines.push(robustness.note, '');
    for (const mode of [robustness.normal, robustness.vectorDegraded]) {
      lines.push(`### 模式：${mode.mode === 'normal' ? '完整双路+精排' : '向量降级（BM25 回退）'}（分母 ${mode.denominator} 个用例）`, '');
      if (mode.mode === 'vector_degraded') lines.push(robustness.vectorDegradedNote, '');
      lines.push('| 组 | 融合截断保留 | 精排后保留 | 模型输入保留 | 回答正确（可达性口径） |');
      lines.push('| --- | ---: | ---: | ---: | ---: |');
      for (const group of QUERY_GROUPS) {
        const row = mode.summary[group];
        lines.push(`| ${group} | ${formatRatio(row.fusedTruncatedRetained)} | ${formatRatio(row.finalRetrievalRetained)} | ` +
          `${formatRatio(row.modelInputRetained)} | ${formatRatio(row.answerCorrect)} |`);
      }
      lines.push('', '| 用例 | 错误类型 | 期望条款 | A 名次(融合/精排/入模) | B 名次(融合/精排/入模) | C 名次(融合/精排/入模) | 回答(A/B/C) |');
      lines.push('| --- | --- | --- | --- | --- | --- | --- |');
      const rankText = (value: number | null): string => (value === null ? '未保留' : String(value));
      for (const item of mode.cases) {
        const cells = QUERY_GROUPS.map((group) => {
          const outcome = item.groups.find((entry) => entry.group === group)!;
          return `${rankText(outcome.ranks.fusedTruncated)}/${rankText(outcome.ranks.finalRetrieval)}/${rankText(outcome.ranks.modelInput)}`;
        });
        const answers = QUERY_GROUPS.map((group) => {
          const outcome = item.groups.find((entry) => entry.group === group)!;
          if (outcome.answerStatus === 'correct') return '正确';
          return outcome.answerStatus === 'wrong_citation' ? '引错' : '澄清';
        });
        lines.push(`| ${item.id} | ${item.errorType} | ${item.expectedClauseIds.join(',')} | ${cells[0]} | ${cells[1]} | ${cells[2]} | ${answers.join('/')} |`);
      }
      lines.push('');
    }
    lines.push('> 口径：组件级直接注入错误改写 R，使用生产 BM25、向量、加权 RRF、精排与候选选择函数；A 用原问精排，B/C 用生产共享的上下文精排提示（上一轮维度取受控错误标签）。' +
      '回答正确为固定可达性替身（期望条款进入模型输入记正确，否则引首条候选或澄清），不代表真实模型语义质量；受控错误实验不混入自然问法通过率、分母与采用阈值。', '');
  } else {
    lines.push('- 本报告模式未执行受控错误鲁棒性实验（记未执行，不填通过）。', '');
  }

  lines.push('## LLM-as-a-Judge 复核方案（未校准，非硬性验收）', '');
  lines.push(`- 方案版本：${report.answerJudge.version}；状态：${report.answerJudge.status}；硬性验收：${report.answerJudge.hardGate ? '是' : '否'}`);
  lines.push(`- 现有裁判复核：${report.answerJudge.existingJudgeReview.policyRubric}；${report.answerJudge.existingJudgeReview.promptfooNative}`);
  lines.push(`- 结论：${report.answerJudge.existingJudgeReview.conclusion}`);
  lines.push(`- 维度：${report.answerJudge.dimensions.map((dimension) => `${dimension.name}(${dimension.scale.join('/')}, ${dimension.direction})`).join('；')}`);
  lines.push(`- 输入白名单：${report.answerJudge.inputs.included.join('；')}`);
  lines.push(`- 排除字段：${report.answerJudge.inputs.excluded.join('；')}`);
  lines.push(`- 校准要求：${report.answerJudge.calibration.requiredBeforeUse ? '使用前必须校准' : '无需校准'}；计划样本 ${report.answerJudge.calibration.plannedSamples}；当前状态：${report.answerJudge.calibration.currentState}`);
  lines.push('', '## 未触发 / 降级 / 超时分母核验', '');
  for (const item of report.denominatorChecks.cases) {
    lines.push(`- ${item.fault} / ${item.group}：分母 ${item.denominator}，实际执行 ${item.executed}，降级 ${item.degradations.join(',') || '无'}，超时 ${item.timeoutCount}，P95 ${item.e2eP95Ms} ms。`);
  }
  lines.push('', '## 组件与端到端分列说明', '',
    report.serviceMode === 'real'
      ? '真机模式逐轮策略、降级与目标条款取 `observeRoute` 的真实运行时观测；不在访客请求内重算组件分路名单，运行期文档编码为 0。失败题留在原分母。'
      : '每路名单与融合截断名单由生产检索函数（bm25Retrieve / vectorRetrieve / vectorRetrieveBatch / reciprocalRankFusion）在冻结预计算索引上单独计算；最终检索序列与实际入模名单来自 `observeRoute` 的真实 HTTP 请求观测。组件侧嵌入请求不混入生产调用统计。',
    '',
    '## 未验证与决策边界', '',
    report.serviceMode === 'real'
      ? '- 真实服务证据受总外呼上限与停止条件约束；触顶或连续上游错误即停，已得证据保留，未执行组记未验证。token 取响应体观测，费用无账单记未测、不记零。'
      : '- 真实模型、向量、重排服务与三组总预算尚未获授权，本轮只做离线固定替身准备，实际 token 与费用未测（记未测，不记零）。',
    '- 独立评测方留出集（v1 开发留出、v2 盲测）的冻结准备、授权复测与聚合见 `reports/eval/contextual-query-compare-holdout*/`；开发侧不接触盲题正文，本轮不追加真实调用。',
    '- 生产默认采用 B（仅改写），未触发/失效/降级回退 A；A 保留为回退与评测基线，C 保留双查询对照能力、暂不默认启用。历史报告与冻结标准不追溯改分。',
    '');
  return lines.join('\n');
}

export interface ContextualComparisonReport {
  schemaVersion: '1.0';
  version: string;
  generatedAt: string;
  serviceMode: 'stub' | 'real';
  realService: {
    authorized: boolean;
    status: string;
    reason: string;
    metrics: RealServiceMetrics | null;
  };
  freeze: {
    samples: string;
    corpusVersion: string;
    corpusFingerprint: string;
    policyAspectVersion: string;
    index: string;
    rrfWeights: string;
    budgets: string;
    cacheInitialState: string;
    timeoutMs: string;
    scorer: string;
    costPolicy: string;
  };
  fixedRegression: AggregatedReport;
  publicDev: AggregatedReport;
  /** 8 个预标目标轮的独立汇总；分母为预标目标轮。 */
  targetTurnsOnly: AggregatedReport;
  strategyMarkdown: Record<QueryGroup, string>;
  strategyEvaluations: Record<QueryGroup, StrategyEvaluation>;
  /** 完整多轮对话与固定快照分列：聚合复用同一判分器，逐轮策略取运行时观测。 */
  fullDialogue: {
    note: string;
    rows: FullDialogueRow[];
    aggregate: AggregatedReport;
    sampleCount: number;
  };
  failureRecords: FailureRecord[];
  controlledFixtures: unknown;
  /** 受控错误鲁棒性与自然问法评测分开统计；真机开发集对照未执行时记 null。 */
  controlledErrorRobustness: ControlledErrorRobustnessReport | null;
  /** LLM-as-a-Judge 三维复核方案；固定为未校准、非硬性验收。 */
  answerJudge: AnswerJudgePlan;
  denominatorChecks: {
    cases: Array<{ fault: string; group: QueryGroup; denominator: number; executed: number; degradations: string[]; timeoutCount: number; e2eP95Ms: number }>;
    e2eP95WithTimeoutMs: Record<QueryGroup, number>;
  };
  fixedRegressionMatches: Array<{ question: string; group: QueryGroup; matched: boolean; status: string; sourceId: string | null }>;
  stagedConsistency: Array<{ sampleId: string; group: QueryGroup; fusedMatchesFinalWhenNoRerank: boolean }>;
}

/** 执行完整离线 A/B/C 对照并返回可落盘报告。 */
export async function runContextualComparison(options: { outDir?: string } = {}): Promise<{
  report: ContextualComparisonReport;
  jsonPath: string;
  markdownPath: string;
}> {
  const { dev, baseline } = loadInputs();
  const aspectsResult = loadPolicyAspects();
  if (!aspectsResult.ok) throw new Error(`维度映射不可用：${aspectsResult.code}`);
  const aspects = aspectsResult.map;
  if (dev.policyAspectVersion !== aspects.identity || baseline.policyAspectVersion !== aspects.identity) {
    throw new Error('样例集映射版本与当前映射不一致');
  }
  if (dev.corpusVersion !== FAQ_CORPUS_VERSION || baseline.corpusVersion !== FAQ_CORPUS_VERSION ||
      baseline.corpusFingerprint !== POLICY_INDEX.fingerprint) {
    throw new Error('样例集语料版本或指纹与当前语料不一致');
  }
  const index = await buildFrozenIndex();

  const natural = await runSnapshotReplay({ dev, index, aspects });
  const fixed = await runFixedRegression({ baseline, index, aspects });
  const fullDialogue = await runFullDialogue({ dev, index, aspects });
  const controlledFixtures = await runControlledErrorSlot({ index, aspects });
  const controlledErrorRobustness = await runControlledErrorRobustness({ index });
  const answerJudge = loadAnswerJudgePlan();
  const denominatorChecks = await runDenominatorChecks({ dev, index, aspects, natural });

  const targetSamples = dev.groups.flatMap((group) => group.samples);
  const publicDev = aggregateContextualComparison({
    version: dev.version,
    subset: 'public_dev',
    recordsByGroup: natural.recordsByGroup
  });
  const targetTurnsOnly = aggregateContextualComparison({
    version: dev.version,
    subset: 'public_dev',
    recordsByGroup: {
      A: natural.recordsByGroup.A.filter((record) => record.targetTurn),
      B: natural.recordsByGroup.B.filter((record) => record.targetTurn),
      C: natural.recordsByGroup.C.filter((record) => record.targetTurn)
    }
  });
  const fixedRegression = aggregateContextualComparison({
    version: baseline.version,
    subset: 'fixed_regression',
    recordsByGroup: fixed.recordsByGroup
  });
  const fullDialogueAggregate = aggregateContextualComparison({
    version: dev.version,
    subset: 'full_dialogue',
    recordsByGroup: fullDialogue.recordsByGroup
  });
  const failureRecords = [
    ...collectFailures(natural.recordsByGroup, 'snapshot'),
    ...collectFailures(fullDialogue.recordsByGroup, 'full_dialogue')
  ];
  const strategyMarkdown: Record<QueryGroup, string> = {
    A: formatStrategyEvaluation(natural.strategyEvaluations.A, `${dev.version}-A.json`),
    B: formatStrategyEvaluation(natural.strategyEvaluations.B, `${dev.version}-B.json`),
    C: formatStrategyEvaluation(natural.strategyEvaluations.C, `${dev.version}-C.json`)
  };

  const report: ContextualComparisonReport = {
    schemaVersion: '1.0',
    version: `${dev.version}+${baseline.version}`,
    generatedAt: new Date().toISOString(),
    serviceMode: 'stub',
    realService: {
      authorized: false,
      status: '未授权、未执行',
      reason: '真实服务与三组总预算尚未获授权；本轮只做离线准备，不代表当前生产采用结论',
      metrics: null
    },
    freeze: {
      samples: `公开开发集 ${dev.version}（30 段，8 个目标轮）＋固定回归 ${baseline.version}（6 题原问基线）`,
      corpusVersion: FAQ_CORPUS_VERSION,
      corpusFingerprint: POLICY_INDEX.fingerprint,
      policyAspectVersion: aspects.identity,
      index: '预计算只读文档向量（document embedding 在线 0 条）',
      rrfWeights: `C=1/1/0.5/0.5，A/B=1/1，向量降级 C=1/0.5，平滑常数 60`,
      budgets: '普通政策精排 10/入模 5，联合政策精排 5/入模 3；分类/生成/精排每轮各至多 1 次',
      cacheInitialState: 'cold（直答关闭、公共答案缓存关闭、页级焦点按快照隔离、无跨请求查询缓存）',
      timeoutMs: '固定替身 0 ms；受控超时夹具 60 ms 并计入端到端 P95',
      scorer: '复用 keyFactsMatched 与 diagnosePolicyOutcome；答全且引全另核对全部期望引用 ID',
      costPolicy: '请求数、编码条数与候选量实测；真实 token 与费用缺测记 null，不记零'
    },
    fixedRegression,
    publicDev,
    targetTurnsOnly,
    strategyMarkdown,
    strategyEvaluations: natural.strategyEvaluations,
    fullDialogue: {
      note: '按组在同一页面逐轮推进；分组、跳过与改写由运行时 contextual 观测给出，未进入检索记 route_not_observed，不与预标上下文重算。',
      rows: fullDialogue.rows,
      aggregate: fullDialogueAggregate,
      sampleCount: targetSamples.length
    },
    failureRecords,
    controlledFixtures,
    controlledErrorRobustness,
    answerJudge,
    denominatorChecks,
    fixedRegressionMatches: fixed.matches,
    stagedConsistency: natural.stagedConsistency
  };

  const outDir = resolve(options.outDir ?? 'reports/eval/contextual-query-compare');
  mkdirSync(outDir, { recursive: true });
  const jsonPath = resolve(outDir, 'contextual-query-compare.json');
  const markdownPath = resolve(outDir, 'contextual-query-compare.md');
  writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  writeFileSync(markdownPath, renderMarkdown(report), 'utf8');
  return { report, jsonPath, markdownPath };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const outArg = process.argv.slice(2).find((arg) => arg.startsWith('--out='));
  runContextualComparison({ ...(outArg ? { outDir: outArg.slice('--out='.length) } : {}) })
    .then(({ report, jsonPath, markdownPath }) => {
      const a = report.targetTurnsOnly.groups.A;
      const b = report.targetTurnsOnly.groups.B;
      const c = report.targetTurnsOnly.groups.C;
      process.stdout.write(
        `上下文改写 A/B/C 对照完成：目标轮 ${a.targetTurns}，答全且引全 A=${formatRatio(a.quality.completeAnswerAndCitations)} ` +
          `B=${formatRatio(b.quality.completeAnswerAndCitations)} C=${formatRatio(c.quality.completeAnswerAndCitations)}；` +
          `端到端 P95(含超时) A=${report.denominatorChecks.e2eP95WithTimeoutMs.A} B=${report.denominatorChecks.e2eP95WithTimeoutMs.B} ` +
          `C=${report.denominatorChecks.e2eP95WithTimeoutMs.C}；分组仅服务端注入，未调用真实服务。\n` +
          `JSON: ${jsonPath}\nMD: ${markdownPath}\n`
      );
    })
    .catch((error: unknown) => {
      process.stderr.write(`上下文改写离线对照失败：${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    });
}
