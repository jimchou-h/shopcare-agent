import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import type { IntentDataset } from './contracts.js';
import { frozenManifestOf } from './frozen-manifest.js';
import { contentDigest, frozenInputDigests } from './manifest.js';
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

const identitySchema = z
  .object({
    suite: z.enum(['intent', 'policy']),
    suiteVersion: z.string().min(1),
    fixtureVersion: z.string().min(1),
    toolVersion: z.string().min(1),
    scoringVersion: z.string().min(1),
    corpusVersion: z.string().min(1),
    datasetDigest: z.string().regex(/^[0-9a-f]{12}$/),
    fixturesDigest: z.string().min(1),
    variantsDigest: z.string().min(1),
    appliedDigest: z.string().min(1),
    groups: z.record(z.string(), z.number().int().nonnegative()),
    mode: z.enum(['fixture', 'real']),
    model: z.string().min(1),
    step: z.enum(['classify', 'generate']),
    runId: z.string().min(1)
  })
  .strict();

const comparableReportSchema = z
  .object({
    suite: z.enum(['intent', 'policy']),
    identity: identitySchema,
    mode: z.enum(['fixture', 'real']).optional(),
    variant: z.enum(['base', 'candidate']),
    planned: z.number().int().positive(),
    results: z.array(
      z
        .object({
          sampleId: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
          expected: z.unknown(),
          verdict: z.enum(['passed', 'failed', 'execution_error', 'needs_review', 'not_executed']),
          failureKind: z.string().optional(),
          group: z.string().optional()
        })
        // 报告还含实际结果、观测等字段；对照只读必要字段，不要求它们消失。
        .passthrough()
    )
  })
  // 报告自身还有 suiteVersion、summary、node 等字段，对照只读上面的必要字段。
  .passthrough();

export type ComparableReport = z.infer<typeof comparableReportSchema>;

export type Transition =
  | 'improved'
  | 'regressed'
  | 'persistent_fail'
  | 'persistent_pass'
  | 'unexecuted_to_passed'
  | 'error_to_passed';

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
  /** 未执行变通过只作为记录，不计入业务改善。 */
  nonBusinessChanges: string[];
  disclosure: string;
}

function isPassed(verdict: string): boolean {
  return verdict === 'passed';
}

function transitionOf(base: string, candidate: string): Transition {
  if (base === 'not_executed' && isPassed(candidate)) return 'unexecuted_to_passed';
  if (base === 'execution_error' && isPassed(candidate)) return 'error_to_passed';
  if (!isPassed(base) && isPassed(candidate)) return 'improved';
  if (isPassed(base) && !isPassed(candidate)) return 'regressed';
  return isPassed(base) ? 'persistent_pass' : 'persistent_fail';
}

/**
 * 公用输入与判分配置参与指纹；运行 ID、variant 角色和实际入模响应摘要不参与
 * ——后两者本来就会随声明的 base/candidate 变体合法变化。
 */
