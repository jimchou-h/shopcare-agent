import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { DEEPSEEK_ENDPOINT } from '../../../src/server/deepseek/client.js';
import {
  FLOW_STATES,
  INTENT_LABELS,
  intentContextHintSchema,
  type IntentFailureKind,
  type IntentModelInput
} from './contracts.js';

/**
 * 固定上游响应只按公开输入与真实请求结构匹配，不读取期望标注。
 * fault 字段只供故障注入测试使用，v1 公开夹具不包含。
 */
const fixtureFaultSchema = z
  .object({
    rawContent: z.string().optional(),
    status: z.number().int().min(100).max(599)
.optional(),
    delayMs: z.number().int().min(0).max(10_000)
.optional()
  })
  .strict();

const fixtureEntrySchema = z
  .object({
    match: z
      .object({
        question: z.string().min(1),
        flowState: z.enum(FLOW_STATES),
        hasSession: z.boolean(),
        contextHint: intentContextHintSchema.optional()
      })
      .strict(),
    completion: z.object({ intent: z.enum(INTENT_LABELS) }).strict(),
    fault: fixtureFaultSchema.optional()
  })
  .strict();

export const intentFixturesSchema = z
  .object({
    version: z.literal('intent-fixtures-v1'),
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

export type IntentFixtures = z.infer<typeof intentFixturesSchema>;
export type IntentFixtureSet = Omit<IntentFixtures, 'version'> & { version: string };
export type IntentFixtureEntry = z.infer<typeof fixtureEntrySchema>;

export const INTENT_FIXTURES_PATH = new URL('./dataset/intent-fixtures-v1.json', import.meta.url);

export async function readIntentFixtures(path: string | URL = INTENT_FIXTURES_PATH): Promise<IntentFixtures> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`意图固定响应读取失败：${message}`);
  }
  const parsed = intentFixturesSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ');
    throw new Error(`意图固定响应未通过契约校验：${issues}`);
  }
  return parsed.data;
}

/** 分类器真实发出的请求体只核对结构，不复制或保存系统提示词。 */
const upstreamRequestSchema = z
  .object({
    model: z.string().min(1),
    stream: z.literal(false),
    response_format: z.object({ type: z.literal('json_object') }).strict(),
    messages: z
      .array(
        z.object({
          role: z.enum(['system', 'user']),
          content: z.string().min(1)
        }).strict()
      )
      .length(2)
  })
  .passthrough();

export interface FixtureTransportState {
  calls: number;
  matches: number;
  failureKind?: IntentFailureKind;
}

export interface FixtureTransport {
  fetchImpl: typeof fetch;
  state: FixtureTransportState;
}

function parseUserContent(content: string): IntentModelInput | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(content);
  } catch {
    return undefined;
  }
  const parsed = z
    .object({
      question: z.string().min(1),
      flowState: z.enum(FLOW_STATES),
      hasSession: z.boolean(),
      contextHint: intentContextHintSchema.optional()
    })
    .strict()
    .safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

/** 延迟响应必须尊重调用方的 AbortSignal，否则无法真实验证分类器的超时分支。 */
function wait(milliseconds: number, signal?: AbortSignal): Promise<void> {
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

/**
 * 传输层替身：任何未匹配、结构不符或额外外发都就地失败，不回退到真实 fetch。
 * state 只记录调用计数和原因，不保存原始问句或响应正文。
 */
export function createFixtureTransport(
  fixtures: IntentFixtureSet,
  options: { endpoint?: string; apiKey?: string } = {}
): FixtureTransport {
  const endpoint = options.endpoint ?? DEEPSEEK_ENDPOINT;
  const expectedAuthorization = `Bearer ${options.apiKey ?? 'fixture-key'}`;
  const state: FixtureTransportState = { calls: 0, matches: 0 };

  const fetchImpl: typeof fetch = async (input, init) => {
    state.calls += 1;
    if (String(input) !== endpoint || init?.method !== 'POST') {
      state.failureKind = 'unmatched_fixture';
      throw new Error('意图替身拒绝非预期请求目的地');
    }
    const headers = new Headers(init.headers);
    if (headers.get('content-type') !== 'application/json' || headers.get('authorization') !== expectedAuthorization) {
      state.failureKind = 'unmatched_fixture';
      throw new Error('意图替身拒绝不符合约定的请求头');
    }

    let body: unknown;
    try {
      body = JSON.parse(String(init.body ?? ''));
    } catch {
      state.failureKind = 'invalid_structure';
      throw new Error('意图替身拒绝无法解析的请求体');
    }
    const request = upstreamRequestSchema.safeParse(body);
    if (!request.success) {
      state.failureKind = 'invalid_structure';
      throw new Error('意图替身拒绝结构不符的请求体');
    }
    const userMessage = request.data.messages[1];
    const context = userMessage?.role === 'user' ? parseUserContent(userMessage.content) : undefined;
    if (!context) {
      state.failureKind = 'invalid_structure';
      throw new Error('意图替身拒绝无法解析的模型上下文');
    }

    const key = JSON.stringify(context);
    const entry = fixtures.responses.find((candidate) => JSON.stringify(candidate.match) === key);
    if (!entry) {
      state.failureKind = 'unmatched_fixture';
      throw new Error('意图替身未找到匹配的固定响应');
    }
    state.matches += 1;

    const { fault } = entry;
    if (fault?.delayMs) await wait(fault.delayMs, init.signal ?? undefined);
    if (fault?.status !== undefined && fault.status !== 200) {
      return new Response('', { status: fault.status });
    }
    const content = fault?.rawContent ?? JSON.stringify(entry.completion);
    return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  };

  return { fetchImpl, state };
}
