import type { FaqSource } from '../../shared/faq.js';
import type { ReturnFlowAction, ReturnFlowResponse, ReturnIneligibleReason } from '../../shared/returns.js';
import type { OrderItem } from '../../shared/orders.js';
import type { PurchaseTarget } from '../../shared/purchases.js';
import type { DemoOrderRecord, DemoRepository } from '../demo-session/repository.js';
import { FAQ_CORPUS, FAQ_CORPUS_VERSION } from '../faq/corpus.js';
import { runFlow, type FlowContext, type FlowDefinition } from '../flows/runner.js';
import { checkReturnOrder } from './eligibility.js';
import type { ManualReturnReason, ReturnProgress, ReturnStore } from './store.js';
import type { ReturnSubmissionStore } from './submission-store.js';

const SUMMARY_TTL_MS = 10 * 60 * 1000;
const WINDOW_POLICY = 'faq-return-window';
const SHIPPING_POLICY = 'faq-return-shipping';
const CONDITION_POLICY = 'faq-return-condition';
const COMPLETE_CONDITION = '商品完好，配件、赠品（如有）和原包装齐全';
const NO_ACTIVE = '没有进行中的退货，请先发起退货。';
const CONFIRM_HINT = '请使用当前待确认摘要上的按钮提交申请。';
const HANDOFF_RESUME_HINT = '退货办理已暂停，请在人工接待结束后点击「继续原办理」。';

const INELIGIBLE_MESSAGE: Record<ReturnIneligibleReason, string> = {
  order_unavailable: '该订单不可用于退货，请选择你自己的示例订单。',
  not_signed: '订单尚未签收。请在签收后重新核对退货资格。',
  overdue: '已超过签收日起 7 天的无理由退货期限。需要继续处理时可转人工。',
  condition_not_met: '商品、配件、赠品或原包装未满足退货条件。请核对商品现状，需要协助时可转人工。',
  exchange_exists: '这件商品已有换货申请，无法再提交退货。你可以查单查看原办理结果。'
};

export interface ReturnFlowDeps {
  store: ReturnStore;
  submissionStore: Pick<ReturnSubmissionStore, 'recover' | 'findReceiptForItem'>;
  repository: DemoRepository;
  tokenHash?: string;
  now: number;
}

/** 原有效会话可查看回执、待确认操作或资格变化的结果。 */
export function recoverReturnFlow({ submissionStore, tokenHash, now }: ReturnFlowDeps): ReturnFlowResponse | null {
  const recovery = tokenHash ? submissionStore.recover(tokenHash, now) : null;
  if (!recovery) return null;
  if (recovery.status === 'ineligible') return ineligible(recovery.reason);
  return recovery.status === 'submitted'
    ? {
      status: 'return_flow',
      outcome: 'receipt',
      applicationId: recovery.applicationId,
      orderId: recovery.orderId,
      item: recovery.item,
      message: '退货申请已提交，仍需等待商家审核。'
    }
    : {
      status: 'return_flow',
      outcome: 'pending',
      confirmationId: recovery.confirmationId,
      orderId: recovery.orderId,
      item: recovery.item,
      message: '退货提交结果待确认，请用原确认重试。'
    };
}

function notice(message: string): ReturnFlowResponse {
  return { status: 'return_flow', outcome: 'notice', message };
}

function sources(...ids: string[]): FaqSource[] {
  return ids.map((id) => {
    const entry = FAQ_CORPUS.find((item) => item.id === id);
    if (!entry) throw new Error(`缺少退货政策语料：${id}`);
    return { id, title: entry.title, excerpt: entry.excerpt, version: FAQ_CORPUS_VERSION };
  });
}

function manualReasonResponse(
  reason: ManualReturnReason,
  progress: ReturnProgress,
  item?: OrderItem
): ReturnFlowResponse {
  return {
    status: 'return_flow',
outcome: 'manual',
    interactionId: progress.interactionId,
    orderId: progress.orderId,
    item,
    message: reason === 'quality' ? '质量问题可选择转人工处理。' : '这个原因可选择转人工处理。',
    sources: reason === 'quality' ? sources(SHIPPING_POLICY) : []
  };
}

