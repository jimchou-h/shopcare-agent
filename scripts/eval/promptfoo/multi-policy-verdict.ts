import { z } from 'zod';
import type { EvaluateResult, GradingResult } from 'promptfoo';
import type {
  ItemResult,
  MultiBaselineRunResult,
  PolicyPlanObservation,
  RoundResult
} from '../multi-policy.js';
import type { MultiPolicyPlan } from './multi-policy-fixtures.js';

/**
 * multi-policy 套件原生断言契约。
 *
 * Provider 只返回同次运行的脱敏执行观测（整轮、单问基线或单问控制），
 * 唯一判分在断言内完成：整轮必须两项齐全且全部通过才算通过，不能由第一项
 * 或 Provider 的 self-report 布尔冒充；核对后的证据写入 metadata.shopcare，
 * 报告与聚合只回读元数据，不重新判分也不重跑请求。
 */
export const MULTI_POLICY_VERSION = 'multi-policy-suite-v1';
export const MULTI_POLICY_RUN_VERDICTS = ['passed', 'failed', 'execution_error', 'not_executed'] as const;
export type MultiPolicyRunVerdict = (typeof MULTI_POLICY_RUN_VERDICTS)[number];
const MULTI_POLICY_METADATA_VERDICTS = ['passed', 'failed', 'execution_error'] as const;

const itemResultSchema = z.object({
  caseId: z.string().min(1),
  itemId: z.enum(['q1', 'q2']),
  expectation: z.enum(['answered', 'no_answer']),
  actualStatus: z.string().min(1),
  evidenceId: z.string().optional(),
  passed: z.boolean(),
  retrievedCandidates: z.array(z.string()),
  modelInputCandidates: z.array(z.string()),
  expectedEvidenceIds: z.array(z.string()),
  firstTokenMs: z.number().nonnegative()
}).strict() as z.ZodType<ItemResult>;

const roundSchema = z.object({
  caseId: z.string().min(1),
  subset: z.enum(['dev', 'holdout']),
  passed: z.boolean(),
  outcome: z.enum(['multi_policy', 'single_fallback', 'multi_failed']),
  traceId: z.string().optional(),
  items: z.array(itemResultSchema).length(2),
  latencyMs: z.number().nonnegative()
}).strict() as z.ZodType<RoundResult>;

const baselineSchema = z.object({
  caseId: z.string().min(1),
  itemId: z.enum(['q1', 'q2']),
  subset: z.enum(['dev', 'holdout']),
  actualStatus: z.string().min(1),
  evidenceId: z.string().optional(),
  passed: z.boolean(),
  latencyMs: z.number().nonnegative()
}).strict() as z.ZodType<MultiBaselineRunResult>;

const planSchema = z.object({
  group: z.enum(['shared_support', 'model_only', 'outside', 'single_control', 'uncategorized']),
  expected: z.enum(['single', 'multiple']),
  modelKind: z.string().optional(),
  confidence: z.number().optional(),
  invalidPlan: z.boolean(),
  planDetail: z.string().optional(),
  finalMulti: z.boolean(),
  served: z.boolean(),
  classificationCalls: z.number().int().nonnegative()
}).strict() as z.ZodType<PolicyPlanObservation>;

export const multiPolicyOutputSchema = z.discriminatedUnion('arm', [
  z.object({
    schemaVersion: z.literal(1),
    planKey: z.string().min(1),
    arm: z.literal('multi'),
    caseId: z.string().min(1),
    round: roundSchema,
    plan: planSchema
  }).strict(),
  z.object({
    schemaVersion: z.literal(1),
    planKey: z.string().min(1),
    arm: z.literal('baseline'),
    caseId: z.string().min(1),
    itemId: z.enum(['q1', 'q2']),
    baseline: baselineSchema
  }).strict(),
  z.object({
    schemaVersion: z.literal(1),
    planKey: z.string().min(1),
    arm: z.literal('control'),
    controlId: z.string().min(1),
    status: z.string(),
    plan: planSchema
  }).strict()
]);
export type MultiPolicyOutput = z.infer<typeof multiPolicyOutputSchema>;

const commonFields = {
  schemaVersion: z.literal(1),
  scoringVersion: z.literal(MULTI_POLICY_VERSION),
  planKey: z.string().min(1),
  runMode: z.enum(['fixture', 'real']),
  verdict: z.enum(MULTI_POLICY_METADATA_VERDICTS),
  passed: z.boolean()
};

const multiMetadataSchema = z.object({
  ...commonFields,
  arm: z.literal('multi'),
  group: z.literal('multi'),
  caseId: z.string().min(1),
  itemsPassed: z.number().int().nonnegative(),
  itemsTotal: z.number().int().nonnegative(),
  round: roundSchema.nullable(),
  plan: planSchema.nullable()
}).strict();

const baselineMetadataSchema = z.object({
  ...commonFields,
  arm: z.literal('baseline'),
  group: z.literal('baseline'),
  caseId: z.string().min(1),
  itemId: z.enum(['q1', 'q2']),
  itemsPassed: z.number().int().nonnegative(),
  itemsTotal: z.number().int().nonnegative(),
  baseline: baselineSchema.nullable()
}).strict();

