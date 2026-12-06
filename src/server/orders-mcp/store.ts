import { orderToolOrderSchema, type OrderToolOrder } from '../../shared/order-tool.js';
import { openDatabase } from '../db/database.js';

/** 工具进程只需要一条只读查询，不暴露会话、换货等写能力。 */
export interface OrderLookup {
  findOrder(visitorId: string, orderId: string): OrderToolOrder | null;
  close(): void;
}

/**
 * 建立只读订单查询。
 *
 * openDatabase 同时负责初始化表结构，因此工具服务先于聊天服务启动时也能工作；
 * 查询始终以访客与单号共同定位，越界访问与不存在返回相同结果。
 */
export function createOrderLookup(options: { databasePath: string }): OrderLookup {
  // 首次启动时先按应用约定初始化表结构，随后换成只读连接：
  // 工具进程从此没有写库能力，即使卷本身以读写方式挂载。
  const bootstrap = openDatabase(options.databasePath);
  bootstrap.close();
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
