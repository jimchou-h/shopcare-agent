import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../db/database.js';
import { createExchangeStore, type ExchangeStore } from '../exchange/store.js';
import { createHandoffStore, type HandoffStore } from '../handoff/handoff-store.js';
import { createOrdersReadStore, type DemoOrderRecord } from '../orders/read-store.js';

export type { DemoOrderRecord } from '../orders/read-store.js';

/** 公开演示的会话有效期；固定 24 小时，避免公开实例长期积累身份。 */
export const DEFAULT_SESSION_TTL_MS = 24 * 60 * 60 * 1000;

const PRODUCT_NAME = '轻量通勤双肩包';
const ORDER_STATUS = '已签收';
const ORDER_ID_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const ORDER_ID_RANDOM_LENGTH = 12;
const HISTORICAL_PURCHASE_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const BACKPACK = { skuId: 'commuter-backpack', productName: PRODUCT_NAME };
const HEADPHONES = { skuId: 'l1', productName: 'L1 蓝牙耳机' };
const HEADPHONES_PRO = { skuId: 'l1-pro', productName: 'L1 Pro 蓝牙耳机' };

export interface DemoSessionRecord {
  visitorId: string;
  orderId: string;
  pendingOrderQuery: boolean;
  /** 长连接可在会话到期时主动结束；旧的仓储替身可以省略此值。 */
  expiresAt?: number;
}

export interface ClaimedSession {
  order: DemoOrderRecord;
  /** 新建会话或旧令牌已失效时为 true，调用方需要重新下发 Cookie。 */
  created: boolean;
}

/**
 * 查单所需的持久化操作。HTTP 层只依赖该接口，测试可用同一实现配合可控时钟，
 * 生产实现落在 SQLite，归属判断始终由 `visitorId` 与单号共同完成。
 */
export interface DemoRepository extends ExchangeStore, ReturnType<typeof createOrdersReadStore> {
  handoffStore?: HandoffStore;
  /** 应用装配时内存数据库必须共享连接。 */
  database?: DatabaseSync;
  /** 创建或复用当前令牌的会话，并返回绑定的合成订单。 */
  claimSession: (tokenHash: string, now: number) => ClaimedSession;
  /** 只返回未过期会话；过期或未知令牌视为没有会话。 */
  findSession: (tokenHash: string, now: number) => DemoSessionRecord | null;
  /** 更新待补单号状态；会话不存在或已过期时静默忽略。 */
  setPending: (tokenHash: string, pending: boolean, now: number) => void;
  close: () => void;
}

// 单号生成：SC- 加 12 位无歧义字符（剔除易混淆的 0/O/1/I），匹配查单格式的校验规则。
function createOrderId(): string {
  let suffix = '';
  for (let index = 0; index < ORDER_ID_RANDOM_LENGTH; index += 1) {
    suffix += ORDER_ID_ALPHABET[randomInt(ORDER_ID_ALPHABET.length)];
  }
  return `SC-${suffix}`;
}

// 访客标识：随机字节转十六进制，作为订单归属的内部主键，不暴露给浏览器。
function createVisitorId(): string {
  return `visitor_${randomBytes(12).toString('hex')}`;
}

// 冲突识别：只把唯一约束错误当作可重试的单号碰撞，其它数据库错误立即抛出。
function isUniqueConstraintError(error: unknown): boolean {
  return error instanceof Error && error.message.includes('UNIQUE constraint failed');
}