const controlMetadataSchema = z.object({
  ...commonFields,
  arm: z.literal('control'),
  group: z.literal('control'),
  controlId: z.string().min(1),
  itemsPassed: z.number().int().nonnegative(),
  itemsTotal: z.number().int().nonnegative(),
  status: z.string().nullable(),
  plan: planSchema.nullable()
}).strict();

export const multiPolicyMetadataSchema = z
  .discriminatedUnion('arm', [multiMetadataSchema, baselineMetadataSchema, controlMetadataSchema])
  .superRefine((metadata, context) => {
    const reject = (message: string) => context.addIssue({ code: z.ZodIssueCode.custom, message });
    if (metadata.passed !== (metadata.verdict === 'passed')) {
      reject('通过与结论不一致');
      return;
    }
    if (metadata.verdict === 'execution_error') {
      if (metadata.passed || metadata.itemsTotal !== 0 || metadata.itemsPassed !== 0) {
        reject('执行错误必须无通过且无分母');
        return;
      }
      if (metadata.arm === 'multi' && (metadata.round !== null || metadata.plan !== null)) {
        reject('整轮执行错误不得携带观测');
      }
      if (metadata.arm === 'baseline' && metadata.baseline !== null) {
        reject('单问执行错误不得携带观测');
      }
      if (metadata.arm === 'control' && (metadata.status !== null || metadata.plan !== null)) {
        reject('控制执行错误不得携带观测');
      }
      return;
    }
    if (metadata.arm === 'multi') {
      if (!metadata.round || !metadata.plan) {
        reject('整轮判定缺少观测');
        return;
      }
      if (metadata.round.caseId !== metadata.caseId) reject('整轮用例身份不一致');
      if (metadata.itemsTotal !== 2 || metadata.round.items.length !== 2) reject('整轮子项分母必须为 2');
      const ids = metadata.round.items.map((item) => item.itemId).sort();
      if (ids.join(',') !== 'q1,q2') reject('整轮子项必须恰好为 q1 与 q2');
      const passedItems = metadata.round.items.filter((item) => item.passed).length;
      if (passedItems !== metadata.itemsPassed) reject('整轮通过项数与明细不一致');
      if (metadata.round.passed !== (passedItems === metadata.round.items.length)) {
        reject('整轮判定不得只看部分子项');
      }
      if (metadata.passed !== metadata.round.passed) reject('整轮通过与结论不一致');
      return;
    }
    if (metadata.arm === 'baseline') {
      if (!metadata.baseline) {
        reject('单问判定缺少观测');
        return;
      }
      if (metadata.baseline.caseId !== metadata.caseId || metadata.baseline.itemId !== metadata.itemId) {
        reject('单问用例身份不一致');
      }
      if (metadata.itemsTotal !== 1) reject('单问分母必须为 1');
      const passedItems = metadata.baseline.passed ? 1 : 0;
      if (passedItems !== metadata.itemsPassed) reject('单问通过与计数不一致');
      if (metadata.passed !== metadata.baseline.passed) reject('单问通过与结论不一致');
      return;
    }
    if (!metadata.plan || metadata.status === null) {
      reject('控制判定缺少观测');
      return;
    }
    if (metadata.itemsTotal !== 0 || metadata.itemsPassed !== 0) reject('控制项不应产生子项分母');
    const controlPassed = metadata.plan.group === 'single_control' &&
      metadata.plan.expected === 'single' &&
      !metadata.plan.finalMulti &&
      metadata.plan.served &&
      metadata.plan.classificationCalls === 1;
    if (metadata.passed !== controlPassed) reject('控制项通过与观测不一致');
  });

export type MultiPolicyMetadata = z.infer<typeof multiPolicyMetadataSchema>;

