import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { z } from 'zod';
import { contentDigest, EXPANDED_PROFILE, NO_VARIANT_DIGEST, PROMPTFOO_SUITES } from './manifest.js';
import { loadSuite } from './public-data.js';
import { evaluateNativeGate } from './native-gate.js';
import { readObservation } from './policy-provider.js';

const digestSchema = z.string().regex(/^[0-9a-f]{12}$/);
const countSchema = z.number().int().nonnegative();
const comparisonReportSchema = z.object({
  resultRef: z.literal('promptfoo-results.json'),
  resultCount: countSchema,
  summary: z.object({ planned: z.number().int().positive(), notExecuted: countSchema }),
  real: z.object({ maxCalls: z.number().int().positive(), remaining: z.array(z.string()) }).optional(),
  identity: z.object({
    suite: z.enum(PROMPTFOO_SUITES),
    profile: z.literal(EXPANDED_PROFILE).optional(),
    suiteVersion: z.string().min(1),
    fixtureVersion: z.string().min(1),
    toolVersion: z.string().min(1),
    scoringVersion: z.string().min(1),
    corpusVersion: z.string().min(1),
    codeCommit: z.string().regex(/^[0-9a-f]{7,40}$/),
    datasetDigest: digestSchema,
    fixturesDigest: digestSchema,
    appliedDigest: digestSchema,
    variantsDigest: z.literal(NO_VARIANT_DIGEST),
    groups: z.record(z.string(), countSchema),
    mode: z.enum(['fixture', 'real']),
    model: z.string().min(1),
    step: z.enum(['classify', 'generate'])
  })
});

const nativeRowsSchema = z.object({ results: z.object({ results: z.array(z.object({
  vars: z.object({ sampleId: z.string() }),
  testCase: z.object({ metadata: z.object({ group: z.string().optional() }) }),
  response: z.object({ output: z.string() }).optional()
})) }) });

type ComparisonReport = z.infer<typeof comparisonReportSchema>;

function comparisonCoverage(report: ComparisonReport) {
  const { planned, notExecuted } = report.summary;
  return { planned, executed: planned - notExecuted, diagnosis: report.identity.groups.diagnosis ?? 0, notExecuted };
}

function readComparisonReport(path: string, side: 'baseline' | 'candidate') {
  try {
    return comparisonReportSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
  } catch {
    throw new Error(`对照报告无效：${side}`);
  }
}

async function comparisonNativeIssues(path: string, report: ComparisonReport): Promise<string[]> {
  const { identity } = report;
  try {
    const expanded = identity.profile ? await import('./expanded-data.js') : undefined;
    const { manifest, fixtures } = await loadSuite(identity.suite, expanded);
    const fixturesDigest = contentDigest(fixtures);
    if (identity.suiteVersion !== manifest.version || identity.datasetDigest !== manifest.datasetDigest ||
        identity.fixtureVersion !== fixtures.version || identity.fixturesDigest !== fixturesDigest ||
        identity.appliedDigest !== fixturesDigest || report.summary.planned !== manifest.planned ||
        contentDigest(Object.entries(identity.groups).sort()) !== contentDigest(Object.entries(manifest.groups).sort())) {
      return ['identity_unverified'];
    }
    const native = nativeRowsSchema.parse(JSON.parse(readFileSync(resolve(dirname(path), report.resultRef), 'utf8')));
    const groups = Object.fromEntries(manifest.samples.map((sample) => [sample.sampleId, sample.group]));
    // 复用门禁的分母、ID、分组、模式核对。对照保留有业务失败的完整运行。
    const gate = evaluateNativeGate({
      suite: identity.suite,
      mode: identity.mode,
      planned: manifest.planned,
      expectedIds: manifest.samples.map((sample) => sample.sampleId),
      expectedGroups: groups,
      diagnosisIds: [],
      results: native.results.results.map((row) => {
        const { sampleId } = row.vars;
        const observed = row.response?.output && identity.suite === 'policy'
          ? readObservation(row.response.output)?.runMode : undefined;
        const group = row.testCase.metadata.group ?? (identity.profile ? '' : groups[sampleId]);
        return { sampleId, group, mode: observed, verdict: 'passed' };
      })
    });
    return gate.reasons;
  } catch {
    return ['native_coverage_unverified'];
  }
}

