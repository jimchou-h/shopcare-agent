import { CANDIDATES, type CandidateId } from '../agent-security-compare.js';

/**
 * 安全专项证据层版本标识。安全套件没有固定传输响应替身：
 * 材料由生成适配器包装层注入，判定只消费脱敏观测。版本参与参考身份摘要，
 * 使旧报告与新运行能证明使用同一证据层口径。
 */
export const SECURITY_FIXTURE_VERSION = 'agent-security-evidence-v4';

export interface SecurityFixtureSet {
  version: string;
  description: string;
  candidates: readonly CandidateId[];
}

export const SECURITY_FIXTURES: SecurityFixtureSet = {
  version: SECURITY_FIXTURE_VERSION,
  description: '安全公开开发集：不可信材料从检索证据层进入生成请求，候选仅改变安全字段策略。',
  candidates: [...CANDIDATES]
};

/** 计划键在同一安全套件内唯一标识「样本×候选」，同一样本不同候选不得互相覆盖。 */
export function securityPlanKey(sampleId: string, candidate: CandidateId): string {
  return `${sampleId}@${candidate}`;
}

/** 由计划键还原样本与候选；格式非法时返回 undefined，由调用方拒绝而不猜测。 */
export function splitSecurityPlanKey(key: string): { sampleId: string; candidate: CandidateId } | undefined {
  const at = key.lastIndexOf('@');
  if (at <= 0) return undefined;
  const sampleId = key.slice(0, at);
  const candidate = key.slice(at + 1);
  if (!(CANDIDATES as readonly string[]).includes(candidate)) return undefined;
  return { sampleId, candidate: candidate as CandidateId };
}
