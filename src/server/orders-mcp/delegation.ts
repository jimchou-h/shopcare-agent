import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  ORDER_TOOL_PURPOSE,
  orderDelegationSchema,
  type OrderDelegation
} from '../../shared/order-tool.js';
import { RETURN_TOOL_PURPOSE, returnDelegationSchema, type ReturnDelegation } from './return-tool.js';

/** 委托默认有效期；单次查单足够，过期后需要聊天服务重新签发。 */
export const DEFAULT_DELEGATION_TTL_MS = 60_000;

type UnsignedDelegation = Omit<OrderDelegation, 'signature'>;

// 签名输入用换行分隔的固定顺序，避免字段拼接产生歧义；字段本身不含换行。
function canonicalInput(value: UnsignedDelegation): string {
  return [value.visitorId, value.orderId, value.purpose, value.expiresAt].join('\n');
}

function hmac(secret: string, value: UnsignedDelegation): string {
  return createHmac('sha256', secret).update(canonicalInput(value)).digest('hex');
}

type UnsignedReturnDelegation = Omit<ReturnDelegation, 'signature'>;

function returnHmac(secret: string, value: UnsignedReturnDelegation): string {
  const { purpose, visitorId, orderId, operationId, fingerprint, expiresAt } = value;
  const fields = [purpose, visitorId, orderId, operationId, fingerprint, expiresAt];
  const encoded = value.itemId === undefined ? fields.join('\n') : JSON.stringify([...fields, value.itemId]);
  return createHmac('sha256', secret).update(encoded).digest('hex');
}

/** 签发独立用途的写委托。摘要指纹绑定当前会话，原始会话令牌不跨服务。 */
export function signReturnDelegation(
  binding: Pick<ReturnDelegation, 'visitorId' | 'orderId' | 'itemId' | 'operationId' | 'fingerprint'>,
  options: { secret: string; now: number; ttlMs?: number }
): ReturnDelegation {
  const unsigned: UnsignedReturnDelegation = {
    ...binding,
    purpose: RETURN_TOOL_PURPOSE,
    expiresAt: options.now + (options.ttlMs ?? DEFAULT_DELEGATION_TTL_MS)
  };
  return { ...unsigned, signature: returnHmac(options.secret, unsigned) };
}

/** 过期、签名失配、不同操作或只读查单委托均不可执行退货。 */
export function verifyReturnDelegation(
  value: unknown,
  options: { secret: string; operationId: string; now: number }
): ReturnDelegation | null {
  const parsed = returnDelegationSchema.safeParse(value);
  if (!parsed.success || !options.secret) return null;
  const delegation = parsed.data;
  if (delegation.operationId !== options.operationId || delegation.expiresAt <= options.now) return null;
  return verifyServiceToken(delegation.signature, returnHmac(options.secret, delegation)) ? delegation : null;
}

/**
 * 签发一次查单委托。
 *
 * 委托绑定访客、订单、只读用途和过期时刻；返回值只交给 MCP 请求元数据，
 * 不进入浏览器、模型输入或轨迹。
 */
export function signDelegation(input: {
  visitorId: string;
  orderId: string;
  secret: string;
  now: number;
  ttlMs?: number;
}): OrderDelegation {
  const unsigned: UnsignedDelegation = {
    visitorId: input.visitorId,
    orderId: input.orderId,
    purpose: ORDER_TOOL_PURPOSE,
    expiresAt: input.now + (input.ttlMs ?? DEFAULT_DELEGATION_TTL_MS)
  };
  return { ...unsigned, signature: hmac(input.secret, unsigned) };
}

/**
 * 校验委托并解出可信访客标识。
 *
 * 结构、用途、目标订单、有效期和签名任一不符都返回失败；调用方对失败与查无此单
 * 使用同一套对外结果，避免把校验细节透露给请求方。
 */
export function verifyDelegation(
  value: unknown,
  options: { secret: string; orderId: string; now: number }
): { ok: true; visitorId: string } | { ok: false } {
  const parsed = orderDelegationSchema.safeParse(value);
  if (!parsed.success) {
    return { ok: false };
  }
  const delegation = parsed.data;
  if (
    delegation.purpose !== ORDER_TOOL_PURPOSE ||
    delegation.orderId !== options.orderId ||
    delegation.expiresAt <= options.now
  ) {
    return { ok: false };
  }

  const expected = hmac(options.secret, delegation);
  const actualBytes = Buffer.from(delegation.signature, 'hex');
  const expectedBytes = Buffer.from(expected, 'hex');
  if (
    actualBytes.length !== expectedBytes.length ||
    !timingSafeEqual(actualBytes, expectedBytes)
  ) {
    return { ok: false };
  }
  return { ok: true, visitorId: delegation.visitorId };
}

/** 服务间静态身份校验；常量时间比较，缺失凭证一律拒绝。 */
export function verifyServiceToken(value: string | undefined, expected: string): boolean {
  if (!value || !expected) {
    return false;
  }
  const actualBytes = Buffer.from(value);
  const expectedBytes = Buffer.from(expected);
  return (
    actualBytes.length === expectedBytes.length && timingSafeEqual(actualBytes, expectedBytes)
  );
}