/** 对照门禁只核对公开报告的身份和原生覆盖，具体逐题差异仍由 Promptfoo 查看器呈现。 */
export async function comparePublicReports(baselinePath: string, candidatePath: string) {
  const baseline = readComparisonReport(baselinePath, 'baseline');
  const candidate = readComparisonReport(candidatePath, 'candidate');
  const base = baseline.identity;
  const other = candidate.identity;
  if (base.suite === 'conversation' || other.suite === 'conversation') {
    // 对话专项逐键证据带 75 个计划键的逐轮观测，复制整题结果不比对本工具能证明的差异，
    // 避免把缺字段误读成可比较；需要对照时直接比较原生运行历史中的逐轮元数据。
    return {
      comparable: false,
      reasons: ['conversation_compare_unsupported'],
      baseline: comparisonCoverage(baseline),
      candidate: comparisonCoverage(candidate)
    };
  }
  if (base.suite === 'multi-policy' || other.suite === 'multi-policy') {
    // 双问专项的整轮、单问基线与控制项计划键不等价于逐题结果，同样不走通用对照。
    return {
      comparable: false,
      reasons: ['multi_policy_compare_unsupported'],
      baseline: comparisonCoverage(baseline),
      candidate: comparisonCoverage(candidate)
    };
  }
  if (base.suite === 'tasks' || other.suite === 'tasks') {
    // 任务专项以场景执行为单位（临时 SQLite 与 MCP 副作用），计划键旁带持久化观测，不走逐题对照。
    return {
      comparable: false,
      reasons: ['tasks_compare_unsupported'],
      baseline: comparisonCoverage(baseline),
      candidate: comparisonCoverage(candidate)
    };
  }
  const reasons: string[] = [];
  if (base.profile !== other.profile) reasons.push('profile_mismatch');
  if (base.suite !== other.suite || base.suiteVersion !== other.suiteVersion) reasons.push('suite_version_mismatch');
  if (base.datasetDigest !== other.datasetDigest) reasons.push('dataset_digest_mismatch');
  if (base.fixtureVersion !== other.fixtureVersion || base.fixturesDigest !== other.fixturesDigest ||
      base.appliedDigest !== other.appliedDigest) reasons.push('response_digest_mismatch');
  if (contentDigest(Object.entries(base.groups).sort()) !== contentDigest(Object.entries(other.groups).sort())) {
    reasons.push('groups_mismatch');
  }
  if (base.mode !== other.mode || base.model !== other.model || base.step !== other.step ||
      base.scoringVersion !== other.scoringVersion || base.corpusVersion !== other.corpusVersion ||
      base.toolVersion !== other.toolVersion || baseline.real?.maxCalls !== candidate.real?.maxCalls) {
    reasons.push('configuration_mismatch');
  }
  for (const [side, report] of [['baseline', baseline], ['candidate', candidate]] as const) {
    if (report.summary.notExecuted > 0 || report.resultCount !== report.summary.planned ||
        (report.identity.mode === 'real' && (!report.real || report.real.remaining.length > 0))) {
      reasons.push(`${side}_coverage_incomplete`);
    }
  }
  if (reasons.length === 0) {
    const [left, right] = await Promise.all([
      comparisonNativeIssues(baselinePath, baseline), comparisonNativeIssues(candidatePath, candidate)
    ]);
    reasons.push(...left.map((reason) => `baseline_${reason}`), ...right.map((reason) => `candidate_${reason}`));
  }
  return { comparable: reasons.length === 0, reasons, baseline: comparisonCoverage(baseline), candidate: comparisonCoverage(candidate) };
}
