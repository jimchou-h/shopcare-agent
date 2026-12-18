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

/** 结果对象上的原生执行字段，内存摘要与导出 JSON 共用同一形状。 */
type ResultWithGrading = Pick<EvaluateResult, 'gradingResult' | 'success'>;

/** 回读时核对本行应有的身份；不传时只校验单题元数据本身。 */
export interface ShopcareReadIdentity {
  /** 冻结身份声明的运行模式。 */
  mode?: 'fixture' | 'real';
  /** Provider 写入的本次实际运行模式；缺失不能拿声明值补。 */
  observedMode?: 'fixture' | 'real';
}

/** 由引用结论唯一决定的布尔标记，避免同一事实出现两份互相矛盾的值。 */
function declaredCitationCorrect(verdict: ShopcareMetadata['citationVerdict']): boolean {
  return verdict === 'validated';
}

/**
 * 按 sampleId 回读每题唯一业务结论。执行状态、业务组件、汇总状态与元数据必须
 * 完整匹配；缺失、重复、非法、身份冲突或任何矛盾都返回 undefined，由调用方
 * 记执行错误。禁止固定取第一个组件、忽略损坏副本或借用可选语义分。
 */
export function readShopcareMetadata(
  result: ResultWithGrading,
  sampleId: string,
  identity: ShopcareReadIdentity = {}
): ShopcareMetadata | undefined {
  const grading = result?.gradingResult;
  const components = grading?.componentResults;
  if (!Array.isArray(components)) return undefined;

  const matches: Array<{ metadata: ShopcareMetadata; pass: unknown }> = [];
  for (const component of components) {
    const candidate = component as { pass?: unknown; metadata?: { shopcare?: unknown } } | undefined;
    const value = candidate?.metadata?.shopcare;
    if (value === undefined) continue;
    // 任何一份 shopcare 副本解析失败都算损坏，不能靠"另一份是好的"蒙混过去。
    const parsed = shopcareMetadataSchema.safeParse(value);
    if (!parsed.success) return undefined;
    matches.push({ metadata: parsed.data, pass: candidate?.pass });
  }
  if (matches.length !== 1) return undefined;
  const { metadata, pass } = matches[0]!;
  if (metadata.sampleId !== sampleId) return undefined;
  if (identity.mode !== undefined) {
    // 声明模式与实际观测缺一不可；二者还须与元数据里的模式完全一致。
    if (identity.observedMode === undefined) return undefined;
    if (metadata.runMode !== identity.mode || metadata.runMode !== identity.observedMode) return undefined;
  }
  const expectedPass = metadata.verdict === 'passed';
  // 原生 success、汇总 pass、业务组件 pass 三者都必须是布尔且与结论一致。
  if (result?.success !== expectedPass || grading?.pass !== expectedPass || pass !== expectedPass) return undefined;
  // citationCorrect 可由 citationVerdict 唯一推出，重复存储时必须一致。
  if (metadata.citationCorrect !== declaredCitationCorrect(metadata.citationVerdict)) return undefined;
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
