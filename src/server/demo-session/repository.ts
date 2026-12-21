import { randomBytes, randomInt } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../db/database.js';
import { createExchangeStore, type ExchangeStore } from '../exchange/store.js';
import { createHandoffStore, type HandoffStore } from '../handoff/handoff-store.js';

/** 公开演示的会话有效期；固定 24 小时，避免公开实例长期积累身份。 */
export const DEFAULT_SESSION_TTL_MS = 24 * 60 * 60 * 1000;

const PRODUCT_NAME = '轻量通勤双肩包';
const ORDER_STATUS = '已签收';
const ORDER_ID_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const ORDER_ID_RANDOM_LENGTH = 12;

export interface DemoOrderRecord {
  orderId: string;
  visitorId: string;
  productName: string;
  status: string;
  /** 签收时刻；未签收为 null。演示订单领取时即视为已签收。 */
  signedAt: number | null;
}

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
export interface DemoRepository extends ExchangeStore {
  handoffStore?: HandoffStore;
  /** 应用装配时内存数据库必须共享连接。 */
  database?: DatabaseSync;
  /** 创建或复用当前令牌的会话，并返回绑定的合成订单。 */
  claimSession: (tokenHash: string, now: number) => ClaimedSession;
  /** 只返回未过期会话；过期或未知令牌视为没有会话。 */
  findSession: (tokenHash: string, now: number) => DemoSessionRecord | null;
  /** 更新待补单号状态；会话不存在或已过期时静默忽略。 */
  setPending: (tokenHash: string, pending: boolean, now: number) => void;
  /** 按访客与单号共同定位订单，越界访问与不存在返回相同结果。 */
  findOrder: (visitorId: string, orderId: string) => DemoOrderRecord | null;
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

// 行映射：把 SQLite 的 snake_case 列转成仓储记录的 camelCase 字段；signed_at 空值保持 null。
function toOrder(row: Record<string, unknown>): DemoOrderRecord {
  return {
    orderId: String(row.order_id),
    visitorId: String(row.visitor_id),
    productName: String(row.product_name),
    status: String(row.status),
    signedAt: row.signed_at === null || row.signed_at === undefined ? null : Number(row.signed_at)
  };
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

  // 预编译查询：分别用于领取校验、会话查询和按访客+单号定位订单，参数化避免 SQL 注入。
  const findValidOrder = db.prepare(`
    SELECT o.order_id, o.visitor_id, o.product_name, o.status, o.signed_at
    FROM demo_sessions s
    JOIN demo_orders o ON o.order_id = s.order_id
    WHERE s.token_hash = ? AND s.expires_at > ?
  `);
  const findSession = db.prepare(`
    SELECT visitor_id, order_id, pending_order_query, expires_at
    FROM demo_sessions
    WHERE token_hash = ? AND expires_at > ?
  `);
  const findOrder = db.prepare(`
    SELECT order_id, visitor_id, product_name, status, signed_at
    FROM demo_orders
    WHERE order_id = ? AND visitor_id = ?
  `);

  return {
    // 换货存储：createExchangeStore 复用同一连接，让查单与换货共用数据库和归属规则。
    ...createExchangeStore(db),
    handoffStore: createHandoffStore(db),
    database: db,

    claimSession(tokenHash, now) {
      // 领取事务：BEGIN IMMEDIATE 串行化并发领取，避免同一令牌建出多个会话。
      db.exec('BEGIN IMMEDIATE');
      try {
        // 改址订单独立于演示订单，先沿访客归属回收地址与从属记录。
        db.prepare(
          'DELETE FROM shipping_orders WHERE visitor_id IN (SELECT visitor_id FROM demo_sessions WHERE expires_at <= ?) AND visitor_id NOT IN (SELECT visitor_id FROM demo_sessions WHERE expires_at > ?)'
        ).run(now, now);
        // 领取时删除过期会话及其订单。
        db.prepare(
          'DELETE FROM demo_orders WHERE order_id IN (SELECT order_id FROM demo_sessions WHERE expires_at <= ?)'
        ).run(now);

        // 会话复用：findValidOrder 只认未过期令牌，命中就直接提交并返回原订单，不重复建单。
        const existing = findValidOrder.get(tokenHash, now);
        if (existing) {
          db.exec('COMMIT');
          return { order: toOrder(existing), created: false };
        }

        // 建单重试：最多 5 次生成不重复的订单号与访客标识，碰撞时只重试号段。
        for (let attempt = 0; attempt < 5; attempt += 1) {
          const orderId = createOrderId();
          const visitorId = createVisitorId();
          try {
            // 落库：订单与会话同事务写入，会话默认不带待补标记并设置过期时间。
            db.prepare(
              'INSERT INTO demo_orders (order_id, visitor_id, product_name, status, created_at, signed_at) VALUES (?, ?, ?, ?, ?, ?)'
            ).run(orderId, visitorId, PRODUCT_NAME, ORDER_STATUS, now, now);
            db.prepare(
              `INSERT INTO demo_sessions
                 (token_hash, visitor_id, order_id, pending_order_query, expires_at, created_at)
               VALUES (?, ?, ?, 0, ?, ?)`
            ).run(tokenHash, visitorId, orderId, now + ttlMs, now);
            // 提交：两张表都写入成功才提交，返回新建订单并标记需要下发 Cookie。
            db.exec('COMMIT');
            return {
              order: {
                orderId,
                visitorId,
                productName: PRODUCT_NAME,
                status: ORDER_STATUS,
                signedAt: now
              },
              created: true
            };
          } catch (error) {
            // 异常分流：非唯一约束错误或重试耗尽都抛出，交给外层回滚。
            if (!isUniqueConstraintError(error) || attempt === 4) {
              throw error;
            }
            // 碰撞重试：只有唯一约束冲突且还有次数才重来，外层事务保持打开。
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

    // 订单查询：按单号与访客标识联合定位，越界访问和查无此单返回相同结果。
    findOrder(visitorId, orderId) {
      const row = findOrder.get(orderId, visitorId);
      return row ? toOrder(row) : null;
    },

    // 关闭连接：进程退出或测试收尾时释放数据库。
    close() {
      db.close();
    }
  };
}
