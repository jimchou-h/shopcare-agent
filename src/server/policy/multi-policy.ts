import type { PolicyItem, PolicyItemId, MultiPolicyResponse } from '../../shared/chat.js';
import {
  DeepSeekError,
  type DeepSeekGeneration,
  type EvidenceCandidate,
  type MultiGeneration
} from '../deepseek/client.js';
import { FAQ_CORPUS, type FaqEntry } from '../faq/corpus.js';
import { redactPolicyText } from '../guardrails/redact.js';
import { withTimingLabel, type RequestTrace } from '../tracing/index.js';
import type { AnswerChatDeps } from './answer-question.js';
import { collectGenerationCandidates } from './answer-question.js';
import { validateGeneration } from './validate-generation.js';
import { streamVerifiedPolicyReply } from './policy-reply-stream.js';
import {
  labelForItem,
  type PlannedItem,
  type VerifiedMultiPlan
} from '../policy-intent/multi-plan.js';
import {
  vectorTraceAttributes,
  withPolicyVectorRound,
  type OnlineVectorMeta
} from '../faq/policy-vectors/online.js';

/**
 * 同轮双诉求编排。
 *
 * 每项独立召回，但只有一次共享生成调用。任何子项的失败都只落到自己的结果上；
 * 共享调用整体异常时保留已完成项，受影响项给出可重试的稳定原因。
 */

export interface MultiPolicyRuntime {
  enabled: boolean;
  /** 单项检索等待上限；超时只影响该项。 */
  retrievalTimeoutMs?: number;
}

export type MultiPolicyContext = VerifiedMultiPlan;

interface ItemEvidence {
  id: PolicyItemId;
  item: PlannedItem;
  labels: string;
  question: string;
  /** 本项实际送入共享生成的候选，也就是引用校验的合法范围。 */
  entries: FaqEntry[];
  allowedEntryIds: string[];
  candidateIds: string[];
  failed?: Extract<PolicyItem, { status: 'unavailable' }>;
}

/** 检索用例返回的重排执行情况；未申请重排时不填。 */
type ItemRerank = NonNullable<Awaited<ReturnType<typeof collectGenerationCandidates>>['rerank']>;

/** 单项检索结果与实测耗时；耗时直接取自检索用例，不在编排层重新估算。 */
interface ItemRetrieval {
  entries: FaqEntry[];
  candidateIds: string[];
  retrievalMs: number;
  retrievalEndedAt?: number;
  gateMs: number;
  rerank?: ItemRerank;
  vector?: OnlineVectorMeta;
}

/** 重排开始事件是否已发布；编排层据此在失败时也补齐终态，不让阶段停在「进行中」。 */
interface RerankWatch {
  startedAt?: number;
}

/**
 * 子项检索用的追踪视图：给检索内部发布的阶段补上子项标识。
 *
 * 检索用例只发布重排的开始事件，终态与耗时由编排层补齐。
 */
function itemScopedTrace(
  trace: RequestTrace,
  itemId: PolicyItemId,
  watch: RerankWatch
): RequestTrace {
  return {
    traceId: trace.traceId,
    enabled: trace.enabled,
    addSpan: (name, attributes, durationMs, endedAt, status) =>
      trace.addSpan(name, { ...attributes, itemId }, durationMs, endedAt, status),
    startSpan: (name, attributes) => {
      if (name === 'retrieval.rerank') {
        watch.startedAt = performance.now();
      }
      trace.startSpan(name, { ...attributes, itemId });
    },
    setAttribute: (name, value) => trace.setAttribute(name, value),
    end: () => trace.end()
  };
}

const MESSAGES = {
  no_evidence: '现有政策依据不足以回答这个问题。',
  capability_missing: '这项问题暂无适用的政策依据，请补充具体条件。',
  missing_context: '现有政策依据不足以回答这个问题，请补充具体条件。',
  invalid_evidence: '引用未能通过核验，请补充更具体的信息或稍后重试。',
  retrieval_timeout: '查询政策依据超时，请重试。',
  retrieval_unavailable: '政策依据查询暂不可用，请重试。',
  generation_timeout: '生成答复超时，请稍后重试。',
  generation_unavailable: '生成服务暂时不可用，请稍后重试。',
  invalid_generation: '答复格式有误，请重试。',
  invalid_item: '本项答复未能校验，请重试。'
} as const;

