import type { ChatResponse } from '../../shared/chat.js';
import type { OrderToolClient } from '../orders-mcp/client.js';
import type { DemoRepository, DemoSessionRecord } from '../demo-session/repository.js';

/** 只接受 SC- 加 12 位英文字母或数字；查询前统一转大写。 */
const VALID_ORDER_ID = /^SC-[A-Z0-9]{12}$/i;
/** 宽松提取单号形态，便于区分「格式错误」和与订单无关的新话题。 */
const ORDER_TOKEN = /\bSC-[A-Za-z0-9]*/gi;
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
  /** 用例认领本轮请求时调用；政策问答不会收到这个回调。 */
  onStart?: () => void;
}

// 提示构造：把结果码统一包装成查单响应，文案集中在 ORDER_NOTICE_MESSAGES，避免各处硬编码。
function notice(outcome: NoticeOutcome): ChatResponse {
  return { status: 'order_query', outcome, message: ORDER_NOTICE_MESSAGES[outcome] };
}

/** 去掉查单用语、单号本身和标点后，判断是否还混有其他内容。 */
function residualText(question: string, orderToken: string): string {
  let rest = question;
  for (const phrase of QUERY_PHRASES) {
    rest = rest.replaceAll(phrase, '');
  }
  rest = rest.replace(orderToken, '');
  return rest.replace(/[\s，。,.!?！？:：、；;－—-]/g, '');
}

function findSession(deps: OrderQuestionDeps): DemoSessionRecord | null {
  return deps.tokenHash ? deps.repository.findSession(deps.tokenHash, deps.now) : null;
}

/** 是否包含明确的查单问法；对话内换货用它识别需要互斥的查单请求。 */
export function hasOrderQueryPhrase(question: string): boolean {
  return QUERY_PHRASES.some((phrase) => question.includes(phrase));
}

/** 是否包含演示单号形态；带单号的查单可以和换货办理同时进行。 */
export function containsOrderToken(question: string): boolean {
  return /\bSC-[A-Za-z0-9]*/i.test(question);
}

/** 只归一陈述句末标点；问号属于疑问语义，绝不剥离。 */
const ORDER_COMMAND_TAIL = /[。！!~～\s]+$/u;
const ORDER_NEGATION =
  /(?:不用|不要|不需要|不必|无需|别|不|非|不是|我没|我没有|没有|用不着|犯不着)/u;
const ORDER_POLITE_PREFIX =
  /^(?:请帮我|麻烦帮我|请|麻烦你|麻烦|帮我|我想|我要)/u;

/**
 * 查单零分类快路径：只认整句审核短指令或明确单号。
 *
 * 「不用查订单，帮我转人工」这类否定、分隔或并列诉求不再抢先认领，交给一次分类
 * 判断当前诉求。带单号的文本仍交给查单用例，由其自身的残余文本校验做互斥判断。
 */
export function isExplicitOrderRequest(question: string): boolean {
  if (containsOrderToken(question)) {
    return true;
  }
  const text = question.trim().replace(ORDER_COMMAND_TAIL, '');
  if (!text || ORDER_NEGATION.test(text) || /[？?]/u.test(text)) {
    return false;
  }
  // 无单号时只接受审核过的整句查单指令；复合句一律交给模型按整轮判断。
  return isAuditedOrderClause(text);
}

function isAuditedOrderClause(text: string): boolean {
  if (!text || ORDER_NEGATION.test(text) || /[？?]/u.test(text)) {
    return false;
  }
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
 * 会话归属由本服务处理，订单读取交给 MCP 工具；即使部署启用模型也不会进入模型请求。
 */
export async function handleOrderQuestion(
  question: string,
  deps: OrderQuestionDeps
): Promise<ChatResponse | null> {
  // 单号提取：ORDER_TOKEN 宽松扫出所有 SC- 片段；一次报多个说明混了多笔订单，要求分开提交。
  const tokens = Array.from(question.matchAll(ORDER_TOKEN), (match) => match[0]);
  const hasQueryPhrase = QUERY_PHRASES.some((phrase) => question.includes(phrase));
  // 只有确实进入查单用例时才发开始事件；政策问句只做识别，不应留下进行中阶段。
  if (tokens.length === 0 && !hasQueryPhrase) {
    return null;
  }
  deps.onStart?.();
  if (tokens.length > 1) {
    // 多单号：不猜顾客要查哪一笔，先要求逐笔提交。
    return notice('ask_separately');
  }

  // 带单号路径：依次校验格式、是否夹带其它内容、会话是否存在，再按问法决定是否消费单号。
  if (tokens.length === 1) {
    const token = tokens[0]!;

    // 格式校验：VALID_ORDER_ID 要求 SC- 加 12 位字母数字，不合规则提示修正，不查库也不改状态。
    if (!VALID_ORDER_ID.test(token)) {
      // 待补时保留状态，让顾客可以直接改正；其他情况同样给出格式提示。
      return notice('invalid_number');
    }

    // 夹带校验：residualText 去掉问法、单号和标点后仍有内容，说明把查单和别的诉求混在一起，要求拆开。
    if (residualText(question, token).length > 0) {
      return notice('ask_separately');
    }

    // 会话校验：findSession 只认未过期令牌；没有演示会话就没有可查的订单，先提示领取。
    const session = findSession(deps);
    if (!session) {
      return notice('session_required');
    }

    // 消费判定：明确查单问法或上一轮留下的待补状态，才把这段文本当查单提交；否则只给问法提示。
    const explicitQuery = hasQueryPhrase;
    if (!explicitQuery && !session.pendingOrderQuery) {
      // 没有待补流程时，单独的合法单号不直接被视为查单提交。
      return notice('query_hint');
    }

    // 查单：经 MCP 工具完成双键查询；访客身份只进入服务端签发的委托，
    // 不进入工具参数、浏览器或模型。越界与不存在由工具统一返回 not_found。
    const result = await deps.orderTool.getStatus({
      orderId: token.toUpperCase(),
      visitorId: session.visitorId,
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

    // 结清待补：查到订单后清掉「等待补单号」状态，避免下一轮单独输入单号被重复消费。
    deps.repository.setPending(deps.tokenHash!, false, deps.now);

    // 换货回显：findExchangeApplication 查该订单已提交的申请，随订单一并返回，刷新页面后仍能看到原申请编号。
    const application = deps.repository.findExchangeApplication(
      session.visitorId,
      result.order.orderId
    );
    // 命中返回：带订单三要素与可选换货申请，查单全程不进入模型。
    return {
      status: 'order_query',
      outcome: 'found',
      order: {
        orderId: result.order.orderId,
        productName: result.order.productName,
        status: result.order.status
      },
      ...(application ? { exchange: application } : {})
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
