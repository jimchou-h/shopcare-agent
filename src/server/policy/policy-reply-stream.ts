import {
  DeepSeekError,
  type DeepSeekGenerator,
  type MultiGeneration,
  type MultiGenerationInput,
  type MultiGenerationItem
} from '../deepseek/client.js';
import type { FaqEntry } from '../faq/corpus.js';
import type { ContextualQueryContext } from './contextual-query-rewrite.js';
import type { ChatResponse } from '../../shared/chat.js';
import { isSafeOutboundFields, isSafeOutboundText, sanitizeOutboundText } from '../guardrails/output-protection.js';
import { MAX_POLICY_ANSWER_LENGTH, validateGeneration, type GenerationProblem } from './validate-generation.js';

export interface PolicyReplyOutput {
  readonly signal: AbortSignal;
  onText: (text: string) => void;
}

type ReplyEvidence = MultiGenerationInput['items'][number] & {
  entries: readonly FaqEntry[];
  allowedEntryIds: readonly string[];
  context?: ContextualQueryContext;
};

type PolicySource = Extract<ChatResponse, { status: 'answered' }>['source'];

/** 统一出口保护后再补句末标点；无法安全展示时返回空串，由调用方拒发该帧。 */
function policySentence(answer: string, protectedSegments: readonly string[]): string {
  const text = sanitizeOutboundText(answer.replace(/\s*\r?\n\s*/gu, ' '), protectedSegments).trim();
  return /[。！？.!?]$/u.test(text) || !text ? text : `${text}。`;
}

function sourceFieldsSafe(source: PolicySource, protectedSegments: readonly string[]): boolean {
  return isSafeOutboundFields(
    [source.id, source.title, source.excerpt, source.version],
    protectedSegments
  );
}

/** 为整句 C 逐段核验依据，JSON 收集相同正文，SSE 还会在核验后立即发送。 */
export async function collectWholePolicyReply(
  generate: NonNullable<DeepSeekGenerator['streamPolicy']>,
  evidence: ReplyEvidence,
  output?: PolicyReplyOutput,
  protectedSegments: readonly string[] = []
) {
  const { id, question, candidates, entries, allowedEntryIds, context } = evidence;
  const signal = output?.signal ?? new AbortController().signal;
  const sources = new Map<string, PolicySource>();
  const sentences = new Set<string>();
  const missingDetails = new Set<string>();
  const diagnostics = new Set<GenerationProblem>();
  let answer = '';
  let problem: GenerationProblem | undefined;
  let protectionFailed = false;
  let completed = false;
  let invalidQuestionQuote = false;

  function append(sentence: string): boolean {
    // 可脱敏内容已由 sanitizeOutboundText 处理；这里再核对本帧和累计正文的每个实际可见前缀。
    const next = answer + sentence;
    if (
      !sentence ||
      next.length > MAX_POLICY_ANSWER_LENGTH ||
      !isSafeOutboundText(sentence, protectedSegments) ||
      !isSafeOutboundText(next, protectedSegments)
    ) {
      protectionFailed = true;
      return false;
    }
    answer = next;
    output?.onText(sentence);
    return true;
  }

  function completeReply(): boolean {
    if (!completed && !signal.aborted && sources.size && missingDetails.size) {
      // 缺证提示使用固定句式，短语仅从本轮脱敏原问取值。
      const quoted = [...missingDetails].filter(Boolean);
      const message = quoted.length ? `关于「${quoted.join('」「')}」，现有政策没有说明。` : '其余所问事项，现有政策没有说明。';
      if (!append(sanitizeOutboundText(message, protectedSegments))) {
        append('其余事项缺少政策依据。');
      }
    }
    completed = true;
    return !protectionFailed && !problem && !invalidQuestionQuote && (sources.size > 0 || missingDetails.size > 0);
  }

  const telemetry = await generate({
    wholeQuestion: true,
    items: [{ id, question, candidates }],
    ...(context ? { context } : {})
  }, (record) => {
    if (record.id !== id || signal.aborted) return;
    if (record.status === 'insufficient_evidence') {
      const quote = record.questionQuote?.trim();
      const located = quote && quote.length <= 80 && question.includes(quote);
      if (record.questionQuote !== undefined && !located) invalidQuestionQuote = true;
      missingDetails.add(located ? quote : '');
      return;
    }

    const sentence = policySentence(record.answer, protectedSegments);
    const evidenceQuote = sanitizeOutboundText(record.evidenceQuote, protectedSegments);
    if (!sentence || !evidenceQuote) {
      protectionFailed = true;
      problem ??= 'answer_invalid';
      return;
    }
    const validation = validateGeneration(
      { ...record, answer: sentence, evidenceQuote },
      entries,
      allowedEntryIds
    );
    if (!validation.ok || !sourceFieldsSafe(validation.source, protectedSegments)) {
      if (validation.ok) protectionFailed = true;
      problem ??= validation.ok ? 'answer_invalid' : validation.problem;
      return;
    }
    const key = sentence.replace(/\s+/gu, '');
    if (sentences.has(key)) return;
    if (!append(sentence)) {
      problem ??= 'answer_invalid';
      return;
    }
    sentences.add(key);
    sources.set(validation.source.id, validation.source);
    for (const diagnostic of validation.diagnostics ?? []) diagnostics.add(diagnostic);
  }, signal, completeReply);

  if (signal.aborted || (!sources.size && !missingDetails.size && !problem)) {
    throw new DeepSeekError(signal.aborted ? 'unavailable' : 'invalid_response');
  }
  completeReply();
  // 出口保护失败时不能把已发出的安全前缀当作完整答复缓存或回放。
  return {
    answer,
    sources: protectionFailed ? [] : [...sources.values()],
    missingEvidence: missingDetails.size > 0,
    problem,
    diagnostics: [...diagnostics],
    telemetry
  };
}

