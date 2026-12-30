import { z } from 'zod';
import type { ApiProvider, AssertionValueFunction, GradingResult } from 'promptfoo';
import { buildApp, type BuildAppOptions } from '../../../src/server/app.js';
import type { ServerConfig } from '../../../src/server/config.js';
import { redactPolicyText } from '../../../src/server/guardrails/redact.js';
import { DeepSeekError, createDeepSeekClient } from '../../../src/server/deepseek/client.js';
import { FAQ_CORPUS } from '../../../src/server/faq/corpus.js';
import type { ChatResponse } from '../../../src/shared/chat.js';
import { chatResponseSchema } from '../../../src/shared/chat.js';
import type { RetrievalObservation } from '../../../src/server/chat/retrieval-route.js';
import type { PolicyTraceObservation } from './policy-trace.js';
import { keyFactsMatched } from '../key-facts.js';
import type { FrozenPolicySample } from './dataset.js';
import { createPolicyTransport, type PolicyFixtureSet, type PolicyOutputEvent } from './policy-fixtures.js';
import { createPolicyEmbedding, createPolicyRerank } from './policy-retrieval.js';
import { createPolicyTracer } from './policy-trace.js';
import {
  POLICY_FAILURE_KINDS,
  shopcareMetadataOf,
  type PolicyFailureKind
} from './policy-verdict.js';
import { gradePolicyObservation } from './scoring.js';

export { POLICY_FAILURE_KINDS, type PolicyFailureKind };

const JSON_HEADERS = { host: 'eval.shopcare.test', origin: 'http://eval.shopcare.test' };

/** 这些失败发生在请求交给底层 fetch 之前，不能据此声称模型已经入模。 */
const PRE_SEND_FAILURES = new Set<PolicyFailureKind>([
  'budget_exhausted',
  'blocked_destination',
  'model_mismatch'
]);

export interface PolicyObservation {
  /** 本次运行模式；判分据此区分确定性替身与真实答复的事实匹配口径。 */
  runMode?: 'fixture' | 'real';
  /** 端到端最终状态与出处。 */
  status: string;
  httpStatus: number;
  sourceId?: string;
  mode?: string;
  /** 仅供判分单测构造输入；provider 不把正文写进可持久化 observation。 */
  answer?: string;
  evidenceQuote?: string;
  /** 模型正文在评测器内判分后只保留事实命中布尔值。 */
  keyFactsMatched?: boolean;
  quoteLocatable: boolean;
  generationCalls: number;
  /** 检索阶段候选，与生成入模分开记录。 */
  candidates: string[];
  /** 由 generation.answer 阶段观测到的实际入模 ID 与顺序。 */
  modelInputCandidates: string[];
  /** 实际模型输出事件：由正式 streamPolicy 的 onItem 采集，两种传输路径同源。 */
  outputEvents?: PolicyOutputEvent[];
  /** 最终 HTTP 响应中全部经服务端核验的出处 ID，与模型输出事件分开记录。 */
  finalSources?: string[];
  /** 每条最终出处都能在同一题实际入模名单中定位，且摘录能在公开语料原文中找到。 */
  finalSourcesTraceable: boolean;
  generationObserved: boolean;
  /** 只有上游请求真正发出时才为真；检索候选不等于实际入模。 */
  modelInputObserved: boolean;
  /** 生成阶段原因码与引用校验诊断，来自业务已有回调。 */
  generationStatus?: string;
  generationReasonCode?: string;
  validationProblem?: string;
  validationDiagnostics: string[];
  evidenceDecision?: PolicyTraceObservation['evidenceDecision'];
  route?: string;
  degraded: boolean;
  evidenceReason?: string;
  failure?: PolicyFailureKind;
}

/** 复核只保留最终公开答复，先移除本次凭证，再复用线上政策文本脱敏。 */
export function redactReviewAnswer(text: string, apiKey: string): string {
  const safe = apiKey ? text.replaceAll(apiKey, '[凭证]') : text;
  return redactPolicyText(safe.replace(/(?:Bearer\s+|sk-)[A-Za-z0-9_.+/=-]+/gi, '[凭证]'));
}

