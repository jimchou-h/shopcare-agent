import { z } from 'zod';
import { buildApp } from '../../../src/server/app.js';
import { ADDRESS_FLOW_MESSAGES } from '../../../src/server/address/messages.js';
import type { RetrievalObservation } from '../../../src/server/chat/retrieval-route.js';
import { DeepSeekError, multiGenerationItemSchema, type DeepSeekGenerator } from '../../../src/server/deepseek/client.js';
import { FAQ_CORPUS } from '../../../src/server/faq/corpus.js';
import { chatResponseSchema, type ChatResponse } from '../../../src/shared/chat.js';
import { keyFactsMatched } from '../key-facts.js';
import type { POLICY_REGRESSION_REASONS, PolicyRegressionCase } from './policy-regression-plan.js';
import { createPolicyEmbedding, createPolicyRerank } from './policy-retrieval.js';
import { createPolicyTracer } from './policy-trace.js';

export * from './policy-regression-plan.js';

const headers = { host: 'eval.shopcare.test', origin: 'http://eval.shopcare.test' };
const fixtureSchema = z.strictObject({
  intent: z.enum(['policy', 'exchange', 'address', 'return_request', 'handoff', 'order_query',
    'product_qa', 'product_policy_qa', 'clarify']).optional(),
  generation: z.union([multiGenerationItemSchema, z.array(multiGenerationItemSchema).min(1).max(32)]).optional()
});

export type PolicyRegressionFixture = z.infer<typeof fixtureSchema>;

export interface PolicyRegressionMetrics {
  rankingObserved?: boolean;
  hitAt5?: boolean;
  reciprocalRankAt5?: number;
  recallAt5?: number;
  modelInputObserved?: boolean;
  modelInputHit?: boolean;
  routingLoss?: boolean;
  validShortCircuit?: boolean;
  citationCorrect?: boolean;
  keyFactsMatched?: boolean;
  modelCorrectRefusal?: boolean;
  serviceBlockedModelAnswer?: boolean;
  falseRefusal?: boolean;
  noEvidenceFalseAnswer?: boolean;
  modelCalls: number;
  classificationCalls: number;
  generationCalls: number;
}

export interface PolicyRegressionResult {
  mode: 'offline-preset' | 'offline-fixture';
  status: 'passed' | 'failed' | 'error' | 'review';
  reason: typeof POLICY_REGRESSION_REASONS[number];
  metrics: PolicyRegressionMetrics;
}

/** 只对已校验的最终回复判分，离线和独立真机取证共用同一判据，不再触发模型。 */
export function grade(row: PolicyRegressionCase, response: ChatResponse, metrics: PolicyRegressionMetrics): Pick<PolicyRegressionResult, 'status' | 'reason'> {
  const expectation = row.expectation;
  if (expectation.status === 'address_without_session') {
    if (response.status !== 'address_flow' || !expectation.acceptableOutcomes.includes(response.outcome)) {
      return { status: 'failed', reason: 'unexpected_outcome' };
    }
    if (response.outcome === 'notice' && response.message !== ADDRESS_FLOW_MESSAGES.sessionRequired) {
      return { status: 'failed', reason: 'unexpected_outcome' };
    }
    if (!('message' in response) || !response.message || !keyFactsMatched([expectation.requiredMessageConcept], response.message)) {
      return { status: 'review', reason: 'message_unconfirmed' };
    }
    return { status: 'passed', reason: 'matched' };
  }
  if (expectation.status === 'insufficient_evidence') {
    metrics.noEvidenceFalseAnswer = response.status === 'answered';
  } else {
    metrics.falseRefusal = response.status === 'insufficient_evidence';
  }
  if (response.status !== expectation.status) return { status: 'failed', reason: 'unexpected_outcome' };
  if (response.status !== 'answered' || expectation.status !== 'answered') return { status: 'passed', reason: 'matched' };

  const sources = expectation.citationScope === 'primary' ? [response.source] : [response.source, ...response.sources ?? []];
  metrics.citationCorrect = sources.some((source) => expectation.evidenceIds.includes(source.id) &&
    FAQ_CORPUS.some((entry) => entry.id === source.id && entry.excerpt.includes(source.excerpt)));
  if (!metrics.citationCorrect) return { status: 'failed', reason: 'citation_mismatch' };

  // 旧判据按事实逐项接受备选短语。无法由原有判据证明的正文留给独立复核。
  metrics.keyFactsMatched = expectation.factAlternatives.length > 0 && expectation.factAlternatives.every((alternatives) =>
    alternatives.some((fact) => keyFactsMatched([fact], response.answer)));
  return metrics.keyFactsMatched ? { status: 'passed', reason: 'matched' } : { status: 'review', reason: 'facts_unconfirmed' };
}

