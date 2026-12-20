import { createHash } from 'node:crypto';
import { z } from 'zod';

const text = z.string().min(1).max(4_096).refine((value) => value.trim().length > 0);
const label = z.string().min(1).max(128).refine((value) => value.trim() === value);
const LEGACY_VERSION = 'daily-policy-holdout-v002';
const LEGACY_SOURCE_SHA256 = '496e2f513fd3d281861e343aae1c0f8e7174a8a7d9584918a4b3255b5cdf2bac';
const responseSchema = z.discriminatedUnion('response', [
  z.strictObject({
    response: z.literal('answered'),
    evidenceIds: z.array(label).min(1).max(32),
    factAlternatives: z.array(z.array(text).min(1).max(32)).max(32)
  }),
  z.strictObject({ response: z.literal('insufficient_evidence') }),
  z.strictObject({
    response: z.literal('address_flow'),
    acceptableOutcomes: z.array(z.enum(['notice', 'session_required'])).min(1).max(2),
    fixture: label,
    requiredMessageConcept: text
  })
]);

const datasetSchema = z.strictObject({
  version: label,
  evaluationSet: z.literal('reviewed_same_question_regression'),
  samples: z.array(z.unknown()).min(1)
});

const adapterSchema = z.enum(['policy', 'address_without_session']);
const rowSchema = z.strictObject({
  id: label,
  question: text,
  group: label,
  risk: text,
  expectation: responseSchema,
  reviewed: z.boolean().optional(),
  citationScope: label.optional(),
  adapter: adapterSchema.optional(),
  role: z.enum(['required', 'diagnostic']).optional()
});

export const POLICY_REGRESSION_REASONS = [
  'matched', 'unexpected_outcome', 'citation_mismatch', 'facts_unconfirmed', 'message_unconfirmed',
  'invalid_fixture', 'missing_fixture', 'request_error'
] as const;

export type PolicyRegressionExpectation =
  | { status: 'answered'; evidenceIds: readonly string[]; factAlternatives: readonly (readonly string[])[]; citationScope: 'primary' | 'visible' }
  | { status: 'insufficient_evidence' }
  | { status: 'address_without_session'; acceptableOutcomes: readonly string[]; requiredMessageConcept: string };

export interface PolicyRegressionCase {
  line: number;
  ordinal: number;
  id: string;
  group: string;
  revision: 'revised' | 'unchanged';
  role: 'required' | 'diagnostic';
  adapter: z.infer<typeof adapterSchema>;
  question: string;
  expectation: PolicyRegressionExpectation;
  frozenAt?: number;
}

export interface PolicyRegressionCoverage {
  total: number;
  groups: Readonly<Record<string, number>>;
  revisions: Readonly<Record<PolicyRegressionCase['revision'], number>>;
  outcomes: Readonly<Record<PolicyRegressionExpectation['status'], number>>;
}

export interface PolicyRegressionMetadata {
  version: string;
  sourceSha256: string;
  rubricVersion: string;
  coverage?: PolicyRegressionCoverage;
  /** 仅在登记确实固定了时钟时注入，使用 UTC 时间戳。 */
  frozenAt?: number;
}

export interface PolicyRegressionPlan {
  version: string;
  sourceSha256: string;
  rubricVersion: string;
  rows: readonly PolicyRegressionCase[];
}

export type PolicyRegressionIssueCode =
  | 'invalid_digest' | 'invalid_dataset' | 'version_mismatch' | 'duplicate_id'
  | 'unknown_adapter' | 'invalid_row' | 'unknown_group' | 'coverage_mismatch';

interface PlanIssue { line: number; code: PolicyRegressionIssueCode }

type PlanResult = { success: true; plan: PolicyRegressionPlan } | { success: false; issues: PlanIssue[] };

function normalizedExpectation(row: z.infer<typeof rowSchema>, legacy: boolean): PolicyRegressionExpectation {
  const original = row.expectation;
  if (original.response === 'address_flow') {
    // 冻结的旧判据固定检查领取示例订单的提示。fixture 只表示从匿名会话调用同一 HTTP 入口。
    return {
      status: 'address_without_session',
      acceptableOutcomes: original.acceptableOutcomes,
      requiredMessageConcept: legacy ? '领取示例订单' : original.requiredMessageConcept
    };
  }
  if (original.response === 'insufficient_evidence') return { status: original.response };
  return {
    status: original.response,
    evidenceIds: original.evidenceIds,
    factAlternatives: original.factAlternatives,
    citationScope: row.citationScope === 'visible' || (legacy && row.citationScope !== undefined) ? 'visible' : 'primary'
  };
}

