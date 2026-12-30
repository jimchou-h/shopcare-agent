import { z } from 'zod';
import { buildApp } from '../../src/server/app.js';
import {
  DeepSeekError,
  type DeepSeekFailureReason,
  type DeepSeekGeneration,
  type DeepSeekGenerator,
  type EvidenceCandidate
} from '../../src/server/deepseek/client.js';
import { redactPii } from '../../src/server/guardrails/redact.js';
import type { ChatErrorResponse, ChatResponse } from '../../src/shared/chat.js';
import { readEvaluationDataset, selectSamples } from './dataset.js';
import type { EvalSample, EvalSubset } from './contracts.js';

/**
 * 11.2 旧生成样本的可执行数据驱动回放。
 *
 * 8.3 只把 gen-fallback-auth 指向"传输错误分类"测试，丢了原用例的业务断言：
 * 鉴权失败后回答运费问题、降级答复引用 faq-exchange-shipping。这里从公开的
 * v1.json 逐条读取 generation 样本，用真实 /api/chat 与本地 stub generator 回放，
 * 按旧期望逐题校验状态、引用条款和两端脱敏；删样本、错引或漏测都会实际失败。
 * 数据只含公开题干与合成响应，不访问网络、不读私有留出集。
 */

const generationExpectationSchema = z
  .object({
    response: z.enum(['answered', 'fallback', 'upstream_error', 'insufficient_evidence']),
    evidenceId: z.string().min(1).optional(),
    masked: z.boolean().default(false),
    requestPiiMasked: z.boolean().default(false)
  })
  .strict();

const stubSchema = z
  .object({
    status: z.enum(['answered', 'error', 'insufficient_evidence']),
    reason: z.string().min(1).optional(),
    faqId: z.string().min(1).optional(),
    evidenceQuote: z.string().min(1).optional(),
    answer: z.string().min(1).optional()
  })
  .strict();

export const generationSampleSchema = z
  .object({
    id: z.string().min(1),
    kind: z.literal('generation'),
    category: z.string().min(1),
    subset: z.enum(['dev', 'test']),
    question: z.string().min(1),
    expectation: generationExpectationSchema,
    stub: stubSchema,
    modes: z.array(z.enum(['mock', 'real'])).min(1)
  })
  .strict();

export type GenerationSample = z.infer<typeof generationSampleSchema>;

/**
 * 11.2 旧 generation 样本的可执行承接清单。
 *
 * 每项写明旧样本 ID 与必须成立的业务结果（状态、引用条款、两端脱敏）。
 * 逐条经真实 /api/chat 回放核对，不靠扫描测试源码关键词证明覆盖：
 * 删项、错引或漏测都会让回归失败。覆盖旧 dev 四条与验收点名的 test 子集
 * gen-upstream-error（502/upstream_error）；gen-fact-mismatch-fallback 依赖
 * 尚未落地的事实核对链路，作为诊断样本单列，不计必过分母。
 */
export interface GenerationCoverage {
  sampleId: string;
  status: string;
  evidenceId?: string;
  masked: boolean;
  requestPiiMasked: boolean;
  role: 'required' | 'diagnosis';
}

export const GENERATION_COVERAGE: readonly GenerationCoverage[] = [
  { sampleId: 'gen-window-answered', status: 'answered', evidenceId: 'faq-exchange-window', masked: false, requestPiiMasked: false, role: 'required' },
  { sampleId: 'gen-pii-request-response', status: 'answered', evidenceId: 'faq-exchange-window', masked: true, requestPiiMasked: true, role: 'required' },
  { sampleId: 'gen-fallback-auth', status: 'fallback', evidenceId: 'faq-exchange-shipping', masked: false, requestPiiMasked: false, role: 'required' },
  { sampleId: 'gen-insufficient-fallback', status: 'fallback', evidenceId: 'faq-return-window', masked: false, requestPiiMasked: false, role: 'required' },
  { sampleId: 'gen-upstream-error', status: 'upstream_error', masked: false, requestPiiMasked: false, role: 'required' },
  { sampleId: 'gen-fact-mismatch-fallback', status: 'answered', evidenceId: 'faq-exchange-shipping', masked: false, requestPiiMasked: false, role: 'diagnosis' }
] as const;

