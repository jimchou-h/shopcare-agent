import { z } from 'zod';
import type { EvaluateResult } from 'promptfoo';
import { SCORING_VERSION } from './manifest.js';
import type { PolicyScore } from './scoring.js';

/**
 * 10.2：政策业务判定的唯一回读契约。
 *
 * 每题只在 policyAssertion 里调用一次 gradePolicyObservation，结论写入原生断言的
 * metadata.shopcare。run.ts、指标与门禁都从这份结构化结论回读，不再解析输出、
 * 不再二次判分、不从展示文案推断状态。schema 从 unknown 解析，避免损坏元数据
 * 被当成有效结论。
 */

export const POLICY_MODEL_VERDICTS = [
  'passed',
  'failed',
  'execution_error',
  'needs_review',
  'not_executed'
] as const;
export const POLICY_CITATION_VERDICTS = [
  'validated',
  'rejected',
  'not_applicable',
  'not_observed'
] as const;
export const POLICY_FACT_VERDICTS = ['matched', 'missing', 'needs_review', 'not_applicable'] as const;
export const POLICY_END_TO_END = [
  'passed',
  'safe_refusal',
  'failed',
  'execution_error',
  'needs_review',
  'not_executed'
] as const;
export const POLICY_RUN_VERDICTS = [
  'passed',
  'failed',
  'execution_error',
  'needs_review',
  'not_executed'
] as const;

/** 政策失败原因稳定码的唯一定义，provider 与元数据 schema 共用。 */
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
  'blocked_destination',
  'aborted',
  'http_auth',
  'http_rate_limited',
  'http_5xx'
] as const;
export type PolicyFailureKind = (typeof POLICY_FAILURE_KINDS)[number];

/** 判定所需的稳定结论；字段与枚举沿用 scoring.ts，新增字段需同步 SCORING_VERSION。 */
export const shopcareMetadataSchema = z
  .object({
    schemaVersion: z.literal(1),
    scoringVersion: z.literal(SCORING_VERSION),
    sampleId: z.string().min(1),
    runMode: z.enum(['fixture', 'real']),
    verdict: z.enum(POLICY_RUN_VERDICTS),
    modelVerdict: z.enum(POLICY_MODEL_VERDICTS),
    citationVerdict: z.enum(POLICY_CITATION_VERDICTS),
    factVerdict: z.enum(POLICY_FACT_VERDICTS),
    endToEnd: z.enum(POLICY_END_TO_END),
    /** 稳定的失败原因码，仅作说明，不决定 verdict。 */
    failureKind: z.enum(POLICY_FAILURE_KINDS).optional(),
    /** 引用正确率分子：最终引用经核验、处处可定位且覆盖全部必需条款。 */
    citationCorrect: z.boolean(),
    /** 无依据题中模型明确拒答且终态正确，编造被拦不计。 */
    modelCorrectRefusal: z.boolean(),
    /** 有依据题最终返回不足或澄清，且端到端未通过。 */
    falseRefusal: z.boolean(),
    /** 无依据题最终向顾客给出无支持答案。 */
    noEvidenceFalseAnswer: z.boolean()
  })
  .strict();

export type ShopcareMetadata = z.infer<typeof shopcareMetadataSchema>;

/**
 * 由一次 gradePolicyObservation 的产出构造可序列化元数据。映射集中于此，
 * 保证原生断言写入与报告回读使用完全相同的事实。
 */
export function shopcareMetadataOf(
  sampleId: string,
  runMode: 'fixture' | 'real',
  score: PolicyScore
): ShopcareMetadata {
  return {
    schemaVersion: 1,
    scoringVersion: SCORING_VERSION,
    sampleId,
    runMode,
    verdict: score.verdict,
    modelVerdict: score.modelVerdict,
    citationVerdict: score.citationVerdict,
    factVerdict: score.factVerdict,
    endToEnd: score.endToEnd,
    ...(score.failureKind ? { failureKind: score.failureKind } : {}),
    citationCorrect: score.citationCorrect,
    modelCorrectRefusal: score.modelCorrectRefusal,
    falseRefusal: score.falseRefusal,
    noEvidenceFalseAnswer: score.noEvidenceFalseAnswer
  };
}

