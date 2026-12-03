import type { ChatResponse } from '../../src/shared/chat.js';
import type {
  CompareStrategy,
  RetrievalObservation
} from './strategy-types.js';
import type { RetrievalRoute } from '../../src/server/chat/retrieval-route.js';
import type { FailureCategory } from './contracts.js';
import { keyFactsMatched } from './key-facts.js';
import {
  diagnosePolicyOutcome,
  POLICY_FAILURE_STAGES,
  type PolicyFailureStage
} from './diagnosis.js';

/** 评测用的政策问句样本：只含可展示字段，回答正文不进入报告。 */
export interface EvalQuestion {
  sampleId: string;
  category: string;
  question: string;
  expectAnswered: boolean;
  evidenceIds: string[];
  /** 必须出现在回答正文中的政策事实；端到端判分核对，避免只比对引用 ID。 */
  keyFacts: string[];
}

export interface StrategyAnswer {
  response: ChatResponse;
  observation: RetrievalObservation;
  latencyMs: number;
  /** 本轮证据判定的稳定原因码；未提供时归因保留 evidence_rejected。 */
  evidenceReason?: string;
}

/** 由调用方注入实际问答入口；每个策略用独立 app 注入对应配置。 */
export type AnswerForStrategy = (
  question: EvalQuestion,
  strategy: CompareStrategy
) => Promise<StrategyAnswer>;

export interface MetricCount {
  numerator: number;
  denominator: number;
}

export interface StrategyOutcome {
  executed: boolean;
  route: RetrievalRoute | null;
  requested: CompareStrategy | null;
  degraded: boolean;
  reason?: string;
  status: string;
  evidenceId?: string;
  /** 实际候选名次；排名指标按此计算，不能用最终引用倒推。 */
  candidates: string[];
  /** 回答正文是否包含全部关键事实；无依据题记为 true（不检查事实）。 */
  keyFactsMatched: boolean;
  passed: boolean;
  failureStage?: PolicyFailureStage;
  failureReason?: string;
  failureCategory?: FailureCategory;
  /** 最终采用的回答来源：preset / generated / fallback；澄清时省略。 */
  answerMode?: string;
  /** 本轮实际回答链路；缺省为旧链路。 */
  answerChain?: string;
  latencyMs: number;
  /** 检索阶段耗时；由服务端 observer 上报，不含生成与 HTTP。 */
  retrievalMs: number;
}

export interface StrategyPhase {
  executed: number;
  responseAccuracy: MetricCount;
  /** 有答案题端到端正确率；分母只含有答案的政策题。 */
  answeredAccuracy: MetricCount;
  /** 有答案题按失败阶段归因的题数；分母为有答案题数。 */
  failureStages: Record<PolicyFailureStage, MetricCount>;
  noAnswerFalseAnswer: MetricCount;
  hitAt1: MetricCount;
  hitAt5: MetricCount;
  mrrAt5: MetricCount;
  /** 端到端 P95（整次问答），p95Ms 为兼容旧报告的别名。 */
  latency: { p95Ms: number; e2eP95Ms: number };
  /** 检索阶段 P95：从召回开始到候选排序完成，不含路由与生成。 */
  retrievalP95Ms: number;
}

export interface StrategySummary {
  /** 完整配置路线（degraded=false）的汇总。 */
  full: StrategyPhase;
  /** 降级路线（degraded=true）的汇总；与完整路线分开，不能混入收益结论。 */
  degraded: StrategyPhase;
  /** 全部实际执行题的端到端汇总，含完整与降级。 */
  endToend: StrategyPhase;
}

export interface StrategySample {
  sampleId: string;
  category: string;
  expectedIds: string[];
  outcomes: Record<string, StrategyOutcome>;
}

export interface StrategyEvaluation {
  version: string;
  strategies: readonly CompareStrategy[];
  samples: StrategySample[];
  summary: Record<string, StrategySummary>;
  degraded: Partial<Record<CompareStrategy, string>>;
}

export interface StrategyRunOptions {
  strategies: readonly CompareStrategy[];
  answer: AnswerForStrategy;
  version?: string;
  /** 策略整体不可用（如未配置 Key）时提供原因；该策略全题未执行。 */
  unavailable?: Partial<Record<CompareStrategy, string>>;
}

