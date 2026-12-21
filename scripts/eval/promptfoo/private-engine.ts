import { randomUUID } from 'node:crypto';
import dgram from 'node:dgram';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import type { EvaluateTestSuite } from 'promptfoo';
import { z } from 'zod';
import type { GateVerdict } from './native-gate.js';
import { POLICY_REGRESSION_REASONS, type PolicyRegressionCase, type PolicyRegressionPlan } from './policy-regression-plan.js';
import type { PolicyRegressionResult } from './policy-regression.js';

const verdicts = ['passed', 'failed', 'execution_error', 'needs_review', 'not_executed'] as const;
const nativeStatuses = ['passed', 'failed', 'error', 'review'] as const;
const gateReasons = [
  'mandatory_failed', 'mandatory_execution_error', 'mandatory_needs_review', 'mandatory_not_executed',
  'framework_error', 'network_blocked'
] as const;
type GateReason = typeof gateReasons[number];

const count = z.number().int().nonnegative();
const ratioSchema = z.strictObject({ numerator: z.number().nonnegative(), denominator: count, value: z.number().min(0).max(1).nullable() });
const failureCategoriesSchema = z.partialRecord(z.enum([...POLICY_REGRESSION_REASONS, 'timeout']), count);
const tallySchema = z.strictObject({
  counts: z.strictObject({ planned: count, passed: count, failed: count, execution_error: count, needs_review: count, not_executed: count }),
  failureCategories: failureCategoriesSchema,
  metrics: z.strictObject({
    hitAt5: ratioSchema,
    mrrAt5: ratioSchema,
    recallAt5: ratioSchema,
    endToEndModelInputEvidence: ratioSchema,
    citationCorrectness: ratioSchema,
    keyFacts: ratioSchema,
    falseRefusal: ratioSchema,
    noEvidenceFalseAnswer: ratioSchema,
    modelCorrectRefusal: ratioSchema,
    routingLoss: count,
    validShortCircuit: count,
    missingRanking: count,
    missingModelInput: count,
    missingObservations: z.strictObject({
      citationCorrectness: count,
keyFacts: count,
falseRefusal: count,
      noEvidenceFalseAnswer: count,
modelCorrectRefusal: count
    }),
    modelCalls: count,
    classificationCalls: count,
    generationCalls: count,
    serviceBlockedModelAnswers: count,
    modelCallsMissing: count
  })
}).refine(({ counts }) => verdicts.reduce((sum, verdict) => sum + counts[verdict], 0) === counts.planned);

/** 父进程在核准冻结组名之后才可发布。逐题标识、框架对象和业务正文均无输出字段。 */
export const privatePromptfooReportSchema = z.strictObject({
  ok: z.boolean(),
  total: tallySchema,
  groups: z.array(z.strictObject({ group: z.string().min(1).max(128), tally: tallySchema })),
  revisions: z.strictObject({ revised: tallySchema, unchanged: tallySchema }),
  roles: z.strictObject({ required: tallySchema, diagnostic: tallySchema }),
  gateReasons: z.array(z.enum(gateReasons))
}).refine((report) => report.ok === (report.gateReasons.length === 0));

export type PrivatePromptfooReport = z.infer<typeof privatePromptfooReportSchema>;

type PrivateExecution = (row: PolicyRegressionCase, signal: AbortSignal) => Promise<PolicyRegressionResult>;
type VerdictMetrics = Partial<PolicyRegressionResult['metrics']>;
type FailureCategory = keyof z.infer<typeof failureCategoriesSchema>;
interface CaseCompletion { status: PolicyRegressionResult['status']; reason: FailureCategory; metrics?: VerdictMetrics }
interface Observation { verdict: GateVerdict; completion?: CaseCompletion }

function ratio(numerator: number, denominator: number): z.infer<typeof ratioSchema> {
  return { numerator, denominator, value: denominator === 0 ? null : numerator / denominator };
}

