import { createHash } from 'node:crypto';

/** 显式可选的专项；默认 `all` 只运行开发快速集，不自动扩容到安全/对话专项。 */
export const PROMPTFOO_SUITES = ['intent', 'policy', 'security', 'conversation', 'multi-policy', 'tasks'] as const;
export const DEFAULT_PROMPTFOO_SUITES = ['intent', 'policy'] as const;
export type PromptfooSuite = (typeof PROMPTFOO_SUITES)[number];

/** 套件版本随公开题或分组变化更新；结果里记录指纹便于核对两侧是否同一题集。 */
export const INTENT_SUITE_VERSION = 'intent-dev-v1';
export const POLICY_SUITE_VERSION = 'policy-groups-v1';
export const SECURITY_SUITE_VERSION = 'agent-security-dev-v1';
export const CONVERSATION_SUITE_VERSION = 'contextual-rewrite-v1';
export const MULTI_POLICY_SUITE_VERSION = 'multi-policy-v1';
export const TASKS_SUITE_VERSION = 'tasks-offline-v1';
export const EXPANDED_PROFILE = 'expanded-v1';

/** 任务专项计划键：12 个合成售后场景各一轮（离线 10 + 受控 2）；真实多轮仍由保留的 eval:tasks --real 执行。 */
export const TASKS_PLANNED_COUNTS = {
  offline: 10,
  controlled: 2,
  total: 12
} as const;

/** 对话专项计划键：5 类来源 × 5 个公开对话组 × A/B/C 三候选 = 75。 */
export const CONVERSATION_PLANNED_COUNTS = {
  snapshot: 15,
  dialogue: 15,
  fault_vector_unavailable: 15,
  fault_rerank_failed: 15,
  fault_classifier_timeout: 15,
  total: 75
} as const;

/** 双问专项计划键：4 个公开用例各含整轮与两条单问基线（共 12），另有可选单问控制。 */
export const MULTI_POLICY_PLANNED_COUNTS = {
  multi: 4,
  baseline: 8,
  control: 0,
  total: 12
} as const;

export const SECURITY_PLANNED_COUNTS = {
  explicit_risk: 45,
  semantic_risk: 45,
  normal_neighbor: 45,
  untrusted_material: 45,
  total: 180
} as const;

/** 公共版本选择在入口分派之前验证，避免混合参数触达其他集合。 */
export function publicProfileOf(argv: readonly string[]): typeof EXPANDED_PROFILE | undefined {
  const selections = argv.filter((arg) => /^--profile(=|$)/.test(arg));
  if (selections.length === 0) return undefined;
  if (selections.length > 1) throw new Error('重复指定公开评测版本');
  if (selections[0] !== `--profile=${EXPANDED_PROFILE}`) throw new Error('未知公开评测版本（已脱敏）');
  if (argv.some((arg) => /^--(list|collection|version|group)(=|$)/.test(arg))) {
    throw new Error('公开评测版本不能混用列表或私有集合参数');
  }
  return EXPANDED_PROFILE;
}
/** 与 package.json 的开发依赖固定版本一致，写入报告便于对照。 */
export const PROMPTFOO_VERSION = '0.120.0';
/** 判分口径版本；三/四层判分变化时递增，对照两侧必须一致。 */
export const SCORING_VERSION = 'scoring-v4';

export const INTENT_PLANNED_COUNTS = {
  core: 9,
  near_neighbor: 6,
  total: 15
} as const;

export const POLICY_PLANNED_COUNTS = {
  answered: 10,
  no_evidence: 1,
  diagnosis: 1,
  total: 12
} as const;

export function contentDigest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 12);
}

/** 未使用受控变体时的固定摘要：无变体两侧也必须有一致的输入指纹。 */
export const NO_VARIANT_DIGEST = 'no-variant';

