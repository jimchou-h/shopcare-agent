import { orderToolOrderSchema, type OrderToolOrder } from '../../shared/order-tool.js';
import { openDatabase } from '../db/database.js';
import { createOrdersReadStore } from '../orders/read-store.js';
import type { ItemReadDelegation, ItemReadFailure, OrderItemSnapshot } from './item-read-tool.js';

/** 工具进程在独立的只读连接上查询，不暴露会话、办理或申请的写能力。 */
export interface OrderLookup {
  findOrder: (visitorId: string, orderId: string) => OrderToolOrder | null;
  readItemSnapshot: (
    delegation: ItemReadDelegation, now: number
  ) => OrderItemSnapshot | ItemReadFailure;
  close: () => void;
}

/**
 * 建立只读订单查询。
 *
 * 服务启动先在独立写连接上应用迁移。这个连接只读，查询始终以访客与单号共同定位，
 * 越界访问与不存在返回相同结果。
 */
export function createOrderLookup(options: { databasePath: string }): OrderLookup {
  const db = openDatabase(options.databasePath, { readOnly: true });
  const { findOrder } = createOrdersReadStore(db);
  // 单语句取得会话、明细及申请。用会话作锚点区分授权失效与授权有效但对象不可见。
  const itemAfterSales = db.prepare(`
    WITH active_session AS (
      SELECT visitor_id FROM demo_sessions
      WHERE visitor_id = $visitor AND expires_at > $now AND expires_at >= $expiresAt
      LIMIT 1
    )
    SELECT i.item_id, o.status, o.signed_at, ex.status AS exchange_status, r.status AS return_status,
      ex.visitor_id AS exchange_visitor, r.visitor_id AS return_visitor
    FROM active_session s
    LEFT JOIN demo_orders o ON o.order_id = $order AND o.visitor_id = s.visitor_id
    LEFT JOIN demo_order_items i ON i.order_id = o.order_id AND i.item_id = $item
    LEFT JOIN exchange_applications ex ON ex.order_id = i.order_id AND ex.item_id = i.item_id
    LEFT JOIN return_applications r ON r.order_id = i.order_id AND r.item_id = i.item_id
  `);

  return {
    findOrder(visitorId, orderId) {
      const order = findOrder(visitorId, orderId);
      return order ? orderToolOrderSchema.parse(order) : null;
    },
    readItemSnapshot({ visitorId, orderId, itemId, expiresAt }, now) {
      const row = itemAfterSales.get({
        $visitor: visitorId,
        $order: orderId,
        $item: itemId,
        $expiresAt: expiresAt,
        $now: now
      });
      if (!row) return { resultCode: 'invalid_delegation' };
      if (row.item_id === null) return { resultCode: 'not_found' };
      if (
        typeof row.status !== 'string' || !row.status ||
        (row.signed_at !== null && typeof row.signed_at !== 'number') ||
        (row.exchange_status !== null && (row.exchange_status !== 'submitted' || row.exchange_visitor !== visitorId)) ||
        (row.return_status !== null && (row.return_status !== 'submitted' || row.return_visitor !== visitorId)) ||
        (row.exchange_status !== null && row.return_status !== null)
      ) {
        // 旧数据可能同时存在两种提交。此时无法给出契约要求的唯一记录。
        return { resultCode: 'unavailable' };
      }
      const submittedExchange = row.exchange_status ? 'exchange' : null;
      return {
        status: row.status,
        signedAt: row.signed_at,
        submittedOperation: row.return_status ? 'return' : submittedExchange
      };
    },
    close() {
      db.close();
    }
  };
}
