import {
  questionIntentSchema,
  singlePolicyPlanSchema,
  type QuestionIntent,
  type SinglePolicyPlan,
  type SourceSpan
} from '../../src/server/policy-intent/types.js';
import {
  checkFallbackEligibility,
  inferRuleIntent,
  recordConditionDecision,
  type PolicyIntentReason
} from '../../src/server/policy-intent/rule-intent.js';
import { findQuestionTopics } from '../../src/server/faq/candidates.js';
import type { FaqEntry } from '../../src/server/faq/corpus.js';
import type { ObservePolicyCandidates } from '../../src/server/policy/collect-candidates.js';
import type { RequestTrace } from '../../src/server/tracing/index.js';

/** 单诉求影子评测只观测保留候选、意图来源和回退资格。 */
export type ShadowStatus = 'skipped' | 'evaluated' | 'rejected';
export type ShadowReasonCode = PolicyIntentReason;

export interface ShadowVerdict {
  status: ShadowStatus;
  durationMs: number;
  retainedCandidateIds: string[];
  fallbackEligible: boolean;
  plan?: SinglePolicyPlan;
  reasonCode?: ShadowReasonCode;
  /** 简化影子丢弃无效提案时保留原因；不影响本次是否继续生成。 */
  proposalReason?: ShadowReasonCode;
  /**
   * 字面规则主题判定的诊断记录；不影响本轮是否继续生成。
   * 简化影子在规则未命中主题词时仍让模型结合原问与证据判断，仅记录该标记。
   */
  scopeByRule?: 'in_scope' | 'no_literal_topic';
  /** 只用于聚合报告；不进入 Trace。 */
  capabilityId?: string;
}

export interface IntentProposalInput {
  /** 脱敏后的实际问题文本；所有位置范围只按这份文本校验。 */
  question: string;
  candidates: ReadonlyArray<{ faqId: string; title: string; excerpt: string }>;
}

/** 模型提案器由受控评测入口注入；输出必须先经严格 schema 与位置校验。 */
export interface IntentProposer {
  propose: (input: IntentProposalInput) => Promise<unknown>;
}

export interface ShadowIntentOptions {
  /** 默认关闭；普通生产路径不读取该开关。 */
  enabled: boolean;
  /** frozen 保持 5827e44 的旧影子；simplified 丢弃无效提案并继续按原问作答。 */
  profile?: 'frozen' | 'simplified';
  propose?: IntentProposer;
  observe?: (verdict: ShadowVerdict) => void;
}

export interface ShadowRunInput {
  question: string;
  candidates: readonly string[];
  corpus: readonly FaqEntry[];
  options?: ShadowIntentOptions;
  trace?: RequestTrace;
  now?: () => number;
}

/** 校验 UTF-16 半开区间确实落在给定文本上；供同轮多诉求计划复用。 */
function validSpan(span: SourceSpan, text: string): boolean {
  if (!Number.isSafeInteger(span.start) || !Number.isSafeInteger(span.end)) {
    return false;
  }
  if (span.start < 0 || span.start >= span.end || span.end > text.length) {
    return false;
  }
  if (text.slice(span.start, span.end) !== span.quote) {
    return false;
  }
  // UTF-16 半开区间不能切断代理对；否则模型可以把半个码点伪装成引文。
  const first = text.charCodeAt(span.start);
  const before = span.start > 0 ? text.charCodeAt(span.start - 1) : 0;
  const last = text.charCodeAt(span.end - 1);
  const after = span.end < text.length ? text.charCodeAt(span.end) : 0;
  const isHigh = (code: number) => code >= 0xd800 && code <= 0xdbff;
  const isLow = (code: number) => code >= 0xdc00 && code <= 0xdfff;
  return !(isHigh(before) && isLow(first)) && !(isHigh(last) && isLow(after));
}

function validateIntentSpans(intent: QuestionIntent, text: string): ShadowReasonCode | undefined {
  const spans: SourceSpan[] = [intent.question, ...intent.background];
  if (intent.state === 'resolved') {
    spans.push(intent.topic.source, intent.matter.source, ...intent.objects.map((item) => item.source));
  }
  spans.push(...intent.conditions.map((item) => item.source));
  spans.push(...intent.negatedMatters.map((item) => item.source));
  if (!validSpan(intent.question, text) || intent.question.quote !== text) {
    return 'invalid_span';
  }
  return spans.every((span) => validSpan(span, text)) ? undefined : 'invalid_span';
}

/**
 * 问句明确属于退货或退款才进入影子；其余主题直接跳过。
 *
 * 「退货后多久发起退款」同时含退货与退款背景词，两者都属于同一售后链路，
 * 不能因为出现两个词就当成跨主题；换货、配送等主题与它们混在一起时才跳过。
 */
function inScope(question: string, corpus: readonly FaqEntry[]): boolean {
  const topics = findQuestionTopics(question, corpus);
  return topics.length > 0 && topics.every((topic) => topic === '退货' || topic === '退款');
}