function tally(rows: readonly PolicyRegressionCase[], observed: ReadonlyMap<PolicyRegressionCase, Observation>): z.infer<typeof tallySchema> {
  const counts = { planned: rows.length, passed: 0, failed: 0, execution_error: 0, needs_review: 0, not_executed: 0 };
  const failureCategories: Partial<Record<FailureCategory, number>> = {};
  const answered: VerdictMetrics[] = [];
  const noEvidence: VerdictMetrics[] = [];
  let modelCalls = 0;
  let classificationCalls = 0;
  let generationCalls = 0;
  let serviceBlockedModelAnswers = 0;
  let modelCallsMissing = 0;
  for (const row of rows) {
    const result = observed.get(row);
    counts[result?.verdict ?? 'not_executed'] += 1;
    const completion = result?.completion;
    if (completion && completion.status !== 'passed') {
      failureCategories[completion.reason] = (failureCategories[completion.reason] ?? 0) + 1;
    }
    const metrics = completion?.metrics;
    if (metrics?.modelCalls === undefined) modelCallsMissing += 1;
    else modelCalls += metrics.modelCalls;
    classificationCalls += metrics?.classificationCalls ?? 0;
    generationCalls += metrics?.generationCalls ?? 0;
    if (metrics?.serviceBlockedModelAnswer) serviceBlockedModelAnswers += 1;
    if (row.expectation.status === 'answered') answered.push(metrics ?? {});
    if (row.expectation.status === 'insufficient_evidence') noEvidence.push(metrics ?? {});
  }

  const ranked = answered.filter((metrics) => metrics.rankingObserved === true);
  const modelEvidence = answered.filter((metrics) => metrics.modelInputObserved === true && metrics.modelInputHit === true);
  const routingLoss = answered.filter((metrics) => metrics.routingLoss === true).length;
  const validShortCircuit = answered.filter((metrics) => metrics.validShortCircuit === true).length;
  // 失联或未进入对应判定时，既不能算作正确拒答，也不能当作观测到一次误答。
  const measured = (values: Array<boolean | undefined>) =>
    ratio(values.filter((v) => v === true).length, values.filter((v) => v !== undefined).length);
  const citationCorrectness = measured(answered.map((m) => m.citationCorrect));
  const keyFacts = measured(answered.map((m) => m.keyFactsMatched));
  const falseRefusal = measured(answered.map((m) => m.falseRefusal));
  const noEvidenceFalseAnswer = measured(noEvidence.map((m) => m.noEvidenceFalseAnswer));
  const modelCorrectRefusal = measured(noEvidence.map((m) => m.modelCorrectRefusal));
  return { counts,
failureCategories,
metrics: {
    hitAt5: ratio(ranked.filter((metrics) => metrics.hitAt5 === true).length, ranked.length),
    mrrAt5: ratio(ranked.reduce((sum, metrics) => sum + (metrics.reciprocalRankAt5 ?? 0), 0), ranked.length),
    recallAt5: ratio(ranked.reduce((sum, metrics) => sum + (metrics.recallAt5 ?? 0), 0), ranked.length),
    endToEndModelInputEvidence: ratio(modelEvidence.length, answered.length),
    citationCorrectness,
keyFacts,
falseRefusal,
noEvidenceFalseAnswer,
modelCorrectRefusal,
    missingObservations: {
      citationCorrectness: answered.length - citationCorrectness.denominator,
      keyFacts: answered.length - keyFacts.denominator,
      falseRefusal: answered.length - falseRefusal.denominator,
      noEvidenceFalseAnswer: noEvidence.length - noEvidenceFalseAnswer.denominator,
      modelCorrectRefusal: noEvidence.length - modelCorrectRefusal.denominator
    },
    routingLoss,
    validShortCircuit,
    missingRanking: answered.filter((metrics) => !metrics.rankingObserved && !metrics.routingLoss && !metrics.validShortCircuit).length,
    missingModelInput: answered.filter((metrics) => !metrics.modelInputObserved && !metrics.routingLoss && !metrics.validShortCircuit).length,
    modelCalls,
    classificationCalls,
    generationCalls,
    serviceBlockedModelAnswers,
    modelCallsMissing
  } };
}

function summarize(
  rows: readonly PolicyRegressionCase[], observed: ReadonlyMap<PolicyRegressionCase, Observation>, reasons: Set<GateReason>
): PrivatePromptfooReport {
  const required = tally(rows.filter((row) => row.role === 'required'), observed);
  for (const verdict of ['failed', 'execution_error', 'needs_review', 'not_executed'] as const) {
    if (required.counts[verdict] > 0) reasons.add(`mandatory_${verdict}`);
  }
  const groups = [...new Set(rows.map((row) => row.group))];
  return {
    ok: reasons.size === 0,
    total: tally(rows, observed),
    groups: groups.map((group) => ({ group, tally: tally(rows.filter((row) => row.group === group), observed) })),
    revisions: {
      revised: tally(rows.filter((row) => row.revision === 'revised'), observed),
      unchanged: tally(rows.filter((row) => row.revision === 'unchanged'), observed)
    },
    roles: { required, diagnostic: tally(rows.filter((row) => row.role === 'diagnostic'), observed) },
    gateReasons: [...reasons]
  };
}

let privateRunStarted = false;