function unavailable(id: PolicyItemId, label: string, reason: Extract<PolicyItem, { status: 'unavailable' }>['reason']): Extract<PolicyItem, { status: 'unavailable' }> {
  return { id, label, status: 'unavailable', reason, message: MESSAGES[reason] };
}

function insufficient(
  id: PolicyItemId,
  label: string,
  reason: Extract<PolicyItem, { status: 'insufficient_evidence' }>['reason']
): Extract<PolicyItem, { status: 'insufficient_evidence' }> {
  return { id, label, status: 'insufficient_evidence', reason, message: MESSAGES[reason] };
}

function evidenceCandidates(entries: readonly FaqEntry[]): EvidenceCandidate[] {
  return entries.map((entry) => ({
    faqId: entry.id,
    title: entry.title,
    questionExamples: [...entry.questions],
    excerpt: entry.excerpt
  }));
}

/**
 * 子项检索沿用 C 的硬过滤候选预算。
 *
 * `entries` 会被软范围规则裁剪，可能为空；这里改取只经权限、版本、日期和索引
 * 一致性硬过滤的名单，把「模型能否据此作答」留给共享生成判断。
 */
function resolveHardFilteredEntries(
  collected: Awaited<ReturnType<typeof collectGenerationCandidates>>,
  corpus: readonly FaqEntry[]
): FaqEntry[] {
  const budgetIds =
    collected.hardFilteredCandidateIds ??
    collected.protectedCandidateIds ??
    collected.entries.map((entry) => entry.id);
  return budgetIds
    .map((id) => corpus.find((entry) => entry.id === id))
    .filter((entry): entry is FaqEntry => !!entry);
}

/** 超时只让该子项失败；迟到的检索结果不会再改写已导出的答复。 */
async function retrieveItem(
  text: string,
  deps: AnswerChatDeps,
  timeoutMs: number,
  trace: RequestTrace,
  itemId: PolicyItemId,
  watch: RerankWatch
): Promise<ItemRetrieval> {
  // 检索用例把召回与候选择优的实测耗时回填到这里，Trace 与页面阶段直接取用。
  const timings = { retrievalMs: 0, retrievalEndedAt: 0, gateMs: 0 };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const collected = await Promise.race([
      collectGenerationCandidates(text, deps.corpus ?? [], {
        ...deps,
        // 多问拆分不叠加上下文双查询；子项按原问基线取证。
        contextualQueryGroup: 'A',
        focus: undefined,
        trace: itemScopedTrace(trace, itemId, watch)
      }, timings),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('retrieval_timeout')), timeoutMs);
      })
    ]);
    const entries = resolveHardFilteredEntries(collected, deps.corpus ?? FAQ_CORPUS);
    return {
      entries,
      candidateIds: entries.map((entry) => entry.id),
      retrievalMs: timings.retrievalMs,
      ...(timings.retrievalEndedAt > 0 ? { retrievalEndedAt: timings.retrievalEndedAt } : {}),
      gateMs: timings.gateMs,
      ...(collected.rerank ? { rerank: collected.rerank } : {}),
      ...(collected.route.vector ? { vector: collected.route.vector } : {})
    };
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

function generationReason(reason: 'timeout' | 'unavailable' | 'invalid_response' | 'auth' | 'quota'): Extract<PolicyItem, { status: 'unavailable' }>['reason'] {
  return reason === 'timeout' ? 'generation_timeout' : 'generation_unavailable';
}

function validateOne(item: ItemEvidence, found: MultiGeneration['items'][number]): PolicyItem | undefined {
  if (found.status === 'insufficient_evidence') {
    const reason = found.reason === 'policy_detail_not_specified' ? 'missing_context' : 'no_evidence';
    return insufficient(item.id, item.labels, reason);
  }
  // 引用另一子项独有的候选、伪造引文或语料外 ID 只否决这一个结果。
  // 同一份候选若本项也实际看到，可以正常引用。
  const validation = validateGeneration(
    found as DeepSeekGeneration,
    item.entries,
    item.allowedEntryIds
  );
  if (!validation.ok) {
    if (validation.problem === 'quote_mismatch' || validation.problem === 'unknown_candidate') {
      return insufficient(item.id, item.labels, 'invalid_evidence');
    }
    return unavailable(item.id, item.labels, 'invalid_generation');
  }
  return {
    id: item.id,
    label: item.labels,
    status: 'answered',
    // 与单问 C 出站路径一致：正文也要过一次脱敏。
    answer: redactPolicyText(validation.answer),
    source: validation.source,
    mode: 'generated'
  };
}