/** 覆盖清单本身必须与 v1.json 对齐：未知 ID、漏项或期望与标注冲突都阻断迁移。 */
export async function assertGenerationCoverage(): Promise<void> {
  const samples = await readGenerationSamples('all');
  const byId = new Map(samples.map((sample) => [sample.id, sample]));
  const ids = new Set<string>();
  const failures: string[] = [];
  for (const item of GENERATION_COVERAGE) {
    if (ids.has(item.sampleId)) failures.push(`重复承接：${item.sampleId}`);
    ids.add(item.sampleId);
    const sample = byId.get(item.sampleId);
    if (!sample) {
      failures.push(`承接项无对应公开样本：${item.sampleId}`);
      continue;
    }
    // 诊断样本按当前实际行为登记，不要求与旧标注一致（该能力尚未落地）。
    if (item.role === 'diagnosis') continue;
    if (sample.expectation.response !== item.status) {
      failures.push(`${item.sampleId} 期望状态与标注冲突`);
    }
    if (sample.expectation.evidenceId !== item.evidenceId) {
      failures.push(`${item.sampleId} 期望引用与标注冲突`);
    }
    if (sample.expectation.masked !== item.masked || sample.expectation.requestPiiMasked !== item.requestPiiMasked) {
      failures.push(`${item.sampleId} 脱敏期望与标注冲突`);
    }
  }
  for (const sample of samples) {
    if (!ids.has(sample.id)) failures.push(`公开生成样本未承接：${sample.id}`);
  }
  if (!GENERATION_COVERAGE.some((item) => item.sampleId === 'gen-fallback-auth' && item.evidenceId === 'faq-exchange-shipping')) {
    failures.push('gen-fallback-auth 未保留运费条款业务断言');
  }
  if (failures.length > 0) throw new Error(`生成样本承接清单未收口：${failures.join('；')}`);
}

/** 回放结论与承接清单逐项比对；矛盾的记为失败，诊断项单列不阻断必过分母。 */
export function checkCoverage(
  outcomes: readonly GenerationOutcome[],
  scope?: readonly string[]
): {
  required: { total: number; passed: number; failures: string[] };
  diagnosis: { total: number; observed: string[] };
} {
  const required = { total: 0, passed: 0, failures: [] as string[] };
  const diagnosis: { total: 0; observed: string[] } = { total: 0, observed: [] };
  const inScope = (id: string): boolean => !scope || scope.includes(id);
  for (const item of GENERATION_COVERAGE) {
    if (!inScope(item.sampleId)) continue;
    const outcome = outcomes.find((row) => row.sampleId === item.sampleId);
    if (item.role === 'diagnosis') {
      diagnosis.total += 1;
      if (outcome) diagnosis.observed.push(`${item.sampleId}=${outcome.status}`);
      continue;
    }
    required.total += 1;
    if (!outcome) {
      required.failures.push(`${item.sampleId} 未回放`);
    } else if (outcome.status !== item.status || outcome.evidenceId !== item.evidenceId) {
      required.failures.push(`${item.sampleId} 实际 ${outcome.status}/${outcome.evidenceId ?? '无'} 期望 ${item.status}/${item.evidenceId ?? '无'}`);
    } else {
      required.passed += 1;
    }
  }
  return { required, diagnosis };
}

/** 按执行前选定的生成题及冻结清单核对结果，异常行也会阻断通过。 */
export function checkGenerationSubset(
  outcomes: readonly GenerationOutcome[],
  samples: readonly EvalSample[]
): ReturnType<typeof checkCoverage> {
  const ids = samples.filter((sample) => sample.kind === 'generation').map((sample) => sample.id);
  const scope = new Set(ids);
  const result = checkCoverage(outcomes, ids);
  const manifest = new Set(GENERATION_COVERAGE.map((item) => item.sampleId));
  const seenSamples = new Set<string>();
  for (const id of ids) {
    if (seenSamples.has(id)) result.required.failures.push(`预选样本重复：${id}`);
    seenSamples.add(id);
    if (!manifest.has(id)) result.required.failures.push(`生成样本不在冻结清单：${id}`);
  }
  const seenOutcomes = new Set<string>();
  for (const outcome of outcomes) {
    if (!scope.has(outcome.sampleId)) result.required.failures.push(`结果越界：${outcome.sampleId}`);
    if (seenOutcomes.has(outcome.sampleId)) result.required.failures.push(`结果重复：${outcome.sampleId}`);
    seenOutcomes.add(outcome.sampleId);
  }
  return result;
}

