import { randomBytes, randomInt } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { ShippingAddress } from '../../shared/address.js';
import { ConfigError } from '../config.js';
import { INITIAL_ADDRESS, isStoredDemoAddress } from './demo-addresses.js';

/** 待确认摘要的有效期；过期或被替换后必须重新预览。 */
export const ADDRESS_PREVIEW_TTL_MS = 10 * 60 * 1000;

const PRODUCT_NAME = '轻量通勤居家收纳套装';
const ORDER_STATUS = '待发货';
const ORDER_ID_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const ORDER_ID_LENGTH = 12;
const CHANGE_ID_LENGTH = 12;

export interface ShippingOrderRecord {
  orderId: string;
  visitorId: string;
  productName: string;
  status: string;
  address: ShippingAddress;
}

export interface AddressPreviewInput {
  tokenHash: string;
  visitorId: string;
  orderId: string;
  address: ShippingAddress;
  now: number;
}

export interface AddressPreviewRecord {
  confirmationId: string;
  expiresAt: number;
}

export interface ConfirmAddressInput {
  tokenHash: string;
  visitorId: string;
  confirmationId: string;
  clock: () => number;
}

export interface AddressChangeRecord {
  changeId: string;
  status: 'submitted';
}

export type ConfirmAddressResult =
  | { outcome: 'submitted'; change: AddressChangeRecord }
  | { outcome: 'ineligible' }
  | { outcome: 'expired' }
  | { outcome: 'superseded' }
  | { outcome: 'invalid_confirmation' }
  | { outcome: 'not_found' };

export type AddressFlowStep = 'address' | 'confirmation';

export interface AddressFlowRecord {
  visitorId: string;
  orderId: string;
  step: AddressFlowStep;
  interactionId: string | null;
  confirmationId: string | null;
  expiresAt: number | null;
}

/** 改地址持久化接口；HTTP 与流程用例只依赖它，事务边界留在实现内。 */
export interface AddressStore {
  /** 读取当前访客的未发货订单，没有则创建一笔合成订单。 */
  ensureShippingOrder: (visitorId: string, now: number) => ShippingOrderRecord;
  /** 按访客与订单共同定位未发货订单，越界与不存在返回相同结果。 */
  findShippingOrder: (visitorId: string, orderId: string) => ShippingOrderRecord | null;
  /** 只读统计某订单的地址变更次数，供评测核对实际写入。 */
  countChanges: (orderId: string) => number;
  /** 按访客定位已受理的地址变更，回执恢复用。 */
  findChangeByVisitor: (visitorId: string) => AddressChangeRecord | null;
  /** 读取仍有效的待确认摘要地址；供恢复时重建遮盖摘要。 */
  findPendingAddress: (visitorId: string, confirmationId: string) => ShippingAddress | null;
  /** 替换当前唯一的待确认摘要，旧确认随之失效。 */
  replacePreview: (input: AddressPreviewInput) => AddressPreviewRecord;
  /** 取得写锁后统一取时，复核会话、归属、发货状态与摘要有效期，再写入变更。 */
  confirmChange: (input: ConfirmAddressInput) => ConfirmAddressResult;
  /** 从地址步骤重新开始，返回新交互标识。 */
  startFlow: (input: { visitorId: string; orderId: string; now: number }) => string;
  findFlow: (visitorId: string) => AddressFlowRecord | null;
  rotateFlowInteraction: (visitorId: string, now: number) => string | null;
  setFlowConfirmation: (
    visitorId: string,
    confirmationId: string,
    expiresAt: number,
    now: number
  ) => void;
  clearFlow: (visitorId: string) => void;
  cancelFlow: (visitorId: string, now: number) => boolean;
}

function createOrderId(): string {
  let suffix = '';
  for (let index = 0; index < ORDER_ID_LENGTH; index += 1) {
    suffix += ORDER_ID_ALPHABET[randomInt(ORDER_ID_ALPHABET.length)];
  }
  return `SC-${suffix}`;
}

function createChangeId(): string {
  let suffix = '';
  for (let index = 0; index < CHANGE_ID_LENGTH; index += 1) {
    suffix += ORDER_ID_ALPHABET[randomInt(ORDER_ID_ALPHABET.length)];
  }
  return `AD-${suffix}`;
}