export function createSqliteDemoRepository(options: {
  databasePath: string;
  ttlMs?: number;
}): DemoRepository {
  // 建库：openDatabase 打开（必要时初始化）SQLite，仓储所有读写共用这一连接。
  const db = openDatabase(options.databasePath);
  // 有效期：测试可注入短 TTL，生产用默认 24 小时。
  const ttlMs = options.ttlMs ?? DEFAULT_SESSION_TTL_MS;

  const orderRead = createOrdersReadStore(db);
  const findSession = db.prepare(`
    SELECT visitor_id, order_id, pending_order_query, expires_at
    FROM demo_sessions
    WHERE token_hash = ? AND expires_at > ?
  `);
  const hasCollection = db.prepare('SELECT 1 FROM demo_order_collections WHERE visitor_id = ?');
  const writeCollection = db.prepare('INSERT INTO demo_order_collections (visitor_id, order_id) VALUES (?, ?)');
  const writeOrder = db.prepare(`
    INSERT INTO demo_orders (order_id, visitor_id, product_name, status, created_at, signed_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  const writeItem = db.prepare(`
    INSERT INTO demo_order_items (order_id, item_id, line_number, sku_id, product_name)
    VALUES (?, ?, ?, ?, ?)
  `);
  const writeSession = db.prepare(`
    INSERT INTO demo_sessions (token_hash, visitor_id, order_id, pending_order_query, expires_at, created_at)
    VALUES (?, ?, ?, 0, ?, ?)
  `);
  const expiredVisitors = `
    SELECT visitor_id FROM demo_sessions WHERE expires_at <= ?
    EXCEPT SELECT visitor_id FROM demo_sessions WHERE expires_at > ?
  `;
  const clearShipping = db.prepare(`DELETE FROM shipping_orders WHERE visitor_id IN (${expiredVisitors})`);
  const clearOrders = db.prepare(`DELETE FROM demo_orders WHERE visitor_id IN (${expiredVisitors})`);
  const clearExpiredSessions = db.prepare('DELETE FROM demo_sessions WHERE expires_at <= ?');

  function insertOrder(
    visitorId: string, time: number, first: typeof BACKPACK, ...rest: Array<typeof BACKPACK>
  ) {
    const orderId = createOrderId();
    writeOrder.run(orderId, visitorId, first.productName, ORDER_STATUS, time, time);
    for (const [index, item] of [first, ...rest].entries()) {
      writeItem.run(orderId, randomUUID(), index + 1, item.skuId, item.productName);
    }
    return orderId;
  }

  function ensureCollection(visitorId: string, orderId: string, now: number) {
    if (hasCollection.get(visitorId)) return;
    insertOrder(visitorId, now, HEADPHONES, HEADPHONES_PRO);
    insertOrder(visitorId, now - HISTORICAL_PURCHASE_AGE_MS, HEADPHONES);
    writeCollection.run(visitorId, orderId);
  }

  return {
    // 换货存储：createExchangeStore 复用同一连接，让查单与换货共用数据库和归属规则。
    ...createExchangeStore(db),
    ...orderRead,
    handoffStore: createHandoffStore(db),
    database: db,

    claimSession(tokenHash, now) {
      // 领取事务：BEGIN IMMEDIATE 串行化并发领取，避免同一令牌建出多个会话。
      db.exec('BEGIN IMMEDIATE');
      try {
        // 回收只剩过期会话的访客整组订单，级联移除申请、明细、领取标记及工单。
        clearShipping.run(now, now);
        clearOrders.run(now, now);
        clearExpiredSessions.run(now);

        const existing = findSession.get(tokenHash, now);
        if (existing && hasCollection.get(String(existing.visitor_id))) {
          const order = orderRead.findOrder(String(existing.visitor_id), String(existing.order_id));
          if (!order) throw new Error('原演示订单缺少明细。');
          db.exec('COMMIT');
          return { order, created: false };
        }

        for (let attempt = 0; attempt < 5; attempt += 1) {
          // 同次尝试的任一订单、明细或会话写入失败，整组撤回后再尝试。
          db.exec('SAVEPOINT claim_order_collection');
          try {
            const visitorId = existing ? String(existing.visitor_id) : createVisitorId();
            const orderId = existing
              ? String(existing.order_id)
              : insertOrder(visitorId, now, BACKPACK);
            ensureCollection(visitorId, orderId, now);
            if (!existing) writeSession.run(tokenHash, visitorId, orderId, now + ttlMs, now);
            const order = orderRead.findOrder(visitorId, orderId);
            if (!order) throw new Error('领取示例订单后缺少明细。');
            db.exec('RELEASE claim_order_collection');
            db.exec('COMMIT');
            return { order, created: !existing };
          } catch (error) {
            if (!isUniqueConstraintError(error) || attempt === 4) throw error;
            db.exec('ROLLBACK TO claim_order_collection; RELEASE claim_order_collection');
          }
        }

        // 重试耗尽：连续碰撞说明号段异常，抛错触发外层回滚。
        throw new Error('无法生成唯一的演示订单号。');
      } catch (error) {
        // 事务回滚：任何异常都回滚，避免留下半写入的订单或会话。
        db.exec('ROLLBACK');
        throw error;
      }
    },

    // 会话查询：findSession 只返回未过期记录，并把数据库的 0/1 转成布尔待补标记。
    findSession(tokenHash, now) {
      const row = findSession.get(tokenHash, now);
      if (!row) {
        return null;
      }
      return {
        visitorId: String(row.visitor_id),
        orderId: String(row.order_id),
        pendingOrderQuery: Number(row.pending_order_query) === 1,
        expiresAt: Number(row.expires_at)
      };
    },

    // 待补更新：带过期条件更新，会话不存在或已过期时静默忽略，不打断查单流程。
    setPending(tokenHash, pending, now) {
      db.prepare(
        'UPDATE demo_sessions SET pending_order_query = ? WHERE token_hash = ? AND expires_at > ?'
      ).run(pending ? 1 : 0, tokenHash, now);
    },

    // 关闭连接：进程退出或测试收尾时释放数据库。
    close() {
      db.close();
    }
  };
}
