import { z } from 'zod';

/** DeepSeek 官方 Chat Completions 端点；部署 Key 只会出现在这里的鉴权头。 */
export const DEEPSEEK_ENDPOINT = 'https://api.deepseek.com/chat/completions';

/** 默认模型名；评测报告与上游请求共用它，避免两处各写一份产生漂移。 */
export const DEFAULT_MODEL = 'deepseek-chat';
const DEFAULT_TIMEOUT_MS = 15_000;

/** 传给模型的有限政策证据，只包含公开描述和原文摘录。 */
export interface EvidenceCandidate {
  faqId: string;
  title: string;
  questionExamples: string[];
  excerpt: string;
}

export type DeepSeekGeneration =
  | {
      status: 'answered';
      faqId: string;
      evidenceQuote: string;
      answer: string;
    }
  | { status: 'insufficient_evidence' };

/** 模型只能返回这两种结构，正文和引用仍需服务端进一步校验。 */
export const deepseekGenerationSchema = z.discriminatedUnion('status', [
  z
    .object({
      status: z.literal('answered'),
      faqId: z.string().min(1),
      evidenceQuote: z.string().min(1),
      answer: z.string().min(1)
    })
    .strict(),
  z.object({ status: z.literal('insufficient_evidence') }).strict()
]);

const completionSchema = z.object({
  choices: z
    .array(
      z.object({
        message: z.object({
          content: z.string()
        })
      })
    )
    .min(1)
});

export type DeepSeekFailureReason =
  | 'auth'
  | 'quota'
  | 'timeout'
  | 'unavailable'
  | 'invalid_response';

/** 把上游差异收敛成稳定原因，路由和降级逻辑不再解析提供商原文。 */
export class DeepSeekError extends Error {
  constructor(readonly reason: DeepSeekFailureReason) {
    super(`DeepSeek 请求失败：${reason}`);
    this.name = 'DeepSeekError';
  }
}

export interface DeepSeekGenerator {
  generate(input: {
    question: string;
    candidates: readonly EvidenceCandidate[];
  }): Promise<DeepSeekGeneration>;
}

export interface DeepSeekClientOptions {
  apiKey: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  endpoint?: string;
  model?: string;
}

const SYSTEM_PROMPT = [
  '你是售后政策助手。只依据本轮候选证据回答顾客问题。',
  '必须只输出 JSON，不能输出解释、Markdown 或其他文字。',
  '命中候选时输出：{"status":"answered","faqId":"候选的 faqId","evidenceQuote":"从该候选 excerpt 中逐字摘录的连续原文","answer":"用简体中文复述的政策结论"}。',
  '没有候选能支持问题时输出：{"status":"insufficient_evidence"}。',
  '不得编造候选以外的政策、期限、起算点、费用承担或商品条件；数字和承担方必须与 excerpt 一致。'
].join('');

/** 只把公开候选描述发给模型，不发送内部关键词、访客凭证或持久化数据。 */
function buildUserPrompt(
  question: string,
  candidates: readonly EvidenceCandidate[]
): string {
  return JSON.stringify({
    question,
    candidates: candidates.map((candidate) => ({
      faqId: candidate.faqId,
      title: candidate.title,
      questionExamples: candidate.questionExamples,
      excerpt: candidate.excerpt
    }))
  });
}

/**
 * 创建服务端 DeepSeek 客户端。
 *
 * 超时覆盖请求与响应体读取；网络错误、HTTP 状态和结构问题都转换为稳定原因。
 * Key 只写入发往官方端点的 Authorization 头，不进入请求体或错误信息。
 */
export function createDeepSeekClient(options: DeepSeekClientOptions): DeepSeekGenerator {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const endpoint = options.endpoint ?? DEEPSEEK_ENDPOINT;
  const model = options.model ?? DEFAULT_MODEL;

  return {
    async generate({ question, candidates }) {
      const controller = new AbortController();
      let timedOut = false;
      // 超时到点后标记并中止请求，让网络等待和响应体读取都受同一个超时约束。
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs);

      try {
        const response = await fetchImpl(endpoint, {
          method: 'POST',
          redirect: 'error',
          signal: controller.signal,
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${options.apiKey}`
          },
          body: JSON.stringify({
            model,
            stream: false,
            // 关闭思考，避免推理过程拖慢响应并挤占有限输出预算。
            thinking: { type: 'disabled' },
            temperature: 0,
            max_tokens: 512,
            response_format: { type: 'json_object' },
            messages: [
              { role: 'system', content: SYSTEM_PROMPT },
              // buildUserPrompt 只序列化公开的候选描述与摘录，不带内部关键词或访客凭证。
              { role: 'user', content: buildUserPrompt(question, candidates) }
            ]
          })
        });

        // 鉴权失败（Key 无效或无权访问）单独归类，便于上层区分是否配置问题。
        if (response.status === 401 || response.status === 403) {
          throw new DeepSeekError('auth');
        }
        // 配额耗尽或触发限流与真正的服务不可用分开报，便于重试策略判断。
        if (response.status === 402 || response.status === 429) {
          throw new DeepSeekError('quota');
        }
        // 其余非 2xx 状态统一归为上游不可用，走降级路径。
        if (!response.ok) {
          throw new DeepSeekError('unavailable');
        }

        let payload: unknown;
        try {
          // 读取响应体也在超时范围内。
          payload = await response.json();
        } catch {
          // 读取失败时按超时与否区分：超时是外部故障，否则是上游返回了非 JSON 内容。
          throw new DeepSeekError(timedOut ? 'timeout' : 'invalid_response');
        }

        const completion = completionSchema.safeParse(payload);
        // 上游外壳结构不符合预期（无 choices/正文），归为无效响应，不再继续解析。
        if (!completion.success) {
          throw new DeepSeekError('invalid_response');
        }

        const content = completion.data.choices[0]?.message.content;
        // 首个候选没有正文，说明模型没给出可解析的内容。
        if (!content) {
          throw new DeepSeekError('invalid_response');
        }

        let raw: unknown;
        try {
          // 正文必须是模型按约定输出的 JSON 字符串，解析失败即视为无效响应。
          raw = JSON.parse(content);
        } catch {
          throw new DeepSeekError('invalid_response');
        }

        const generation = deepseekGenerationSchema.safeParse(raw);
        // 模型输出必须是「回答」或「证据不足」两种受控结构之一，否则不让其进入回答流程。
        if (!generation.success) {
          throw new DeepSeekError('invalid_response');
        }

        return generation.data;
      } catch (error) {
        // 已归类的受控错误原样上抛；网络中断等未归类异常按是否超时收敛成稳定原因。
        if (error instanceof DeepSeekError) {
          throw error;
        }
        throw new DeepSeekError(timedOut ? 'timeout' : 'unavailable');
      } finally {
        clearTimeout(timer);
      }
    }
  };
}
