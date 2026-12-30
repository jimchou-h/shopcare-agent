import { z } from 'zod';
import { DEMO_ORDER_ID_PATTERN, orderItemSchema, purchaseRecordSchema } from './orders.js';

export const purchaseInteractionIdSchema = z.string().min(1).max(128);
export const afterSalesOperationSchema = z.enum(['exchange', 'return']);
export type AfterSalesOperation = z.infer<typeof afterSalesOperationSchema>;

export const afterSalesSwitchActionSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('after_sales_switch_request'), sourceActionId: purchaseInteractionIdSchema }),
  z.strictObject({ type: z.literal('after_sales_switch_items'), sourceActionId: purchaseInteractionIdSchema }),
  z.strictObject({ type: z.literal('after_sales_switch_confirm'), proposalId: purchaseInteractionIdSchema }),
  z.strictObject({ type: z.literal('after_sales_switch_keep'), proposalId: purchaseInteractionIdSchema })
]);

export type AfterSalesSwitchAction = z.infer<typeof afterSalesSwitchActionSchema>;

export function hasAfterSalesSwitchActionType(action: unknown): boolean {
  return typeof action === 'object' && action !== null && 'type' in action &&
    typeof action.type === 'string' && action.type.startsWith('after_sales_switch_');
}

/** 页面只能回传服务端发出的动作；SKU 从有效咨询焦点读取。 */
export const purchaseLookupActionSchema = z.strictObject({
  type: z.literal('purchase_lookup'),
  actionId: purchaseInteractionIdSchema
});

export const purchaseSelectionActionSchema = z.strictObject({
  type: z.literal('purchase_select'),
  interactionId: purchaseInteractionIdSchema,
  orderId: z.string().regex(DEMO_ORDER_ID_PATTERN),
  itemId: orderItemSchema.shape.itemId,
  operation: afterSalesOperationSchema
});

export const purchaseActionSchema = z.discriminatedUnion('type', [
  purchaseLookupActionSchema,
  purchaseSelectionActionSchema
]);

export type PurchaseLookupAction = z.infer<typeof purchaseLookupActionSchema>;
export type PurchaseAction = z.infer<typeof purchaseActionSchema>;
export type PurchaseTarget = Pick<z.infer<typeof purchaseSelectionActionSchema>, 'orderId' | 'itemId'>;

export function isPurchaseAction(action: unknown): action is PurchaseAction {
  return purchaseActionSchema.safeParse(action).success;
}

/** 标出购买意图的报文，畸形动作也不得占用咨询代次或进入模型。 */
export function hasPurchaseActionType(action: unknown): boolean {
  return typeof action === 'object' && action !== null && 'type' in action &&
    (action.type === 'purchase_lookup' || action.type === 'purchase_select');
}

export const purchaseQueryResponseSchema = z.discriminatedUnion('outcome', [
  z.object({
    status: z.literal('purchase_query'),
    outcome: z.literal('matches'),
    interactionId: purchaseInteractionIdSchema,
    records: z.array(purchaseRecordSchema).min(1),
    switchOperation: afterSalesOperationSchema.optional()
  }),
  z.object({
    status: z.literal('purchase_query'),
    outcome: z.enum(['no_matches', 'active_flow']),
    message: z.string()
  })
]);

export type PurchaseQueryResponse = z.infer<typeof purchaseQueryResponseSchema>;