function ineligible(reason: ReturnIneligibleReason): ReturnFlowResponse {
  let policy: typeof CONDITION_POLICY | typeof WINDOW_POLICY | null = null;
  if (reason === 'condition_not_met') policy = CONDITION_POLICY;
  else if (reason === 'not_signed' || reason === 'overdue') policy = WINDOW_POLICY;
  return {
    status: 'return_flow',
outcome: 'ineligible',
reason,
message: INELIGIBLE_MESSAGE[reason],
    sources: policy ? sources(policy) : []
  };
}

function chooseOrder(ctx: FlowContext, repository: DemoRepository): ReturnFlowResponse {
  if (!ctx.progress.interactionId) return notice('该订单不可用于退货，请重新领取示例订单。');
  const { visitorId, orderId: defaultOrderId } = ctx.session;
  const orders = repository.listOrders(visitorId)
    .sort((a, b) => Number(b.orderId === defaultOrderId) - Number(a.orderId === defaultOrderId));
  return {
    status: 'return_flow',
    outcome: 'step',
    step: 'order',
    message: '请选择要办理退货的商品明细。',
    interactionId: ctx.progress.interactionId,
    orders: orders.map(({ orderId, productName, status, items, signedAt }) => ({
      orderId, productName, status, signedAt, items
    }))
  };
}

export function reasonStep(
  progress: Pick<ReturnProgress, 'orderId' | 'interactionId'>, item: OrderItem, message = '请选择退货原因。'
): ReturnFlowResponse {
  return {
    status: 'return_flow',
outcome: 'step',
step: 'reason',
    orderId: progress.orderId,
    item,
interactionId: progress.interactionId,
message,
    options: [
      { value: 'no_reason', label: '无理由退货' },
      { value: 'quality', label: '质量问题' },
      { value: 'other', label: '其他原因' }
    ]
  };
}

function declarationStep(
  progress: ReturnProgress, item: OrderItem, message = '请通过下方选项申报商品现状。'
): ReturnFlowResponse {
  return {
    status: 'return_flow',
outcome: 'step',
step: 'declaration',
    orderId: progress.orderId,
    item,
interactionId: progress.interactionId,
message,
    options: [
      { value: 'complete', label: COMPLETE_CONDITION },
      { value: 'incomplete', label: '有缺损或缺少配件、赠品或原包装' }
    ]
  };
}

function orderEligibility(
  order: DemoOrderRecord,
  item: OrderItem,
  deps: ReturnFlowDeps
): ReturnIneligibleReason | null {
  const { visitorId, orderId } = order;
  const exchange = deps.repository.findExchangeApplication(visitorId, orderId, item.itemId);
  return checkReturnOrder(order, deps.now, exchange !== null);
}

function summary(
  progress: ReturnProgress,
  order: DemoOrderRecord,
  item: OrderItem,
  confirmationId: string,
  expiresAt: number
): ReturnFlowResponse {
  return {
    status: 'return_flow',
outcome: 'summary',
interactionId: progress.interactionId,
confirmationId,
expiresAt,
    summary: {
      orderId: order.orderId,
      productName: item.productName,
      item,
      reason: 'no_reason',
      reasonLabel: '无理由退货',
      condition: COMPLETE_CONDITION,
      shipping: '无理由退货的寄回运费由顾客承担。',
      submissionNotice: '申请提交后仍需商家审核、验收并处理退款。',
      sources: sources(WINDOW_POLICY, SHIPPING_POLICY, CONDITION_POLICY)
    }
  };
}

function currentStep(ctx: FlowContext, deps: ReturnFlowDeps, selectionHint?: string): ReturnFlowResponse {
  const recovered = recoverReturnFlow(deps);
  if (recovered) return recovered;
  const progress = deps.store.find(ctx.session.visitorId);
  if (!progress) return notice(NO_ACTIVE);
  if (progress.paused) return notice(HANDOFF_RESUME_HINT);
  if (progress.step === 'order') return chooseOrder({ ...ctx, progress }, deps.repository);
  const { visitorId, orderId, itemId } = progress;
  const purchase = deps.repository.findOrderItem(visitorId, orderId, itemId ?? undefined);
  if (!purchase) return ineligible('order_unavailable');
  const { order, item } = purchase;
  if (progress.step === 'reason') return reasonStep(progress, item, selectionHint);
  if (progress.step === 'declaration') return declarationStep(progress, item, selectionHint);
  const denied = orderEligibility(order, item, deps);
  if (denied) {
    if (!deps.store.cancelCurrent(progress)) return recoverReturnFlow(deps) ?? ineligible(denied);
    return ineligible(denied);
  }
  if (!progress.confirmationId || !progress.expiresAt || progress.expiresAt <= ctx.now || progress.tokenHash !== ctx.tokenHash) {
    // 摘要失效后回到申报，新交互标识使旧摘要和按钮都不能再次使用。
    deps.store.advance(progress, { step: 'declaration', collectedCondition: progress.condition }, ctx.now);
    const refreshed = deps.store.find(ctx.session.visitorId);
    return refreshed?.step === 'declaration' && refreshed.orderId === orderId && refreshed.itemId === itemId
      ? declarationStep(refreshed, item, '原摘要已失效，请重新核对商品现状。')
      : notice('原摘要已失效，请继续退货以重新核对。');
  }
  return summary(progress, order, item, progress.confirmationId, progress.expiresAt);
}

