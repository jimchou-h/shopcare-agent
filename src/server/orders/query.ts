import type { ChatResponse } from '../../shared/chat.js';
import type { OrderToolClient } from '../orders-mcp/client.js';
import type { DemoRepository, DemoSessionRecord } from '../demo-session/repository.js';

import { extractOrderTokens } from './order-id.js';

export { containsOrderToken } from './order-id.js';

/** 只接受 SC- 加 12 位英文字母或数字；查询前统一转大写。 */
const VALID_ORDER_ID = /^SC-[A-Z0-9]{12}$/i;
/** 明确查单问法；单独的合法单号只有在等待补单号时才消费。 */
const QUERY_PHRASES = [
  '帮我查一下订单',
  '查询我的订单',
  '我的订单状态',
  '查询订单',
  '查一下订单',
  '查下订单',
  '订单查询',
  '订单状态',
  '查订单'
];
const ORDER_NOTICE_MESSAGES = {
  not_found: '未找到可查询的订单。',
  number_required: '请提供要查询的订单号，例如「查订单 SC-XXXXXXXXXXXX」。',
  invalid_number: '订单号格式不正确，请使用 SC- 加 12 位英文字母或数字。',
  session_required: '请先领取示例订单，再查询订单状态。',
  ask_separately: '请把订单查询和售后政策问题分开提交。',
  query_hint: '请使用明确的查单问法，例如「查订单 SC-XXXXXXXXXXXX」。',
  tool_unavailable: '订单查询服务暂时不可用，请稍后重试。'
} as const;

type NoticeOutcome = keyof typeof ORDER_NOTICE_MESSAGES;

export interface OrderQuestionDeps {
  repository: DemoRepository;
  /** 浏览器 Cookie 令牌的摘要；缺失表示没有演示会话。 */
  tokenHash?: string;
  now: number;
  /** 查单经 MCP 工具完成；Web 会话与待补状态仍由本服务维护。 */
  orderTool: OrderToolClient;
  /** 追踪开启时传播给工具进程，用于跨进程回查。 */
  traceId?: string;
  /** 顾客断开时终止本次只读调用。 */
  signal?: AbortSignal;
  /** 用例认领本轮请求时调用；政策问答不会收到这个回调。 */
  onStart?: () => void;
  /** 分类结果只授权进入只读用例。单号、待补状态和身份仍从本地读取。 */
  selectedByModel?: boolean;
  /** 本地预置模式对带单号的复合句给出分开提交提示。 */
  promptForMixed?: boolean;
}

// 提示构造：把结果码统一包装成查单响应，文案集中在 ORDER_NOTICE_MESSAGES，避免各处硬编码。
function notice(outcome: NoticeOutcome): ChatResponse {
  return { status: 'order_query', outcome, message: ORDER_NOTICE_MESSAGES[outcome] };
}

function findSession(deps: OrderQuestionDeps): DemoSessionRecord | null {
  return deps.tokenHash ? deps.repository.findSession(deps.tokenHash, deps.now) : null;
}

/** 是否包含明确的查单问法；对话内换货用它识别需要互斥的查单请求。 */
export function hasOrderQueryPhrase(question: string): boolean {
  return QUERY_PHRASES.some((phrase) => question.includes(phrase));
}

/** 只归一陈述句末标点；问号属于疑问语义，绝不剥离。 */
const ORDER_COMMAND_TAIL = /[。！!~～\s]+$/u;
const ORDER_POLITE_PREFIX =
  /^(?:请帮我|麻烦帮我|请|麻烦你|麻烦|帮我|我想|我要)/u;

/**
 * 查单零分类快路径：只认整句审核短指令或明确单号。
 *
 * 混合句里的单号可以是背景。只有独立单号，或整条审核指令后紧跟单号，才跳过分类。
 */
export function isExplicitOrderRequest(question: string): boolean {
  const text = question.trim().replace(ORDER_COMMAND_TAIL, '');
  const tokens = extractOrderTokens(text);
  if (tokens.length === 0) return isAuditedOrderClause(text);
  const token = tokens[0];
  if (tokens.length !== 1 || !token || !text.endsWith(token)) return false;
  const prefix = text.slice(0, -token.length).trim();
  return prefix === '' || isAuditedOrderClause(prefix.replace(/[:：]$/u, '').trimEnd());
}