function emptyPhase(): StrategyPhase {
  return {
    executed: 0,
    responseAccuracy: { numerator: 0, denominator: 0 },
    answeredAccuracy: { numerator: 0, denominator: 0 },
    failureStages: Object.fromEntries(
      POLICY_FAILURE_STAGES.map((stage) => [stage, { numerator: 0, denominator: 0 }])
    ) as Record<PolicyFailureStage, MetricCount>,
    noAnswerFalseAnswer: { numerator: 0, denominator: 0 },
    hitAt1: { numerator: 0, denominator: 0 },
    hitAt5: { numerator: 0, denominator: 0 },
    mrrAt5: { numerator: 0, denominator: 0 },
    latency: { p95Ms: 0, e2eP95Ms: 0 },
    retrievalP95Ms: 0
  };
}

function emptySummary(): StrategySummary {
  return { full: emptyPhase(), degraded: emptyPhase(), endToend: emptyPhase() };
}

function p95(values: readonly number[]): number {
  if (values.length === 0) {
    return 0;
  }
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1);
  return Number((sorted[Math.max(0, index)] ?? 0).toFixed(3));
}

function accumulate(phase: StrategyPhase, outcome: StrategyOutcome, question: EvalQuestion): void {
  phase.executed += 1;
  if (outcome.passed) {
    phase.responseAccuracy.numerator += 1;
  }
  phase.responseAccuracy.denominator += 1;

  if (question.expectAnswered) {
    phase.answeredAccuracy.denominator += 1;
    if (outcome.passed) {
      phase.answeredAccuracy.numerator += 1;
    }
    for (const stage of POLICY_FAILURE_STAGES) {
      phase.failureStages[stage].denominator += 1;
      if (outcome.failureStage === stage) {
        phase.failureStages[stage].numerator += 1;
      }
    }
  }

  if (!question.expectAnswered && outcome.status === 'answered') {
    phase.noAnswerFalseAnswer.numerator += 1;
  }
  if (!question.expectAnswered) {
    phase.noAnswerFalseAnswer.denominator += 1;
  }

  if (question.evidenceIds.length > 0) {
    phase.hitAt1.denominator += 1;
    phase.hitAt5.denominator += 1;
    phase.mrrAt5.denominator += 1;
    // 按实际候选名次计分：命中第 1 名与第 5 名的 MRR 必须不同。
    const rank = outcome.candidates.findIndex((id) => question.evidenceIds.includes(id));
    if (rank === 0) {
      phase.hitAt1.numerator += 1;
    }
    if (rank >= 0 && rank < 5) {
      phase.hitAt5.numerator += 1;
      phase.mrrAt5.numerator += 1 / (rank + 1);
    }
  }
}

/**
 * 走实际问答入口逐题对照各检索策略。
 *
 * 每题记录真实执行路线（route），完整双路与降级路线分别汇总；
 * 未执行的策略不计入任何分子分母。延迟只记录实际执行题的 P95。
 */
