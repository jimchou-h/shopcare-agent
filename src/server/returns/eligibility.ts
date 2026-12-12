import type { DemoOrderRecord } from '../demo-session/repository.js';
import { shanghaiDay } from '../exchange/eligibility.js';

/** 按东八区自然日检查当前订单资格，签收当日计为第 1 天。 */
export function checkReturnOrder(
  order: Pick<DemoOrderRecord, 'status' | 'signedAt'>,
  now: number,
  hasExchange: boolean
): 'not_signed' | 'overdue' | 'exchange_exists' | null {
  if (order.status !== '已签收' || order.signedAt === null || order.signedAt > now) return 'not_signed';
  if (shanghaiDay(now) - shanghaiDay(order.signedAt) >= 7) return 'overdue';
  return hasExchange ? 'exchange_exists' : null;
}