/** 逐条核对从上游到齐的记录。模型片段本身只在通过引文校验后进入站内正文流。 */
export async function streamVerifiedPolicyReply(
  generate: NonNullable<DeepSeekGenerator['streamPolicy']>,
  evidence: readonly ReplyEvidence[],
  output: PolicyReplyOutput,
  protectedSegments: readonly string[] = []
): Promise<{ generation: MultiGeneration; interruption?: DeepSeekError }> {
  const accepted = new Map<MultiGenerationItem['id'], MultiGenerationItem>();
  const rejected = new Map<MultiGenerationItem['id'], MultiGenerationItem>();
  const acceptedSentences = new Set<string>();
  const publishedSentences = new Set<string>();
  const deferred: MultiGenerationItem[] = [];
  let activeIndex = 0;
  let published = '';
  let invalid = false;

  function verify(record: MultiGenerationItem, item: ReplyEvidence): boolean {
    const previous = accepted.get(record.id);
    if (record.status === 'insufficient_evidence') {
      if (!previous) accepted.set(record.id, record);
      return true;
    }
    if (previous && (previous.status !== 'answered' || previous.faqId !== record.faqId)) {
      invalid = true;
      return false;
    }
    const sentence = policySentence(record.answer, protectedSegments);
    const evidenceQuote = sanitizeOutboundText(record.evidenceQuote, protectedSegments);
    if (!sentence || !evidenceQuote) {
      invalid = true;
      if (!rejected.has(record.id)) rejected.set(record.id, record);
      return false;
    }
    const safe = { ...record, answer: sentence, evidenceQuote };
    const validation = validateGeneration(safe, item.entries, item.allowedEntryIds);
    if (!validation.ok || !sourceFieldsSafe(validation.source, protectedSegments)) {
      invalid = true;
      if (!rejected.has(record.id)) rejected.set(record.id, safe);
      return false;
    }

    const answer = (previous?.answer ?? '') + sentence;
    const key = `${record.faqId}\u0000${sentence.replace(/\s+/gu, '')}`;
    const itemKey = `${record.id}\u0000${key}`;
    if (acceptedSentences.has(itemKey)) return false;
    if (answer.length > MAX_POLICY_ANSWER_LENGTH) {
      invalid = true;
      return false;
    }
    if (!publishedSentences.has(key)) {
      const next = published + sentence;
      // 避免连读两个片段后重新组成个人信息、受保护串或地址。
      if (!isSafeOutboundText(sentence, protectedSegments) || !isSafeOutboundText(next, protectedSegments)) {
        invalid = true;
        if (!rejected.has(record.id)) rejected.set(record.id, safe);
        return false;
      }
      published = next;
      publishedSentences.add(key);
      output.onText(sentence);
    }
    acceptedSentences.add(itemKey);
    accepted.set(record.id, { ...safe, answer });
    return true;
  }

  function receive(record: MultiGenerationItem, atEnd = false): void {
    const index = evidence.findIndex((entry) => entry.id === record.id);
    if (index < activeIndex || output.signal.aborted) return;
    // 上游偶尔先给第二项。等前一项有结论或流结束再发布，保持正文顺序。
    if (index > activeIndex && !atEnd && !accepted.has(evidence[activeIndex]!.id)) {
      deferred.push(record);
      return;
    }
    if (index > activeIndex && !atEnd) {
      for (const pending of deferred.splice(0)) receive(pending, true);
    }
    if (verify(record, evidence[index]!)) activeIndex = index;
  }

  function completeReply(): boolean {
    for (const pending of deferred.splice(0)) receive(pending, true);
    return !invalid && accepted.size === evidence.length;
  }

  let telemetry: MultiGeneration['telemetry'];
  let interruption: DeepSeekError | undefined;
  try {
    telemetry = await generate(
      { items: evidence.map(({ id, question, candidates }) => ({ id, question, candidates })) },
      receive,
      output.signal,
      completeReply
    );
  } catch (error) {
    interruption = error instanceof DeepSeekError ? error : new DeepSeekError('unavailable');
  }

  completeReply();
  const items = evidence.flatMap(({ id }) => {
    const item = accepted.get(id) ?? rejected.get(id);
    return item ? [item] : [];
  });
  if (items.length === 0) {
    throw interruption ?? new DeepSeekError('invalid_response');
  }
  return {
    generation: { items, ...(telemetry ? { telemetry } : {}) },
    ...(interruption ? { interruption } : {})
  };
}