function isAuditedOrderClause(text: string): boolean {
  let normalized = text;
  for (let index = 0; index < 3; index += 1) {
    if (QUERY_PHRASES.includes(normalized)) {
      return true;
    }
    const next = normalized.replace(ORDER_POLITE_PREFIX, '').trim();
    if (next === normalized) {
      break;
    }
    normalized = next;
  }
  return false;
}

/**
 * 识别并处理一轮查单意图。
 *
 * 返回 `null` 表示本轮与查单无关，交由 FAQ 或模型路径处理。意图识别、待补状态和
 * 会话归属由本服务处理，订单读取交给 MCP 工具。工具参数使用本地提取的单号。
 */
export async function handleOrderQuestion(
  question: string,
  deps: OrderQuestionDeps
): Promise<ChatResponse | null> {
  const tokens = extractOrderTokens(question);
  if (!deps.selectedByModel && !isExplicitOrderRequest(question)) {
    if (!deps.promptForMixed || tokens.length === 0) return null;
    deps.onStart?.();
    return notice('ask_separately');
  }
  deps.onStart?.();
  if (tokens.length > 1) {
    // 多单号：不猜顾客要查哪一笔，先要求逐笔提交。
    return notice('ask_separately');
  }

  // 带单号路径：先校验格式和会话，再按查单意图或待补状态决定是否消费单号。
  if (tokens.length === 1) {
    const token = tokens[0]!;

    // 格式校验：VALID_ORDER_ID 要求 SC- 加 12 位字母数字，不合规则提示修正，不查库也不改状态。
    if (!VALID_ORDER_ID.test(token)) {
      // 待补时保留状态，让顾客可以直接改正；其他情况同样给出格式提示。
      return notice('invalid_number');
    }

    // 会话校验：findSession 只认未过期令牌；没有演示会话就没有可查的订单，先提示领取。
    const session = findSession(deps);
    if (!session) {
      return notice('session_required');
    }

    // 消费判定：明确查单问法或上一轮留下的待补状态，才把这段文本当查单提交；否则只给问法提示。
    const explicitQuery = deps.selectedByModel || hasOrderQueryPhrase(question);
    if (!explicitQuery && !session.pendingOrderQuery) {
      // 没有待补流程时，单独的合法单号不直接被视为查单提交。
      return notice('query_hint');
    }

    // 查单：经 MCP 工具完成双键查询；访客身份只进入服务端签发的委托，
    // 不进入工具参数、浏览器或模型。越界与不存在由工具统一返回 not_found。
    const result = await deps.orderTool.getStatus({
      orderId: token.toUpperCase(),
      visitorId: session.visitorId,
      signal: deps.signal,
      ...(deps.traceId ? { traceId: deps.traceId } : {})
    });
    if (result.status === 'error') {
      // 故障分支不清待补状态，顾客可以在原会话直接重试。
      return notice('tool_unavailable');
    }
    if (result.status === 'not_found') {
      // 查无结果时保留待补状态，顾客可以继续修正单号。
      return notice('not_found');
    }

    if (deps.signal?.aborted) return notice('tool_unavailable');
    // 结清待补：查到订单后清掉「等待补单号」状态，避免下一轮单独输入单号被重复消费。
    deps.repository.setPending(deps.tokenHash!, false, deps.now);

    // 多明细订单按行回显。旧单商品订单继续使用原回执字段。
    const applications = deps.repository.findExchangeApplications(
      session.visitorId, result.order.orderId
    );
    const multiItem = (result.order.items?.length ?? 0) > 1;
    // 只转发 MCP 订单投影与本人换货回执，查单全程不进入模型。
    return {
      status: 'order_query',
      outcome: 'found',
      order: {
        orderId: result.order.orderId,
        productName: result.order.productName,
        status: result.order.status,
        signedAt: result.order.signedAt,
        items: result.order.items
      },
      ...(applications.length && multiItem ? { exchanges: applications } : {}),
      ...(applications[0] && !multiItem ? { exchange: applications[0] } : {})
    };
  }

  // 无单号路径：到这里已确认存在明确查单问法，进入补单号提示。

  // 会话校验：缺单号的查单同样需要有效会话，否则连待补状态都无处保存。
  const session = findSession(deps);
  if (!session) {
    return notice('session_required');
  }

  // 转入待补：setPending 标记等待单号，下一轮单独输入合法单号即可被消费，本轮先提示补号。
  deps.repository.setPending(deps.tokenHash!, true, deps.now);
  return notice('number_required');
}