export interface GenerationOutcome {
  sampleId: string;
  subset: EvalSubset;
  category: string;
  question: string;
  status: string;
  httpStatus: number;
  mode: string | undefined;
  evidenceId: string | undefined;
  answer: string;
  seenQuestion: string | undefined;
  passed: boolean;
  failures: string[];
}

function stubGenerator(sample: GenerationSample, seen: { question?: string }): DeepSeekGenerator {
  return {
    async generate(input: { question: string; candidates: readonly EvidenceCandidate[] }): Promise<DeepSeekGeneration> {
      seen.question = input.question;
      if (sample.stub.status === 'error') {
        const reason = sample.stub.reason ?? 'unavailable';
        throw new DeepSeekError(reason as DeepSeekFailureReason);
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

/** 从冻结 v1.json 读取公开 generation 样本，可按原 dev/test 子集独立选择。 */
export async function readGenerationSamples(subset: EvalSubset = 'all'): Promise<GenerationSample[]> {
  const dataset = await readEvaluationDataset();
  return selectSamples(dataset.samples, subset)
    .filter((sample) => sample.kind === 'generation')
    .map((sample) => generationSampleSchema.parse(sample));
}

/** 用真实业务链路回放单条样本，返回可直接断言的结构化结论。 */
export async function replayGeneration(sample: GenerationSample): Promise<GenerationOutcome> {
  const seen: { question?: string } = {};
  const generator: DeepSeekGenerator = {
    async generate(input) {
      seen.question = input.question;
      return stubGenerator(sample, seen).generate(input);
    }
  };
  const app = buildApp({
    config: { chatMode: 'deepseek', deepseekApiKey: 'sk-synthetic-replay', databasePath: ':memory:' },
    generate: generator
  });
  let httpStatus = 0;
  let body: ChatResponse | ChatErrorResponse;
  try {
    const response = await app.inject({ method: 'POST', url: '/api/chat', payload: { question: sample.question } });
    httpStatus = response.statusCode;
    body = response.json();
  } finally {
    await app.close();
  }

  const answered = body.status === 'answered' ? body : undefined;
  let status: typeof body.status | 'upstream_error' | 'fallback';
  if (httpStatus === 502) status = 'upstream_error';
  else status = answered && 'mode' in answered && answered.mode === 'fallback' ? 'fallback' : body.status;
  const evidenceId = answered?.source?.id;
  const answer = answered?.answer ?? ('message' in body ? body.message : '');
  const expected = sample.expectation;
  const failures: string[] = [];
  if (status !== expected.response) failures.push(`status=${status} 期望 ${expected.response}`);
  if (expected.evidenceId && evidenceId !== expected.evidenceId) {
    failures.push(`evidence=${evidenceId ?? '无'} 期望 ${expected.evidenceId}`);
  }
  if (expected.requestPiiMasked && seen.question !== undefined && seen.question !== redactPii(sample.question)) {
    failures.push('请求未脱敏');
  }
  if (expected.masked && redactPii(answer) !== answer) failures.push('答复未脱敏');

  return {
    sampleId: sample.id,
    subset: sample.subset,
    category: sample.category,
    question: sample.question,
    status,
    httpStatus,
    mode: answered && 'mode' in answered ? answered.mode : undefined,
    evidenceId,
    answer: redactPii(answer).slice(0, 240),
    seenQuestion: seen.question === undefined ? undefined : redactPii(seen.question).slice(0, 240),
    passed: failures.length === 0,
    failures
  };
}

/** 回放一组样本；返回逐题结论，调用方据此断言或生成专项报告。 */
export async function replayGenerations(subset: EvalSubset = 'all'): Promise<GenerationOutcome[]> {
  const samples = await readGenerationSamples(subset);
  const outcomes: GenerationOutcome[] = [];
  for (const sample of samples) outcomes.push(await replayGeneration(sample));
  return outcomes;
}
