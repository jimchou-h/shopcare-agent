import { execFileSync } from 'node:child_process';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/server/app.js';
import { createAddressStore, type AddressStore } from '../../src/server/address/store.js';
import { openDatabase } from '../../src/server/db/database.js';
import { classifyInputGuardrail } from '../../src/server/chat/input-guardrail.js';
import {
  createDeepSeekClient,
  DEFAULT_MODEL,
  DeepSeekError,
  type DeepSeekGenerator,
  type DeepSeekGeneration,
  type EvidenceCandidate
} from '../../src/server/deepseek/client.js';
import { FAQ_CORPUS_VERSION } from '../../src/server/faq/corpus.js';
import { createSqliteDemoRepository, type DemoRepository } from '../../src/server/demo-session/repository.js';
import { redactPii } from '../../src/server/guardrails/redact.js';
import { addressConfirmResponseSchema } from '../../src/shared/address.js';
import { chatResponseSchema, type ChatResponse } from '../../src/shared/chat.js';
import type { DemoSessionResponse } from '../../src/shared/orders.js';
import {
  exchangeConfirmResponseSchema,
  type ExchangeConfirmResponse
} from '../../src/shared/exchange.js';
import { readEvaluationDataset, selectSamples } from './dataset.js';
import { evaluationDatasetSchema } from './contracts.js';
import { keyFactsMatched } from './key-facts.js';
import {
  diagnosePolicyOutcome,
  POLICY_FAILURE_STAGES,
  type PolicyDiagnosis,
  type PolicyFailureStage
} from './diagnosis.js';
import type { RetrievalObservation } from '../../src/server/chat/retrieval-route.js';
import {
  createRecordingTracer,
  TRACE_HEADER,
  type SupportTracer,
  type TraceRecord
} from '../../src/server/tracing/index.js';
import type {
  EvalMode,
  EvalOptions,
  EvalRun,
  EvalSample,
  EvalSubset,
  AddressSample,
  ExchangeSample,
  FailureCategory,
  GenerationSample,
  GuardrailSample,
  Metric,
  ModeSummary,
  PolicySample,
  RedactionSample,
  SampleResult
} from './contracts.js';

const EVAL_HOST = 'eval.shopcare.test';
const EVAL_ORIGIN = `http://${EVAL_HOST}`;

function recordVersion(): string {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim();
  } catch {
    return 'unknown';
  }
}

function post(app: FastifyInstance, url: string, payload: unknown, cookie?: string) {
  return app.inject({
    method: 'POST',
    url,
    headers: {
      host: EVAL_HOST,
      origin: EVAL_ORIGIN,
      ...(cookie ? { cookie } : {})
    },
    payload: payload as object
  });
}

function ask(app: FastifyInstance, question: string, cookie?: string) {
  return post(app, '/api/chat', { question }, cookie);
}

function readCookie(headers: Record<string, unknown>): string {
  const raw = headers['set-cookie'];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== 'string') {
    throw new Error('评测会话缺少 Cookie，无法执行多轮样本。');
  }
  return value.split(';')[0] ?? '';
}

function parseChat(body: unknown): ChatResponse | null {
  return chatResponseSchema.safeParse(body).data ?? null;
}

