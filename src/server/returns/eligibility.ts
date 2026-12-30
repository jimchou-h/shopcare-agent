import type { DemoOrderRecord } from '../demo-session/repository.js';
import { shanghaiDay } from '../exchange/eligibility.js';

/** 按东八区自然日检查签收和退货期限，签收当日计为第 1 天。 */
export function checkReturnWindow(
  order: Pick<DemoOrderRecord, 'status' | 'signedAt'>,
  now: number
): 'not_signed' | 'overdue' | null {
  if (order.status !== '已签收' || order.signedAt === null || order.signedAt > now) return 'not_signed';
  return shanghaiDay(now) - shanghaiDay(order.signedAt) >= 7 ? 'overdue' : null;
}

/** 先检查退货期限与签收事实，再核对同一明细是否已有换货申请。 */
export function checkReturnOrder(
  order: Pick<DemoOrderRecord, 'status' | 'signedAt'>,
  now: number,
  hasExchange: boolean
): 'not_signed' | 'overdue' | 'exchange_exists' | null {
  return checkReturnWindow(order, now) ?? (hasExchange ? 'exchange_exists' : null);
}