function isolateFramework(blockNetwork: () => never): void {
  process.env.PROMPTFOO_DISABLE_TELEMETRY = '1';
  process.env.PROMPTFOO_DISABLE_UPDATE = '1';
  process.env.PROMPTFOO_DISABLE_SHARING = '1';
  process.env.PROMPTFOO_CACHE_ENABLED = 'false';
  process.env.PROMPTFOO_CACHE_TYPE = 'memory';
  process.env.IS_TESTING = '1';
  process.env.LOG_LEVEL = 'silent';
  process.env.CI = 'false';

  // 独立子进程一生只跑一次。实际应用用 inject 和本地替身，无需监听或访问网络。
  globalThis.fetch = async () => blockNetwork();
  net.Socket.prototype.connect = blockNetwork;
  dgram.Socket.prototype.connect = blockNetwork;
  dgram.Socket.prototype.send = blockNetwork;
  syncBuiltinESMExports();
}

const statusToVerdict = {
  passed: 'passed', failed: 'failed', error: 'execution_error', review: 'needs_review'
} as const;

/** 仅从有独占临时目录且经 IPC 启动的私有子进程调用。参数必须是已验证的冻结计划。 */
export async function runPrivatePromptfoo(
  plan: PolicyRegressionPlan, execute: PrivateExecution, timeoutMs = 10_000
): Promise<PrivatePromptfooReport> {
  const observed = new Map<PolicyRegressionCase, Observation>();
  const reasons = new Set<GateReason>();
  if (!process.send || !process.env.PROMPTFOO_CONFIG_DIR || privateRunStarted || plan.rows.length === 0) {
    reasons.add('framework_error');
    return summarize(plan.rows, observed, reasons);
  }
  privateRunStarted = true;

  const entries = new Map<string, PolicyRegressionCase>(plan.rows.map((row) => [randomUUID(), row]));
  const started = new Set<string>();
  const completed = new Map<string, CaseCompletion>();
  try {
    isolateFramework(() => {
      reasons.add('network_blocked');
      throw new Error('network_blocked');
    });
    const { evaluate } = await import('promptfoo');
    // 0.120.0 的遥测开关仍会发送一次遥测禁用通知。先封住网络，再关闭该回调。
    const telemetry = Reflect.get(process, Symbol.for('promptfoo.telemetry.instance')) as { record?: () => void } | undefined;
    if (typeof telemetry?.record !== 'function') throw new Error('framework_error');
    telemetry.record = () => {};

    const suite: EvaluateTestSuite = {
      prompts: [{ raw: '{{handle}}' }],
      providers: [async (_prompt, context) => {
        const handle = context?.vars?.handle;
        const row = typeof handle === 'string' ? entries.get(handle) : undefined;
        if (!row || typeof handle !== 'string' || started.has(handle)) {
          reasons.add('framework_error');
          return { output: 'error' };
        }
        started.add(handle);
        const controller = new AbortController();
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<undefined>((resolve) => {
          timer = setTimeout(() => {
            resolve(undefined);
            controller.abort();
          }, timeoutMs);
        });
        try {
          const result: CaseCompletion = await Promise.race([execute(row, controller.signal), timeout])
            ?? { status: 'error', reason: 'timeout' };
          if (!nativeStatuses.includes(result.status) ||
              (result.reason !== 'timeout' && !POLICY_REGRESSION_REASONS.includes(result.reason))) {
            reasons.add('framework_error');
            throw new Error('framework_error');
          }
          completed.set(handle, result);
          return { output: result.status };
        } catch {
          completed.set(handle, { status: 'error', reason: 'request_error' });
          return { output: 'error' };
        } finally {
          clearTimeout(timer);
        }
      }],
      tests: [...entries.keys()].map((handle) => ({ vars: { handle }, assert: [{ type: 'equals', value: 'passed' }] })),
      sharing: false,
      writeLatestResults: false
    };
    const record = await evaluate(suite, { cache: false, repeat: 1, maxConcurrency: 1, showProgressBar: false });
    // 此版本的 getResults() 会打开数据库。关闭原生写入时只读本次返回的内存结果。
    for (const native of record.results) {
      const handle = native.testCase.vars?.handle;
      const row = typeof handle === 'string' ? entries.get(handle) : undefined;
      const completion = typeof handle === 'string' ? completed.get(handle) : undefined;
      if (!row || !completion || observed.has(row)) {
        reasons.add('framework_error');
        continue;
      }
      const { status } = completion;
      if (native.response?.output !== status || native.success !== (status === 'passed')) {
        observed.set(row, { verdict: 'execution_error', completion: { status: 'error', reason: 'request_error' } });
        reasons.add('framework_error');
        continue;
      }
      observed.set(row, { verdict: statusToVerdict[status], completion });
    }
    if (observed.size !== plan.rows.length) reasons.add('framework_error');
  } catch {
    reasons.add('framework_error');
  } finally {
    entries.clear();
    completed.clear();
  }

  return summarize(plan.rows, observed, reasons);
}