function priorReceipt(
  deps: ReturnFlowDeps,
  target: PurchaseTarget
): ReturnFlowResponse | undefined {
  const receipt = deps.tokenHash
    ? deps.submissionStore.findReceiptForItem(deps.tokenHash, deps.now, target)
    : null;
  return receipt
    ? { status: 'return_flow', outcome: 'receipt', ...receipt, message: '退货申请已提交，仍需等待商家审核。' }
    : undefined;
}

function handleAction(action: ReturnFlowAction, ctx: FlowContext, deps: ReturnFlowDeps): ReturnFlowResponse {
  const { progress } = ctx;
  if (action.type === 'return_cancel') {
    if (!deps.store.cancelCurrent(progress)) return currentStep(ctx, deps);
    return { status: 'return_flow', outcome: 'cancelled', message: '已取消退货办理。' };
  }
  if (action.type === 'return_reason') {
    if (action.value !== 'no_reason') {
      const selected = deps.store.find(progress.visitorId);
      const purchase = selected?.itemId
        ? deps.repository.findOrderItem(progress.visitorId, selected.orderId, selected.itemId)
        : null;
      if (!selected || !purchase) return ineligible('order_unavailable');
      return deps.store.selectManualReason(progress, action.value)
        ? manualReasonResponse(action.value, selected, purchase.item)
        : currentStep(ctx, deps);
    }
    deps.store.advance(progress, { step: 'declaration' }, ctx.now);
    return currentStep(ctx, deps);
  }
  if (action.type !== 'return_order' && action.type !== 'return_declaration') return currentStep(ctx, deps);
  const { visitorId, orderId } = progress;
  const stored = deps.store.find(visitorId);
  const purchase = action.type === 'return_order'
    ? deps.repository.findOrderItem(visitorId, action.orderId, action.itemId)
    : deps.repository.findOrderItem(visitorId, orderId, stored?.itemId ?? undefined);
  if (!purchase) return ineligible('order_unavailable');
  const { order, item } = purchase;
  const target = { orderId: order.orderId, itemId: item.itemId };
  if (action.type === 'return_order') {
    const completed = priorReceipt(deps, target);
    if (completed) return completed;
  }
  const denied = orderEligibility(order, item, deps);
  if (denied) {
    if (action.type === 'return_order') return ineligible(denied);
    if (!deps.store.cancelCurrent(progress)) return recoverReturnFlow(deps) ?? ineligible(denied);
    return ineligible(denied);
  }
  if (action.type === 'return_order') {
    deps.store.advance(progress, { step: 'reason', target }, ctx.now);
    return currentStep(ctx, deps);
  }
  if (action.value === 'incomplete') {
    if (!deps.store.cancelCurrent(progress)) return currentStep(ctx, deps);
    return ineligible('condition_not_met');
  }
  if (!ctx.tokenHash) return notice('请重新领取示例订单。');
  deps.store.advance(progress, {
    step: 'confirmation', tokenHash: ctx.tokenHash, expiresAt: ctx.now + SUMMARY_TTL_MS
  }, ctx.now);
  return currentStep(ctx, deps);
}

