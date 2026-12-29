import { z } from 'zod';
import { orderDelegationSchema, orderToolArgumentsSchema } from '../../shared/order-tool.js';
import { orderItemSchema } from '../../shared/orders.js';
import { afterSalesOperationSchema, type AfterSalesOperation } from '../../shared/purchases.js';
import { checkExchangeWindow } from '../exchange/eligibility.js';
import { checkReturnWindow } from '../returns/eligibility.js';

export const ITEM_AFTER_SALES_TOOL_NAME = 'orders_get_item_after_sales';
export const ITEM_ELIGIBILITY_TOOL_NAME = 'orders_check_item_eligibility';
const ITEM_AFTER_SALES_PURPOSE = `${ITEM_AFTER_SALES_TOOL_NAME}:read` as const;
const ITEM_ELIGIBILITY_PURPOSE = `${ITEM_ELIGIBILITY_TOOL_NAME}:read` as const;

export const itemAfterSalesArgumentsSchema = z.strictObject({
  orderId: orderToolArgumentsSchema.shape.orderId,
  itemId: orderItemSchema.shape.itemId
});
export type OrderItemTarget = z.infer<typeof itemAfterSalesArgumentsSchema>;

export const itemEligibilityArgumentsSchema = itemAfterSalesArgumentsSchema.extend({
  operation: afterSalesOperationSchema
});
export type ItemEligibilityTarget = z.infer<typeof itemEligibilityArgumentsSchema>;

const itemReadFailureSchema = z.enum(['not_found', 'forbidden', 'invalid_delegation', 'unavailable']);
export interface ItemReadFailure {
  resultCode: z.infer<typeof itemReadFailureSchema>;
}
const failureResultSchema = z.strictObject({ resultCode: itemReadFailureSchema });

const itemAfterSalesShape = {
  ...itemAfterSalesArgumentsSchema.shape,
  status: z.string().min(1),
  afterSales: z.strictObject({
    operation: afterSalesOperationSchema,
    status: z.literal('submitted')
  }).nullable()
};
const blockedReasonSchema = z.enum(['not_signed', 'overdue', 'already_submitted', 'conflicting_application']);

export const itemAfterSalesResultSchema = z.discriminatedUnion('resultCode', [
  z.strictObject({ resultCode: z.literal('ok'), ...itemAfterSalesShape }),
  failureResultSchema
]);
export type ItemAfterSalesResult = z.infer<typeof itemAfterSalesResultSchema>;

export const itemEligibilityResultSchema = z.discriminatedUnion('resultCode', [
  itemEligibilityArgumentsSchema.extend({ resultCode: z.literal('needs_review') }),
  itemEligibilityArgumentsSchema.extend({ resultCode: z.literal('blocked'), reason: blockedReasonSchema }),
  failureResultSchema
]);
export type ItemEligibilityResult = z.infer<typeof itemEligibilityResultSchema>;

// SDK 要求声明为顶层对象。清单再用同一严格结果契约导出 oneOf，限制各分支允许的字段。
export const itemAfterSalesOutputSchema = z.strictObject({
  ...z.strictObject(itemAfterSalesShape).partial().shape,
  resultCode: z.union([z.literal('ok'), itemReadFailureSchema])
}).meta({ oneOf: z.toJSONSchema(itemAfterSalesResultSchema, { target: 'draft-7' }).oneOf });
export const itemEligibilityOutputSchema = z.strictObject({
  ...itemEligibilityArgumentsSchema.partial().shape,
  resultCode: z.union([z.enum(['needs_review', 'blocked']), itemReadFailureSchema]),
  reason: blockedReasonSchema.optional()
}).meta({ oneOf: z.toJSONSchema(itemEligibilityResultSchema, { target: 'draft-7' }).oneOf });

const itemDelegationShape = {
  ...orderDelegationSchema.shape,
  ...itemAfterSalesArgumentsSchema.shape
};
export const itemReadDelegationSchema = z.discriminatedUnion('purpose', [
  z.strictObject({ ...itemDelegationShape, purpose: z.literal(ITEM_AFTER_SALES_PURPOSE) }),
  z.strictObject({
    ...itemDelegationShape,
    purpose: z.literal(ITEM_ELIGIBILITY_PURPOSE),
    operation: afterSalesOperationSchema
  })
]);
export type ItemReadDelegation = z.infer<typeof itemReadDelegationSchema>;

export type ItemReadScope =
  | { name: typeof ITEM_AFTER_SALES_TOOL_NAME; operation?: never }
  | { name: typeof ITEM_ELIGIBILITY_TOOL_NAME; operation: AfterSalesOperation };

export interface OrderItemSnapshot {
  status: string;
  signedAt: number | null;
  submittedOperation: AfterSalesOperation | null;
}

function hasConsistentSigningFacts(status: string, signedAt: number | null, now: number): boolean {
  const signed = status === '已签收';
  if (signedAt === null) return !signed;
  return signed && Number.isSafeInteger(signedAt) && signedAt >= 0 && signedAt <= now;
}

/** 初筛只用同次读取到的已提交事实和当前签收窗口；顾客申报及确认继续由原办理处理。 */
export function screenItemEligibility(
  target: ItemEligibilityTarget,
  snapshot: OrderItemSnapshot,
  now: number
): ItemEligibilityResult {
  const { submittedOperation, signedAt, status } = snapshot;
  if (submittedOperation) {
    return {
      ...target,
      resultCode: 'blocked',
      reason: submittedOperation === target.operation ? 'already_submitted' : 'conflicting_application'
    };
  }

  // 签收记录互相矛盾时无法形成可靠的资格事实。
  if (!hasConsistentSigningFacts(status, signedAt, now)) return { resultCode: 'unavailable' };

  const reason = target.operation === 'return'
    ? checkReturnWindow({ status, signedAt }, now)
    : checkExchangeWindow(signedAt, now);
  return reason ? { ...target, resultCode: 'blocked', reason } : { ...target, resultCode: 'needs_review' };
}
