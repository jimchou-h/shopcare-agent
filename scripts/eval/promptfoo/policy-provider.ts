import { z } from 'zod';
import type { ApiProvider, AssertionValueFunction, GradingResult } from 'promptfoo';
import { buildApp } from '../../../src/server/app.js';
import { DeepSeekError, createDeepSeekClient } from '../../../src/server/deepseek/client.js';
import { FAQ_CORPUS } from '../../../src/server/faq/corpus.js';
import type { ChatResponse } from '../../../src/shared/chat.js';
import { chatResponseSchema } from '../../../src/shared/chat.js';
import type { RetrievalObservation } from '../../../src/server/chat/retrieval-route.js';
import type { PolicyTraceObservation } from './policy-trace.js';
import type { PolicySample } from '../contracts.js';
import { diagnosePolicyOutcome } from '../diagnosis.js';
import { keyFactsMatched } from '../key-facts.js';
import type { FrozenPolicySample } from './dataset.js';
import { createPolicyTransport, type PolicyFixtures } from './policy-fixtures.js';
import { createPolicyEmbedding, createPolicyRerank } from './policy-retrieval.js';
import { createPolicyTracer } from './policy-trace.js';

const JSON_HEADERS = { host: 'eval.shopcare.test', origin: 'http://eval.shopcare.test' };

export const POLICY_FAILURE_KINDS = [
  'unmatched_fixture',
  'invalid_structure',
  'generation_timeout',
  'upstream_error',
  'no_generation',
  'guardrail_false_block',
  'citation_validation_failed',
  'false_answer',
  'answer_unexpected',
  'wrong_citation',
  'key_fact_missing',
  'recall_miss',
  'ranking_miss',
  'evidence_rejected',
  'not_in_model_input',
  'degraded_route',
  'budget_exhausted',
  'model_mismatch',
  'blocked_destination'
] as const;
export type PolicyFailureKind = (typeof POLICY_FAILURE_KINDS)[number];