function answerFromGeneration(
  item: ItemEvidence,
  generation: MultiGeneration | undefined,
  trace: RequestTrace,
  checked: ReadonlyMap<MultiGeneration['items'][number], PolicyItem | undefined>
): PolicyItem {
  if (!generation) {
    return unavailable(item.id, item.labels, 'generation_unavailable');
  }
  const matches = generation.items.filter((entry) => entry.id === item.id);
  if (matches.length === 0) {
    return unavailable(item.id, item.labels, 'invalid_item');
  }
  const decidedAt = performance.now();
  // 重复 ID 时保留第一条通过核验的结果；只有重复项本身被丢弃。
  let firstInvalid: PolicyItem | undefined;
  for (const found of matches) {
    const result = checked.get(found) ?? validateOne(item, found);
    if (!result) {
      continue;
    }
    if (result.status !== 'unavailable') {
      trace.addSpan(
        'evidence.decision',
        result.status === 'answered'
          ? { itemId: item.id, decision: 'accepted', evidenceId: result.source.id }
          : { itemId: item.id, decision: 'clarify', itemReason: result.reason },
        performance.now() - decidedAt
      );
      return result;
    }
    firstInvalid ??= result;
  }
  return firstInvalid ?? unavailable(item.id, item.labels, 'invalid_item');
}

/**
 * 执行两个按原问定位的政策问段，返回始终含两项的结果。
 *
 * 调用方校验分类提案的原文范围并记录 `chat.policy_plan` 阶段。
 * 生成调用最多一次，且只在至少一项有证据时发起。
 */