export interface PolicyProviderOptions {
  onReviewAnswer?: (sampleId: string, text: string) => void;
  fixtures: PolicyFixtureSet;
  /** 公开冻结样本：仅在评测器内存中用于事实判分，不进入被测请求。 */
  samples?: readonly FrozenPolicySample[];
  apiKey?: string;
  timeoutMs?: number;
  model?: string;
  endpoint?: string;
  /** 仅供故障注入反例替换检索替身；默认按公开语料与公开输入工作。 */
  embeddingClient?: ReturnType<typeof createPolicyEmbedding>;
  rerankClient?: ReturnType<typeof createPolicyRerank>;
  /** 默认固定传输响应；显式真机模式时由预算守卫提供真实 fetch。 */
  fetchImpl?: typeof fetch;
  upstreamCallCount?: (sampleId?: string) => number;
  upstreamFailure?: (sampleId?: string) => PolicyFailureKind | undefined;
  mode?: 'fixture' | 'real';
}

export interface PolicyProvider extends ApiProvider {
  callCounts: () => ReadonlyMap<string, number>;
}

const providerVarsSchema = z
  .object({ sampleId: z.string().min(1), question: z.string().min(1) })
  .strict();

function failureFromError(error: unknown, transportFailure: PolicyFailureKind | undefined): PolicyFailureKind {
  // 传输边界的原因优先：这里是唯一能区分超时、主动中止、HTTP 5xx 与预算耗尽的地方。
  if (transportFailure) return transportFailure;
  if (error instanceof DeepSeekError) {
    if (error.reason === 'timeout') return 'generation_timeout';
    return 'upstream_error';
  }
  if (error instanceof DOMException && error.name === 'AbortError') return 'generation_timeout';
  return 'invalid_structure';
}

function quoteLocatable(sourceId: string | undefined, quote: string | undefined): boolean {
  if (!sourceId || !quote) return false;
  const entry = FAQ_CORPUS.find((candidate) => candidate.id === sourceId);
  return !!entry && entry.excerpt.includes(quote);
}

/**
 * 每题新建内存应用与独立传输替身，走真实 JSON 入口和正式 DeepSeek 客户端的
 * streamPolicy。期望值不进入 provider；只输出可安全保存的观察字段。
 */