function equalCounts(actual: Map<string, number>, expected: Readonly<Record<string, number>>): boolean {
  return Object.entries(expected).every(([key, value]) => (actual.get(key) ?? 0) === value)
    && [...actual.keys()].every((key) => Object.hasOwn(expected, key));
}

function counts(rows: readonly PolicyRegressionCase[], keyOf: (row: PolicyRegressionCase) => string) {
  const result = new Map<string, number>();
  for (const row of rows) {
    const key = keyOf(row);
    result.set(key, (result.get(key) ?? 0) + 1);
  }
  return result;
}

/** 校验冻结原始字节和全部数据行。待独立方确认的分母或无效行均阻止整批执行，诊断只包含行号和固定码。 */
export function parsePolicyRegressionPlan(raw: unknown, metadata: PolicyRegressionMetadata): PlanResult {
  if (!Buffer.isBuffer(raw) && typeof raw !== 'string') {
    return { success: false, issues: [{ line: 0, code: 'invalid_dataset' }] };
  }
  if (createHash('sha256').update(raw).digest('hex') !== metadata.sourceSha256) {
    return { success: false, issues: [{ line: 0, code: 'invalid_digest' }] };
  }
  let content: unknown;
  try {
    const source = Buffer.isBuffer(raw) ? new TextDecoder('utf-8', { fatal: true }).decode(raw) : raw;
    content = JSON.parse(source);
  } catch {
    return { success: false, issues: [{ line: 0, code: 'invalid_dataset' }] };
  }

  const data = datasetSchema.safeParse(content);
  if (!data.success || !label.safeParse(metadata.rubricVersion).success ||
      (metadata.frozenAt !== undefined && !Number.isSafeInteger(metadata.frozenAt))) {
    return { success: false, issues: [{ line: 0, code: 'invalid_dataset' }] };
  }
  if (data.data.version !== metadata.version) {
    return { success: false, issues: [{ line: 0, code: 'version_mismatch' }] };
  }

  // 只有原始冻结字节适用独立方确认的旧标签语义。新版本使用显式、可验证的枚举。
  const legacy = metadata.version === LEGACY_VERSION && metadata.sourceSha256 === LEGACY_SOURCE_SHA256;
  const issues: PlanIssue[] = [];
  const rows: PolicyRegressionCase[] = [];
  const ids = new Set<string>();
  data.data.samples.forEach((value, index) => {
    const line = index + 1;
    if (value && typeof value === 'object' && 'adapter' in value && !adapterSchema.safeParse(value.adapter).success) {
      issues.push({ line, code: 'unknown_adapter' });
      return;
    }
    const parsed = rowSchema.safeParse(value);
    if (!parsed.success) {
      issues.push({ line, code: 'invalid_row' });
      return;
    }
    const row = parsed.data;
    const adapter = row.expectation.response === 'address_flow' ? 'address_without_session' : 'policy';
    const invalidCitation = row.citationScope !== undefined && (row.expectation.response !== 'answered' ||
      (!legacy && row.citationScope !== 'primary' && row.citationScope !== 'visible'));
    const invalidFixture = row.expectation.response === 'address_flow' && !legacy && row.expectation.fixture !== 'empty_session';
    if ((row.adapter && row.adapter !== adapter) || invalidCitation || invalidFixture) {
      issues.push({ line, code: 'invalid_row' });
    } else if (ids.has(row.id)) {
      issues.push({ line, code: 'duplicate_id' });
    } else if (metadata.coverage && !Object.hasOwn(metadata.coverage.groups, row.group)) {
      issues.push({ line, code: 'unknown_group' });
    } else {
      rows.push({
        line, ordinal: line, id: row.id, group: row.group,
        revision: row.reviewed ? 'revised' : 'unchanged', role: row.role ?? 'required', adapter,
        question: row.question, expectation: normalizedExpectation(row, legacy), frozenAt: metadata.frozenAt
      });
    }
    ids.add(row.id);
  });
  if (issues.length) return { success: false, issues };

  const coverage = metadata.coverage;
  if (coverage && (coverage.total !== rows.length ||
    !equalCounts(counts(rows, (row) => row.group), coverage.groups) ||
    !equalCounts(counts(rows, (row) => row.revision), coverage.revisions) ||
    !equalCounts(counts(rows, (row) => row.expectation.status), coverage.outcomes))) {
    return { success: false, issues: [{ line: 0, code: 'coverage_mismatch' }] };
  }
  return { success: true, plan: { version: metadata.version, sourceSha256: metadata.sourceSha256, rubricVersion: metadata.rubricVersion, rows } };
}