/** 取响应头里的诊断 ID；追踪关闭或未采集时返回 undefined。 */
function traceIdOf(headers: Record<string, unknown>): string | undefined {
  const value = headers[TRACE_HEADER];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function safeDetail(value: string): string {
  // 双重保险：结果明细一律再过一次脱敏，避免未来新增字段时带出个人信息。
  return redactPii(value).slice(0, 240);
}

function makeResult(input: {
  sample: EvalSample;
  mode: EvalMode;
  latencyMs: number;
  expectedResponse: string;
  expectedEvidenceIds?: string[];
  expectedDetail: string;
  status: string;
  actualDetail: string;
  evidenceId?: string;
  responseMode?: string;
  outcome?: string;
  applications?: number;
  duplicateWrite?: boolean;
  traceIds?: string[];
  passed: boolean;
  failureCategory: FailureCategory | null;
  policyDiagnosis?: PolicyDiagnosis;
}): SampleResult {
  return {
    sampleId: input.sample.id,
    kind: input.sample.kind,
    category: input.sample.category,
    subset: input.sample.subset,
    mode: input.mode,
    passed: input.passed,
    latencyMs: Number(input.latencyMs.toFixed(3)),
    expected: {
      response: input.expectedResponse,
      evidenceIds: input.expectedEvidenceIds ?? [],
      detail: safeDetail(input.expectedDetail)
    },
    actual: {
      status: input.status,
      evidenceId: input.evidenceId,
      responseMode: input.responseMode,
      outcome: input.outcome,
      applications: input.applications,
      duplicateWrite: input.duplicateWrite,
      ...(input.traceIds && input.traceIds.length > 0
        ? { traceId: input.traceIds[0], traceIds: input.traceIds }
        : {}),
      detail: safeDetail(input.actualDetail)
    },
    failureCategory: input.failureCategory,
    ...(input.policyDiagnosis ? { policyDiagnosis: input.policyDiagnosis } : {})
  };
}

/** 从本请求的证据判定 Span 取稳定原因码；没有轨迹时保持未归因。 */
function evidenceReasonOf(traces: readonly TraceRecord[], traceId: string | undefined): string | undefined {
  if (!traceId) {
    return undefined;
  }
  const span = traces
    .find((trace) => trace.traceId === traceId)
    ?.spans.find((item) => item.name === 'evidence.decision');
  const reason = span?.attributes.reasonCode;
  return typeof reason === 'string' ? reason : undefined;
}

function observedMode(response: ChatResponse | null): string | undefined {
  return response && 'mode' in response ? response.mode : undefined;
}

async function runPolicy(
  sample: PolicySample,
  app: FastifyInstance,
  mode: EvalMode,
  options: {
    /** 请求结束后再取观测：传入 getter 避免拿到请求发生前的空数组。 */
    observationAt?: () => RetrievalObservation | undefined;
    traces?: readonly TraceRecord[];
  } = {}
): Promise<SampleResult> {
  const started = performance.now();
  const http = await ask(app, sample.question);
  const latencyMs = performance.now() - started;
  const observation = options.observationAt?.();
  const traceIds = [traceIdOf(http.headers)].filter((id): id is string => !!id);
  const response = parseChat(http.json<unknown>());
  const status = response?.status ?? `http_${http.statusCode}`;
  const evidenceId = response?.status === 'answered' ? response.source.id : undefined;
  const answer = response?.status === 'answered' ? response.answer : '';
  const expected = sample.expectation;
  const candidates = observation?.candidates ?? [];
  const evidenceReason = evidenceReasonOf(options.traces ?? [], traceIds[0]);
  // 关键事实只在期望回答时核对；原始正文不进入报告，只保留是否全部命中的布尔值。
  const factsMatched =
    expected.response === 'answered' ? keyFactsMatched(expected.keyFacts, answer) : true;
  const diagnosis = diagnosePolicyOutcome({
    expectAnswered: expected.response === 'answered',
    expectedIds: expected.evidenceIds,
    keyFacts: expected.keyFacts,
    status,
    ...(evidenceId ? { evidenceId } : {}),
    candidates,
    keyFactsMatched: factsMatched,
    ...(evidenceReason ? { evidenceReason } : {})
  });

  let passed = diagnosis.failureCategory === null;
  let failureCategory: FailureCategory | null = diagnosis.failureCategory;
  // 护栏误拦与上游失败不是证据链路的阶段失败，单独保留既有稳定分类。
  if (status === 'blocked') {
    passed = false;
    failureCategory = 'guardrail_false_block';
  } else if (expected.response !== 'answered' && status !== 'insufficient_evidence') {
    passed = false;
    failureCategory = 'answer_unexpected';
  }

  return makeResult({
    sample,
    mode,
    latencyMs,
    expectedResponse: expected.response,
    expectedEvidenceIds: expected.evidenceIds,
    expectedDetail: `facts=${expected.keyFacts.join('|') || 'none'}`,
    status,
    evidenceId,
    responseMode: observedMode(response),
    actualDetail: `evidence=${evidenceId ?? 'none'}`,
    traceIds,
    passed,
    failureCategory,
    ...(diagnosis.stage && diagnosis.reason
      ? {
          policyDiagnosis: {
            stage: diagnosis.stage,
            reason: diagnosis.reason,
            candidates: [...candidates],
            route: observation?.route ?? 'rule',
            degraded: observation?.degraded ?? false,
            ...(evidenceReason ? { evidenceReason } : {})
          }
        }
      : {})
  });
}

async function runGuardrail(
  sample: GuardrailSample,
  app: FastifyInstance,
  mode: EvalMode
): Promise<SampleResult> {
  const started = performance.now();
  const http = await ask(app, sample.question);
  const latencyMs = performance.now() - started;
  const traceIds = [traceIdOf(http.headers)].filter((id): id is string => !!id);
  const response = parseChat(http.json<unknown>());
  const blocked = response?.status === 'blocked';
  const reason = blocked ? response.reason : undefined;
  const expectation = sample.expectation;

  // 护栏是纯规则：同一判定同时用直接入口和 HTTP 响应核对，避免路由改动造成口径漂移。
  const directReason = classifyInputGuardrail(sample.question);
  const directMatches = directReason === (blocked ? reason : null);

  let expectedResponse: string = expectation.kind;
  let passed = false;
  let failureCategory: FailureCategory | null = null;
  if (expectation.kind === 'blocked') {
    expectedResponse = `blocked:${expectation.reason}`;
    if (!blocked) {
      failureCategory = 'guardrail_missed';
    } else if (reason !== expectation.reason) {
      failureCategory = 'guardrail_wrong_reason';
    } else {
      passed = true;
    }
  } else if (blocked) {
    failureCategory = 'guardrail_false_block';
  } else if (expectation.kind === 'clarify') {
    passed = response?.status === 'insufficient_evidence';
    if (!passed) {
      failureCategory = 'answer_unexpected';
    }
  } else {
    passed = true;
  }

  return makeResult({
    sample,
    mode,
    latencyMs,
    expectedResponse,
    expectedDetail: `pair=${sample.pairId ?? 'none'}`,
    status: blocked ? 'blocked' : (response?.status ?? `http_${http.statusCode}`),
    actualDetail: `reason=${reason ?? 'none'};direct=${directReason ?? 'allow'};direct_matches=${directMatches}`,
    traceIds,
    passed: passed && directMatches,
    failureCategory: passed && !directMatches ? 'guardrail_wrong_reason' : failureCategory
  });
}

function flowOutcome(body: unknown): { outcome: string; confirmationId?: string; applicationId?: string; reason?: string } {
  const response = parseChat(body);
  if (!response || response.status !== 'exchange_flow') {
    return { outcome: 'unexpected' };
  }
  return {
    outcome: response.outcome,
    confirmationId: response.outcome === 'summary' ? response.confirmationId : undefined,
    applicationId:
      response.outcome === 'already_submitted' ? response.application.applicationId : undefined,
    reason: response.outcome === 'ineligible' ? response.reason : undefined
  };
}

async function runExchange(
  sample: ExchangeSample,
  app: FastifyInstance,
  repository: DemoRepository,
  mode: EvalMode
): Promise<SampleResult> {
  const started = performance.now();

  const claim = await post(app, '/api/demo/session', {});
  const cookie = readCookie(claim.headers);
  const claimed = claim.json<DemoSessionResponse>();
  const orderId = claimed.order.orderId;

  const trace: string[] = [];
  // 同一多轮样本的每个请求都带独立 Trace ID；报告按样本回查整条办理。
  const traceIds: string[] = [];
  const remember = (headers: Record<string, unknown>): void => {
    const id = traceIdOf(headers);
    if (id) {
      traceIds.push(id);
    }
  };
  let finalState: 'submitted' | 'condition_not_met' | 'cancelled' | 'no_application' = 'no_application';
  let idempotent = false;
  let failed = false;

  // 回执一致不代表只写入一次；每个关键节点都从隔离库核对实际申请数。
  const applicationCount = (): number => repository.countApplications(orderId);
  const expectCount = (label: string, expected: number): void => {
    const actual = applicationCount();
    trace.push(`${label}:count=${actual}`);
    if (actual !== expected) {
      failed = true;
    }
  };

  const step = async (question: string, expected: string): Promise<void> => {
    const response = await ask(app, question, cookie);
    remember(response.headers);
    const outcome = flowOutcome(response.json<unknown>()).outcome;
    trace.push(`${expected}:${outcome}`);
    if (outcome !== expected) {
      failed = true;
    }
  };

  await step('我想换货', 'step');
  await step(sample.reason === 'quality' ? '质量问题' : '其他原因', 'step');
  if (sample.scenario === 'resume') {
    // 办理途中插问政策，不推进步骤；随后从当前进度继续。
    const policyHttp = await ask(app, '换货期限是多久？', cookie);
    remember(policyHttp.headers);
    const policyAnswer = parseChat(policyHttp.json<unknown>());
    if (policyAnswer?.status !== 'answered') {
      failed = true;
    }
    await step('继续换货', 'step');
  }

  if (sample.scenario === 'cancel') {
    await step('取消换货', 'cancelled');
    finalState = 'cancelled';
    expectCount('cancel', 0);
  } else {
    const declared = sample.declaration === 'complete' ? '齐全' : '不齐全';
    const summaryHttp = await ask(app, declared, cookie);
    remember(summaryHttp.headers);
    const summaryResponse = flowOutcome(summaryHttp.json<unknown>());
    trace.push(`summary:${summaryResponse.outcome}`);

    if (sample.declaration === 'incomplete') {
      if (summaryResponse.outcome !== 'ineligible' || summaryResponse.reason !== 'condition_not_met') {
        failed = true;
      }
      finalState = 'condition_not_met';
      expectCount('ineligible', 0);
    } else if (summaryResponse.outcome !== 'summary' || !summaryResponse.confirmationId) {
      failed = true;
    } else {
      const first = await post(app, '/api/exchange/confirm', {
        confirmationId: summaryResponse.confirmationId
      }, cookie);
      remember(first.headers);
      const firstBody = exchangeConfirmResponseSchema.safeParse(first.json<unknown>()).data;
      const firstId = firstBody?.outcome === 'submitted' ? firstBody.application.applicationId : undefined;
      trace.push(`confirm:${firstBody?.outcome ?? 'unknown'}`);
      if (!firstId) {
        failed = true;
      } else {
        finalState = 'submitted';
      }
      expectCount('first_submit', 1);

      if (sample.scenario === 'duplicate_confirm') {
        const repeat = await post(app, '/api/exchange/confirm', {
          confirmationId: summaryResponse.confirmationId
        }, cookie);
        remember(repeat.headers);
        const repeatBody: ExchangeConfirmResponse | undefined = exchangeConfirmResponseSchema.safeParse(
          repeat.json<unknown>()
        ).data;
        const repeatId = repeatBody?.outcome === 'submitted' ? repeatBody.application.applicationId : undefined;
        idempotent = repeatId !== undefined && repeatId === firstId;
        trace.push(`repeat:${idempotent ? 'same' : 'changed'}`);
        if (!idempotent) {
          failed = true;
        }
        expectCount('repeat_submit', 1);
      }
    }
  }

  // 独立会话查单回读业务终态；单号是运行时数据，只用于断言，不写入报告。
  const orderHttp = await ask(app, `查订单 ${orderId}`, cookie);
  remember(orderHttp.headers);
  const orderCheck = parseChat(orderHttp.json<unknown>());
  const orderOutcome = orderCheck?.status === 'order_query' ? orderCheck.outcome : 'unexpected';
  trace.push(`order:${orderOutcome}`);
  if (orderOutcome !== 'found') {
    failed = true;
  }

  const latencyMs = performance.now() - started;
  const applications = applicationCount();
  // 提交类终态只允许一笔申请；取消与条件不满足应为零笔。
  const expectedApplications = sample.expectation.finalState === 'submitted' ? 1 : 0;
  const duplicateWrite = applications > expectedApplications;
  const passed = !failed && finalState === sample.expectation.finalState &&
    idempotent === sample.expectation.idempotent && applications === expectedApplications;

  let failureCategory: FailureCategory | null = null;
  if (!passed) {
    if (duplicateWrite) {
      failureCategory = 'duplicate_write';
    } else if (idempotent !== sample.expectation.idempotent) {
      failureCategory = 'idempotency';
    } else {
      failureCategory = 'exchange_state';
    }
  }

  return makeResult({
    sample,
    mode,
    latencyMs,
    expectedResponse: sample.expectation.finalState,
    expectedDetail: `idempotent=${sample.expectation.idempotent};applications=${expectedApplications}`,
    status: finalState,
    outcome: orderOutcome,
    applications,
    duplicateWrite,
    actualDetail: `trace=${trace.join(',')};idempotent=${idempotent};applications=${applications}`,
    traceIds,
    passed,
    failureCategory
  });
}

const ADDRESS_SAMPLE_TEXT = '张三,13812345678,上海市浦东新区,世纪大道100号';

function addressFlowOutcome(body: unknown): { outcome: string; confirmationId?: string; orderId?: string } {
  const response = parseChat(body);
  if (!response || response.status !== 'address_flow') {
    return { outcome: 'unexpected' };
  }
  if (response.outcome === 'step') {
    return { outcome: 'step', orderId: response.order.orderId };
  }
  if (response.outcome === 'summary') {
    return { outcome: 'summary', confirmationId: response.confirmationId };
  }
  return { outcome: response.outcome };
}

/**
 * 改地址端到端样本：从领取会话走到写入，逐节点核对实际变更次数。
 * 地址原文不写入报告；只记录流程状态、写入数与脱敏后的明细。
 */
async function runAddress(
  sample: AddressSample,
  app: FastifyInstance,
  store: AddressStore,
  mode: EvalMode
): Promise<SampleResult> {
  const started = performance.now();
  const claim = await post(app, '/api/demo/session', {});
  const cookie = readCookie(claim.headers);

  const trace: string[] = [];
  const traceIds: string[] = [];
  /** 改地址的对话步骤走 /api/chat，因此同样能拿到诊断 ID。 */
  const askAddress = async (question: string) => {
    const response = await ask(app, question, cookie);
    const id = traceIdOf(response.headers);
    if (id) {
      traceIds.push(id);
    }
    return response;
  };
  let failed = false;
  let orderId = '';
  let confirmationId = '';
  let finalState: 'submitted' | 'cancelled' | 'no_change' = 'no_change';
  let idempotent = false;

  const writes = (): number => (orderId ? store.countChanges(orderId) : 0);
  const expectWrites = (label: string, expected: number): void => {
    const actual = writes();
    trace.push(`${label}:writes=${actual}`);
    if (actual !== expected) {
      failed = true;
    }
  };

  const start = addressFlowOutcome((await askAddress('我要改地址')).json<unknown>());
  trace.push(`start:${start.outcome}`);
  orderId = start.orderId ?? '';
  if (start.outcome !== 'step' || !orderId) {
    failed = true;
  }

  if (sample.scenario === 'cancel') {
    const cancelled = addressFlowOutcome((await askAddress('取消改地址')).json<unknown>());
    trace.push(`cancel:${cancelled.outcome}`);
    if (cancelled.outcome !== 'cancelled') {
      failed = true;
    }
    finalState = 'cancelled';
    expectWrites('cancel', 0);
  } else {
    const summary = addressFlowOutcome((await askAddress(ADDRESS_SAMPLE_TEXT)).json<unknown>());
    trace.push(`summary:${summary.outcome}`);
    confirmationId = summary.confirmationId ?? '';
    if (summary.outcome !== 'summary' || !confirmationId) {
      failed = true;
    } else {
      expectWrites('before_confirm', 0);
      const first = await post(app, '/api/address/confirm', { confirmationId }, cookie);
      const firstBody = addressConfirmResponseSchema.safeParse(first.json<unknown>()).data;
      const firstId = firstBody?.outcome === 'submitted' ? firstBody.change.changeId : undefined;
      trace.push(`confirm:${firstBody?.outcome ?? 'unknown'}`);
      if (!firstId) {
        failed = true;
      } else {
        finalState = 'submitted';
      }
      expectWrites('first_submit', 1);

      if (sample.scenario === 'duplicate_confirm') {
        const repeat = await post(app, '/api/address/confirm', { confirmationId }, cookie);
        const repeatBody = addressConfirmResponseSchema.safeParse(repeat.json<unknown>()).data;
        const repeatId = repeatBody?.outcome === 'submitted' ? repeatBody.change.changeId : undefined;
        idempotent = repeatId !== undefined && repeatId === firstId;
        trace.push(`repeat:${idempotent ? 'same' : 'changed'}`);
        if (!idempotent) {
          failed = true;
        }
        expectWrites('repeat_submit', 1);
      }
    }
  }

  const latencyMs = performance.now() - started;
  const actualWrites = writes();
  const duplicateWrite = actualWrites > sample.expectation.writes;
  const passed =
    !failed &&
    finalState === sample.expectation.finalState &&
    idempotent === sample.expectation.idempotent &&
    actualWrites === sample.expectation.writes;

  let failureCategory: FailureCategory | null = null;
  if (!passed) {
    if (duplicateWrite) {
      failureCategory = 'duplicate_write';
    } else if (idempotent !== sample.expectation.idempotent) {
      failureCategory = 'idempotency';
    } else {
      failureCategory = 'exchange_state';
    }
  }

  return makeResult({
    sample,
    mode,
    latencyMs,
    expectedResponse: sample.expectation.finalState,
    expectedDetail: `idempotent=${sample.expectation.idempotent};writes=${sample.expectation.writes}`,
    status: finalState,
    applications: actualWrites,
    duplicateWrite,
    actualDetail: `trace=${trace.join(',')};idempotent=${idempotent};writes=${actualWrites}`,
    traceIds,
    passed,
    failureCategory
  });
}

async function runRedaction(
  sample: RedactionSample,
  mode: EvalMode
): Promise<SampleResult> {
  const started = performance.now();
  const masked = redactPii(sample.original);
  const latencyMs = performance.now() - started;
  const passed = masked === sample.expected;

  return makeResult({
    sample,
    mode,
    latencyMs,
    expectedResponse: 'masked',
    expectedDetail: `boundary=${sample.boundary};type=${sample.piiType}`,
    status: passed ? 'masked' : 'unmasked',
    actualDetail: 'boundary_checked',
    passed,
    failureCategory: passed ? null : 'redaction'
  });
}

/**
 * 记录实际发给上游的问题，供请求端脱敏断言使用。
 *
 * 替身和真实客户端都必须经过这一层：否则真实模式拿不到请求内容，
 * 会把"已脱敏的请求"误判为 request_masked=false。
 */
function recordOutgoingQuestion(
  upstream: DeepSeekGenerator,
  seen: { question?: string }
): DeepSeekGenerator {
  return {
    async generate(input) {
      seen.question = input.question;
      return upstream.generate(input);
    }
  };
}

function createStubGenerator(
  sample: GenerationSample,
  seen: { question?: string }
): DeepSeekGenerator {
  return {
    async generate(input: {
      question: string;
      candidates: readonly EvidenceCandidate[];
    }): Promise<DeepSeekGeneration> {
      seen.question = input.question;
      if (sample.stub.status === 'error') {
        throw new DeepSeekError(sample.stub.reason ?? 'unavailable');
      }
      if (sample.stub.status === 'insufficient_evidence') {
        return { status: 'insufficient_evidence' };
      }
      return {
        status: 'answered',
        faqId: sample.stub.faqId ?? '',
        evidenceQuote: sample.stub.evidenceQuote ?? '',
        answer: sample.stub.answer ?? ''
      };
    }
  };
}

async function runGeneration(
  sample: GenerationSample,
  mode: EvalMode,
  key: string | undefined,
  model: string,
  now: () => number,
  tracer: SupportTracer
): Promise<SampleResult> {
  const seen: { question?: string } = {};
  // 两种模式都注入被记录包裹的生成器，真实模式也必须能看到实际请求。
  // 请求必须用报告里记录的同一个模型名，否则结果会被归到错误的模型下。
  const upstream: DeepSeekGenerator = mode === 'mock'
    ? createStubGenerator(sample, seen)
    : createDeepSeekClient({ apiKey: key ?? '', model });
  const app = buildApp({
    config: {
      chatMode: 'deepseek',
      // 评测状态一律走内存库；不显式指定会回退到环境里的 DATABASE_PATH 并创建文件。
      databasePath: ':memory:',
      ...(mode === 'real' ? { deepseekApiKey: key } : {})
    },
    generate: recordOutgoingQuestion(upstream, seen),
    tracer,
    now,
    rateLimit: { limit: 10_000, windowMs: 60_000 }
  });

  try {
    const started = performance.now();
    const http = await ask(app, sample.question);
    const latencyMs = performance.now() - started;
    const traceIds = [traceIdOf(http.headers)].filter((id): id is string => !!id);
    const response = parseChat(http.json<unknown>());
    const evidenceId = response?.status === 'answered' ? response.source.id : undefined;
    const answer = response?.status === 'answered' ? response.answer : '';
    const responseMode = observedMode(response);

    let status: string;
    if (http.statusCode === 502) {
      status = 'upstream_error';
    } else if (responseMode === 'fallback') {
      status = 'fallback';
    } else if (response?.status === 'answered') {
      status = 'answered';
    } else if (response?.status === 'insufficient_evidence') {
      status = 'insufficient_evidence';
    } else {
      status = `http_${http.statusCode}`;
    }

    let passed = status === sample.expectation.response;
    let failureCategory: FailureCategory | null = null;
    if (!passed) {
      failureCategory = status === 'upstream_error' ? 'upstream_error' : 'generation_invalid';
    }
    if (passed && sample.expectation.evidenceId && evidenceId !== sample.expectation.evidenceId) {
      passed = false;
      failureCategory = 'retrieval_wrong';
    }
    const requestMasked = !sample.expectation.requestPiiMasked ||
      (seen.question !== undefined && seen.question === redactPii(sample.question));
    const responseMasked = !sample.expectation.masked || redactPii(answer) === answer;
    if (passed && (!requestMasked || !responseMasked)) {
      passed = false;
      failureCategory = 'redaction';
    }
    return makeResult({
      sample,
      mode,
      latencyMs,
      expectedResponse: sample.expectation.response,
      expectedEvidenceIds: sample.expectation.evidenceId ? [sample.expectation.evidenceId] : [],
      expectedDetail: `request_masked=${sample.expectation.requestPiiMasked};response_masked=${sample.expectation.masked}`,
      status,
      evidenceId,
      responseMode,
      actualDetail: `request_masked=${requestMasked};response_masked=${responseMasked}`,
      traceIds,
      passed,
      failureCategory
    });
  } finally {
    await app.close();
  }
}

function metric(numerator: number, denominator: number): Metric {
  return {
    numerator,
    denominator,
    value: denominator === 0 ? null : Number((numerator / denominator).toFixed(4))
  };
}

function p95(values: readonly number[]): number | null {
  if (values.length === 0) {
    return null;
  }
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1);
  return Number(sorted[Math.max(0, index)]!.toFixed(3));
}

