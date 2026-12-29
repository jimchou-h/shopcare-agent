import type { ChatResponse } from '../../shared/chat.js';
import type {
  AfterSalesOperation, PurchaseAction, PurchaseLookupAction, PurchaseQueryResponse, PurchaseTarget
} from '../../shared/purchases.js';
import type { DemoRepository, DemoSessionRecord } from '../demo-session/repository.js';
import type { ProductCatalog } from '../products/catalog.js';
import type { SwitchSnapshot } from '../flows/after-sales-switch.js';
import { createContextToken, type ChatContextStore, type ChatFocus } from './context-store.js';
import type { ResolvedChatContext } from './request-context.js';

export const PURCHASE_ACTION_UNAVAILABLE = '这张购买卡已不可用，请重新查询商品或订单。';

interface PurchasePage {
  context: ResolvedChatContext;
  store?: ChatContextStore;
  session: DemoSessionRecord | null;
  sessionDigest?: string;
  now: number;
  switchSnapshot?: SwitchSnapshot;
}

function boundPage(page: PurchasePage) {
  const { store, context: { snapshot }, session, sessionDigest } = page;
  return store && snapshot && session && sessionDigest &&
    snapshot.binding.visitorId === session.visitorId
    ? { store, snapshot, session, sessionDigest }
    : undefined;
}

/** 仅在本轮成功提交唯一商品焦点后调用；签发失败时保留正常答复。 */
export function attachPurchaseLookup(
  response: ChatResponse,
  focus: ChatFocus | undefined,
  page: PurchasePage
): ChatResponse {
  if (response.status !== 'answered' || !focus?.productId || !focus.catalogFingerprint) return response;
  const bound = boundPage(page);
  if (!bound) return response;

  const action: PurchaseLookupAction = { type: 'purchase_lookup', actionId: createContextToken() };
  return bound.store.writePurchase(bound.snapshot, {
    sessionDigest: bound.sessionDigest,
    switchSnapshot: page.switchSnapshot,
    lookup: {
      actionId: action.actionId,
      skuId: focus.productId,
      catalogFingerprint: focus.catalogFingerprint
    }
  }, page.now)
    ? { ...response, purchaseAction: action }
    : response;
}

function choiceFor(targets: readonly PurchaseTarget[], switchSnapshot?: SwitchSnapshot) {
  return { interactionId: createContextToken(), targets, switchSnapshot };
}

/** 完整查单的可选明细来自刚核验过的 MCP 成功响应。 */
export function attachOrderSelection(
  response: ChatResponse,
  page: PurchasePage
): ChatResponse {
  if (response.status !== 'order_query' || response.outcome !== 'found') return response;
  const items = response.order.items ?? [];
  const bound = boundPage(page);
  if (!bound || items.length === 0) return response;
  const { orderId } = response.order;
  const choice = choiceFor(items.map(({ itemId }) => ({ orderId, itemId })), page.switchSnapshot);
  const value = { sessionDigest: bound.sessionDigest, choice };
  return bound.store.writePurchase(bound.snapshot, value, page.now)
    ? { ...response, purchaseInteractionId: choice.interactionId }
    : response;
}

/** 从当前办理卡读取顾客购买摘要，候选只可由签发页按原办理种类预检。 */
export function attachSwitchCandidates(
  page: PurchasePage, operation: AfterSalesOperation, repository: Pick<DemoRepository, 'listOrders'>
): PurchaseQueryResponse | undefined {
  const bound = boundPage(page);
  if (!bound || !page.switchSnapshot) return undefined;
  const records = repository.listOrders(bound.session.visitorId).flatMap(({ orderId, purchasedAt, signedAt, status, items }) =>
    items.map((item) => ({ orderId, purchasedAt, signedAt, status, item })));
  if (records.length === 0) {
    return { status: 'purchase_query', outcome: 'no_matches', message: '没有找到可选的购买记录。你可以继续按单号查订单。' };
  }
  const targets = records.map(({ orderId, item }) => ({ orderId, itemId: item.itemId }));
  const choice = { ...choiceFor(targets, page.switchSnapshot), operation };
  if (!bound.store.writePurchase(bound.snapshot, { sessionDigest: bound.sessionDigest, choice }, page.now)) return undefined;
  return { status: 'purchase_query', outcome: 'matches', interactionId: choice.interactionId, records, switchOperation: operation };
}

type PurchaseActionResult =
  | { kind: 'invalid' }
  | { kind: 'response'; response: PurchaseQueryResponse }
  | { kind: 'selected'; operation: AfterSalesOperation; target: PurchaseTarget; switchSnapshot?: SwitchSnapshot };

/**
 * 在同一同步分支核对当前页、会话、焦点和受邀选择，再读本人订单。
 * 候选只用于缩小办理对象；资格和写入仍由各业务入口核对。
 */
export function resolvePurchaseAction(
  action: PurchaseAction,
  page: PurchasePage,
  repository: Pick<DemoRepository, 'listPurchases' | 'findOrderItem'>,
  getCatalog: () => ProductCatalog
): PurchaseActionResult {
  const invalid = { kind: 'invalid' } as const;
  const bound = boundPage(page);
  const state = bound?.store.readPurchase(bound.snapshot, page.now);
  if (!bound || !state || state.sessionDigest !== bound.sessionDigest) return invalid;

  const { lookup } = state;
  const validCatalog = () => {
    if (!lookup) return true;
    const catalog = getCatalog();
    return lookup.catalogFingerprint === catalog.fingerprint &&
      Boolean(catalog.product(lookup.skuId));
  };
  if (action.type === 'purchase_lookup') {
    if (!lookup || lookup.actionId !== action.actionId || !validCatalog()) return invalid;
    const records = repository.listPurchases(bound.session.visitorId, lookup.skuId);
    if (records.length === 0) {
      return {
        kind: 'response',
        response: {
          status: 'purchase_query',
          outcome: 'no_matches',
          message: '没有找到你购买过这款商品的记录。你可以继续按单号查询其他订单。'
        }
      };
    }
    const targets = records.map(({ orderId, item }) => ({ orderId, itemId: item.itemId }));
    const choice = choiceFor(targets, state.switchSnapshot);
    if (!bound.store.writePurchase(bound.snapshot, { ...state, choice }, page.now)) return invalid;
    return {
      kind: 'response',
      response: { status: 'purchase_query', outcome: 'matches', interactionId: choice.interactionId, records }
    };
  }

  const { choice } = state;
  if (choice?.interactionId !== action.interactionId ||
      (choice.operation && choice.operation !== action.operation) || !choice.targets.some(
    ({ orderId, itemId }) => orderId === action.orderId && itemId === action.itemId
  ) || !validCatalog()) return invalid;
  const purchase = repository.findOrderItem(bound.session.visitorId, action.orderId, action.itemId);
  if (!purchase || (lookup && purchase.item.skuId !== lookup.skuId)) return invalid;
  return {
    kind: 'selected',
    operation: action.operation,
    switchSnapshot: choice.switchSnapshot,
    target: { orderId: purchase.order.orderId, itemId: purchase.item.itemId }
  };
}
