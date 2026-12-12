import { addressDemoSelectionSchema, type AddressFlowResponse, type ChatResponse } from '../../shared/chat.js';
import { DEMO_ADDRESSES } from './demo-addresses.js';
import type { ShippingAddress } from '../../shared/address.js';
import {
  runFlow,
  type FlowContext,
  type FlowDefinition,
  type FlowProgressStore
} from '../flows/runner.js';
import { faqSourceSchema } from '../../shared/faq.js';
import { redactPii } from '../guardrails/redact.js';
import { detectIntent as detectExchangeIntent } from '../exchange/flow.js';
import { ADDRESS_EXAMPLE, maskPhone, parseAddress } from './parse.js';
import { ADDRESS_FLOW_MESSAGES } from './messages.js';
import type { AddressStore, ShippingOrderRecord } from './store.js';

export interface AddressFlowDeps {
  store: AddressStore;
  demoOnly?: boolean;
  /** 当前会话的访客标识；没有演示会话时为 undefined。 */
  visitorId?: string;
  tokenHash?: string;
  now: number;
}

/** 地址流程不声明新的政策出处；确认摘要只提示这是合成演示数据。 */
const ADDRESS_SOURCES = [
  faqSourceSchema.parse({
    id: 'faq-address-demo',
    title: '改地址演示说明',
    excerpt: '改地址使用合成演示订单，不会修改任何真实订单。',
    version: '2026-11-30.1'
  })
];

const COMMAND_START = new Set([
  '改地址',
  '改收货地址',
  '我要改地址',
  '换地址',
  '我要换地址',
  '修改地址',
  '修改收货地址',
  '更换地址',
  '更换收货地址'
]);
const COMMAND_RESUME = new Set(['继续改地址', '继续办理改地址']);
const COMMAND_CANCEL = new Set(['取消改地址', '不改了', '取消地址修改']);
const COMMAND_CONFIRM = new Set(['确认', '确定', '确认提交', '提交']);

/** 政策问句应交回 FAQ，不占据地址输入的下一轮。 */
const POLICY_TOPIC =
  /期限|运费|几天|多少天|多久|什么时候|何时|政策|规则|规定|条件|要求|流程|步骤|资格|换货吗|可以换|能换|能否/;

function normalize(text: string): string {
  return text
    .trim()
    .replace(/[。！!]+$/g, '')
    .replace(/[吧啊呀哦嘛啦]+$/g, '')
    .replace(/^(?:请帮我|帮我|请你|请|麻烦你|麻烦|我想|我要)一?/g, '')
    .trim();
}

export function detectIntent(question: string) {
  const text = normalize(question);
  if (COMMAND_START.has(text)) {
    return 'start' as const;
  }
  if (COMMAND_RESUME.has(text)) {
    return 'resume' as const;
  }
  if (COMMAND_CANCEL.has(text)) {
    return 'cancel' as const;
  }
  if (COMMAND_CONFIRM.has(text)) {
    return 'confirm' as const;
  }
  return null;
}

/**
 * 当前改地址步骤能否明确接住这条消息；只读判断，不推进状态。
 *
 * 只有结构化地址片段或流程控制命令算补答；「地址填错了，怎么办？」这类
 * 疑问仍交给一次分类，由模型判断当前诉求。
 */
export function isStepAnswer(question: string): boolean {
  if (detectIntent(question) !== null) {
    return true;
  }
  const segments = question
    .split(/[,，\n]+/u)
    .map((part) => part.trim())
    .filter(Boolean);
  if (
    /[？?]/u.test(question) ||
    /期限|运费|政策|规则|规定|多久|几天|怎么办|如何|什么|吗|呢/u.test(question)
  ) {
    return false;
  }
  if (segments.length >= 2 && /省|市|区|县/u.test(segments[1] ?? '')) {
    return true;
  }
  if (/^1\d{10}$/u.test(segments[1] ?? '')) {
    return true;
  }
  return segments.length >= 1 && /[\u4e00-\u9fa5]{2,}/u.test(segments[0] ?? '');
}

function stepResponse(
  order: Pick<ShippingOrderRecord, 'orderId' | 'productName' | 'status'>,
  interactionId: string,
  message: string,
  demoOnly = false
): AddressFlowResponse {
  return {
    status: 'address_flow',
    outcome: 'step',
    step: 'address',
    order: {
      orderId: order.orderId,
      productName: order.productName,
      status: order.status
    },
    interactionId,
    message: demoOnly ? '请选择一个合成示例地址。' : message,
    ...(demoOnly
      ? { options: DEMO_ADDRESSES.map(({ id, label }) => ({ id, label })) }
      : { example: ADDRESS_EXAMPLE })
  };
}

