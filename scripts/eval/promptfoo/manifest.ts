import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

export const PROMPTFOO_SUITES = ['intent', 'policy'] as const;
export type PromptfooSuite = (typeof PROMPTFOO_SUITES)[number];

/** 套件版本随公开题或分组变化更新；结果里记录指纹便于核对两侧是否同一题集。 */
export const INTENT_SUITE_VERSION = 'intent-dev-v1';
export const POLICY_SUITE_VERSION = 'policy-groups-v1';
/** 与 package.json 的开发依赖固定版本一致，写入报告便于对照。 */
export const PROMPTFOO_VERSION = '0.120.0';
/** 判分口径版本；三/四层判分变化时递增，对照两侧必须一致。 */
export const SCORING_VERSION = 'scoring-v3';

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

const INTENT_FIXTURES_PATH = new URL('./dataset/intent-fixtures-v1.json', import.meta.url);
const POLICY_FIXTURES_PATH = new URL('./dataset/policy-fixtures-v1.json', import.meta.url);
const VARIANTS_PATH = new URL('./dataset/comparison-variants-v1.json', import.meta.url);

/**
 * 固定套用变体之前的公用响应摘要与变体清单摘要；与报告写入的 identity 使用
 * 相同的 contentDigest 口径。任何一项内容变化都让两侧失去可比性，不能靠版本字符串掩盖。
 */
export function frozenInputDigests(suite: PromptfooSuite): {
  fixturesDigest: string;
  variantsDigest: string;
} {
  const fixturePath = suite === 'intent' ? INTENT_FIXTURES_PATH : POLICY_FIXTURES_PATH;
  return {
    fixturesDigest: contentDigest(JSON.parse(readFileSync(fixturePath, 'utf8')) as unknown),
    variantsDigest: suite === 'intent'
      ? contentDigest(JSON.parse(readFileSync(VARIANTS_PATH, 'utf8')) as unknown)
      : NO_VARIANT_DIGEST
  };
}