export async function runMultiPolicy(
  context: MultiPolicyContext,
  deps: AnswerChatDeps,
  trace: RequestTrace,
  runtime: MultiPolicyRuntime
): Promise<MultiPolicyResponse> {
  const corpus = deps.corpus ?? FAQ_CORPUS;
  const timeoutMs = runtime.retrievalTimeoutMs ?? 5_000;
  const items: ItemEvidence[] = await withPolicyVectorRound(
    deps.onlinePolicyVectorRuntime,
    () => Promise.all(
    context.items.map(async (item) => {
      // 条件只合并一次：检索问句、生成与引用校验都用这一份原文。
      const text = context.sharedContext ? `${context.sharedContext.quote}，${item.question.quote}` : item.question.quote;
      const base: ItemEvidence = {
        id: item.id,
        item,
        labels: labelForItem(item),
        question: text,
        entries: [],
        allowedEntryIds: [],
        candidateIds: []
      };
      const retrievalStarted = performance.now();
      const rerankWatch: RerankWatch = {};
      trace.startSpan('retrieval.candidates', { itemId: item.id });
      try {
        // 并发问段各自建立独立的 ALS 标签作用域：本问段的向量/精排外呼事件带上
        // 自己的 item.id，Promise.all 下互不串味；共享生成调用在作用域外保持无标签。
        const retrieved = await withTimingLabel(item.id, () =>
          retrieveItem(
            text,
            { ...deps, corpus },
            timeoutMs,
            trace,
            item.id,
            rerankWatch
          ));
        const { entries } = retrieved;
        trace.addSpan(
          'retrieval.candidates',
          {
            itemId: item.id,
            candidateIds: retrieved.candidateIds,
            candidateCount: retrieved.candidateIds.length,
            ...vectorTraceAttributes(retrieved.vector)
          },
          retrieved.retrievalMs,
          retrieved.retrievalEndedAt
        );
        if (retrieved.rerank) {
          // 检索用例只发布重排开始事件；终态与实测耗时在这里按子项补齐。
          const { durationMs, scoresById: _scoresById, ...rerankAttributes } = retrieved.rerank;
          trace.addSpan('retrieval.rerank', { ...rerankAttributes, itemId: item.id }, durationMs);
        }
        const selectionStarted = performance.now();
        // 硬过滤名单就是本项实际送入生成的候选，也是引用校验的合法范围。
        // 关键词、正则和模型标签不再在生成前单独否决候选。
        const allowedEntryIds = entries.map((entry) => entry.id);
        const candidateIds = [...allowedEntryIds];
        trace.addSpan(
          'evidence.selection',
          {
            itemId: item.id,
            candidateIds: allowedEntryIds,
            candidateCount: allowedEntryIds.length,
            // 真正发给模型的是本项全部候选，评测据此核算入模证据保留率。
            modelInputCandidateIds: candidateIds
          },
          retrieved.gateMs + (performance.now() - selectionStarted)
        );
        return { ...base, entries, allowedEntryIds, candidateIds };
      } catch (error) {
        const reason = error instanceof Error && error.message === 'retrieval_timeout'
          ? 'retrieval_timeout'
          : 'retrieval_unavailable';
        trace.addSpan(
          'retrieval.candidates',
          { itemId: item.id, candidateCount: 0 },
          performance.now() - retrievalStarted,
          undefined,
          'failed'
        );
        // 重排已经开始却没等到结果：同样补上终态，页面阶段不会停在「进行中」。
        if (rerankWatch.startedAt !== undefined) {
          trace.addSpan(
            'retrieval.rerank',
            {
              itemId: item.id,
              reason: reason === 'retrieval_timeout' ? 'timeout' : 'unavailable'
            },
            performance.now() - rerankWatch.startedAt,
            undefined,
            'failed'
          );
        }
        trace.addSpan('evidence.selection', { itemId: item.id, itemReason: reason }, 0);
        return { ...base, failed: unavailable(item.id, base.labels, reason) };
      }
    })
    )
  );

  const ready = items.filter((item) => !item.failed && item.entries.length > 0);
  let generation: MultiGeneration | undefined;
  const checked = new Map<MultiGeneration['items'][number], PolicyItem | undefined>();
  let generationFailure: Extract<PolicyItem, { status: 'unavailable' }>['reason'] | undefined;
  if (ready.length > 0) {
    const generate = deps.generate?.generateMulti;
    const stream = deps.policyReply ? deps.generate?.streamPolicy : undefined;
    if (!generate && !stream) {
      generationFailure = 'generation_unavailable';
    } else {
      const started = performance.now();
      trace.startSpan('generation.answer', {});
      try {
        const input = ready.map((item) => ({
          id: item.id,
          question: item.question,
          candidates: evidenceCandidates(item.entries),
          entries: item.entries,
          allowedEntryIds: item.allowedEntryIds
        }));
        if (stream && deps.policyReply) {
          const streamed = await streamVerifiedPolicyReply(stream, input, deps.policyReply);
          generation = streamed.generation;
          if (streamed.interruption) {
            generationFailure = generationReason(streamed.interruption.reason);
          }
        } else if (generate) {
          generation = await generate({
            items: input.map(({ id, question, candidates }) => ({ id, question, candidates })),
            verify: (result) => result.items.every((entry) => {
              const item = ready.find(({ id }) => id === entry.id);
              const validation = item ? validateOne(item, entry) : undefined;
              checked.set(entry, validation);
              return validation?.status === 'answered' ||
                (validation?.status === 'insufficient_evidence' && validation.reason !== 'invalid_evidence');
            })
          });
        }
        const usage = generation?.telemetry;
        trace.addSpan(
          'generation.answer',
          {
            status: generationFailure ? 'error' : 'accepted',
            itemIds: ready.map((item) => item.id),
            modelInputCandidateIds: [...new Set(ready.flatMap((item) => item.candidateIds))],
            ...(generationFailure ? { generationReasonCode: 'upstream_error' } : {}),
            ...(usage?.model ? { model: usage.model } : {}),
            ...(usage?.inputTokens !== undefined ? { inputTokens: usage.inputTokens } : {}),
            ...(usage?.outputTokens !== undefined ? { outputTokens: usage.outputTokens } : {})
          },
          performance.now() - started
        );
      } catch (error) {
        const reason = error instanceof DeepSeekError ? error.reason : 'unavailable';
        generationFailure = generationReason(reason);
        trace.addSpan(
          'generation.answer',
          {
            status: 'error',
            itemIds: ready.map((item) => item.id),
            // 供应商原始原因不进入导出；受控码与 itemReason 共同说明失败阶段。
            generationReasonCode: 'upstream_error'
          },
          performance.now() - started,
          undefined,
          'failed'
        );
      }
    }
  }

  const byId = (id: PolicyItemId): ItemEvidence => items.find((item) => item.id === id)!;
  const resultItems = items.map((item) => {
    if (item.failed) {
      return item.failed;
    }
    if (item.entries.length === 0) {
      return insufficient(item.id, item.labels, 'no_evidence');
    }
    if (generationFailure && !generation?.items.some((result) => result.id === item.id)) {
      return unavailable(item.id, item.labels, generationFailure);
    }
    return answerFromGeneration(byId(item.id), generation, trace, checked);
  }) as [PolicyItem, PolicyItem];

  return { status: 'multi_policy', schemaVersion: 2, items: resultItems };
}