export function createPolicyProvider(options: PolicyProviderOptions): PolicyProvider {
  const apiKey = options.apiKey ?? 'fixture-key';
  const timeoutMs = options.timeoutMs ?? 2_000;
  const sampleById = new Map((options.samples ?? []).map((item) => [item.sampleId, item]));
  const calls = new Map<string, number>();

  const provider: PolicyProvider = {
    id: () => (options.mode === 'real' ? 'shopcare-policy-real' : 'shopcare-policy-fixture'),
    async callApi(_prompt: string, context): Promise<{ output: string }> {
      const parsed = providerVarsSchema.safeParse(context?.vars ?? {});
      if (!parsed.success) {
        return { output: JSON.stringify({ failure: 'invalid_structure', status: 'invalid_structure' } satisfies Partial<PolicyObservation>) };
      }
      const { sampleId, question } = parsed.data;
      const transport = createPolicyTransport(options.fixtures, { endpoint: options.endpoint, apiKey });
      const upstreamBefore = options.upstreamCallCount?.(sampleId) ?? 0;
      const fetchImpl = options.fetchImpl ?? transport.fetchImpl;
      const embedding = options.embeddingClient ?? createPolicyEmbedding();
      const rerank = options.rerankClient ?? createPolicyRerank();
      const { tracer, capture } = createPolicyTracer();
      const routes: RetrievalObservation[] = [];
      const rawGenerate = createDeepSeekClient({
        apiKey,
        fetchImpl,
        timeoutMs,
        ...(options.model ? { model: options.model } : {})
      });
      // 10.1：模型输出事件在正式 streamPolicy 的 onItem 边界采集。无论底层 fetch
      // 是固定替身还是真机适配器，都会经过这里；不再读替身内部 state。
      const emittedEvents: PolicyOutputEvent[] = [];
      const generate = rawGenerate.streamPolicy
        ? {
            ...rawGenerate,
            streamPolicy: (
              input: Parameters<NonNullable<typeof rawGenerate.streamPolicy>>[0],
              onItem: Parameters<NonNullable<typeof rawGenerate.streamPolicy>>[1],
              signal: AbortSignal
            ) =>
              rawGenerate.streamPolicy!(
                input,
                (item) => {
                  const event: PolicyOutputEvent = { status: item.status };
                  if (item.status === 'answered' && item.faqId) event.faqId = item.faqId;
                  emittedEvents.push(event);
                  onItem(item);
                },
                signal
              )
          }
        : rawGenerate;
      const appConfig: ServerConfig = {
        chatMode: 'deepseek',
        deepseekApiKey: apiKey,
        policyAnswerChain: 'simplified',
        retrievalStrategy: 'rrf-rerank',
        rerankEnabled: true,
        directAnswer: { enabled: false },
        policyPreclassificationEnabled: false,
        databasePath: ':memory:'
      };
      const appOptions: BuildAppOptions = {
        config: appConfig,
        handoffClassifier: { classify: async () => 'policy' },
        generate,
        embeddingClient: embedding,
        rerankClient: rerank,
        observeRoute: (event: RetrievalObservation) => { routes.push(event); },
        tracer,
        rateLimit: { limit: 100_000, windowMs: 60_000 }
      };
      const app = buildApp(appOptions);

      const observation: PolicyObservation = {
        runMode: options.mode,
        status: 'invalid_structure',
        httpStatus: 0,
        quoteLocatable: false,
        generationCalls: 0,
        candidates: [],
        modelInputCandidates: [],
        outputEvents: [],
        finalSources: [],
        finalSourcesTraceable: false,
        generationObserved: false,
        modelInputObserved: false,
        validationDiagnostics: [],
        degraded: true
      };
      let upstreamCalls = 0;
      // 内存中保留最终出处的原文用于逐条核验，判分后只写布尔结论，不落原文。
      let responseSources: Array<{ id: string; excerpt: string }> = [];
      try {
        const http = await app.inject({
          method: 'POST',
          url: '/api/chat',
          headers: JSON_HEADERS,
          payload: { question }
        });
        observation.httpStatus = http.statusCode;
        // 上游异常被站内路由转成 502；按传输层记录的原因单列执行错误，不混入业务失败。
        if (http.statusCode >= 500) {
          observation.failure = options.upstreamFailure?.(sampleId) ?? transport.state.failureKind ?? 'upstream_error';
          observation.status = observation.failure;
        } else {
          const parsedResponse = chatResponseSchema.safeParse(http.json<unknown>());
          const response: ChatResponse | undefined = parsedResponse.success ? parsedResponse.data : undefined;
          observation.status = response?.status ?? `http_${http.statusCode}`;
          // 不保存被拦截的上游文本、错误、提示词或标注。复核附件不走原生结果通道。
          if (options.mode === 'real' && options.onReviewAnswer && http.statusCode === 200 &&
              sampleById.get(sampleId)?.question === question) {
            let text: string | undefined;
            if (response?.status === 'answered') text = response.answer;
            else if (response?.status === 'insufficient_evidence') text = response.message;
            if (text) options.onReviewAnswer(sampleId, redactReviewAnswer(text, apiKey));
          }
          let rawQuote: string | undefined;
          if (response?.status === 'answered') {
            observation.sourceId = response.source.id;
            observation.mode = response.mode;
            rawQuote = response.source.excerpt;
            // 10.1：顾客实际收到的全部出处取自最终 HTTP 响应（含多条款 sources），
            // 与模型输出事件分开；服务端已丢弃的引用不会回到这里。
            const sources = response.sources?.length ? response.sources : [response.source];
            observation.finalSources = sources.map((source) => source.id);
            responseSources = sources.map((source) => ({ id: source.id, excerpt: source.excerpt }));
            // 正文只在内存中判分，不写入输出；预期事实来自公开冻结集，不发给被测方。
            const frozen = sampleById.get(sampleId);
            if (frozen) {
              observation.keyFactsMatched = keyFactsMatched(frozen.expectation.keyFacts, response.answer);
            }
          }
          observation.quoteLocatable = quoteLocatable(observation.sourceId, rawQuote);
        }
      } catch (error) {
        observation.failure = failureFromError(error, options.upstreamFailure?.(sampleId) ?? transport.state.failureKind);
        observation.status = observation.failure;
      } finally {
        const upstreamAfter = options.upstreamCallCount?.(sampleId) ?? transport.state.calls;
        upstreamCalls = Math.max(0, upstreamAfter - upstreamBefore);
        observation.generationCalls = upstreamCalls;
        const route = routes.at(-1);
        const traced = capture.snapshot();
        // 检索候选取 trace 的 retrieval.candidates；实际入模只取 generation.answer，
        // 不用路由阶段的预选名单冒充生成器收到的证据。
        observation.candidates = [...(traced.retrievalCandidateIds ?? route?.candidates ?? [])];
        // 生产在发起网络调用前就通过 onCall 记录了准备名单；预算、目的地、模型和
        // 请求结构等守卫在发出前拒绝时，不能把这份名单当作实际入模。检索候选仍单列。
        // 10.6：没有任何实际上游调用（generationCalls=0）时，准备名单绝不等于入模；
        // invalid_request 被上游错误映射成 invalid_structure，单看失败码无法区分发送前后。
        const rejectedBeforeSend =
          (observation.failure !== undefined && PRE_SEND_FAILURES.has(observation.failure)) ||
          // 真机路径：没有任何上游调用就绝无入模；fixture 替身的调用计数口径不同，不套用此判据。
          (options.mode === 'real' && observation.generationCalls < 1);
        observation.modelInputCandidates = rejectedBeforeSend
          ? []
          : [...(traced.generation?.modelInputCandidateIds ?? [])];
        // 10.2：主出处之外也可能有有效补充条款。逐条核对最终出处既来自实际入模
        // 名单，又能在公开语料找到对应原文；任何一条不可追溯都不能算引用正确。
        const modelInput = new Set(observation.modelInputCandidates);
        observation.finalSourcesTraceable = responseSources.length > 0 &&
          responseSources.every((source) => modelInput.has(source.id) && quoteLocatable(source.id, source.excerpt));
        // 10.1：以正式 onItem 采集为准；真机路径替身 state 为空时不再丢事件。
        // 仅当该路径没有 streamPolicy（old 客户端）才回退替身 state，保持兼容。
        observation.outputEvents = emittedEvents.length
          ? emittedEvents.map((event) => ({ ...event }))
          : transport.state.outputEvents.map((event) => ({ ...event }));
        observation.generationObserved = !!traced.generation;
        observation.modelInputObserved = !rejectedBeforeSend && !!traced.generation?.modelInputCandidateIds;
        observation.generationStatus = traced.generation?.status;
        observation.generationReasonCode = traced.generation?.reasonCode;
        observation.validationProblem = traced.generation?.validationProblem;
        observation.validationDiagnostics = [...(traced.generation?.validationDiagnostics ?? [])];
        observation.evidenceDecision = traced.evidenceDecision;
        observation.route = route?.route;
        observation.degraded = route?.degraded ?? true;
        observation.evidenceReason = route?.reason;
        await app.close();
      }
      calls.set(sampleId, upstreamCalls);
      return { output: JSON.stringify(observation) };
    },
    callCounts: () => calls
  };
  return provider;
}