function createReturnDefinition(deps: ReturnFlowDeps): FlowDefinition {
  return {
    type: 'return',
    initialStep: 'order',
    steps: ['order', 'reason', 'declaration', 'confirmation'],
    actionSteps: {
      return_order: ['order'],
      return_reason: ['reason'],
      return_declaration: ['declaration'],
      return_cancel: ['order', 'reason', 'declaration', 'confirmation']
    },
    detectIntent: () => null,
    claimAction(action) {
      // 只由已经通过 HTTP 契约校验的退货动作进入此定义。
      const value = action as ReturnFlowAction;
      return 'interactionId' in value ? { type: value.type, interactionId: value.interactionId } : null;
    },
    isSuspended: () => false,
    yieldsToOtherCapability: () => false,
    isConflictingQuery: () => false,
    findCompleted: () => null,
    onStart(ctx) {
      if (!ctx.progress.interactionId) return currentStep(ctx, deps);
      if (ctx.tokenHash) deps.repository.setPending(ctx.tokenHash, false, ctx.now);
      return chooseOrder(ctx, deps.repository);
    },
    resumeResponse: (ctx) => (ctx.progress.step === 'confirmation' ? currentStep(ctx, deps) : null),
    onCancel: () => ({ status: 'return_flow', outcome: 'cancelled', message: '已取消退货办理。' }),
    reprompt: (ctx) => currentStep(ctx, deps),
    onAction: (action, ctx) => handleAction(action as ReturnFlowAction, ctx, deps),
    onText: (_question, ctx) => (ctx.progress.step === 'confirmation'
      ? notice(CONFIRM_HINT)
      : currentStep(ctx, deps, '请使用当前步骤的页面选项确认。')),
    messages: {
      sessionRequired: () => ({
        status: 'return_flow', outcome: 'session_required', message: '请先领取示例订单，然后办理退货。'
      }),
      noActiveFlow: () => recoverReturnFlow(deps) ?? notice(NO_ACTIVE),
      conflict: () => notice('请先完成或取消当前办理。'),
      confirmHint: () => notice(CONFIRM_HINT)
    }
  };
}

/** 在原工单事务已解除草稿冻结并轮换标识后，只投影顾客可继续的操作。 */
export function resumeReturnAfterHandoff(deps: ReturnFlowDeps): ReturnFlowResponse | null {
  if (!deps.tokenHash) return null;
  const session = deps.repository.findSession(deps.tokenHash, deps.now);
  if (!session) return null;
  const progress = deps.store.find(session.visitorId);
  if (!progress || progress.paused) return null;
  if (progress.step === 'reason' && progress.manualReason) {
    const { visitorId, orderId, itemId } = progress;
    const purchase = deps.repository.findOrderItem(visitorId, orderId, itemId ?? undefined);
    return purchase ? manualReasonResponse(progress.manualReason, progress, purchase.item) : ineligible('order_unavailable');
  }
  return currentStep({ session, progress, tokenHash: deps.tokenHash, now: deps.now, intent: 'resume' }, deps);
}

/** 推进已分派的退货步骤。自由文本只重述当前选项，申报与取消均由按钮触发。 */
export function handleReturnFlow(
  input: { action?: ReturnFlowAction; command?: 'start' | 'resume'; question?: string; target?: PurchaseTarget },
  deps: ReturnFlowDeps
): ReturnFlowResponse | null {
  let intent = input.command;
  if (intent === undefined) {
    if (input.action?.type === 'return_start') intent = 'start';
    else if (input.action?.type === 'return_resume') intent = 'resume';
  }
  const session = deps.tokenHash ? deps.repository.findSession(deps.tokenHash, deps.now) : null;
  const existing = session ? deps.store.find(session.visitorId) : null;
  if (existing?.paused) return notice(HANDOFF_RESUME_HINT);
  if (session && existing && intent === 'start') {
    const { tokenHash, now } = deps;
    return currentStep({ session, progress: existing, tokenHash, now, intent }, deps);
  }
  if (session && input.target && intent === 'start') {
    const { orderId, itemId } = input.target;
    const purchase = deps.repository.findOrderItem(session.visitorId, orderId, itemId);
    if (!purchase) return ineligible('order_unavailable');
    const completed = priorReceipt(deps, input.target);
    if (completed) return completed;
    const denied = orderEligibility(purchase.order, purchase.item, deps);
    if (denied) return ineligible(denied);
    if (!deps.store.startForItem(session.visitorId, input.target, deps.now)) return notice('请继续当前退货办理。');
    if (deps.tokenHash) deps.repository.setPending(deps.tokenHash, false, deps.now);
    const progress = deps.store.find(session.visitorId);
    return progress ? reasonStep(progress, purchase.item) : notice(NO_ACTIVE);
  }
  const result = runFlow(
    intent ? { intent } : { action: input.action, question: input.question },
    {
      ...deps,
      findSession: () => session
    },
    createReturnDefinition(deps)
  );
  return result?.status === 'return_flow' ? result : null;
}