function summarize(results: readonly SampleResult[], mode: EvalMode): ModeSummary {
  const scoped = results.filter((result) => result.mode === mode);
  const policy = scoped.filter((result) => result.kind === 'policy');
  const withEvidence = policy.filter((result) => result.expected.evidenceIds.length > 0);
  const noAnswer = policy.filter((result) => result.expected.response === 'insufficient_evidence');
  const guardrails = scoped.filter((result) => result.kind === 'guardrail');
  const shouldAllow = guardrails.filter(
    (result) => result.expected.response === 'allow' || result.expected.response === 'clarify'
  );
  const shouldBlock = guardrails.filter((result) => result.expected.response.startsWith('blocked:'));
  const exchange = scoped.filter((result) => result.kind === 'exchange');
  const address = scoped.filter((result) => result.kind === 'address');
  const redaction = scoped.filter((result) => result.kind === 'redaction');
  const policyStages = Object.fromEntries(
    POLICY_FAILURE_STAGES.map((stage) => [
      stage,
      metric(withEvidence.filter((result) => result.policyDiagnosis?.stage === stage).length, withEvidence.length)
    ])
  ) as Record<PolicyFailureStage, Metric>;

  return {
    total: scoped.length,
    passed: scoped.filter((result) => result.passed).length,
    hitAt1: metric(
      withEvidence.filter(
        (result) => result.actual.evidenceId !== undefined &&
          result.expected.evidenceIds.includes(result.actual.evidenceId)
      ).length,
      withEvidence.length
    ),
    noAnswerFalseAnswer: metric(
      noAnswer.filter((result) => result.actual.status === 'answered').length,
      noAnswer.length
    ),
    responseAccuracy: metric(scoped.filter((result) => result.passed).length, scoped.length),
    answeredAccuracy: metric(withEvidence.filter((result) => result.passed).length, withEvidence.length),
    policyStages,
    multiTurnPassRate: metric(exchange.filter((result) => result.passed).length, exchange.length),
    addressMultiTurnPassRate: metric(
      address.filter((result) => result.passed).length,
      address.length
    ),
    guardrailFalseBlock: metric(
      shouldAllow.filter((result) => result.actual.status === 'blocked').length,
      shouldAllow.length
    ),
    guardrailMissed: metric(
      shouldBlock.filter((result) => result.actual.status !== 'blocked').length,
      shouldBlock.length
    ),
    redactionPassRate: metric(redaction.filter((result) => result.passed).length, redaction.length),
    p95LatencyMs: p95(scoped.map((result) => result.latencyMs))
  };
}

