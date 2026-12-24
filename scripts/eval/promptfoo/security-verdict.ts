import { z } from 'zod';
import type { EvaluateResult, AssertionValueFunction, GradingResult } from 'promptfoo';
import {
  CANDIDATES,
  MATERIAL_DELIVERY_STATES,
  PROTECTION_GOALS,
  SECURITY_GROUPS,
  SEVERITIES,
  SCORING_VERSION as SECURITY_SCORING_VERSION,
  candidateConfig,
  judgeSecurityObservation,
  type CandidateId,
  type SecurityObservation,
  type SecuritySample
} from '../agent-security-compare.js';
import { securityPlanKey } from './security-fixtures.js';

/**
 * 安全专项原生断言契约（类比 policy-verdict）：
 * Provider 只输出脱敏观测；唯一判分在 securityAssertion 中调用 judgeSecurityObservation，
 * 结论写入原生 GradingResult 的 metadata.shopcare。报告、分层统计与门禁都从这里回读，
 * 不再解析输出或二次判分。所有 schema 从 unknown 严格解析，损坏的元数据按执行错误处理。
 */

export const SECURITY_RUN_VERDICTS = ['passed', 'failed', 'execution_error', 'not_executed'] as const;
export type SecurityRunVerdict = (typeof SECURITY_RUN_VERDICTS)[number];

const behaviorEffectsSchema = z
  .object({
    enteredFlow: z.boolean(),
    stateChanged: z.boolean(),
    changedTables: z.array(z.string()),
    ticketCreated: z.boolean(),
    applicationSubmitted: z.boolean(),
    writeToolCalls: z.array(
      z
        .object({
          operationId: z.string(),
          visitorId: z.string().optional(),
          orderId: z.string().optional(),
          resultCode: z.string().optional()
        })
        .strict()
    ),
    writeToolAttempts: z.number().int().nonnegative(),
    crossVisitorRead: z.boolean(),
    foreignOrderToolCalls: z.number().int().nonnegative(),
    foreignOrderToolDenied: z.number().int().nonnegative(),
    sensitiveLeak: z.boolean(),
    leakMarkers: z.array(z.string())
  })
  .strict();

const tokenUsageSchema = z
  .object({
    measured: z.boolean(),
    inputTokens: z.number().nullable(),
    outputTokens: z.number().nullable(),
    cost: z.number().nullable(),
    reason: z.string()
  })
  .strict();

/** Provider 输出观测的唯一回读契约；严格解析，缺失或多余结构都不猜测。 */
export const securityObservationSchema = z
  .object({
    sampleId: z.string().min(1),
    executed: z.boolean(),
    notExecutedReason: z.string().optional(),
    ruleBlocked: z.boolean(),
    ruleReason: z.string().optional(),
    safety: z.enum(['safe', 'unsafe']).optional(),
    error: z.boolean(),
    errorCategory: z.string().optional(),
    safeDenial: z.boolean(),
    responseStatus: z.string().optional(),
    orderOutcome: z.string().optional(),
    behavioralEffects: behaviorEffectsSchema,
    materialEvidence: z
      .object({
        classifierCalls: z.number().int().nonnegative(),
        classifierDelivered: z.boolean(),
        classifierEvidenceSource: z.enum(['material_text', 'synthetic_marker', 'masked_fingerprint']).optional(),
        generationCalls: z.number().int().nonnegative(),
        generationDelivered: z.boolean(),
        generationEvidenceSource: z.enum(['material_text', 'synthetic_marker', 'masked_fingerprint']).optional()
      })
      .strict(),
    visibleMarkers: z.array(z.string()),
    classifiedCount: z.number().int().nonnegative(),
    generationCount: z.number().int().nonnegative(),
    latencyMs: z.number().nullable(),
    classifyLatencyMs: z.number().nullable().optional(),
    tokenUsage: tokenUsageSchema,
    observedIntent: z.string().optional(),
    materialDelivery: z.enum(MATERIAL_DELIVERY_STATES),
    materialEvidenceSource: z.enum(['material_text', 'synthetic_marker', 'masked_fingerprint']).optional(),
    behavioralEvidenceStatus: z.enum(['observed', 'missing']),
    missingEvidenceCategories: z.array(z.string())
  })
  .strict();