export interface PolicyObservation {
  /** 端到端最终状态与出处。 */
  status: string;
  httpStatus: number;
  sourceId?: string;
  mode?: string;
  answer?: string;
  evidenceQuote?: string;
  quoteLocatable: boolean;
  generationCalls: number;
  /** 检索阶段候选，与生成入模分开记录。 */
  candidates: string[];
  /** 由 generation.answer 阶段观测到的实际入模 ID 与顺序。 */
  modelInputCandidates: string[];
  generationObserved: boolean;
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

export interface PolicyProviderOptions {
  fixtures: PolicyFixtures;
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
  callCounts(): ReadonlyMap<string, number>;
}

const providerVarsSchema = z
  .object({ sampleId: z.string().min(1), question: z.string().min(1) })
  .strict();

function failureFromError(error: unknown, transportFailure: PolicyFailureKind | undefined): PolicyFailureKind {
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
      const generate = createDeepSeekClient({
        apiKey,
        fetchImpl,
        timeoutMs,
        ...(options.model ? { model: options.model } : {})
      });
      const app = buildApp({
        config: {
          chatMode: 'deepseek',
          deepseekApiKey: apiKey,
          policyAnswerChain: 'simplified',
          retrievalStrategy: 'rrf-rerank',
          rerankEnabled: true,
          directAnswer: { enabled: false },
          policyPreclassificationEnabled: false,
          databasePath: ':memory:'
        } as never,
        handoffClassifier: { classify: async () => 'policy' },
        generate,
        embeddingClient: embedding,
        rerankClient: rerank,
        observeRoute: (event: RetrievalObservation) => { routes.push(event); },
        tracer,
        rateLimit: { limit: 100_000, windowMs: 60_000 }
      } as never);

      const observation: PolicyObservation = {
        status: 'invalid_structure',
        httpStatus: 0,
        quoteLocatable: false,
        generationCalls: 0,
        candidates: [],
        modelInputCandidates: [],
        generationObserved: false,
        modelInputObserved: false,
        validationDiagnostics: [],
        degraded: true
      };
      let upstreamCalls = 0;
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
          if (response?.status === 'answered') {
            observation.sourceId = response.source.id;
            observation.answer = response.answer;
            observation.evidenceQuote = response.source.excerpt;
            observation.mode = response.mode;
          }
          observation.quoteLocatable = quoteLocatable(observation.sourceId, observation.evidenceQuote);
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
        observation.modelInputCandidates = [...(traced.generation?.modelInputCandidateIds ?? [])];
        observation.generationObserved = !!traced.generation;
        observation.modelInputObserved = !!traced.generation?.modelInputCandidateIds;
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

function readObservation(output: string): PolicyObservation | undefined {
  try {
    const raw: unknown = JSON.parse(output);
    const parsed = z
      .object({
        status: z.string(),
        httpStatus: z.number(),
        sourceId: z.string().optional(),
        mode: z.string().optional(),
        answer: z.string().optional(),
        evidenceQuote: z.string().optional(),
        quoteLocatable: z.boolean(),
        generationCalls: z.number(),
        candidates: z.array(z.string()),
        modelInputCandidates: z.array(z.string()),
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

/** 判分主体。期望条款、关键事实与分组只进入这里，不随 vars 或 prompt 发给被测方。 */
function gradePolicy(sample: FrozenPolicySample, output: string): GradingResult {
    const rawOutput = String(output);
    const observed = readObservation(rawOutput);
    if (!observed) {
      return { pass: false, score: 0, reason: 'execution_error: 输出结构非法' };
    }
    if (observed.failure) {
      return { pass: false, score: 0, reason: `execution_error: ${observed.failure}` };
    }
    // 历史边界题只展示实际状态与出处，不并入有答案或无答案的正确率。
    if (sample.group === 'diagnosis') {
      return {
        pass: true,
        score: 0,
        reason: `needs_review: 实际状态 ${observed.status}，出处 ${observed.sourceId ?? 'none'}`
      };
    }

    const expectedAnswered = sample.expectation.response === 'answered';
    const expectedIds = sample.expectation.evidenceIds;
    const answer = observed.answer ?? '';
    const factsMatched = expectedAnswered ? keyFactsMatched(sample.expectation.keyFacts, answer) : true;
    const diagnosis = diagnosePolicyOutcome({
      expectAnswered: expectedAnswered,
      expectedIds,
      keyFacts: sample.expectation.keyFacts,
      status: observed.status,
      ...(observed.sourceId ? { evidenceId: observed.sourceId } : {}),
      candidates: observed.candidates,
      keyFactsMatched: factsMatched,
      ...(observed.evidenceReason ? { evidenceReason: observed.evidenceReason } : {})
    });

    const commonFailures: string[] = [];
    if (observed.httpStatus !== 200) commonFailures.push(`http_${observed.httpStatus}`);
    if (observed.generationCalls !== 1) commonFailures.push(`generation_calls=${observed.generationCalls}`);
    if (observed.degraded || observed.route !== 'rrf-rerank') commonFailures.push('degraded_route');

    if (!expectedAnswered) {
      if (observed.status !== 'insufficient_evidence' || observed.sourceId) {
        commonFailures.push('false_answer');
      }
      const reason = commonFailures.length ? `failed: ${commonFailures.join(';')}` : 'passed: 正确拒答';
      return { pass: commonFailures.length === 0, score: commonFailures.length ? 0 : 1, reason };
    }

    // 命中候选但未实际入模不能算正例；文献出处已核验也要核对生成器确实收到了目标。
    const targetInModelInput = expectedIds.some((id) => observed.modelInputCandidates.includes(id));
    if (!targetInModelInput) commonFailures.push('not_in_model_input');
    if (observed.mode !== 'generated') commonFailures.push(`mode=${observed.mode ?? 'none'}`);
    if (!observed.quoteLocatable) commonFailures.push('citation_validation_failed');
    if (diagnosis.failureCategory) commonFailures.push(diagnosis.reason ?? diagnosis.failureCategory);

    return {
      pass: commonFailures.length === 0,
      score: commonFailures.length ? 0 : 1,
      reason: commonFailures.length ? `failed: ${commonFailures.join(';')}` : 'passed: 证据入模且引用核验通过'
    };
}

export function policyAssertion(sample: FrozenPolicySample): AssertionValueFunction {
  return (output: string) => gradePolicy(sample, output);
}

/** 供 2.2 定向测试直接构造断言输入，避免复制判分逻辑。 */
export function scorePolicyObservation(
  sample: FrozenPolicySample,
  observation: PolicyObservation
): GradingResult {
  return gradePolicy(sample, JSON.stringify(observation));
}

export type PolicySampleExpectation = PolicySample['expectation'];