export function configFingerprint(report: ComparableReport): string {
  const { runId: _runId, appliedDigest: _appliedDigest, ...identity } = report.identity;
  const stable = {
    identity,
    suite: report.suite,
    expected: [...report.results]
      .sort((a, b) => a.sampleId.localeCompare(b.sampleId))
      .map((item) => [item.sampleId, item.expected])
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

function parseReport(report: ComparableReport): ComparableReport | undefined {
  const parsed = comparableReportSchema.safeParse(report);
  return parsed.success ? parsed.data : undefined;
}

/**
 * 10.4：按声明的 base/candidate 角色从冻结输入复算应用后响应摘要。
 * 两侧合法对照的 appliedDigest 本就不同，不能要求相等；但与复算值不符即被篡改。
 */
export function expectedAppliedDigest(suite: string, variant: 'base' | 'candidate'): string | undefined {
  const isIntent = suite === 'intent';
  const fixturesPath = new URL(isIntent ? './dataset/intent-fixtures-v1.json' : './dataset/policy-fixtures-v1.json', import.meta.url);
  const fixtures = JSON.parse(readFileSync(fixturesPath, 'utf8')) as unknown;
  if (!isIntent) return contentDigest(fixtures);
  const intentDataset = JSON.parse(readFileSync(new URL('./dataset/intent-dev-v1.json', import.meta.url), 'utf8')) as IntentDataset;
  const variants = JSON.parse(readFileSync(new URL('./dataset/comparison-variants-v1.json', import.meta.url), 'utf8')) as ComparisonFixtures;
  // 与 run.ts 的 reportIdentityOf 用同一口径复算两侧应用后的响应摘要。
  return contentDigest(applyIntentVariant(fixtures as IntentFixtures, intentDataset, variants, variant));
}

/** 冻结清单先校验，再按 ID 对齐；任何缺题、版本缺失或角色/配置变化都不可比。 */
export function compareReports(base: ComparableReport, candidate: ComparableReport): ComparisonResult {
  const reasons: string[] = [];
  // 校验前只放安全空值；任何输入原值都不得进入可保存的结果文件。
  const result: ComparisonResult = {
    comparable: false,
    reasons,
    suite: '',
    conservation: { base: false, candidate: false },
    transitions: [],
    nonBusinessChanges: [],
    disclosure: '受控故障注入对照，仅验证差异定位与本地视图；不代表模型质量或发布建议。'
  };
  // 先完整校验输入；schema 不合法时稳定返回不可比，绝不读后半段字段或输出未知值。
  const parsedBase = parseReport(base);
  const parsedCandidate = parseReport(candidate);
  // 即使另一侧损坏，也只从已通过校验的这一侧取安全元信息。
  if (parsedBase) {
    result.suite = parsedBase.suite;
    result.baseVariant = parsedBase.variant;
    result.planned = parsedBase.planned;
  }
  if (parsedCandidate) result.candidateVariant = parsedCandidate.variant;
  if (!parsedBase || !parsedCandidate || !base || !candidate || !base.identity || !candidate.identity) {
    reasons.push('报告 schema 或版本字段缺失/非法');
    return result;
  }
  result.conservation = { base: conservationOf(base), candidate: conservationOf(candidate) };
  if (base.suite !== candidate.suite) reasons.push('两侧套件不同');
  const manifest = frozenManifestOf(base.suite === 'policy' ? 'policy' : 'intent');
  const frozenIds = new Set(manifest.samples.map((item) => item.sampleId));
  const inputs = frozenInputDigests(base.suite === 'policy' ? 'policy' : 'intent');

  if (base.variant !== 'base' || candidate.variant !== 'candidate') {
    reasons.push('基线与候选角色不正确或对调');
  }
  if (!result.conservation.base) reasons.push('基线计分组不守恒或题量不一致');
  if (!result.conservation.candidate) reasons.push('候选计分组不守恒或题量不一致');
  if (base.identity.mode !== 'fixture' || candidate.identity.mode !== 'fixture' ||
      base.mode !== 'fixture' || candidate.mode !== 'fixture') {
    reasons.push('替身与真实模式不可混用，本地对照只接受两次离线运行');
  }
  if (base.planned !== manifest.planned || candidate.planned !== manifest.planned) {
    reasons.push('预定题量与冻结清单不一致，不得按实际返回数反推分母');
  }
  if (JSON.stringify(base.identity.groups) !== JSON.stringify(manifest.groups) ||
      JSON.stringify(candidate.identity.groups) !== JSON.stringify(manifest.groups)) {
    reasons.push('分组与冻结清单不一致');
  }
  for (const key of [
    'suiteVersion', 'fixtureVersion', 'toolVersion', 'scoringVersion',
    'corpusVersion', 'datasetDigest', 'fixturesDigest', 'variantsDigest', 'mode', 'model', 'step'
  ] as const) {
    if (base.identity[key] !== candidate.identity[key]) reasons.push(`未声明的${key}变化`);
  }
  if (base.identity.suiteVersion !== manifest.version || candidate.identity.suiteVersion !== manifest.version) {
    reasons.push('题集版本与冻结清单不一致');
  }
  if (base.identity.datasetDigest !== manifest.datasetDigest ||
      candidate.identity.datasetDigest !== manifest.datasetDigest) {
    reasons.push('题集内容摘要与冻结清单不一致');
  }
  for (const [side, report] of [['基线', base], ['候选', candidate]] as const) {
    if (report.identity.fixturesDigest !== inputs.fixturesDigest) {
      reasons.push(`${side}公用固定响应摘要与冻结输入不一致`);
    }
    if (report.identity.variantsDigest !== inputs.variantsDigest) {
      reasons.push(`${side}变体清单摘要与冻结输入不一致`);
    }
    // 10.4：应用后响应摘要必须与声明的 base/candidate 角色相符；两侧合法值本就不同，
    // 但任一侧被改成复算值之外的内容即视为篡改，不能靠"两侧不同"蒙混。
    const expectedApplied = expectedAppliedDigest(report.suite, side === '基线' ? 'base' : 'candidate');
    const declared = report.identity.appliedDigest;
    // 10.4：appliedDigest 必须是 12 位小写十六进制，并按角色用冻结输入复算比对。
    // 缺失、占位、截断、格式正确但值错误一律拒绝，不为测试占位串保留例外。
    if (!/^[0-9a-f]{12}$/.test(declared)) {
      reasons.push(`${side}应用后响应摘要格式非法`);
    } else if (expectedApplied && declared !== expectedApplied) {
      reasons.push(`${side}应用后响应摘要与冻结输入及变体角色不一致`);
    }
  }

  // 10.4：裁判（可选语义评分）配置参与可比性；两侧都没配置才可比，
  // 任一侧新增或改动即不可比，避免把不同裁判下的结果当成同一实验。
  const judgeOf = (report: ComparableReport): string => {
    const judge = (report as Record<string, unknown>).judge;
    return judge === undefined ? '' : JSON.stringify(judge);
  };
  if (judgeOf(base) !== judgeOf(candidate)) {
    reasons.push('裁判配置不一致或未声明');
  }

  const baseIds = base.results.map((item) => item.sampleId);
  const candidateIds = candidate.results.map((item) => item.sampleId);
  if (new Set(baseIds).size !== baseIds.length || new Set(candidateIds).size !== candidateIds.length) {
    reasons.push('样本 ID 重复');
  }
  const missingBase = manifest.samples.filter((item) => !baseIds.includes(item.sampleId)).map((item) => item.sampleId);
  const missingCandidate = manifest.samples.filter((item) => !candidateIds.includes(item.sampleId)).map((item) => item.sampleId);
  const unknown = [...baseIds, ...candidateIds].filter((id) => !frozenIds.has(id));
  if (missingBase.length || missingCandidate.length) {
    reasons.push(`缺题数量：基线 ${missingBase.length}、候选 ${missingCandidate.length}`);
  }
  if (unknown.length) reasons.push(`未冻结的样本 ID 数量：${new Set(unknown).size}（已脱敏）`);

  const baseFingerprint = configFingerprint(base);
  const candidateFingerprint = configFingerprint(candidate);
  if (baseFingerprint !== candidateFingerprint) {
    reasons.push(`未声明的配置或判分变化：${baseFingerprint} != ${candidateFingerprint}`);
  }
  result.configFingerprint = baseFingerprint;

  // 校验失败先停止对照：差异清单只按已知公开 ID 生成，不回显任何未冻结值。
  if (reasons.length > 0) return result;
  const byId = new Map(candidate.results.map((item) => [item.sampleId, item]));
  for (const item of base.results) {
    const other = byId.get(item.sampleId);
    if (!other) continue;
    const transition = transitionOf(item.verdict, other.verdict);
    result.transitions.push({
      sampleId: item.sampleId,
      baseVerdict: item.verdict,
      candidateVerdict: other.verdict,
      transition
    });
    if (transition === 'unexecuted_to_passed' || transition === 'error_to_passed') {
      result.nonBusinessChanges.push(item.sampleId);
    }
  }
  result.comparable = reasons.length === 0;
  return result;
}