function createInteractionId(): string {
  return randomBytes(9).toString('base64url');
}

function toAddress(value: string): ShippingAddress {
  return JSON.parse(value) as ShippingAddress;
}

function toOrder(row: Record<string, unknown>): ShippingOrderRecord {
  return {
    orderId: String(row.order_id),
    visitorId: String(row.visitor_id),
    productName: String(row.product_name),
    status: String(row.status),
    address: toAddress(String(row.address))
  };
}

function toFlow(row: Record<string, unknown>): AddressFlowRecord {
  return {
    visitorId: String(row.visitor_id),
    orderId: String(row.order_id),
    step: String(row.step) as AddressFlowStep,
    interactionId:
      row.interaction_id === null || row.interaction_id === undefined
        ? null
        : String(row.interaction_id),
    confirmationId:
      row.confirmation_id === null || row.confirmation_id === undefined
        ? null
        : String(row.confirmation_id),
    expiresAt: row.expires_at === null || row.expires_at === undefined ? null : Number(row.expires_at)
  };
}

function isUniqueConstraintError(error: unknown): boolean {
  return error instanceof Error && error.message.includes('UNIQUE constraint failed');
}

export function createAddressStore(db: DatabaseSync, demoOnly = false): AddressStore {
  if (demoOnly) {
    const savedAddresses = db.prepare(`
      SELECT address FROM shipping_orders
      UNION SELECT address FROM address_changes
      UNION SELECT address FROM address_summaries
        WHERE superseded_at IS NULL OR address <> '{}'
    `);
    for (const row of savedAddresses.iterate()) {
      if (!isStoredDemoAddress(String(row.address))) {
        throw new ConfigError('演示数据卷存在来源未确认的地址记录，请使用干净演示卷或先处置旧数据。');
      }
    }
  }
  const findOrderByVisitor = db.prepare(`
    SELECT order_id, visitor_id, product_name, status, address
    FROM shipping_orders WHERE visitor_id = ?
  `);
  const findOrderByOrder = db.prepare(`
    SELECT order_id, visitor_id, product_name, status, address
    FROM shipping_orders WHERE order_id = ? AND visitor_id = ?
  `);
  const findOrderState = db.prepare('SELECT visitor_id, status FROM shipping_orders WHERE order_id = ?');
  const findSummary = db.prepare(`
    SELECT token_hash, visitor_id, order_id, address, expires_at, superseded_at, consumed_at
    FROM address_summaries WHERE confirmation_id = ?
  `);
  const findChangeByConfirmation = db.prepare(`
    SELECT change_id, visitor_id FROM address_changes WHERE confirmation_id = ?
  `);
  const findChangeByOrder = db.prepare(`
    SELECT change_id, visitor_id FROM address_changes WHERE order_id = ?
  `);
  const findFlowRow = db.prepare(`
    SELECT visitor_id, order_id, step, interaction_id, confirmation_id, expires_at
    FROM address_flows WHERE visitor_id = ?
  `);

  return {
    ensureShippingOrder(visitorId, now) {
      const existing = findOrderByVisitor.get(visitorId);
      if (existing) {
        return toOrder(existing);
      }
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const orderId = createOrderId();
        try {
          db.prepare(
            `INSERT INTO shipping_orders (order_id, visitor_id, product_name, status, address, created_at)
             VALUES (?, ?, ?, ?, ?, ?)`
          ).run(orderId, visitorId, PRODUCT_NAME, ORDER_STATUS, JSON.stringify(INITIAL_ADDRESS), now);
          return {
            orderId,
            visitorId,
            productName: PRODUCT_NAME,
            status: ORDER_STATUS,
            address: INITIAL_ADDRESS
          };
        } catch (error) {
          if (!isUniqueConstraintError(error) || attempt === 4) {
            throw error;
          }
        }
      }
      throw new Error('无法生成唯一的未发货演示订单号。');
    },

    findShippingOrder(visitorId, orderId) {
      const row = findOrderByOrder.get(orderId, visitorId);
      return row ? toOrder(row) : null;
    },

    countChanges(orderId) {
      const row = db
        .prepare('SELECT COUNT(*) AS total FROM address_changes WHERE order_id = ?')
        .get(orderId);
      return Number(row?.total ?? 0);
    },

    findChangeByVisitor(visitorId) {
      const row = db
        .prepare('SELECT change_id, status FROM address_changes WHERE visitor_id = ?')
        .get(visitorId);
      return row
        ? { changeId: String(row.change_id), status: 'submitted' }
        : null;
    },

    findPendingAddress(visitorId, confirmationId) {
      const row = findSummary.get(confirmationId);
      if (
        !row ||
        String(row.visitor_id) !== visitorId ||
        row.superseded_at !== null ||
        row.consumed_at !== null
      ) {
        return null;
      }
      return toAddress(String(row.address));
    },

    replacePreview(input) {
      if (demoOnly && !isStoredDemoAddress(JSON.stringify(input.address))) {
        throw new Error('服务器演示地址必须来自预置选项。');
      }
      const confirmationId = randomBytes(18).toString('base64url');
      const expiresAt = input.now + ADDRESS_PREVIEW_TTL_MS;
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare(
          `UPDATE address_summaries SET superseded_at = ?, address = '{}'
           WHERE order_id = ? AND superseded_at IS NULL AND consumed_at IS NULL`
        ).run(input.now, input.orderId);
        db.prepare(
          `INSERT INTO address_summaries
             (confirmation_id, token_hash, visitor_id, order_id, address, created_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        ).run(
          confirmationId,
          input.tokenHash,
          input.visitorId,
          input.orderId,
          JSON.stringify(input.address),
          input.now,
          expiresAt
        );
        db.exec('COMMIT');
        return { confirmationId, expiresAt };
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },

    confirmChange(input) {
      db.exec('BEGIN IMMEDIATE');
      try {
        // 等锁期间会话可能失效，回读原回执也必须先验证当前访客。
        const now = input.clock();
        const session = db.prepare(
          'SELECT 1 FROM demo_sessions WHERE token_hash = ? AND visitor_id = ? AND expires_at > ?'
        ).get(input.tokenHash, input.visitorId, now);
        if (!session) {
          db.exec('COMMIT');
          return { outcome: 'invalid_confirmation' };
        }

        const existing = findChangeByConfirmation.get(input.confirmationId);
        if (existing) {
          db.exec('COMMIT');
          return String(existing.visitor_id) === input.visitorId
            ? { outcome: 'submitted', change: { changeId: String(existing.change_id), status: 'submitted' } }
            : { outcome: 'invalid_confirmation' };
        }

        // 已完成的幂等回执可回读，新写入必须在本事务检查交接状态。
        if (db.prepare("SELECT 1 FROM handoff_tickets WHERE visitor_id = ? AND state IN ('waiting', 'in_progress')").get(input.visitorId)) {
          throw new Error('handoff_active');
        }
        const summary = findSummary.get(input.confirmationId);
        if (
          !summary ||
          String(summary.token_hash) !== input.tokenHash ||
          String(summary.visitor_id) !== input.visitorId
        ) {
          db.exec('COMMIT');
          return { outcome: 'invalid_confirmation' };
        }

        const orderId = String(summary.order_id);
        const byOrder = findChangeByOrder.get(orderId);
        if (byOrder) {
          db.exec('COMMIT');
          return String(byOrder.visitor_id) === input.visitorId
            ? { outcome: 'submitted', change: { changeId: String(byOrder.change_id), status: 'submitted' } }
            : { outcome: 'invalid_confirmation' };
        }

        if (summary.consumed_at !== null) {
          db.exec('COMMIT');
          return { outcome: 'invalid_confirmation' };
        }
        if (summary.superseded_at !== null) {
          db.exec('COMMIT');
          return { outcome: 'superseded' };
        }
        if (Number(summary.expires_at) <= now) {
          db.exec('COMMIT');
          return { outcome: 'expired' };
        }

        const order = findOrderState.get(orderId);
        if (!order || String(order.visitor_id) !== input.visitorId) {
          db.exec('COMMIT');
          return { outcome: 'not_found' };
        }
        if (String(order.status) !== ORDER_STATUS) {
          db.exec('COMMIT');
          return { outcome: 'ineligible' };
        }

        const changeId = createChangeId();
        db.prepare(
          `INSERT INTO address_changes
             (change_id, confirmation_id, visitor_id, order_id, address, status, created_at)
           VALUES (?, ?, ?, ?, ?, 'submitted', ?)`
        ).run(changeId, input.confirmationId, input.visitorId, orderId, String(summary.address), now);
        db.prepare(
          'UPDATE shipping_orders SET address = ? WHERE order_id = ?'
        ).run(String(summary.address), orderId);
        db.prepare(
          'UPDATE address_summaries SET consumed_at = ? WHERE confirmation_id = ?'
        ).run(now, input.confirmationId);
        db.prepare('DELETE FROM address_flows WHERE visitor_id = ?').run(input.visitorId);
        db.exec('COMMIT');
        return { outcome: 'submitted', change: { changeId, status: 'submitted' } };
      } catch (error) {
        db.exec('ROLLBACK');
        if (isUniqueConstraintError(error)) {
          const existing = findChangeByConfirmation.get(input.confirmationId);
          if (existing) {
            return String(existing.visitor_id) === input.visitorId
              ? { outcome: 'submitted', change: { changeId: String(existing.change_id), status: 'submitted' } }
              : { outcome: 'invalid_confirmation' };
          }
        }
        throw error;
      }
    },

    startFlow(input) {
      const interactionId = createInteractionId();
      db.exec('BEGIN IMMEDIATE');
      try {
        const otherFlow = db.prepare(`
          SELECT 1 FROM exchange_flows WHERE visitor_id = $visitorId
          UNION ALL SELECT 1 FROM return_flows WHERE visitor_id = $visitorId
        `).get({ visitorId: input.visitorId });
        if (otherFlow) {
          db.exec('COMMIT');
          return '';
        }
        db.prepare(
          "UPDATE address_summaries SET superseded_at = ?, address = '{}' WHERE visitor_id = ? AND superseded_at IS NULL AND consumed_at IS NULL"
        ).run(input.now, input.visitorId);
        db.prepare(
          `INSERT INTO address_flows (visitor_id, order_id, step, interaction_id, updated_at)
           VALUES (?, ?, 'address', ?, ?)
           ON CONFLICT(visitor_id) DO UPDATE SET
             order_id = excluded.order_id,
             step = 'address',
             interaction_id = excluded.interaction_id,
             confirmation_id = NULL,
             expires_at = NULL,
             updated_at = excluded.updated_at`
        ).run(input.visitorId, input.orderId, interactionId, input.now);
        db.exec('COMMIT');
        return interactionId;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },

    findFlow(visitorId) {
      const row = findFlowRow.get(visitorId);
      return row ? toFlow(row) : null;
    },

    rotateFlowInteraction(visitorId, now) {
      if (!findFlowRow.get(visitorId)) {
        return null;
      }
      const interactionId = createInteractionId();
      db.prepare('UPDATE address_flows SET interaction_id = ?, updated_at = ? WHERE visitor_id = ?').run(
        interactionId,
        now,
        visitorId
      );
      return interactionId;
    },

    setFlowConfirmation(visitorId, confirmationId, expiresAt, now) {
      const interactionId = createInteractionId();
      db.prepare(
        `UPDATE address_flows SET step = 'confirmation', confirmation_id = ?, expires_at = ?,
           interaction_id = ?, updated_at = ? WHERE visitor_id = ?`
      ).run(confirmationId, expiresAt, interactionId, now, visitorId);
    },

    clearFlow(visitorId) {
      db.prepare('DELETE FROM address_flows WHERE visitor_id = ?').run(visitorId);
    },

    cancelFlow(visitorId, now) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const existing = findFlowRow.get(visitorId);
        db.prepare(
          "UPDATE address_summaries SET superseded_at = ?, address = '{}' WHERE visitor_id = ? AND superseded_at IS NULL AND consumed_at IS NULL"
        ).run(now, visitorId);
        db.prepare('DELETE FROM address_flows WHERE visitor_id = ?').run(visitorId);
        db.exec('COMMIT');
        return Boolean(existing);
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    }
  };
}
