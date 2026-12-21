import {
  DeepSeekError,
  type DeepSeekGenerator,
  type MultiGeneration,
  type MultiGenerationInput,
  type MultiGenerationItem
} from '../deepseek/client.js';
import type { FaqEntry } from '../faq/corpus.js';
import type { ChatResponse } from '../../shared/chat.js';
import { redactPolicyText } from '../guardrails/redact.js';
import { MAX_POLICY_ANSWER_LENGTH, validateGeneration, type GenerationProblem } from './validate-generation.js';

export interface PolicyReplyOutput {
  readonly signal: AbortSignal;
  onText: (text: string) => void;
}

type ReplyEvidence = MultiGenerationInput['items'][number] & {
  entries: readonly FaqEntry[];
  allowedEntryIds: readonly string[];
};

type PolicySource = Extract<ChatResponse, { status: 'answered' }>['source'];

function policySentence(answer: string): string {
  const text = redactPolicyText(answer.replace(/\s*\r?\n\s*/gu, ' ')).trim();
  return /[。！？.!?]$/u.test(text) || !text ? text : `${text}。`;
}

/** 为整句 C 逐段核验依据，JSON 收集相同正文，SSE 还会在核验后立即发送。 */
export async function collectWholePolicyReply(
  generate: NonNullable<DeepSeekGenerator['streamPolicy']>,
  evidence: ReplyEvidence,
  output?: PolicyReplyOutput
) {
  const { id, question, candidates, entries, allowedEntryIds } = evidence;
  const signal = output?.signal ?? new AbortController().signal;
  const sources = new Map<string, PolicySource>();
  const sentences = new Set<string>();
  const missingDetails = new Set<string>();
  const diagnostics = new Set<GenerationProblem>();
  let answer = '';
  let problem: GenerationProblem | undefined;

  function append(sentence: string): boolean {
    const next = answer + sentence;
    // 避免两个单独安全的片段连起来，重新组成应脱敏的信息。
    if (next.length > MAX_POLICY_ANSWER_LENGTH || redactPolicyText(next) !== next) return false;
    answer = next;
    output?.onText(sentence);
    return true;
  }

  const telemetry = await generate({ wholeQuestion: true, items: [{ id, question, candidates }] }, (record) => {
    if (record.id !== id || signal.aborted) return;
    if (record.status === 'insufficient_evidence') {
      const quote = record.questionQuote?.trim();
      missingDetails.add(quote && quote.length <= 80 && question.includes(quote) ? quote : '');
      return;
    }

    const sentence = policySentence(record.answer);
    const validation = validateGeneration({ ...record, answer: sentence, evidenceQuote: redactPolicyText(record.evidenceQuote) }, entries, allowedEntryIds);
    if (!validation.ok) {
      problem ??= validation.problem;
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
  }, signal);

  if (signal.aborted || (!sources.size && !missingDetails.size && !problem)) {
    throw new DeepSeekError(signal.aborted ? 'unavailable' : 'invalid_response');
  }
  // 保留已经核验的片段。缺证提示使用固定句式，短语仅从本轮脱敏原问取值。
  if (sources.size && missingDetails.size) {
    const quoted = [...missingDetails].filter(Boolean);
    const message = quoted.length ? `关于「${quoted.join('」「')}」，现有政策没有说明。` : '其余所问事项，现有政策没有说明。';
    if (!append(message)) append('其余事项缺少政策依据。');
  }
  return { answer, sources: [...sources.values()], missingEvidence: missingDetails.size > 0, problem, diagnostics: [...diagnostics], telemetry };
}

/** 逐条核对从上游到齐的记录。模型片段本身只在通过引文校验后进入站内正文流。 */
export async function streamVerifiedPolicyReply(
  generate: NonNullable<DeepSeekGenerator['streamPolicy']>,
  evidence: readonly ReplyEvidence[],
  output: PolicyReplyOutput
): Promise<{ generation: MultiGeneration; interruption?: DeepSeekError }> {
  const accepted = new Map<MultiGenerationItem['id'], MultiGenerationItem>();
  const rejected = new Map<MultiGenerationItem['id'], MultiGenerationItem>();
  const acceptedSentences = new Set<string>();
  const publishedSentences = new Set<string>();
  const deferred: MultiGenerationItem[] = [];
  let activeIndex = 0;
  let published = '';

  function verify(record: MultiGenerationItem, item: ReplyEvidence): boolean {
    const previous = accepted.get(record.id);
    if (record.status === 'insufficient_evidence') {
      if (!previous) accepted.set(record.id, record);
      return true;
    }
    if (previous && (previous.status !== 'answered' || previous.faqId !== record.faqId)) {
      return false;
    }
    const sentence = policySentence(record.answer);
    const safe = { ...record, answer: sentence, evidenceQuote: redactPolicyText(record.evidenceQuote) };
    if (!validateGeneration(safe, item.entries, item.allowedEntryIds).ok) {
      if (!rejected.has(record.id)) rejected.set(record.id, safe);
      return false;
    }

    const answer = (previous?.answer ?? '') + sentence;
    const key = `${record.faqId}\u0000${sentence.replace(/\s+/gu, '')}`;
    const itemKey = `${record.id}\u0000${key}`;
    if (answer.length > MAX_POLICY_ANSWER_LENGTH || acceptedSentences.has(itemKey)) {
      return false;
    }
    if (!publishedSentences.has(key)) {
      const next = published + sentence;
      // 避免连读两个片段后重新组成需要脱敏的地址或联系信息。
      if (redactPolicyText(next) !== next) return false;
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

  let telemetry: MultiGeneration['telemetry'];
  let interruption: DeepSeekError | undefined;
  try {
    telemetry = await generate(
      { items: evidence.map(({ id, question, candidates }) => ({ id, question, candidates })) },
      receive,
      output.signal
    );
  } catch (error) {
    interruption = error instanceof DeepSeekError ? error : new DeepSeekError('unavailable');
  }

  for (const pending of deferred) receive(pending, true);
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