function summaryResponse(input: {
  order: Pick<ShippingOrderRecord, 'orderId' | 'productName' | 'status'>;
  address: ShippingAddress;
  confirmationId: string;
  expiresAt: number;
}): AddressFlowResponse {
  return {
    status: 'address_flow',
    outcome: 'summary',
    confirmationId: input.confirmationId,
    expiresAt: input.expiresAt,
    summary: {
      order: {
        orderId: input.order.orderId,
        productName: input.order.productName,
        status: input.order.status
      },
      address: {
        recipient: redactPii(input.address.recipient),
        maskedPhone: maskPhone(input.address.phone),
        region: redactPii(input.address.region),
        detail: redactPii(input.address.detail)
      },
      sources: ADDRESS_SOURCES
    }
  };
}

function notice(message: string): ChatResponse {
  return { status: 'address_flow', outcome: 'notice', message };
}

function createProgressStore(store: AddressStore): FlowProgressStore {
  return {
    start({ visitorId, orderId, now }) {
      return store.startFlow({ visitorId, orderId, now });
    },
    find(visitorId) {
      return store.findFlow(visitorId);
    },
    rotateInteraction(visitorId, now) {
      return store.rotateFlowInteraction(visitorId, now);
    },
    clear(visitorId) {
      store.clearFlow(visitorId);
    },
    cancel(visitorId, now) {
      return store.cancelFlow(visitorId, now);
    }
  };
}

function currentSummary(ctx: FlowContext, deps: AddressFlowDeps): ChatResponse | null {
  if (ctx.progress.step !== 'confirmation' || !ctx.progress.confirmationId) {
    return null;
  }
  const order = deps.store.findShippingOrder(ctx.session.visitorId, ctx.session.orderId);
  if (!order) {
    return null;
  }
  // 摘要中的地址从进度无法还原，改从该订单当前唯一未消费摘要读取。
  const address = deps.store.findPendingAddress(
    ctx.session.visitorId,
    ctx.progress.confirmationId
  );
  if (!address) {
    return null;
  }
  return summaryResponse({
    order,
    address,
    confirmationId: ctx.progress.confirmationId,
    expiresAt: ctx.progress.expiresAt ?? 0
  });
}

function handleAddressText(question: string, ctx: FlowContext, deps: AddressFlowDeps): ChatResponse {
  const order = deps.store.findShippingOrder(ctx.session.visitorId, ctx.session.orderId);
  if (!order) {
    deps.store.clearFlow(ctx.session.visitorId);
    return notice(ADDRESS_FLOW_MESSAGES.notFound);
  }
  if (order.status !== '待发货') {
    deps.store.cancelFlow(ctx.session.visitorId, deps.now);
    return notice(ADDRESS_FLOW_MESSAGES.ineligible);
  }

  if (ctx.intent === 'confirm') {
    return notice(ADDRESS_FLOW_MESSAGES.summaryHint);
  }

  if (deps.demoOnly) {
    return stepResponse(order, ctx.progress.interactionId ?? '', ADDRESS_FLOW_MESSAGES.addressStep, true);
  }

  const parsed = parseAddress(question);
  if (!parsed.address) {
    return stepResponse(
      order,
      ctx.progress.interactionId ?? '',
      `${ADDRESS_FLOW_MESSAGES.addressUnknown}缺少：${parsed.missing.join('、')}。`
    );
  }

  return previewAddress(parsed.address, order, ctx, deps);
}

function previewAddress(
  address: ShippingAddress,
  order: ShippingOrderRecord,
  ctx: FlowContext,
  deps: AddressFlowDeps
): ChatResponse {
  if (!deps.tokenHash) {
    return notice(ADDRESS_FLOW_MESSAGES.sessionRequired);
  }

  const preview = deps.store.replacePreview({
    tokenHash: deps.tokenHash,
    visitorId: ctx.session.visitorId,
    orderId: order.orderId,
    address,
    now: deps.now
  });
  deps.store.setFlowConfirmation(
    ctx.session.visitorId,
    preview.confirmationId,
    preview.expiresAt,
    deps.now
  );
  return summaryResponse({
    order,
    address,
    confirmationId: preview.confirmationId,
    expiresAt: preview.expiresAt
  });
}