/** 执行一次影子判断；所有异常都收敛为 rejected，不影响调用方的 HTTP 答复。 */
export async function runShadowIntent(input: ShadowRunInput): Promise<ShadowVerdict | undefined> {
  const { options } = input;
  if (!options?.enabled) {
    return undefined;
  }
  const started = input.now?.() ?? performance.now();
  input.trace?.startSpan('shadow.decision', {});
  const duration = () => (input.now?.() ?? performance.now()) - started;
  const retainedCandidateIds = input.candidates.slice(0, 5);
  const literalTopicHit = inScope(input.question, input.corpus);
  const scopeByRule = literalTopicHit
    ? ('in_scope' as const)
    : ('no_literal_topic' as const);
  const finish = (verdict: Omit<ShadowVerdict, 'durationMs' | 'retainedCandidateIds'>): ShadowVerdict => {
    const result: ShadowVerdict = {
      ...verdict,
      durationMs: duration(),
      retainedCandidateIds: [...retainedCandidateIds],
      // 只给简化影子记录字面主题诊断；冻结影子保持原输出，避免改动旧对照。
      ...(input.options?.profile === 'simplified' ? { scopeByRule } : {})
    };
    recordConditionDecision(
      input.trace, { ...result, verified: result.plan?.verified }, result.durationMs
    );
    try {
      options.observe?.(result);
    } catch {
      // 评测观测器故障同理；HTTP 答复仍按现有链路返回。
    }
    return result;
  };

  const simplified = options.profile === 'simplified';
  // 冻结影子仍按字面主题词判定范围；简化影子把「规则没命中」当诊断信号：
  // 只要有原问重排保留的候选，就交给模型结合原问与证据判断，不在这里判范围外。
  if (!literalTopicHit && !simplified) {
    return finish({ status: 'skipped', reasonCode: 'out_of_scope', fallbackEligible: false });
  }

  try {
    const rule = inferRuleIntent(input.question);
    let intent: QuestionIntent | undefined = rule;
    let basis: 'rule_verified' | 'model_proposed' = 'rule_verified';
    let proposalReason: ShadowReasonCode | undefined;
    if (options.propose) {
      const proposal = await options.propose.propose({
        question: input.question,
        candidates: input.candidates
          .slice(0, 5)
          .map((id) => input.corpus.find((entry) => entry.id === id))
          .filter((entry): entry is FaqEntry => !!entry)
          .map((entry) => ({ faqId: entry.id, title: entry.title, excerpt: entry.excerpt }))
      });
      const parsed = questionIntentSchema.safeParse(proposal);
      const invalid = parsed.success ? validateIntentSpans(parsed.data, input.question) : 'invalid_schema';
      if (invalid) {
        // 旧影子冻结原行为；简化影子把无效提案当提示丢弃，继续用原问和保留候选。
        if (!simplified) {
          return finish({ status: 'rejected', reasonCode: invalid, fallbackEligible: false });
        }
        proposalReason = invalid;
      } else if (parsed.success) {
        intent = parsed.data;
        basis = 'model_proposed';
      }
    }
    if (!intent) {
      return finish({
        status: 'evaluated',
        fallbackEligible: false,
        ...(proposalReason ? { proposalReason } : {})
      });
    }

    // 结构合法但事项错误的提案不能淘汰原问召回的证据：回退必须再经规则核对。
    const planParsed = singlePolicyPlanSchema.safeParse({ id: 'q1', verified: { intent, basis } });
    if (!planParsed.success) {
      return finish({
        status: simplified ? 'evaluated' : 'rejected',
        reasonCode: simplified ? undefined : 'invalid_schema',
        fallbackEligible: false,
        ...(simplified ? { proposalReason: 'invalid_schema' as const } : {})
      });
    }
    const plan = planParsed.data;
    const ruleMatter = rule?.state === 'resolved' ? rule.matter.value : undefined;
    const proposedMatter = intent.state === 'resolved' ? intent.matter.value : undefined;
    if (ruleMatter && proposedMatter && ruleMatter !== proposedMatter) {
      return finish({
        status: 'evaluated',
        plan,
        fallbackEligible: false,
        ...(proposalReason ? { proposalReason } : {})
      });
    }
    const check = checkFallbackEligibility(plan.verified, retainedCandidateIds, input.corpus);
    return finish({
      status: 'evaluated',
      plan,
      fallbackEligible: check.eligible,
      ...(check.reason ? { reasonCode: check.reason } : {}),
      ...(check.capabilityId ? { capabilityId: check.capabilityId } : {}),
      ...(proposalReason ? { proposalReason } : {})
    });
  } catch {
    return finish({ status: 'rejected', reasonCode: 'shadow_error', fallbackEligible: false });
  }
}

/** 在评测装配时确定观测配置；请求只提供脱敏原问和已有候选名单。 */
export function createShadowIntentObserver(options: ShadowIntentOptions): ObservePolicyCandidates | undefined {
  if (!options.enabled) {
    return undefined;
  }
  return async ({ question, retrievedCandidateIds, selectedCandidateIds, corpus, trace }) => {
    const candidates = options.profile === 'simplified'
      ? selectedCandidateIds ?? retrievedCandidateIds
      : retrievedCandidateIds;
    await runShadowIntent({ question, candidates, corpus, options, trace });
  };
}