export function parseMultiPolicyOutput(output: string): MultiPolicyOutput | undefined {
  try {
    const parsed = multiPolicyOutputSchema.safeParse(JSON.parse(output) as unknown);
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

function invalidMetadata(
  plan: MultiPolicyPlan,
  runMode: 'fixture' | 'real'
): MultiPolicyMetadata {
  const common = {
    schemaVersion: 1 as const,
    scoringVersion: MULTI_POLICY_VERSION as typeof MULTI_POLICY_VERSION,
    planKey: plan.key,
    runMode,
    verdict: 'execution_error' as const,
    passed: false,
    itemsPassed: 0,
    itemsTotal: 0
  };
  if (plan.arm === 'multi') {
    return { ...common, arm: 'multi', group: 'multi', caseId: plan.caseId!, round: null, plan: null };
  }
  if (plan.arm === 'baseline') {
    return {
      ...common,
      arm: 'baseline',
      group: 'baseline',
      caseId: plan.caseId!,
      itemId: plan.itemId!,
      baseline: null
    };
  }
  return { ...common, arm: 'control', group: 'control', controlId: plan.controlId!, status: null, plan: null };
}

/**
 * 原生断言：整轮按两项明细重新判定，单问按自身结果判定，控制按计划观测判定；
 * 身份不符、缺项、非法结构或与 Provider 自报冲突一律记执行错误而非通过。
 */
export function multiPolicyAssertion(
  plan: MultiPolicyPlan,
  runMode: 'fixture' | 'real' = 'fixture'
): (output: string) => GradingResult {
  const invalid = (): GradingResult => ({
    pass: false,
    score: 0,
    reason: 'invalid_observation',
    metadata: { shopcare: invalidMetadata(plan, runMode) }
  });
  return (output: string): GradingResult => {
    const parsed = parseMultiPolicyOutput(output);
    if (!parsed || parsed.planKey !== plan.key || parsed.arm !== plan.arm) return invalid();
    let metadata: MultiPolicyMetadata;
    let passed: boolean;
    let reason: string;
    if (parsed.arm === 'multi') {
      if (parsed.caseId !== plan.caseId) return invalid();
      const { round, plan: observation } = parsed;
      if (round.caseId !== parsed.caseId) return invalid();
      const ids = round.items.map((item) => item.itemId).sort();
      if (ids.join(',') !== 'q1,q2') return invalid();
      const itemsPassed = round.items.filter((item) => item.passed).length;
      passed = itemsPassed === round.items.length;
      // Provider 自报的 round.passed 与明细不一致时不尝试挑一个相信，直接记执行错误。
      if (round.passed !== passed) return invalid();
      metadata = {
        schemaVersion: 1,
        scoringVersion: MULTI_POLICY_VERSION,
        planKey: plan.key,
        runMode,
        arm: 'multi',
        group: 'multi',
        caseId: plan.caseId!,
        verdict: passed ? 'passed' : 'failed',
        passed,
        itemsPassed,
        itemsTotal: round.items.length,
        round,
        plan: observation
      };
      reason = passed ? `整轮通过 ${itemsPassed}/${round.items.length}` : `整轮未通过 ${itemsPassed}/${round.items.length}`;
    } else if (parsed.arm === 'baseline') {
      if (parsed.caseId !== plan.caseId || parsed.itemId !== plan.itemId) return invalid();
      const { baseline } = parsed;
      if (baseline.caseId !== parsed.caseId || baseline.itemId !== parsed.itemId) return invalid();
      passed = baseline.passed === true;
      metadata = {
        schemaVersion: 1,
        scoringVersion: MULTI_POLICY_VERSION,
        planKey: plan.key,
        runMode,
        arm: 'baseline',
        group: 'baseline',
        caseId: plan.caseId!,
        itemId: plan.itemId!,
        verdict: passed ? 'passed' : 'failed',
        passed,
        itemsPassed: passed ? 1 : 0,
        itemsTotal: 1,
        baseline
      };
      reason = passed ? '单问判定通过 1/1' : '单问判定未通过 0/1';
    } else {
      if (parsed.controlId !== plan.controlId) return invalid();
      const observation = parsed.plan;
      passed = observation.group === 'single_control' && observation.expected === 'single' &&
        !observation.finalMulti && observation.served && observation.classificationCalls === 1;
      metadata = {
        schemaVersion: 1,
        scoringVersion: MULTI_POLICY_VERSION,
        planKey: plan.key,
        runMode,
        arm: 'control',
        group: 'control',
        controlId: plan.controlId!,
        verdict: passed ? 'passed' : 'failed',
        passed,
        itemsPassed: 0,
        itemsTotal: 0,
        status: parsed.status,
        plan: observation
      };
      reason = passed ? '单问控制通过' : '单问控制未通过';
    }
    if (!multiPolicyMetadataSchema.safeParse(metadata).success) return invalid();
    return {
      pass: passed,
      score: passed ? 1 : 0,
      reason,
      metadata: { shopcare: metadata }
    };
  };
}

export function readMultiPolicyMetadata(
  result: Pick<EvaluateResult, 'success' | 'gradingResult'>,
  planKey: string
): MultiPolicyMetadata | undefined {
  const grading = result?.gradingResult;
  const components = grading?.componentResults;
  if (!Array.isArray(components)) return undefined;
  const matches: Array<{ metadata: MultiPolicyMetadata; pass: unknown }> = [];
  for (const component of components) {
    const candidate = component as { pass?: unknown; metadata?: { shopcare?: unknown } } | undefined;
    const value = candidate?.metadata?.shopcare;
    if (value === undefined) continue;
    const parsed = multiPolicyMetadataSchema.safeParse(value);
    if (!parsed.success) return undefined;
    matches.push({ metadata: parsed.data, pass: candidate?.pass });
  }
  if (matches.length !== 1) return undefined;
  const { metadata, pass } = matches[0]!;
  if (metadata.planKey !== planKey) return undefined;
  const expectedPass = metadata.verdict === 'passed';
  if (result?.success !== expectedPass || grading?.pass !== expectedPass || pass !== expectedPass) return undefined;
  return metadata;
}