function createDefinition(deps: AddressFlowDeps): FlowDefinition {
  return {
    type: 'address',
    initialStep: 'address',
    steps: ['address', 'confirmation'],
    actionSteps: { address_select_demo: ['address'] },
    detectIntent,
    claimAction(action) {
      const parsed = addressDemoSelectionSchema.safeParse(action);
      return deps.demoOnly && parsed.success ? parsed.data : null;
    },
    isSuspended: (step) => step === 'confirmation',
    yieldsToOtherCapability: (question) => POLICY_TOPIC.test(question),
    isConflictingQuery: (question) =>
      question.includes('查订单') ||
      /^(?:我想|我要|我要申请|申请|办理|开始)?换货$/.test(question.trim()),
    findCompleted(session) {
      return deps.store.findChangeByVisitor(session.visitorId)
        ? { status: 'address_flow', outcome: 'already_changed', change: deps.store.findChangeByVisitor(session.visitorId)!, message: ADDRESS_FLOW_MESSAGES.alreadyChanged }
        : null;
    },
    onStart(ctx) {
      const order = deps.store.ensureShippingOrder(ctx.session.visitorId, ctx.now);
      return stepResponse(order, ctx.progress.interactionId ?? '', ADDRESS_FLOW_MESSAGES.addressStep, deps.demoOnly);
    },
    resumeResponse: (ctx) => currentSummary(ctx, deps),
    onCancel: (): ChatResponse => ({
      status: 'address_flow',
      outcome: 'cancelled',
      message: ADDRESS_FLOW_MESSAGES.cancelled
    }),
    reprompt(ctx) {
      const order = deps.store.findShippingOrder(ctx.session.visitorId, ctx.session.orderId);
      return order
        ? stepResponse(order, ctx.progress.interactionId ?? '', ADDRESS_FLOW_MESSAGES.addressStep, deps.demoOnly)
        : notice(ADDRESS_FLOW_MESSAGES.notFound);
    },
    onAction(action, ctx) {
      const order = deps.store.findShippingOrder(ctx.session.visitorId, ctx.session.orderId);
      if (!order) return notice(ADDRESS_FLOW_MESSAGES.notFound);
      if (order.status !== '待发货') return notice(ADDRESS_FLOW_MESSAGES.ineligible);
      const { optionId } = addressDemoSelectionSchema.parse(action);
      const option = DEMO_ADDRESSES.find(({ id }) => id === optionId);
      return option
        ? previewAddress(option.address, order, ctx, deps)
        : stepResponse(order, ctx.progress.interactionId ?? '', ADDRESS_FLOW_MESSAGES.addressStep, true);
    },
    onText: (question, ctx) => handleAddressText(question, ctx, deps),
    messages: {
      sessionRequired: () => notice(ADDRESS_FLOW_MESSAGES.sessionRequired),
      noActiveFlow: () => notice(ADDRESS_FLOW_MESSAGES.noActiveFlow),
      conflict: () => notice(ADDRESS_FLOW_MESSAGES.orderQueryConflict),
      confirmHint: () => notice(ADDRESS_FLOW_MESSAGES.summaryHint)
    }
  };
}

export function handleAddressFlow(
  input: { question?: string; action?: unknown },
  deps: AddressFlowDeps
): ChatResponse | null {
  // 未发货订单按访客领取；只有有效会话才创建或读取，避免匿名写入。
  const session = deps.visitorId
    ? (() => {
        const order = deps.store.ensureShippingOrder(deps.visitorId!, deps.now);
        return { visitorId: order.visitorId, orderId: order.orderId };
      })()
    : null;

  return runFlow(
    input,
    {
      store: createProgressStore(deps.store),
      tokenHash: deps.tokenHash,
      now: deps.now,
      findSession: () => session
    },
    createDefinition(deps)
  );
}

/**
 * 跨流程互斥：改地址办理中不允许从同一会话发起换货。
 *
 * 路由在换货流程认领前调用本函数；返回非 null 时直接作为响应，
 * 避免两个流程在同一访客身上并存并争抢下一轮输入。
 */
export function blockExchangeStart(
  store: AddressStore | undefined,
  visitorId: string | undefined,
  question: string | undefined
): ChatResponse | null {
  if (!store || !visitorId || !question) {
    return null;
  }
  // 与换货入口共用同一套命令识别：句末标点、语气词和礼貌前缀都由 exchange 的
  // detectIntent 统一归一化，避免互斥漏判让两条流程在同一访客身上并存。
  if (detectExchangeIntent(question) !== 'start') {
    return null;
  }
  if (!store.findFlow(visitorId)) {
    return null;
  }
  return {
    status: 'address_flow',
    outcome: 'notice',
    message: '正在办理改地址，请先完成或回复「取消改地址」，再办理换货。'
  };
}
