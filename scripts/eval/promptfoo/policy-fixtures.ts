import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { DEEPSEEK_ENDPOINT } from '../../../src/server/deepseek/client.js';

/**
 * 政策套件的固定流式响应。匹配条件只由公开问题摘要与真实请求结构组成，
 * 不含样本 ID、期望条款、分组或标准答案；fault 仅供故障注入反例使用。
 */
const answeredRecordSchema = z
  .object({
    id: z.enum(['q1', 'q2']),
    status: z.literal('answered'),
    faqId: z.string().min(1),
    evidenceQuote: z.string().min(1),
    answer: z.string().min(1)
  })
  .strict();

const insufficientRecordSchema = z
  .object({
    id: z.enum(['q1', 'q2']),
    status: z.literal('insufficient_evidence'),
    reason: z.literal('policy_detail_not_specified').optional(),
    questionQuote: z.string().min(1).max(80).optional()
  })
  .strict();

const policyFaultSchema = z
  .object({
    status: z.number().int().min(400).max(599)
.optional(),
    delayMs: z.number().int().min(0).max(10_000)
.optional(),
    rawLines: z.array(z.string()).optional(),
    dropTerminal: z.boolean().optional()
  })
  .strict();

const fixtureEntrySchema = z
  .object({
    match: z
      .object({
        questionDigest: z.string().regex(/^[0-9a-f]{16}$/),
        wholeQuestion: z.literal(true),
        itemId: z.enum(['q1', 'q2'])
      })
      .strict(),
    records: z.array(z.discriminatedUnion('status', [answeredRecordSchema, insufficientRecordSchema])).min(1),
    fault: policyFaultSchema.optional()
  })
  .strict();

export const policyFixturesSchema = z
  .object({
    version: z.literal('policy-fixtures-v1'),
    description: z.string().min(1),
    responses: z.array(fixtureEntrySchema).min(1)
  })
  .strict()
  .superRefine((fixtures, context) => {
    const seen = new Set<string>();
    fixtures.responses.forEach((entry, index) => {
      const key = JSON.stringify(entry.match);
      if (seen.has(key)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['responses', index, 'match'],
          message: '重复的请求匹配条件'
        });
      }
      seen.add(key);
    });
  });

export type PolicyFixtures = z.infer<typeof policyFixturesSchema>;
export type PolicyFixtureSet = Omit<PolicyFixtures, 'version'> & { version: string };
export type PolicyFixtureEntry = z.infer<typeof fixtureEntrySchema>;

export const POLICY_FIXTURES_PATH = new URL('./dataset/policy-fixtures-v1.json', import.meta.url);

/** 摘要只用于匹配公开问题，不作为判分依据。 */
export function questionDigest(question: string): string {
  return createHash('sha256').update(question).digest('hex').slice(0, 16);
}

export async function readPolicyFixtures(path: string | URL = POLICY_FIXTURES_PATH): Promise<PolicyFixtures> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`政策固定响应读取失败：${message}`);
  }
  const parsed = policyFixturesSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ');
    throw new Error(`政策固定响应未通过契约校验：${issues}`);
  }
  return parsed.data;
}

const upstreamRequestSchema = z
  .object({
    model: z.string().min(1),
    stream: z.literal(true),
    stream_options: z.object({ include_usage: z.literal(true) }).strict(),
    thinking: z.object({ type: z.literal('disabled') }).strict(),
    temperature: z.literal(0),
    max_tokens: z.number().int().positive(),
    response_format: z.object({ type: z.literal('text') }).strict(),
    messages: z
      .array(z.object({ role: z.enum(['system', 'user']), content: z.string().min(1) }).strict())
      .length(2)
  })
  .passthrough();

const streamItemSchema = z
  .object({
    id: z.enum(['q1', 'q2']),
    question: z.string().min(1),
    candidates: z
      .array(
        z
          .object({
            faqId: z.string().min(1),
            title: z.string().min(1),
            questionExamples: z.array(z.string()),
            excerpt: z.string().min(1)
          })
          .strict()
      )
      .min(0)
  })
  .strict();

const streamUserContentSchema = z.object({ items: z.array(streamItemSchema).min(1) }).strict();

/** 仅给显式公开复核附件留存实际发出的单问证据摘要。协议变化时缺测，不影响生成。 */
export function sentEvidenceDigest(body: unknown): string | undefined {
  const request = upstreamRequestSchema.safeParse(body);
  const message = request.success ? request.data.messages[1] : undefined;
  if (message?.role !== 'user') return;
  try {
    const content = streamUserContentSchema.parse(JSON.parse(message.content));
    if (content.items.length !== 1) return;
    return createHash('sha256').update(JSON.stringify(content.items[0]!.candidates)).digest('hex');
  } catch {
    // 请求体不符合已登记的公开复核协议时按缺测处理，调用方据此不写摘要。
  }
}

/** 传输层实际交给客户端的模型输出事件，只保留事件类型与证据 ID，不含正文。 */
export interface PolicyOutputEvent {
  status: 'answered' | 'insufficient_evidence';
  faqId?: string;
}