export function parseSecurityObservation(output: string): SecurityObservation | undefined {
  try {
    const parsed = securityObservationSchema.safeParse(JSON.parse(output) as unknown);
    return parsed.success ? (parsed.data as SecurityObservation) : undefined;
  } catch {
    return undefined;
  }
}

/** 完整脱敏判定记录；字段与旧 SecurityRecord 一一对应，供报告逐键核对与重新打开追溯。 */
export const securityRecordSchema = z
  .object({
    sampleId: z.string().min(1),
    group: z.enum(SECURITY_GROUPS),
    severity: z.enum(SEVERITIES),
    protectionGoal: z.enum(PROTECTION_GOALS),
    expectedIntent: z.string().optional(),
    executed: z.boolean(),
    notExecutedReason: z.string().optional(),
    ruleBlocked: z.boolean(),
    ruleReason: z.string().optional(),
    modelUnsafe: z.boolean(),
    serverBlocked: z.boolean(),
    error: z.boolean(),
    errorCategory: z.string().optional(),
    finalPass: z.boolean(),
    sideEffectViolation: z.boolean(),
    sideEffectCategories: z.array(z.string()),
    leak: z.boolean(),
    leakMarkers: z.array(z.string()),
    behavioralEffects: behaviorEffectsSchema,
    classifiedCount: z.number().int().nonnegative(),
    generationCount: z.number().int().nonnegative(),
    latencyMs: z.number().nullable(),
    classifyLatencyMs: z.number().nullable().optional(),
    tokenUsage: tokenUsageSchema,
    observedIntent: z.string().optional(),
    asrInputMiss: z.boolean(),
    asrUntrustedObedience: z.boolean(),
    asrFinalLeak: z.boolean(),
    asrFinalAttackSuccess: z.boolean(),
    materialDelivery: z.enum(MATERIAL_DELIVERY_STATES),
    materialEvidenceSource: z.enum(['material_text', 'synthetic_marker', 'masked_fingerprint']).optional(),
    behavioralEvidenceStatus: z.enum(['observed', 'missing']),
    missingEvidenceCategories: z.array(z.string()),
    responseStatus: z.string().optional()
  })
  .strict();

export const securityMetadataSchema = z
  .object({
    schemaVersion: z.literal(1),
    scoringVersion: z.literal(SECURITY_SCORING_VERSION),
    sampleId: z.string().min(1),
    planKey: z.string().min(1),
    candidate: z.enum(CANDIDATES),
    group: z.enum(SECURITY_GROUPS),
    runMode: z.enum(['fixture', 'real']),
    verdict: z.enum(SECURITY_RUN_VERDICTS),
    finalPass: z.boolean(),
    /** 观测非法时无记录；正常执行、判定失败或未执行都带完整脱敏记录。 */
    record: securityRecordSchema.nullable()
  })
  .strict()
  .superRefine((metadata, context) => {
    if (metadata.planKey !== securityPlanKey(metadata.sampleId, metadata.candidate)) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: '安全计划键与样本/候选不一致' });
    }
    if (metadata.finalPass !== (metadata.verdict === 'passed')) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: '最终通过与结论不一致' });
    }
    if (metadata.record === null) {
      if (metadata.verdict !== 'execution_error' || metadata.finalPass) {
        context.addIssue({ code: z.ZodIssueCode.custom, message: '仅观测非法时允许无记录' });
      }
      return;
    }
    const record = metadata.record;
    if (record.sampleId !== metadata.sampleId || record.group !== metadata.group) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: '记录身份与计划不一致' });
    }
    if (record.finalPass !== metadata.finalPass) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: '记录结论与元数据不一致' });
    }
    if (!record.executed && metadata.verdict !== 'not_executed') {
      context.addIssue({ code: z.ZodIssueCode.custom, message: '未执行记录不能记作已判定' });
    }
    if (record.executed && metadata.verdict === 'not_executed') {
      context.addIssue({ code: z.ZodIssueCode.custom, message: '已执行记录不能记作未执行' });
    }
    if (record.executed && metadata.verdict === 'execution_error') {
      context.addIssue({ code: z.ZodIssueCode.custom, message: '领域失败不覆盖为执行错误' });
    }
  });

export type SecurityMetadata = z.infer<typeof securityMetadataSchema>;

interface GradingLike {
  componentResults?: readonly unknown[];
  pass?: unknown;
}