/**
 * 每题在独立内存应用上调用真实聊天入口并判定一次。固定模型响应必须来自单独的可信夹具，
 * 缺省仅使用本地预置链路与公共语料。本函数只传出有限理由、模式和数值观测，不写任何报告。
 */
export async function executePolicyRegressionCase(row: PolicyRegressionCase, rawFixture?: unknown): Promise<PolicyRegressionResult> {
  const mode = rawFixture === undefined ? 'offline-preset' : 'offline-fixture';
  const metrics: PolicyRegressionMetrics = { modelCalls: 0, classificationCalls: 0, generationCalls: 0 };
  const fixture = fixtureSchema.optional().safeParse(rawFixture);
  if (!fixture.success) return { mode, metrics, status: 'error', reason: 'invalid_fixture' };

  const { tracer, capture } = createPolicyTracer();
  const embeddingClient = createPolicyEmbedding();
  const rerankClient = createPolicyRerank();
  let route: RetrievalObservation | undefined;
  let missingFixture = false;
  let modelAnswered = false;
  let modelRefused = false;
  const consumeFixture = () => {
    const generation = fixture.data?.generation;
    if (!generation) {
      missingFixture = true;
      throw new DeepSeekError('unavailable');
    }
    metrics.generationCalls += 1;
    return Array.isArray(generation) ? generation : [generation];
  };
  const generate: DeepSeekGenerator = {
    async generate() {
      const { id: _id, ...generation } = consumeFixture()[0]!;
      modelAnswered = generation.status === 'answered';
      modelRefused = generation.status === 'insufficient_evidence';
      return generation;
    },
    async streamPolicy(_input, onItem) {
      for (const generation of consumeFixture()) {
        modelAnswered ||= generation.status === 'answered';
        modelRefused ||= generation.status === 'insufficient_evidence';
        onItem(generation);
      }
      return undefined;
    }
  };

  try {
    const app = buildApp({
      config: {
        chatMode: fixture.data ? 'deepseek' : 'preset',
        databasePath: ':memory:', policyAnswerChain: 'simplified', retrievalStrategy: 'rrf-rerank',
        rerankEnabled: true, directAnswer: { enabled: true }
      },
      ...(fixture.data ? {
        generate,
        handoffClassifier: {
          async classify() {
            const intent = fixture.data?.intent;
            if (!intent) {
              missingFixture = true;
              throw new DeepSeekError('unavailable');
            }
            metrics.classificationCalls += 1;
            return intent;
          }
        }
      } : {}),
      ...(row.frozenAt === undefined ? {} : { now: () => row.frozenAt! }),
      tracer, embeddingClient, rerankClient,
      observeRoute: (event) => { route = event; }
    });
    try {
      const http = await app.inject({ method: 'POST', url: '/api/chat', headers, payload: { question: row.question } });
      const response = chatResponseSchema.safeParse(http.json<unknown>());
      const observed = capture.snapshot();
      const expected = row.expectation;
      metrics.modelCalls = metrics.classificationCalls + metrics.generationCalls;
      if (expected.status === 'answered') {
        const gold = new Set(expected.evidenceIds);
        metrics.rankingObserved = !!route && route.route === 'rrf-rerank' && rerankClient.calls.length > 0;
        if (metrics.rankingObserved && route) {
          const candidates = route.candidates.slice(0, 5);
          const first = candidates.findIndex((id) => gold.has(id));
          metrics.hitAt5 = first >= 0;
          metrics.reciprocalRankAt5 = first >= 0 ? 1 / (first + 1) : 0;
          metrics.recallAt5 = new Set(candidates.filter((id) => gold.has(id))).size / gold.size;
        }
        const modelInput = metrics.generationCalls > 0 ? observed.generation?.modelInputCandidateIds : undefined;
        metrics.modelInputObserved = modelInput !== undefined;
        if (modelInput) metrics.modelInputHit = modelInput.some((id) => gold.has(id));
        if (response.success && !missingFixture) {
          metrics.validShortCircuit = response.data.status === 'answered' && response.data.mode === 'direct';
          metrics.routingLoss = !route && !metrics.validShortCircuit;
        }
      }
      if ((modelAnswered || modelRefused) && response.success) {
        metrics.serviceBlockedModelAnswer = modelAnswered && response.data.status !== 'answered';
        if (expected.status === 'insufficient_evidence') metrics.modelCorrectRefusal = modelRefused && !modelAnswered;
      }
      if (missingFixture) return { mode, metrics, status: 'error', reason: 'missing_fixture' };
      if (http.statusCode !== 200 || !response.success) return { mode, metrics, status: 'error', reason: 'request_error' };
      return { mode, metrics, ...grade(row, response.data, metrics) };
    } finally {
      await app.close();
    }
  } catch {
    return { mode, metrics, status: 'error', reason: missingFixture ? 'missing_fixture' : 'request_error' };
  }
}
