import { z } from 'zod';
import { redactPolicyText } from '../guardrails/redact.js';
import {
  DeepSeekError,
  DEFAULT_MODEL,
  DEEPSEEK_ENDPOINT
} from '../deepseek/client.js';
import type {
  IntentClassifier,
  IntentClassifierInput,
  IntentName
} from './handoff.js';

/** 只接受固定意图；旧三分类结构仍可识别，额外字段和自由文本不放行。 */
const classificationSchema = z
  .object({
    intent: z.enum(['policy', 'exchange', 'address', 'handoff', 'clarify']).optional(),
    decision: z.enum(['handoff', 'continue_route', 'clarify']).optional()
  })
  .strict();

const completionSchema = z.object({
  choices: z
    .array(z.object({ message: z.object({ content: z.string() }) }))
    .min(1)
});

const SYSTEM_PROMPT = [
  '你是售后意图分类器。只输出 JSON：{"intent":"policy|exchange|address|handoff|clarify"}。',
  'policy 是咨询政策；exchange 是办理换货；address 是修改收货地址；handoff 是当前明确要求转人工客服。',
  '当前诉求明确要求转人工时一律输出 handoff，即使句首有政策背景、换货或改地址的问法，例如「换货期限是多久？帮我转人工」。',
  '「不用转人工」等否定、转述、只把人工当背景，以及「办完再转人工」等未来时序都不算当前请求。',
  '询问政策规则、条件、时限或费用归属时输出 policy，即使句中提到换货、改地址；只有明确要求现在开始办理才输出 exchange 或 address。',
  '仍要查询订单、办理换货、改地址或咨询政策的，按当前诉求输出对应意图。',
  '只能依据当前诉求选一个意图；无法判断、有多项诉求且主诉不明时输出 clarify。',
  '当前正在办理的流程只用于理解上下文，不代表顾客本轮一定继续该流程。不要输出其它文字。'
].join('');

/**
 * 协商 v2 时的合并提示词：一次调用同时给意图与政策计划。
 *
 * 模型只给原文片段与条件归属，不输出位置数字；片段定位、q1/q2 分配与范围
 * 校验都由服务端完成。这里只约束输出形状，不把模型的标签当成业务资格或引用依据。
 */
const COMBINED_SYSTEM_PROMPT = [
  SYSTEM_PROMPT,
  '当 intent 为 policy 时还要输出 policyPlan：',
  '只有一个政策诉求时输出 {"kind":"single"}。',
  '两个政策诉求时输出 {"kind":"multiple","items":[{"fragment":"第一段原文"},{"fragment":"第二段原文"}]}。fragment 必须从给定 question 中逐字复制，挑出能独立表达该诉求的连续原文片段，两段不要重叠；服务端负责定位和排序，不要输出 start、end 等位置字段，也不要输出 topic、matter、objects 等归类标签。',
  '条件按归属输出：只修饰一个子项的条件放进该项的 conditions；只有不在任何 fragment 内、同时修饰两项的同一短语才放进 sharedConditions。每项形如 {"fragment":"原文片段"}；fragment 逐字取自 question 且全句只出现一次，不要输出 key、value 或其它枚举。',
  '共享条件正例：question 为「退货验收无误后，多久发起退款？退款发起后多久到账？」时输出 {"intent":"policy","policyPlan":{"kind":"multiple","items":[{"fragment":"多久发起退款"},{"fragment":"退款发起后多久到账"}],"sharedConditions":[{"fragment":"验收无误后"}]}}。',
  '局部条件正例：question 为「验收通过后多久发起退款？还没验收，退款多久到账？」时输出 {"intent":"policy","policyPlan":{"kind":"multiple","items":[{"fragment":"验收通过后多久发起退款"},{"fragment":"退款多久到账","conditions":[{"fragment":"还没验收"}]}]}}。',
  '局部条件反例：上面这句若再把「验收通过后」放进 sharedConditions 就错了——它已在第一项 fragment 内，服务端会暂缓这条共享条件。两项条件不同或相反时，条件落在谁的原文里就留给谁，不要提升为共享；共享只用于两段 fragment 之外、确实同时修饰两项的同一短语。',
  '超过两个诉求输出 {"kind":"too_many"}；拆不准输出 {"kind":"ambiguous"}。',
  'intent 不是 policy 时不要输出 policyPlan。不要输出其它文字或字段。'
].join('');

const combinedSchema = z
  .object({
    intent: z.enum(['policy', 'exchange', 'address', 'handoff', 'clarify']),
    decision: z.enum(['handoff', 'continue_route', 'clarify']).optional(),
    policyPlan: z.unknown().optional()
  })
  .strict();


export interface HandoffClassifierOptions {
  apiKey: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  endpoint?: string;
  model?: string;
}

