import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import type { DemoOrder, OrderItem, PurchaseRecord } from '../../shared/orders.js';

export interface DemoOrderRecord extends DemoOrder {
  visitorId: string;
  purchasedAt: number;
  signedAt: number | null;
  items: OrderItem[];
}

type Row = Record<string, SQLOutputValue>;

function signedAt(row: Row): number | null {
  return row.signed_at === null ? null : Number(row.signed_at);
}

export function toOrderItem(row: Row): OrderItem {
  return {
    itemId: String(row.item_id),
    lineNumber: Number(row.line_number),
    skuId: row.sku_id === null ? null : String(row.sku_id),
    productName: String(row.item_name)
  };
}

function toOrder(row: Row, items: OrderItem[]): DemoOrderRecord {
  return {
    orderId: String(row.order_id),
    visitorId: String(row.visitor_id),
    productName: String(row.product_name),
    status: String(row.status),
    purchasedAt: Number(row.created_at),
    signedAt: signedAt(row),
    items
  };
}

/** 本站购买候选与 MCP 查单共享同一访客归属约束及历史快照投影。 */
export function createOrdersReadStore(db: DatabaseSync) {
  const projection = `
    SELECT o.order_id, o.visitor_id, o.product_name, o.status, o.created_at, o.signed_at,
      i.item_id, i.line_number, i.sku_id, i.product_name AS item_name
    FROM demo_orders o JOIN demo_order_items i USING (order_id)
  `;
  const byId = db.prepare(`${projection} WHERE o.visitor_id = ? AND o.order_id = ? ORDER BY i.line_number`);
  const bySku = db.prepare(`
    ${projection} WHERE o.visitor_id = ? AND i.sku_id = ?
    ORDER BY COALESCE(o.signed_at, o.created_at) DESC, o.order_id, i.line_number
  `);
  const byVisitor = db.prepare(`
    ${projection} WHERE o.visitor_id = ?
    ORDER BY COALESCE(o.signed_at, o.created_at) DESC, o.order_id, i.line_number
  `);

  function findOrder(visitorId: string, orderId: string): DemoOrderRecord | null {
    const rows = byId.all(visitorId, orderId);
    return rows[0] ? toOrder(rows[0], rows.map(toOrderItem)) : null;
  }

  return {
    findOrder,
    /** 仅当订单确有一条明细时才兼容旧请求省略明细标识。 */
    findOrderItem(visitorId: string, orderId: string, itemId?: string) {
      const order = findOrder(visitorId, orderId);
      if (!order) return null;
      if (itemId === undefined && order.items.length !== 1) return null;
      const item = itemId === undefined
        ? order.items[0]
        : order.items.find((candidate) => candidate.itemId === itemId);
      return item ? { order, item } : null;
    },
    listPurchases(visitorId: string, skuId: string): PurchaseRecord[] {
      return bySku.all(visitorId, skuId).map((row) => ({
        orderId: String(row.order_id),
        status: String(row.status),
        purchasedAt: Number(row.created_at),
        signedAt: signedAt(row),
        item: toOrderItem(row)
      }));
    },
    listOrders(visitorId: string): DemoOrderRecord[] {
      const orders = new Map<string, DemoOrderRecord>();
      for (const row of byVisitor.all(visitorId)) {
        const orderId = String(row.order_id);
        const item = toOrderItem(row);
        const existing = orders.get(orderId);
        if (existing) existing.items.push(item);
        else orders.set(orderId, toOrder(row, [item]));
      }
      return [...orders.values()];
    }
  };
}