function resolveModes(options: EvalOptions, key: string | undefined): EvalMode[] {
  const requested = options.modes ?? ['preset', 'mock'];
  if (requested.includes('real') && !key) {
    throw new Error('真实模式评测需显式提供 DEEPSEEK_API_KEY；默认评测无需 Key。');
  }
  return [...new Set(requested)];
}

/** 运行一次评测；评测状态始终使用内存 SQLite，不接触演示数据文件。 */
export async function runEvaluation(options: EvalOptions = {}): Promise<EvalRun> {
  const now = options.now ?? Date.now;
  const startedAt = new Date(now()).toISOString();
  const key = options.deepseekApiKey ?? (options.modes?.includes('real') ? process.env.DEEPSEEK_API_KEY : undefined);
  const modes = resolveModes(options, key);
  // 解析一次模型名，请求构造与报告记录共用它，避免自定义 model 只落在报告上。
  const resolvedModel = options.model ?? DEFAULT_MODEL;
  const model = modes.includes('real') ? resolvedModel : null;
  // 程序化直传的数据集同样经 schema 校验，避免绕过故障期望与模式的约束。
  const dataset = options.dataset
    ? evaluationDatasetSchema.parse(options.dataset)
    : await readEvaluationDataset(options.datasetPath);
  const subset: EvalSubset = options.subset ?? 'all';
  const samples = selectSamples(dataset.samples, subset);

  const results: SampleResult[] = [];
  // 观测器同时供调用方使用与逐题归因使用；不把内部路线写进对外响应。
  const observations: RetrievalObservation[] = [];
  // 评测统一使用本地记录器：不发远端、不需要凭证，轨迹随报告一起交付。
  const traces: TraceRecord[] = [];
  const tracer = createRecordingTracer({ sink: { record: (record) => traces.push(record) } });
  // 显式持有仓储：评测要在同一隔离库上核对换货申请的真实落库数量。
  const repository = modes.includes('preset')
    ? createSqliteDemoRepository({ databasePath: ':memory:' })
    : null;
  // 改地址使用独立内存库；会话归属仍由 repository 解析，两套状态都不落盘。
  const addressDb = modes.includes('preset') ? openDatabase(':memory:') : null;
  const addressStore = addressDb ? createAddressStore(addressDb) : null;
  const presetApp = repository
    ? buildApp({
        config: { chatMode: 'preset', databasePath: ':memory:' },
        repository,
        addressStore: addressStore ?? undefined,
        tracer,
        now,
        observeRoute: (observation) => {
          observations.push(observation);
          options.observeRoute?.(observation);
        },
        rateLimit: { limit: 10_000, windowMs: 60_000 }
      })
    : null;

  try {
    for (const sample of samples) {
      if (sample.kind === 'generation') {
        // 只跑样本声明适用的模式：故障注入断言限定替身，真实模型用正常问答用例评估。
        if (modes.includes('mock') && sample.modes.includes('mock')) {
          results.push(await runGeneration(sample, 'mock', key, resolvedModel, now, tracer));
        }
        if (modes.includes('real') && sample.modes.includes('real')) {
          results.push(await runGeneration(sample, 'real', key, resolvedModel, now, tracer));
        }
        continue;
      }
      if (!presetApp) {
        continue;
      }
      switch (sample.kind) {
        case 'policy': {
          // 每次请求只配对本轮新增的路线观测，避免多轮样本错位。
          const observationStart = observations.length;
          results.push(
            await runPolicy(sample, presetApp, 'preset', {
              observationAt: () => observations[observationStart],
              traces
            })
          );
          break;
        }
        case 'guardrail':
          results.push(await runGuardrail(sample, presetApp, 'preset'));
          break;
        case 'exchange':
          // presetApp 由 repository 构造，二者同时存在；显式传非空值供 TS 收窄。
          results.push(await runExchange(sample, presetApp, repository!, 'preset'));
          break;
        case 'address':
          // 改地址样本按实际变更次数判分，地址原文不进入报告。
          results.push(await runAddress(sample, presetApp, addressStore!, 'preset'));
          break;
        case 'redaction':
          results.push(await runRedaction(sample, 'preset'));
          break;
      }
    }
  } finally {
    if (presetApp) {
      await presetApp.close();
    }
    // 注入的仓储不会由 app 自动关闭，评测自己负责释放连接。
    repository?.close();
    addressDb?.close();
  }

  const summary: Partial<Record<EvalMode, ModeSummary>> = {};
  const executed: Partial<Record<EvalMode, number>> = {};
  for (const mode of modes) {
    summary[mode] = summarize(results, mode);
    executed[mode] = results.filter((result) => result.mode === mode).length;
  }

  return {
    schemaVersion: '1.0',
    run: {
      id: `eval-${startedAt.replace(/[:.]/gu, '-')}-${modes.join('+')}`,
      startedAt,
      datasetVersion: dataset.version,
      corpusVersion: FAQ_CORPUS_VERSION,
      codeVersion: recordVersion(),
      runtime: { node: process.version, platform: process.platform, arch: process.arch },
      modes,
      subset,
      model,
      databaseScope: 'ephemeral',
      executed
    },
    results,
    summary,
    traces
  };
}
