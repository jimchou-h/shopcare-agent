import { z } from 'zod';
import { redactPolicyText } from '../guardrails/redact.js';
import {
  DeepSeekError,
  DEFAULT_MODEL,
  DEEPSEEK_ENDPOINT
} from '../deepseek/client.js';
import {
  elapsedMs,
  errorResult,
  httpStatusResult,
  recordUpstream
} from '../tracing/timing.js';
import type {
  IntentClassifier,
  IntentClassifierInput,
  IntentName
} from './handoff.js';

/** 只接受固定意图；旧三分类结构仍可识别，额外字段和自由文本不放行。 */
const classificationSchema = z
  .object({
    intent: z.enum(['policy', 'exchange', 'address', 'return_request', 'handoff', 'order_query', 'product_qa', 'product_policy_qa', 'clarify']).optional(),
    decision: z.enum(['handoff', 'continue_route', 'clarify']).optional()
  })
  .strict();

const completionSchema = z.object({
  choices: z
    .array(z.object({ message: z.object({ content: z.string() }) }))
    .min(1)
});

const SYSTEM_PROMPT = [
  '你是售后意图分类器。只输出 JSON：{"intent":"policy|exchange|address|return_request|handoff|order_query|product_qa|product_policy_qa|clarify"}。',
  'policy 是咨询政策；exchange 是办理换货；address 是修改收货地址；return_request 是办理退货；handoff 是当前明确要求转人工客服；product_qa 是询问具体型号商品的规格或原装配件。',
  '当前诉求明确要求转人工时一律输出 handoff，即使句首有政策背景、换货或改地址的问法，例如「换货期限是多久？帮我转人工」。',
  '「不用转人工」等否定、转述、只把人工当背景，以及「办完再转人工」等未来时序都不算当前请求。',
  '询问政策规则、条件、时限或费用归属时输出 policy，即使句中提到换货、改地址或退货；只有明确要求现在办理才输出对应的办理标签。',
  '「帮我申请退货」是 return_request；「怎么申请退货？」和「我先不退，退货的期限是多久？」是 policy。',
  '同一轮包含多个纯政策问题时仍输出 policy。',
  'order_query 是查询某笔订单的状态或物流进度，例如「我的商品现在送到哪里了？」。单号可能只是顾客背景，按实际提出的问题分类。',
  'product_qa 是只问明确型号商品的静态规格或原装配件，例如「L1 的原装配件有哪些？」。product_policy_qa 是同时问该型号商品事实与售后政策条件，例如「L1 的原配充电线丢了还能无理由退货吗？」。只问通用售后规则仍输出 policy；型号只到系列或多个型号时按是否同时问政策选对应商品类别，由业务层提示补充。',
  '顾客在问商品的规格、配件或该商品的售后条件、但没有说明具体型号时，仍输出对应的商品类别，由业务层提示补充型号；不要因为缺型号而输出 clarify。',
  '只能依据当前诉求选一个意图；无法判断、有多项诉求且主诉不明时输出 clarify。',
  // 上下文提示只说明「最近咨询过什么」，让简称或代词也能归入商品咨询；
  // 它不能替顾客确认型号，也不改变分类器只输出一个业务标签的约定。
  '已有 contextHint 时，简称或代词也可视为商品咨询；没有 contextHint 的同类追问仍按商品类别交业务层澄清。',
  '当前正在办理的流程只用于理解上下文，不代表顾客本轮一定继续该流程。不要输出其它文字。'
].join('');

export interface HandoffClassifierOptions {
  apiKey: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  endpoint?: string;
  model?: string;
}

/** 用同一个服务端 Key 对脱敏问句分类。上游错误和合法澄清分别由路由处理。 */
export function createHandoffClassifier(options: HandoffClassifierOptions) {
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
      const started = performance.now();
      let headersMs: number | undefined;
      let result: ReturnType<typeof errorResult> = 'ok';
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
                  hasSession: context.hasSession,
                  // 只在有已核实提示时附带：没有提示的请求体与旧版逐字一致。
                  ...(context.contextHint ? { contextHint: context.contextHint } : {})
                })
              }
            ]
          })
        });
        headersMs = elapsedMs(started);
        if (response.status === 401 || response.status === 403) {
          result = 'auth';
          throw new DeepSeekError('auth');
        }
        if (response.status === 402 || response.status === 429) {
          result = 'quota';
          throw new DeepSeekError('quota');
        }
        if (!response.ok) {
          result = httpStatusResult(response.status);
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
      } catch (error) {
        if (result === 'ok') {
          result = timedOut ? 'timeout' : errorResult(error);
        }
        throw error;
      } finally {
        clearTimeout(timer);
        recordUpstream({ operation: 'intent_classify', headersMs, completeMs: elapsedMs(started), result });
      }
    }
  } satisfies IntentClassifier;
}