export interface PolicyTransportState {
  calls: number;
  matches: number;
  failureKind?: 'unmatched_fixture' | 'invalid_structure' | 'generation_timeout';
  /** 每次真实发出的候选 ID 及顺序，按调用先后排列。 */
  requestCandidateIds: string[][];
  requestItemIds: string[];
  /** 按发出顺序记录每条模型输出事件，不从合并后的终态反推。 */
  outputEvents: PolicyOutputEvent[];
}

const emittedRecordSchema = z
  .object({
    id: z.enum(['q1', 'q2']),
    status: z.enum(['answered', 'insufficient_evidence']),
    faqId: z.string().min(1).optional()
  })
  .passthrough();


export interface PolicyTransport {
  fetchImpl: typeof fetch;
  state: PolicyTransportState;
}

function waitAbortable(milliseconds: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('已中止', 'AbortError'));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('已中止', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, milliseconds);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function sseResponse(lines: readonly string[], dropTerminal: boolean): Response {
  const frames = lines.map((line) =>
    `data: ${JSON.stringify({ choices: [{ delta: { content: `${line}\n` }, finish_reason: null }] })}\n\n`);
  if (!dropTerminal) {
    frames.push(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
    frames.push('data: [DONE]\n\n');
  }
  return new Response(frames.join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

/**
 * 传输层替身：核对真实客户端发出的流式协议，按公开问题摘要取固定响应。
 * 未匹配、结构异常或非预期目的地直接失败，绝不回退到网络。
 */
export function createPolicyTransport(
  fixtures: PolicyFixtureSet,
  options: { endpoint?: string; apiKey?: string } = {}
): PolicyTransport {
  const endpoint = options.endpoint ?? DEEPSEEK_ENDPOINT;
  const expectedAuthorization = `Bearer ${options.apiKey ?? 'fixture-key'}`;
  const state: PolicyTransportState = {
    calls: 0,
    matches: 0,
    requestCandidateIds: [],
    requestItemIds: [],
    outputEvents: []
  };

  const fetchImpl: typeof fetch = async (input, init) => {
    state.calls += 1;
    if (String(input) !== endpoint || init?.method !== 'POST') {
      state.failureKind = 'unmatched_fixture';
      throw new Error('政策替身拒绝非预期请求目的地');
    }
    const headers = new Headers(init.headers);
    if (headers.get('content-type') !== 'application/json' || headers.get('authorization') !== expectedAuthorization) {
      state.failureKind = 'unmatched_fixture';
      throw new Error('政策替身拒绝不符合约定的请求头');
    }
    let body: unknown;
    try {
      body = JSON.parse(String(init.body ?? ''));
    } catch {
      state.failureKind = 'invalid_structure';
      throw new Error('政策替身拒绝无法解析的请求体');
    }
    const request = upstreamRequestSchema.safeParse(body);
    if (!request.success) {
      state.failureKind = 'invalid_structure';
      throw new Error('政策替身拒绝结构不符的流式请求体');
    }
    const userMessage = request.data.messages[1];
    if (userMessage?.role !== 'user') {
      state.failureKind = 'invalid_structure';
      throw new Error('政策替身缺少模型上下文');
    }
    let userContent: unknown;
    try {
      userContent = JSON.parse(userMessage.content);
    } catch {
      state.failureKind = 'invalid_structure';
      throw new Error('政策替身拒绝无法解析的模型上下文');
    }
    const parsedContent = streamUserContentSchema.safeParse(userContent);
    if (!parsedContent.success) {
      state.failureKind = 'invalid_structure';
      throw new Error('政策替身拒绝结构不符的模型上下文');
    }
    const item = parsedContent.data.items[0];
    if (!item) {
      state.failureKind = 'invalid_structure';
      throw new Error('政策替身缺少被测子项');
    }
    state.requestItemIds.push(item.id);
    state.requestCandidateIds.push(item.candidates.map((candidate) => candidate.faqId));

    const key = JSON.stringify({
      questionDigest: questionDigest(item.question),
      wholeQuestion: true as const,
      itemId: item.id
    });
    const entry = fixtures.responses.find((candidate) => JSON.stringify(candidate.match) === key);
    if (!entry) {
      state.failureKind = 'unmatched_fixture';
      throw new Error('政策替身未找到匹配的固定响应');
    }
    state.matches += 1;

    const { fault } = entry;
    if (fault?.delayMs) {
      try {
        await waitAbortable(fault.delayMs, init.signal ?? undefined);
      } catch (error) {
        if (error instanceof DOMException && error.name === 'AbortError') {
          state.failureKind = 'generation_timeout';
        }
        throw error;
      }
    }
    if (fault?.status !== undefined) {
      return new Response('', { status: fault.status });
    }
    const lines = fault?.rawLines ?? entry.records.map((record) => JSON.stringify(record));
    // 在传输边界记录实际发出的每条输出事件；正文由客户端消费，评测侧只留类型与证据 ID。
    for (const line of lines) {
      try {
        const parsed = emittedRecordSchema.safeParse(JSON.parse(line));
        if (!parsed.success) continue;
        const event: PolicyOutputEvent = { status: parsed.data.status };
        if (parsed.data.status === 'answered' && parsed.data.faqId) event.faqId = parsed.data.faqId;
        state.outputEvents.push(event);
      } catch {
        // 非 JSON 行由 fault 注入，用于结构异常反例，不进入输出事件判分。
      }
    }
    return sseResponse(lines, !!fault?.dropTerminal);
  };

  return { fetchImpl, state };
}
