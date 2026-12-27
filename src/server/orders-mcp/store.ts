import { orderToolOrderSchema, type OrderToolOrder } from '../../shared/order-tool.js';
import { openDatabase } from '../db/database.js';
import { createOrdersReadStore } from '../orders/read-store.js';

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
  const { findOrder } = createOrdersReadStore(db);

  return {
    findOrder(visitorId, orderId) {
      const order = findOrder(visitorId, orderId);
      return order ? orderToolOrderSchema.parse(order) : null;
    },
    close() {
      db.close();
    }
  };
}