/** 从 Provider 输出严格校验回读安全观测值；判定仍一律来自 metadata.shopcare。 */
export function readObservation(output: string): PolicyObservation | undefined {
  try {
    const raw: unknown = JSON.parse(output);
    const parsed = z
      .object({
        runMode: z.enum(['fixture', 'real']).optional(),
        status: z.string(),
        httpStatus: z.number(),
        sourceId: z.string().optional(),
        finalSources: z.array(z.string()).optional(),
        finalSourcesTraceable: z.boolean(),
        mode: z.string().optional(),
        answer: z.string().optional(),
        evidenceQuote: z.string().optional(),
        keyFactsMatched: z.boolean().optional(),
        quoteLocatable: z.boolean(),
        generationCalls: z.number(),
        candidates: z.array(z.string()),
        modelInputCandidates: z.array(z.string()),
        outputEvents: z.array(
          z
            .object({
              status: z.enum(['answered', 'insufficient_evidence']),
              faqId: z.string().optional()
            })
            .strict()
        ),
        generationObserved: z.boolean(),
        modelInputObserved: z.boolean(),
        generationStatus: z.string().optional(),
        generationReasonCode: z.string().optional(),
        validationProblem: z.string().optional(),
        validationDiagnostics: z.array(z.string()),
        evidenceDecision: z
          .object({
            decision: z.string(),
            evidenceId: z.string().optional(),
            status: z.string().optional(),
            reasonCode: z.string().optional()
          })
          .strict()
          .optional(),
        route: z.string().optional(),
        degraded: z.boolean(),
        evidenceReason: z.string().optional(),
        failure: z.enum(POLICY_FAILURE_KINDS).optional()
      })
      .strict()
      .safeParse(raw);
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 每题唯一的政策业务断言：调用一次 gradePolicyObservation，把结构化结论写入
 * 原生 GradingResult 的 metadata.shopcare。报告、指标与门禁都从这里回读，
 * 不再解析输出或二次判分。reason 只供人读。
 */
export function policyAssertion(
  sample: FrozenPolicySample,
  mode?: 'fixture' | 'real'
): AssertionValueFunction {
  return (output: string): GradingResult => {
    const observation = readObservation(output);
    const score = gradePolicyObservation(sample, observation, mode);
    // 运行模式取本样本实际观测值；观测缺失时回退到套件声明值，二者都进入可核对元数据。
    const runMode = observation?.runMode ?? mode ?? 'fixture';
    return {
      pass: score.pass,
      score: score.score,
      reason: score.reason,
      metadata: { shopcare: shopcareMetadataOf(sample.sampleId, runMode, score) }
    };
  };
}