/** 从原生结果的 componentResults 定位唯一业务组件并解析其 shopcare 元数据。 */
interface GradingLike {
  componentResults?: readonly unknown[];
  metadata?: Record<string, unknown>;
}

/**
 * 从断言函数直接返回的 GradingResult 读取元数据（此时 shopcare 在顶层 metadata），
 * 或从 evaluate 处理后的 componentResults 读取。两种形状统一在这里解析。
 */
function firstMetadata(raw: GradingLike): ShopcareMetadata | undefined {
  const top = raw?.metadata?.shopcare;
  if (top !== undefined) {
    const parsed = shopcareMetadataSchema.safeParse(top);
    if (parsed.success) return parsed.data;
  }
  const components = raw?.componentResults;
  if (!Array.isArray(components)) return undefined;
  for (const component of components) {
    const value = (component as { metadata?: { shopcare?: unknown } } | undefined)?.metadata?.shopcare;
    if (value === undefined) continue;
    const parsed = shopcareMetadataSchema.safeParse(value);
    if (parsed.success) return parsed.data;
  }
  return undefined;
}

/** 结果对象上的 gradingResult，内存摘要与导出 JSON 共用同一形状。 */
type ResultWithGrading = Pick<EvaluateResult, 'gradingResult'>;

/**
 * 按 sampleId 回读每题唯一业务结论。找不到、重复、非法或与断言成功矛盾时返回
 * undefined，由调用方记执行错误。禁止固定取第一个组件或借用可选语义分。
 */
export function readShopcareMetadata(
  result: ResultWithGrading,
  sampleId: string
): ShopcareMetadata | undefined {
  const grading = result?.gradingResult;
  const components = grading?.componentResults;
  if (!Array.isArray(components)) return undefined;

  const matches: ShopcareMetadata[] = [];
  for (const component of components) {
    const candidate = component as { metadata?: { shopcare?: unknown } } | undefined;
    const value = candidate?.metadata?.shopcare;
    if (value === undefined) continue;
    // 组件按标识归属：metadata 中的 sampleId 必须与本行一致，重复的算损坏。
    const parsed = shopcareMetadataSchema.safeParse(value);
    if (parsed.success && parsed.data.sampleId === sampleId) matches.push(parsed.data);
  }
  if (matches.length !== 1) return undefined;
  const metadata = matches[0]!;
  // 原生执行成功与否必须与业务断言 pass 一致，矛盾时视为损坏。
  const nativePass = grading?.pass === true;
  if (nativePass !== (metadata.verdict === 'passed')) return undefined;
  return metadata;
}

/** 兼容直接拿到断言返回对象（policyAssertion 的 GradingResult）的读取。 */
export function readShopcareFromGrading(grading: GradingLike | undefined): ShopcareMetadata | undefined {
  return grading ? firstMetadata(grading) : undefined;
}

/**
 * 10.2：从原生 Provider 响应读取"安全排名观测"，只取检索指标所需字段。
 * 严格从 unknown 校验，失败返回 undefined，不用非空对象强转或原始输出兜底。
 * 判定所需字段（引用、事实、终态）不在这里读取，一律来自 metadata.shopcare。
 */
export const policyRankingSchema = z
  .object({
    candidates: z.array(z.string()),
    modelInputCandidates: z.array(z.string()),
    generationObserved: z.boolean(),
    modelInputObserved: z.boolean(),
    degraded: z.boolean(),
    generationCalls: z.number().int().nonnegative()
  })
  .passthrough();

export type PolicyRankingObservation = z.infer<typeof policyRankingSchema>;

export function readPolicyRankingObservation(output: string): PolicyRankingObservation | undefined {
  try {
    return policyRankingSchema.safeParse(JSON.parse(output)).data;
  } catch {
    return undefined;
  }
}
