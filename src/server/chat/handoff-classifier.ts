import { z } from 'zod';
import { redactAddressInfo, redactPii } from '../guardrails/redact.js';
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

/** 省略行政区划的路名门牌（如「朝阳区建国路88号」）也要在入模前遮盖。 */
const STREET_PATTERN =
  /(?:[\u4e00-\u9fa5]{2,8}(?:省|市|自治区|区|县))?[\u4e00-\u9fa5]{2,12}(?:路|街|道|巷|弄)\s*[0-9]+\s*号?/gu;

function redactClassifierInput(text: string): string {
  return redactPii(redactAddressInfo(text)).replace(STREET_PATTERN, '[地址]');
}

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
 * 计划字段仍是外部输入，服务端按 `policyQuestionPlanSchema` 和原文位置重新校验；
 * 这里只约束输出形状，不把模型的标签当成业务资格或引用依据。
 */
const COMBINED_SYSTEM_PROMPT = [
  SYSTEM_PROMPT,
  '当 intent 为 policy 时还要输出 policyPlan，形如 {"kind":"single","items":[{"id":"q1","verified":{"basis":"model_proposed","intent":{...}}}]}；',
  '两个政策诉求时用 {"kind":"multiple","items":[{"id":"q1","verified":{...}},{"id":"q2","verified":{...}}],"sharedConditions":[{"value":{"key":"inspection","value":"passed"},"source":{"start":0,"end":4,"quote":"验收无误"}}]}；',
  '超过两个诉求输出 {"kind":"too_many","reason":"too_many_items"}；拆不准输出 {"kind":"ambiguous","reason":"ambiguous_split"}。',
  '每个 intent 的 question 是 {"start":数字,"end":数字,"quote":"原文片段"}，start/end 是给定 question 的 UTF-16 半开区间，quote 必须逐字等于该区间；topic/matter/objects/conditions/background/negatedMatters 的 source 同样按原文定位。',
  'intent 的 state 取 resolved 时给 topic（return/refund）、matter（return_condition/refund_initiation/refund_arrival/refund_destination/partial_refund/refund_fee）、objects（item/packaging/accessory/gift/refund/payment_account/fee）；拿不准用 unknown 或 ambiguous。',
  'q1、q2 必须按原文顺序，范围不重叠且覆盖全部政策诉求；sharedConditions 只放明确修饰两项且不在子项范围内的条件，否定或例外只能留在所属子项。',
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
                  question: redactClassifierInput(context.question),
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
                  question: redactClassifierInput(input.question),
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
        if (!intent || !parsed.data.policyPlan) {
          throw new DeepSeekError('invalid_response');
        }
        // 只把意图与待校验计划交给路由；计划里的每个范围仍由服务端核对原文。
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
