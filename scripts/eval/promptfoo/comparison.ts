import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import type { IntentDataset } from './contracts.js';
import type { IntentFixtures } from './intent-fixtures.js';

/** 比较只读本地保存的报告，不重新执行被测方，也不生成发布决定。 */
const variantCaseSchema = z
  .object({
    sampleId: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
    variant: z.enum(['base', 'candidate']),
    intent: z.enum(['policy', 'exchange', 'address', 'return_request', 'handoff', 'order_query', 'product_qa', 'product_policy_qa', 'clarify'])
  })
  .strict();

export const comparisonFixturesSchema = z
  .object({
    version: z.literal('comparison-variants-v1'),
    description: z.string().min(1),
    cases: z.array(variantCaseSchema).min(1)
  })
  .strict();

export type ComparisonFixtures = z.infer<typeof comparisonFixturesSchema>;
export const COMPARISON_FIXTURES_PATH = new URL('./dataset/comparison-variants-v1.json', import.meta.url);

export async function readComparisonFixtures(
  path: string | URL = COMPARISON_FIXTURES_PATH
): Promise<ComparisonFixtures> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`对照夹具读取失败：${message}`);
  }
  const parsed = comparisonFixturesSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ');
    throw new Error(`对照夹具未通过契约校验：${issues}`);
  }
  return parsed.data;
}

/** 只替换指定样本的固定上游标签，不改期望、输入、判分或线上提示词。 */
export function applyIntentVariant(
  fixtures: IntentFixtures,
  dataset: IntentDataset,
  variants: ComparisonFixtures,
  variant: 'base' | 'candidate'
): IntentFixtures {
  const questionBySample = new Map(dataset.samples.map((sample) => [sample.id, sample.question]));
  const next = structuredClone(fixtures);
  for (const item of variants.cases.filter((entry) => entry.variant === variant)) {
    const question = questionBySample.get(item.sampleId);
    if (!question) throw new Error(`对照夹具引用未冻结样本：${item.sampleId}`);
    const entry = next.responses.find((candidate) => candidate.match.question === question);
    if (!entry) throw new Error(`对照夹具未找到固定响应：${item.sampleId}`);
    entry.completion = { intent: item.intent };
    delete entry.fault;
  }
  return next;
}

export interface ComparableReport {
  suite: string;
  suiteVersion: string;
  fixtureVersion: string;
  toolVersion: string;
  mode: string;
  variant?: string;
  planned: number;
  results: Array<{
    sampleId: string;
    expected: unknown;
    verdict: string;
    failureKind?: string;
  }>;
}

export type Transition = 'improved' | 'regressed' | 'persistent_fail' | 'persistent_pass';

export interface ComparisonResult {
  comparable: boolean;
  reasons: string[];
  suite: string;
  baseVariant?: string;
  candidateVariant?: string;
  configFingerprint?: string;
  planned?: number;
  conservation: { base: boolean; candidate: boolean };
  transitions: Array<{
    sampleId: string;
    baseVerdict: string;
    candidateVerdict: string;
    transition: Transition;
  }>;
  disclosure: string;
}

function isPassed(verdict: string): boolean {
  return verdict === 'passed';
}

function transitionOf(base: string, candidate: string): Transition {
  if (!isPassed(base) && isPassed(candidate)) return 'improved';
  if (isPassed(base) && !isPassed(candidate)) return 'regressed';
  return isPassed(base) ? 'persistent_pass' : 'persistent_fail';
}

/** 判分与夹具版本参与指纹；受控 variant 单独声明，不混进配置指纹。 */
export function configFingerprint(report: ComparableReport): string {
  const stable = {
    suite: report.suite,
    suiteVersion: report.suiteVersion,
    fixtureVersion: report.fixtureVersion,
    toolVersion: report.toolVersion,
    mode: report.mode,
    planned: report.planned,
    expected: report.results.map((item) => [item.sampleId, item.expected])
  };
  return createHash('sha256').update(JSON.stringify(stable)).digest('hex').slice(0, 16);
}

function conservationOf(report: ComparableReport): boolean {
  const counts = report.results.reduce<Record<string, number>>((acc, item) => {
    acc[item.verdict] = (acc[item.verdict] ?? 0) + 1;
    return acc;
  }, {});
  const total = ['passed', 'failed', 'execution_error', 'needs_review', 'not_executed']
    .reduce((sum, key) => sum + (counts[key] ?? 0), 0);
  return total === report.planned && report.results.length === report.planned;
}

export function compareReports(base: ComparableReport, candidate: ComparableReport): ComparisonResult {
  const reasons: string[] = [];
  const result: ComparisonResult = {
    comparable: false,
    reasons,
    suite: base.suite,
    baseVariant: base.variant,
    candidateVariant: candidate.variant,
    planned: base.planned,
    conservation: { base: conservationOf(base), candidate: conservationOf(candidate) },
    transitions: [],
    disclosure: '受控故障注入对照，仅验证差异定位与本地视图；不代表模型质量或发布建议。'
  };

  if (!result.conservation.base) reasons.push('基线计分组不守恒或题量不一致');
  if (!result.conservation.candidate) reasons.push('候选计分组不守恒或题量不一致');
  if (base.mode !== 'fixture' || candidate.mode !== 'fixture') {
    reasons.push('替身与真实模式不可混用，本地对照只接受两次离线运行');
  }
  if (!base.variant || !candidate.variant || base.variant === candidate.variant) {
    reasons.push('必须声明并区分基线与候选 variant');
  }
  const baseIds = base.results.map((item) => item.sampleId);
  const candidateIds = candidate.results.map((item) => item.sampleId);
  if (new Set(baseIds).size !== baseIds.length || new Set(candidateIds).size !== candidateIds.length) {
    reasons.push('样本 ID 重复');
  }
  if (base.planned !== candidate.planned) reasons.push('两侧预定题量不同');
  if (baseIds.length !== candidateIds.length || baseIds.some((id) => !candidateIds.includes(id))) {
    reasons.push('两侧样本 ID 集合不一致，缺题时不得从成功交集重取分母');
  }
  const baseFingerprint = configFingerprint(base);
  const candidateFingerprint = configFingerprint(candidate);
  if (baseFingerprint !== candidateFingerprint) {
    reasons.push(`未声明的配置或判分变化：${baseFingerprint} != ${candidateFingerprint}`);
  }
  result.configFingerprint = baseFingerprint;

  const byId = new Map(candidate.results.map((item) => [item.sampleId, item]));
  for (const item of base.results) {
    const other = byId.get(item.sampleId);
    if (!other) continue;
    result.transitions.push({
      sampleId: item.sampleId,
      baseVerdict: item.verdict,
      candidateVerdict: other.verdict,
      transition: transitionOf(item.verdict, other.verdict)
    });
  }
  result.comparable = reasons.length === 0;
  return result;
}

