import { z } from 'zod';
import { returnSubmissionDenialSchema } from '../../shared/returns.js';
import { orderDelegationSchema } from '../../shared/order-tool.js';
import { orderItemSchema } from '../../shared/orders.js';

export const RETURN_TOOL_NAME = 'returns_submit';
export const RETURN_TOOL_PURPOSE = 'returns_submit:write';

export const returnToolArgumentsSchema = z.strictObject({ operationId: z.uuid() });

export const returnDelegationSchema = z.strictObject({
  ...orderDelegationSchema.shape,
  purpose: z.literal(RETURN_TOOL_PURPOSE),
  operationId: returnToolArgumentsSchema.shape.operationId,
  /** 升级前已签发的委托可能省略明细，工具只允许其核对原授权。 */
  itemId: orderItemSchema.shape.itemId.optional(),
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/)
});
export type ReturnDelegation = z.infer<typeof returnDelegationSchema>;

const returnToolFailureSchema = z.union([
  returnSubmissionDenialSchema, z.enum(['forbidden', 'invalid_delegation', 'unavailable'])
]);
// SDK 的工具输出描述要求顶层对象；客户端再按结果码验证回执是否存在。
export const returnToolOutputSchema = z.object({
  resultCode: z.union([z.literal('submitted'), returnToolFailureSchema]),
  applicationId: z.string().optional()
});
export const returnToolResultSchema = z.discriminatedUnion('resultCode', [
  z.object({ resultCode: z.literal('submitted'), applicationId: z.string() }),
  z.object({ resultCode: returnToolFailureSchema })
]);
export type ReturnToolResult = z.infer<typeof returnToolResultSchema>;