/** 用同一个服务端 Key 做轻量分类；问句先脱敏，失败由调用方转成澄清。 */
export function createHandoffClassifier(options: HandoffClassifierOptions): IntentClassifier {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 8_000;
  const endpoint = options.endpoint ?? DEEPSEEK_ENDPOINT;
  const model = options.model ?? DEFAULT_MODEL;

  return {
    async classify(input: IntentClassifierInput | string): Promise<IntentName> {
      const context: IntentClassifierInput =
        typeof input === 'string'
          ? { question: input, flowState: 'none', hasSession: false }
          : input;
      const controller = new AbortController();
      let timedOut = false;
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
            thinking: { type: 'disabled' },
            temperature: 0,
            max_tokens: 64,
            response_format: { type: 'json_object' },
            messages: [
              { role: 'system', content: SYSTEM_PROMPT },
              {
                role: 'user',
                content: JSON.stringify({
                  question: redactPolicyText(context.question),
                  flowState: context.flowState,
                  hasSession: context.hasSession
                })
              }
            ]
          })
        });
        if (response.status === 401 || response.status === 403) {
          throw new DeepSeekError('auth');
        }
        if (response.status === 402 || response.status === 429) {
          throw new DeepSeekError('quota');
        }
        if (!response.ok) {
          throw new DeepSeekError('unavailable');
        }
        let payload: unknown;
        try {
          payload = await response.json();
        } catch {
          throw new DeepSeekError(timedOut ? 'timeout' : 'invalid_response');
        }
        const completion = completionSchema.safeParse(payload);
        if (!completion.success) {
          throw new DeepSeekError('invalid_response');
        }
        const content = completion.data.choices[0]?.message.content;
        if (!content) {
          throw new DeepSeekError('invalid_response');
        }
        let raw: unknown;
        try {
          raw = JSON.parse(content);
        } catch {
          throw new DeepSeekError('invalid_response');
        }
        const parsed = classificationSchema.safeParse(raw);
        if (!parsed.success) {
          throw new DeepSeekError('invalid_response');
        }
        const intent: IntentName | undefined =
          parsed.data.intent ??
          (parsed.data.decision === 'handoff'
            ? 'handoff'
            : parsed.data.decision === 'continue_route'
              ? 'policy'
              : parsed.data.decision === 'clarify'
                ? 'clarify'
                : undefined);
        if (!intent) {
          throw new DeepSeekError('invalid_response');
        }
        return intent;
      } finally {
        clearTimeout(timer);
      }
    },
    async classifyAndPlan(input: IntentClassifierInput): Promise<unknown> {
      const controller = new AbortController();
      let timedOut = false;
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
            thinking: { type: 'disabled' },
            temperature: 0,
            max_tokens: 1024,
            response_format: { type: 'json_object' },
            messages: [
              { role: 'system', content: COMBINED_SYSTEM_PROMPT },
              {
                role: 'user',
                content: JSON.stringify({
                  question: redactPolicyText(input.question),
                  flowState: input.flowState,
                  hasSession: input.hasSession
                })
              }
            ]
          })
        });
        if (response.status === 401 || response.status === 403) {
          throw new DeepSeekError('auth');
        }
        if (response.status === 402 || response.status === 429) {
          throw new DeepSeekError('quota');
        }
        if (!response.ok) {
          throw new DeepSeekError('unavailable');
        }
        let payload: unknown;
        try {
          payload = await response.json();
        } catch {
          throw new DeepSeekError(timedOut ? 'timeout' : 'invalid_response');
        }
        const completion = completionSchema.safeParse(payload);
        if (!completion.success) {
          throw new DeepSeekError('invalid_response');
        }
        const content = completion.data.choices[0]?.message.content;
        if (!content) {
          throw new DeepSeekError('invalid_response');
        }
        let raw: unknown;
        try {
          raw = JSON.parse(content);
        } catch {
          throw new DeepSeekError('invalid_response');
        }
        const parsed = combinedSchema.safeParse(raw);
        if (!parsed.success) {
          throw new DeepSeekError('invalid_response');
        }
        const intent: IntentName | undefined =
          parsed.data.intent ??
          (parsed.data.decision === 'handoff'
            ? 'handoff'
            : parsed.data.decision === 'continue_route'
              ? 'policy'
              : parsed.data.decision === 'clarify'
                ? 'clarify'
                : undefined);
        if (!intent) {
          throw new DeepSeekError('invalid_response');
        }
        // 非政策意图按既有路由处理，不能因为没有计划被误判成规划故障。
        if (intent !== 'policy') {
          return { intent };
        }
        // 计划缺失交给服务端校验记为 schema，不在这里伪装成规划调用失败。
        // 只把意图与待校验计划交给路由；片段定位与范围校验仍由服务端完成。
        return { intent, policyPlan: parsed.data.policyPlan };
      } catch (error) {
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
