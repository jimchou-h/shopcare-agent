import { orderToolOrderSchema, type OrderToolOrder } from '../../shared/order-tool.js';
import { openDatabase } from '../db/database.js';

/** 工具进程只需要一条只读查询，不暴露会话、换货等写能力。 */
export interface OrderLookup {
  findOrder: (visitorId: string, orderId: string) => OrderToolOrder | null;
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
  const findOrder = db.prepare(`
    SELECT order_id, product_name, status
    FROM demo_orders
    WHERE order_id = ? AND visitor_id = ?
  `);

  return {
    findOrder(visitorId, orderId) {
      const row = findOrder.get(orderId, visitorId);
      if (!row) {
        return null;
      }
      // 字段映射与对外 schema 共用，避免工具返回未审查的数据库列。
      return orderToolOrderSchema.parse({
        orderId: String(row.order_id),
        productName: String(row.product_name),
        status: String(row.status)
      });
    },
    close() {
      db.close();
    }
  };
}