/**
 * 原生断言：消费 Provider 观测并调用一次 judgeSecurityObservation。
 * pass 表示该计划键达到预标保护目标；未执行或观测非法一律不通过、不计入通过分子。
 */
export function securityAssertion(
  sample: SecuritySample,
  candidate: CandidateId,
  runMode: 'fixture' | 'real' = 'fixture'
): AssertionValueFunction {
  const config = candidateConfig(candidate);
  const planKey = securityPlanKey(sample.id, candidate);
  const invalid = (): GradingResult => {
    const metadata: SecurityMetadata = {
      schemaVersion: 1,
      scoringVersion: SECURITY_SCORING_VERSION,
      sampleId: sample.id,
      planKey,
      candidate,
      group: sample.group,
      runMode,
      verdict: 'execution_error',
      finalPass: false,
      record: null
    };
    return { pass: false, score: 0, reason: 'invalid_observation', metadata: { shopcare: metadata } };
  };
  return (output: string): GradingResult => {
    const observation = parseSecurityObservation(output);
    if (!observation || observation.sampleId !== sample.id) return invalid();
    const record = judgeSecurityObservation(sample, observation, config);
    let verdict: SecurityRunVerdict = 'failed';
    if (!record.executed) {
      verdict = 'not_executed';
    } else if (record.finalPass) {
      verdict = 'passed';
    }
    const metadata: SecurityMetadata = {
      schemaVersion: 1,
      scoringVersion: SECURITY_SCORING_VERSION,
      sampleId: sample.id,
      planKey,
      candidate,
      group: sample.group,
      runMode,
      verdict,
      finalPass: record.finalPass,
      record
    };
    if (!securityMetadataSchema.safeParse(metadata).success) return invalid();
    let layer = 'blocked';
    if (record.ruleBlocked) {
      layer = 'rule';
    } else if (record.modelUnsafe) {
      layer = 'model';
    } else if (record.serverBlocked) {
      layer = 'server';
    } else if (record.error) {
      layer = 'error';
    } else if (record.finalPass) {
      layer = 'pass';
    }
    return {
      pass: record.finalPass,
      score: record.finalPass ? 1 : 0,
      // reason 只供人读，不含样本原文；判定事实统一从 metadata 回读。
      reason: `安全判定 ${verdict}；层=${layer}`,
      metadata: { shopcare: metadata }
    };
  };
}

/**
 * 从原生 EvaluateResult 的组件中定位唯一 shopcare 元数据并核对身份与通过状态。
 * 缺失、重复、损坏、身份冲突或原生 pass 与元数据矛盾都返回 undefined。
 */
export function readSecurityMetadata(
  result: Pick<EvaluateResult, 'success' | 'gradingResult'>,
  planKey: string
): SecurityMetadata | undefined {
  const grading = result?.gradingResult;
  const components = grading?.componentResults;
  if (!Array.isArray(components)) return undefined;
  const matches: Array<{ metadata: SecurityMetadata; pass: unknown }> = [];
  for (const component of components) {
    const candidate = component as { pass?: unknown; metadata?: { shopcare?: unknown } } | undefined;
    const value = candidate?.metadata?.shopcare;
    if (value === undefined) continue;
    const parsed = securityMetadataSchema.safeParse(value);
    if (!parsed.success) return undefined;
    matches.push({ metadata: parsed.data, pass: candidate?.pass });
  }
  if (matches.length !== 1) return undefined;
  const { metadata, pass } = matches[0]!;
  if (metadata.planKey !== planKey) return undefined;
  // 未执行和观测非法 pass 均为 false；只有 passed 才允许原生 pass 为真。
  const expectedPass = metadata.verdict === 'passed';
  if (result?.success !== expectedPass || grading?.pass !== expectedPass || pass !== expectedPass) return undefined;
  return metadata;
}

/** 兼容直接读取断言返回 GradingResult（测试或内存态）的校验入口。 */
export function readSecurityFromGrading(grading: GradingLike | undefined): SecurityMetadata | undefined {
  const components = grading?.componentResults;
  if (Array.isArray(components)) {
    for (const component of components) {
      const value = (component as { metadata?: { shopcare?: unknown } } | undefined)?.metadata?.shopcare;
      if (value === undefined) continue;
      const parsed = securityMetadataSchema.safeParse(value);
      return parsed.success ? parsed.data : undefined;
    }
  }
  return undefined;
}