export async function runStrategyEvaluation(
  questions: readonly EvalQuestion[],
  options: StrategyRunOptions
): Promise<StrategyEvaluation> {
  const strategies = [...new Set(options.strategies)];
  const degraded: Partial<Record<CompareStrategy, string>> = {};
  for (const strategy of strategies) {
    const reason = options.unavailable?.[strategy];
    if (reason) {
      degraded[strategy] = reason;
    }
  }
  const summaries = {} as Record<string, StrategySummary>;
  for (const strategy of strategies) {
    summaries[strategy] = emptySummary();
  }

  const samples: StrategySample[] = [];
  const latencies: Record<string, number[]> = {};
  const retrievalTimes: Record<string, number[]> = {};
  for (const strategy of strategies) {
    latencies[strategy] = [];
    retrievalTimes[strategy] = [];
  }

  for (const question of questions) {
    const outcomes: Record<string, StrategyOutcome> = {};
    for (const strategy of strategies) {
      if (degraded[strategy]) {
        outcomes[strategy] = {
          executed: false,
          route: null,
          requested: null,
          degraded: false,
          status: 'not_executed',
          candidates: [],
          keyFactsMatched: false,
          passed: false,
          latencyMs: 0,
          retrievalMs: 0
        };
        continue;
      }
      const answer = await options.answer(question, strategy);
      const response = answer.response;
      const status = response.status;
      const evidenceId = response.status === 'answered' ? response.source.id : undefined;
      const answerText = response.status === 'answered' ? response.answer : '';
      // 关键事实只在期望回答时核对；正文不写入报告，仅保留是否全部命中的布尔值。
      // 与主评测共用判分器，避免同一回答在两份报告里得到不同分数。
      const factsMatched = question.expectAnswered
        ? keyFactsMatched(question.keyFacts, answerText)
        : true;
      const diagnosis = diagnosePolicyOutcome({
        expectAnswered: question.expectAnswered,
        expectedIds: question.evidenceIds,
        keyFacts: question.keyFacts,
        status,
        ...(evidenceId ? { evidenceId } : {}),
        candidates: answer.observation.candidates,
        keyFactsMatched: factsMatched,
        ...(answer.evidenceReason ? { evidenceReason: answer.evidenceReason } : {})
      });
      let passed = diagnosis.failureCategory === null;
      let failureCategory = diagnosis.failureCategory;
      // 无答案题只有明确澄清才算通过；上游错误等不能冒充正确拒答。
      if (!question.expectAnswered && status !== 'insufficient_evidence') {
        passed = false;
        failureCategory = 'answer_unexpected';
      }
      const outcome: StrategyOutcome = {
        executed: true,
        route: answer.observation.route,
        requested: answer.observation.requested as CompareStrategy,
        degraded: answer.observation.degraded,
        ...(answer.observation.reason ? { reason: answer.observation.reason } : {}),
        ...(answer.observation.answerChain ? { answerChain: answer.observation.answerChain } : {}),
        status,
        ...(evidenceId ? { evidenceId } : {}),
        candidates: [...answer.observation.candidates],
        keyFactsMatched: factsMatched,
        passed,
        ...(diagnosis.stage ? { failureStage: diagnosis.stage } : {}),
        ...(diagnosis.reason ? { failureReason: diagnosis.reason } : {}),
        ...(failureCategory ? { failureCategory } : {}),
        ...(response.status === 'answered' && response.mode ? { answerMode: response.mode } : {}),
        latencyMs: answer.latencyMs,
        retrievalMs: answer.observation.retrievalMs ?? 0
      };
      outcomes[strategy] = outcome;

      const summary = summaries[strategy]!;
      const phase = outcome.degraded ? summary.degraded : summary.full;
      accumulate(phase, outcome, question);
      accumulate(summary.endToend, outcome, question);
      latencies[strategy]!.push(answer.latencyMs);
      retrievalTimes[strategy]!.push(answer.observation.retrievalMs ?? 0);
    }
    samples.push({
      sampleId: question.sampleId,
      category: question.category,
      expectedIds: question.evidenceIds,
      outcomes
    });
  }

  for (const strategy of strategies) {
    const summary = summaries[strategy]!;
    const fullOutcomes = samples.flatMap((sample) => {
      const outcome = sample.outcomes[strategy]!;
      return outcome.executed && !outcome.degraded ? [outcome] : [];
    });
    const degradedOutcomes = samples.flatMap((sample) => {
      const outcome = sample.outcomes[strategy]!;
      return outcome.executed && outcome.degraded ? [outcome] : [];
    });
    summary.full.latency.p95Ms = p95(fullOutcomes.map((outcome) => outcome.latencyMs));
    summary.full.latency.e2eP95Ms = summary.full.latency.p95Ms;
    summary.full.retrievalP95Ms = p95(fullOutcomes.map((outcome) => outcome.retrievalMs));
    summary.degraded.latency.p95Ms = p95(degradedOutcomes.map((outcome) => outcome.latencyMs));
    summary.degraded.latency.e2eP95Ms = summary.degraded.latency.p95Ms;
    summary.degraded.retrievalP95Ms = p95(degradedOutcomes.map((outcome) => outcome.retrievalMs));
    summary.endToend.latency.p95Ms = p95(latencies[strategy]!);
    summary.endToend.latency.e2eP95Ms = summary.endToend.latency.p95Ms;
    summary.endToend.retrievalP95Ms = p95(retrievalTimes[strategy]!);
  }

  return {
    version: options.version ?? 'unknown',
    strategies,
    samples,
    summary: summaries,
    degraded
  };
}
