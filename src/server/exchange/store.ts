import { randomBytes, randomInt } from 'node:crypto';
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import type { ExchangeDeclaration, ExchangeReason } from '../../shared/exchange.js';
import type { OrderItem } from '../../shared/orders.js';
import { toOrderItem } from '../orders/read-store.js';
import { evaluateExchangeEligibility, type ExchangeIneligibleReason } from './eligibility.js';

/** 待确认摘要的有效期；过期或被替换后必须重新预览。 */
export const PREVIEW_TTL_MS = 10 * 60 * 1000;

export interface ExchangePreviewInput {
  /** 浏览器 Cookie 令牌的摘要，用于确认摘要与当前会话绑定。 */
  tokenHash: string;
  visitorId: string;
  orderId: string;
  itemId?: string;
  reason: ExchangeReason;
  declaration: ExchangeDeclaration;
  now: number;
  /** HTTP 预览在等锁后重新读取会话时钟。 */
  clock?: () => number;
  expectedSwitchGeneration?: number;
  /** 其他原因说明；仅来自本人有效的「其他原因」动作，空值按未填处理。 */
  reasonNote?: string;
  /** 对话预览须在同一事务内匹配当前申报步骤并推进摘要。 */
  flow?: { interactionId: string | null; flowId: string | null; revision: string };
}

export interface ExchangePreviewRecord {
  confirmationId: string;
  expiresAt: number;
}

export interface ExchangeApplicationRecord {
  applicationId: string;
  status: 'submitted';
  orderId: string;
  item: OrderItem;
  /** 其他原因说明；历史申请与未填写时不带该字段。 */
  reasonNote?: string;
}

export interface ConfirmExchangeInput {
  tokenHash: string;
  visitorId: string;
  confirmationId: string;
  clock: () => number;
}

/** 对话内办理进度；每位访客同时只有一段，`confirmation` 阶段持有待确认摘要。 */
export type ExchangeFlowStep = 'reason' | 'declaration' | 'confirmation';

export interface ExchangeFlowRecord {
  visitorId: string;
  orderId: string;
  itemId: string;
  revision: string;
  switchPausedHandoffId: string | null;
  needsReview: boolean;
  step: ExchangeFlowStep;
  reason: ExchangeReason | null;
  /** 当前已选原因的说明；历史进度或未填写为 null。 */
  reasonNote: string | null;
  declaration: ExchangeDeclaration;
  /** 当前步骤的交互标识；为空表示迁移前的旧进度，恢复时会重新生成。 */
  interactionId: string | null;
  confirmationId: string | null;
  expiresAt: number | null;
  /**
   * 服务端生成的诊断关联标识；同一办理的聊天步骤与后续确认共用。
   *
   * 仅用于把若干请求串成一条轨迹，不含业务含义，也不参与归属或幂等判断。
   * 迁移前的旧进度没有该值，轨迹中省略；重新发起办理时会生成新的标识。
   */
  flowId: string | null;
}

export interface StartExchangeFlowInput {
  visitorId: string;
  orderId: string;
  itemId: string;
  now: number;
}

/**
 * 返回修改入参：申报卡带交互标识，待确认摘要带确认标识，严格二选一。
 * 确认标识只用于核对要撤销的摘要，不参与任何申请写入。
 */
export interface EditExchangeReasonInput {
  interactionId?: string;
  confirmationId?: string;
}

/** 退回结果；invalid 表示条件已失效，调用方只重问当前步骤且不改变状态。 */
export type EditExchangeReasonResult =
  | { outcome: 'edited'; interactionId: string }
  | { outcome: 'already_submitted'; application: ExchangeApplicationRecord }
  | { outcome: 'invalid' };

/** 过期恢复结果；invalid 表示预条件已变化，调用方按当前状态继续，不写入申请。 */
export type RestartExpiredFlowResult =
  | { outcome: 'restarted'; interactionId: string }
  | { outcome: 'invalid' };

/** 确认结果；只有 `submitted` 产生了或复用了已写入的申请。 */
export type ConfirmExchangeResult =
  | {
      outcome: 'submitted';
      application: ExchangeApplicationRecord;
      /** true 表示本次事务真正写入了申请；false 表示复用了已有回执（幂等重试）。 */
      firstWrite: boolean;
      /** 该办理的诊断关联标识；来自待确认摘要，供轨迹串联。 */
      flowId?: string;
    }
  // 失败结果同样回传关联标识：确认没成功不代表这次办理不值得回查，
  // 过期/失效/资格不符恰恰是最需要按办理串起来定位的几类。
  // 会话失效或无法确认摘要归属时，不回传关联标识。
  | { outcome: 'ineligible'; reason: ExchangeIneligibleReason; flowId?: string }
  | { outcome: 'expired'; flowId?: string }
  | { outcome: 'superseded'; flowId?: string }
  | { outcome: 'session_required' }
  | { outcome: 'invalid_confirmation' }
  | { outcome: 'not_found'; flowId?: string };

/** 换货持久化操作；HTTP 层只依赖该接口，事务边界留在实现内。 */
export interface ExchangeStore {
  /**
   * 替换该明细当前唯一的待确认摘要并返回新的确认标识。
   *
   * 旧摘要会被标记为已替换，即使顾客拿到过旧标识也无法继续提交。
   */
  replacePreview: (input: ExchangePreviewInput) => ExchangePreviewRecord | null;
  latestSwitchGeneration?: (visitorId: string) => number;
  hasOtherActiveFlow?: (visitorId: string) => boolean;
  /** 显式恢复已核对的本次草稿后，只解锁切换权限并轮换切换修订。 */
  allowSwitchAfterResume?: (flow: ExchangeFlowRecord, reference: string, binding: 'confirmation' | 'interaction') => void;
  /** 换货预览和首次提交在写事务内复核该明细的退货申请。 */
  hasSubmittedReturn: (visitorId: string, orderId: string, itemId: string) => boolean;
  /** 省略明细时仅定位本人单明细订单的申请。 */
  findExchangeApplication: (
    visitorId: string, orderId: string, itemId?: string
  ) => ExchangeApplicationRecord | null;
  /** 只列出当前访客在指定订单上已经受理的明细申请，按明细行排序。 */
  findExchangeApplications: (visitorId: string, orderId: string) => ExchangeApplicationRecord[];
  /**
   * 只读统计某订单的申请记录数，不对业务层开放写入。
   *
   * 幂等回执一致不等于只写入一次；评测据此核对实际落库数量。
   * 必需成员确保仓储替身也不会因缺少实现而把"未统计"误当成"零写入"。
   */
  countApplications: (orderId: string) => number;
  /**
   * 取得写锁后统一取时，复核会话、摘要、订单归属与当前资格，再写入申请。
   *
   * 确认标识是幂等键：同一确认重复或并发提交返回原申请；同一明细只保留一笔申请。
   * 提交成功后清除与本摘要匹配的办理进度。
   */
  confirmExchange: (input: ConfirmExchangeInput) => ConfirmExchangeResult;
  /** 从原因步骤重新开始一段办理；已有进度会被重置，返回新步骤的交互标识。 */
  startFlow: (input: StartExchangeFlowInput) => string;
  /**
   * 原子退回原因步骤：作废摘要与确认、撤销下游申报、清除原因说明并轮换标识。
   * 重新核对归属、步骤、标识、摘要有效期、人工状态和未提交条件；失败不改状态。
   */
  editReason: (
    visitorId: string,
    input: EditExchangeReasonInput,
    now: number
  ) => EditExchangeReasonResult;
  /**
   * 原子恢复过期的确认办理：作废旧摘要并清空说明，把同单进度重置到原因步骤。
   *
   * 只在本人同单进度处于 confirmation、摘要已过期、未提交申请且无人工接管时生效；
   * 成功时轮换交互标识与办理关联标识，供新一轮办理使用。
   */
  restartExpiredFlow: (visitorId: string, now: number, revision: string) => RestartExpiredFlowResult;
  /** 旧确认重新核对时保留已填原因、申报和明细，并让旧确认及动作失效。 */
  reopenLegacyFlow: (flow: ExchangeFlowRecord, now: number) => ExchangeFlowRecord | null;
  /** 读取当前访客的办理进度；不存在时返回 null。 */
  findFlow: (visitorId: string) => ExchangeFlowRecord | null;
  /**
   * 记录换货原因并进入商品申报步骤，返回申报步骤的新交互标识。
   * 只有「其他原因」可带说明；传入空值会清除上一次的说明。
   */
  setFlowReason: (visitorId: string, reason: ExchangeReason, now: number, revision: string, reasonNote?: string) => string;
  /** 为当前步骤生成新的交互标识；没有进度时返回 null。 */
  rotateFlowInteraction: (visitorId: string, now: number, revision: string) => string | null;
  /** 只删除办理进度，不影响任何摘要；用于已提交后清理遗留状态。 */
  clearFlow: (visitorId: string, revision: string) => void;
  /**
   * 取消办理：撤销该访客尚未使用的摘要并删除进度。
   *
   * 返回是否存在可取消的进度，便于接口区分「已取消」与「本就未办理」。
   */
  cancelFlow: (visitorId: string, now: number, revision: string) => boolean;
}

/** 申请编号的字符集，去掉易混淆的 I、O、0、1。 */
const APPLICATION_ID_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const APPLICATION_ID_LENGTH = 12;

function createApplicationId(): string {
  let suffix = '';
  for (let index = 0; index < APPLICATION_ID_LENGTH; index += 1) {
    suffix += APPLICATION_ID_ALPHABET[randomInt(APPLICATION_ID_ALPHABET.length)];
  }
  return `EX-${suffix}`;
}

/** 步骤交互标识只用于绑定按钮与本轮提问，不携带业务含义。 */
function createInteractionId(): string {
  return randomBytes(9).toString('base64url');
}

/**
 * 办理关联标识：每次重新开始办理生成一个新的不透明 ID。
 *
 * 仅用于诊断串联，不参与授权；重新发起时一并重置，避免两次办理被串成一条轨迹。
 */
function createFlowId(): string {
  return `flow_${randomBytes(9).toString('base64url')}`;
}

/** 空值与历史行都不生成说明字段，避免向页面回传空串。 */
function reasonNoteOf(row: Record<string, unknown>): string | undefined {
  const value = row.reason_note;
  return value === null || value === undefined || value === '' ? undefined : String(value);
}

function toApplication(row: Record<string, SQLOutputValue>): ExchangeApplicationRecord {
  const reasonNote = reasonNoteOf(row);
  return {
    applicationId: String(row.application_id),
    status: 'submitted',
    orderId: String(row.order_id),
    item: toOrderItem(row),
    ...(reasonNote ? { reasonNote } : {})
  };
}

function toFlow(row: Record<string, unknown>): ExchangeFlowRecord {
  return {
    visitorId: String(row.visitor_id),
    orderId: String(row.order_id),
    itemId: String(row.item_id),
    revision: String(row.revision),
    switchPausedHandoffId: typeof row.paused_handoff_id === 'string' ? row.paused_handoff_id : null,
    needsReview: Number(row.needs_review) === 1,
    step: String(row.step) as ExchangeFlowStep,
    reason: row.reason === null || row.reason === undefined ? null : (String(row.reason) as ExchangeReason),
    reasonNote: row.reason_note === null || row.reason_note === undefined ? null : String(row.reason_note),
    declaration: {
      itemIntact: Number(row.item_intact) === 1,
      accessoriesComplete: Number(row.accessories_complete) === 1,
      originalPackaging: Number(row.original_packaging) === 1,
      giftComplete: Number(row.gift_complete) === 1
    },
    confirmationId:
      row.confirmation_id === null || row.confirmation_id === undefined
        ? null
        : String(row.confirmation_id),
    interactionId:
      row.interaction_id === null || row.interaction_id === undefined
        ? null
        : String(row.interaction_id),
    expiresAt: row.expires_at === null || row.expires_at === undefined ? null : Number(row.expires_at),
    flowId:
      row.flow_trace_id === null || row.flow_trace_id === undefined
        ? null
        : String(row.flow_trace_id)
  };
}

function toSqliteBoolean(value: boolean): number {
  return value ? 1 : 0;
}

/** 创建供已有写事务调用的草稿操作。撤销不修改已使用的摘要和历史回执。 */
export function createExchangeDraftWrites(db: DatabaseSync) {
  const insert = db.prepare(`
    INSERT INTO exchange_flows (visitor_id, order_id, item_id, step, interaction_id, flow_trace_id, updated_at)
    VALUES (?, ?, ?, 'reason', ?, ?, ?)
  `);
  const revoke = db.prepare(`
    UPDATE exchange_summaries SET superseded_at = ?, reason_note = NULL
    WHERE visitor_id = ? AND superseded_at IS NULL AND consumed_at IS NULL
  `);
  return {
    start(input: StartExchangeFlowInput) {
      const interactionId = createInteractionId();
      if (insert.run(input.visitorId, input.orderId, input.itemId, interactionId, createFlowId(), input.now).changes !== 1) {
        throw new Error('无法创建换货办理。');
      }
      return interactionId;
    },
    revoke(visitorId: string, now: number) {
      revoke.run(now, visitorId);
    }
  };
}

/** 创建换货仓储：所有事务性 SQL 收在此处，预览与确认的原子性和幂等由实现保证。 */
export function createExchangeStore(db: DatabaseSync): ExchangeStore {
  const draft = createExchangeDraftWrites(db);
  const otherActiveFlow = db.prepare(`
    SELECT 1 FROM return_flows WHERE visitor_id = $visitorId
    UNION ALL SELECT 1 FROM address_flows WHERE visitor_id = $visitorId
  `);
  const findSummary = db.prepare(`
    SELECT token_hash, visitor_id, order_id, item_id, reason, reason_note,
           item_intact, accessories_complete, original_packaging, gift_complete,
           flow_trace_id, expires_at, superseded_at, consumed_at
    FROM exchange_summaries
    WHERE confirmation_id = ?
  `);
  const applicationProjection = `
    SELECT a.application_id, a.visitor_id, a.order_id, a.item_id, a.status, a.reason_note,
           i.line_number, i.sku_id, i.product_name AS item_name
    FROM exchange_applications a JOIN demo_order_items i USING (order_id, item_id)
  `;
  const findApplicationByConfirmation = db.prepare(`${applicationProjection} WHERE a.confirmation_id = ?`);
  const findOwnedApplication = db.prepare(`
    ${applicationProjection} WHERE a.visitor_id = ? AND a.order_id = ? AND a.item_id = ?
  `);
  const findOwnedApplications = db.prepare(`
    ${applicationProjection} WHERE a.visitor_id = ? AND a.order_id = ? ORDER BY i.line_number
  `);
  const findOrderState = db.prepare(`
    SELECT o.status, o.signed_at
    FROM demo_orders o JOIN demo_order_items i USING (order_id)
    WHERE o.visitor_id = ? AND o.order_id = ? AND i.item_id = ?
  `);
  const findSoleItem = db.prepare(`
    SELECT i.item_id FROM demo_orders o JOIN demo_order_items i USING (order_id)
    WHERE o.visitor_id = ? AND o.order_id = ?
    AND (SELECT count(*) FROM demo_order_items WHERE order_id = o.order_id) = 1
  `);
  const findFlowRow = db.prepare(`
    SELECT f.*, r.revision, r.paused_handoff_id
    FROM exchange_flows f JOIN after_sales_flow_revisions r USING (visitor_id)
    WHERE f.visitor_id = ? AND r.operation = 'exchange'
  `);

  const atRevision = `EXISTS (SELECT 1 FROM after_sales_flow_revisions r
    WHERE r.visitor_id = exchange_flows.visitor_id AND r.operation = 'exchange' AND r.revision = ?)`;
  const remove = db.prepare(`DELETE FROM exchange_flows WHERE visitor_id = ? AND ${atRevision}`);
  const allowSwitchAfterResume = db.prepare(`
    UPDATE after_sales_flow_revisions SET paused_handoff_id = NULL, revision = lower(hex(randomblob(16)))
    WHERE visitor_id = $visitor AND operation = 'exchange' AND paused_handoff_id = $ticket
      AND EXISTS (SELECT 1 FROM exchange_flows WHERE visitor_id = $visitor AND order_id = $order AND item_id = $item
        AND CASE WHEN $binding = 'confirmation' THEN confirmation_id ELSE interaction_id END = $reference)
      AND NOT EXISTS (SELECT 1 FROM handoff_tickets WHERE visitor_id = $visitor AND state IN ('waiting', 'in_progress'))
  `);
  const switchGeneration = db.prepare(`
    SELECT MAX(sequence) AS generation FROM after_sales_switch_proposals WHERE visitor_id = ? AND state = 'switched'
  `);
  function latestSwitchGeneration(visitorId: string): number {
    return Number(switchGeneration.get(visitorId)?.generation ?? 0);
  }

  const submittedReturn = db.prepare('SELECT 1 FROM return_applications WHERE visitor_id = ? AND order_id = ? AND item_id = ?');
  const hasActiveHandoff = db.prepare("SELECT 1 FROM handoff_tickets WHERE visitor_id = ? AND state IN ('waiting', 'in_progress')");
  const hasActiveSession = db.prepare('SELECT 1 FROM demo_sessions WHERE token_hash = ? AND visitor_id = ? AND expires_at > ?');

  return {
    latestSwitchGeneration,
    hasOtherActiveFlow(visitorId) {
      return Boolean(otherActiveFlow.get({ visitorId }));
    },
    allowSwitchAfterResume(flow, reference, binding) {
      if (!flow.switchPausedHandoffId) return;
      allowSwitchAfterResume.run({
        visitor: flow.visitorId,
        ticket: flow.switchPausedHandoffId,
        order: flow.orderId,
        item: flow.itemId,
        reference,
        binding
      });
    },
    hasSubmittedReturn(visitorId, orderId, itemId) {
      return Boolean(submittedReturn.get(visitorId, orderId, itemId));
    },
    replacePreview(input) {
      // 24 位 base64url 随机串，不含业务含义，只作为摘要与幂等键。
      const confirmationId = randomBytes(18).toString('base64url');
      db.exec('BEGIN IMMEDIATE');
      try {
        const now = input.clock?.() ?? input.now;
        const expiresAt = now + PREVIEW_TTL_MS;
        const itemId = input.itemId ?? findSoleItem.get(input.visitorId, input.orderId)?.item_id;
        if (
          !hasActiveSession.get(input.tokenHash, input.visitorId, now) ||
          typeof itemId !== 'string' || !findOrderState.get(input.visitorId, input.orderId, itemId) ||
          submittedReturn.get(input.visitorId, input.orderId, itemId)
        ) {
          db.exec('COMMIT');
          return null;
        }
        const current = findFlowRow.get(input.visitorId);
        if (otherActiveFlow.get({ visitorId: input.visitorId }) || (!input.flow && current) ||
            (input.expectedSwitchGeneration !== undefined && input.expectedSwitchGeneration !== latestSwitchGeneration(input.visitorId))) {
          db.exec('COMMIT');
          return null;
        }
        if (input.flow && (
          !current || current.step !== 'declaration' ||
          current.order_id !== input.orderId || current.item_id !== itemId ||
          current.interaction_id !== input.flow.interactionId ||
          current.flow_trace_id !== input.flow.flowId || current.revision !== input.flow.revision
        )) {
          db.exec('COMMIT');
          return null;
        }
        const flowId = input.flow ? input.flow.flowId ?? createFlowId() : null;
        // 按明细作废旧摘要，避免另一个已办明细的确认受到影响。
        // 旧快照中的说明随作废一起清空，只保留在新摘要与最终申请里。
        db.prepare(
          `UPDATE exchange_summaries
              SET superseded_at = ?, reason_note = NULL
            WHERE visitor_id = ? AND order_id = ? AND item_id = ? AND superseded_at IS NULL AND consumed_at IS NULL`
        ).run(input.now, input.visitorId, input.orderId, itemId);

        // 写入新摘要，绑定会话摘要、原因、商品状态与有效期供确认时复核。
        // 关联标识随摘要留存，确认请求即使换了一轮对话也能回查到同一办理。
        // 说明随原因一起写入摘要，确认时从摘要还原，不依赖页面在确认时重发。
        db.prepare(
          `INSERT INTO exchange_summaries
             (confirmation_id, token_hash, visitor_id, order_id, item_id, reason, reason_note,
              item_intact, accessories_complete, original_packaging, gift_complete,
              flow_trace_id, created_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          confirmationId,
          input.tokenHash,
          input.visitorId,
          input.orderId,
          itemId,
          input.reason,
          input.reasonNote ?? null,
          toSqliteBoolean(input.declaration.itemIntact),
          toSqliteBoolean(input.declaration.accessoriesComplete),
          toSqliteBoolean(input.declaration.originalPackaging),
          toSqliteBoolean(input.declaration.giftComplete),
          flowId,
          input.now,
          expiresAt
        );
        if (input.flow) {
          db.prepare(`
            UPDATE exchange_flows SET step = 'confirmation', confirmation_id = ?, expires_at = ?,
              interaction_id = ?, updated_at = ?, flow_trace_id = ?, needs_review = 0,
              item_intact = ?, accessories_complete = ?, original_packaging = ?, gift_complete = ?
            WHERE visitor_id = ? AND order_id = ? AND item_id = ?
          `).run(confirmationId, expiresAt, createInteractionId(), input.now, flowId,
            toSqliteBoolean(input.declaration.itemIntact),
            toSqliteBoolean(input.declaration.accessoriesComplete),
            toSqliteBoolean(input.declaration.originalPackaging),
            toSqliteBoolean(input.declaration.giftComplete),
            input.visitorId, input.orderId, itemId);
        }

        db.exec('COMMIT');
        return { confirmationId, expiresAt };
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },

    findExchangeApplication(visitorId, orderId, itemId) {
      const selected = itemId ?? findSoleItem.get(visitorId, orderId)?.item_id;
      const row = typeof selected === 'string' ? findOwnedApplication.get(visitorId, orderId, selected) : undefined;
      return row ? toApplication(row) : null;
    },

    findExchangeApplications(visitorId, orderId) {
      return findOwnedApplications.all(visitorId, orderId).map(toApplication);
    },

    countApplications(orderId) {
      const row = db
        .prepare('SELECT COUNT(*) AS total FROM exchange_applications WHERE order_id = ?')
        .get(orderId);
      return Number(row?.total ?? 0);
    },

    confirmExchange(input) {
      // 不合资格时摘要没有产生申请，也没有被新摘要替换；仍保留失效原因供重试查看，
      // 但不再保存本人说明，避免失效快照长期滞留。
      const clearIneligibleNote = db.prepare(
        `UPDATE exchange_summaries
            SET reason_note = NULL
          WHERE confirmation_id = ? AND superseded_at IS NULL AND consumed_at IS NULL`
      );
      // 摘要上的关联标识在确认后仍然保留，重试时也能回查到同一办理。
      const flowIdOf = (confirmationId: string): string | undefined => {
        const row = findSummary.get(confirmationId);
        const value = row?.flow_trace_id;
        return value === null || value === undefined ? undefined : String(value);
      };

      db.exec('BEGIN IMMEDIATE');
      try {
        // 等锁期间会话可能失效，回读原回执也必须先验证当前访客。
        const now = input.clock();
        const session = hasActiveSession.get(input.tokenHash, input.visitorId, now);
        if (!session) {
          db.exec('COMMIT');
          return { outcome: 'session_required' };
        }

        // 已完成的确认直接返回原申请，响应丢失后的重试因此安全；
        // 但必须先校验归属，避免其他访客凭确认标识拿到他人回执。
        const summary = findSummary.get(input.confirmationId);
        const existing = findApplicationByConfirmation.get(input.confirmationId);
        if (existing) {
          db.exec('COMMIT');
          if (
            existing.visitor_id !== input.visitorId || summary?.token_hash !== input.tokenHash ||
            summary.order_id !== existing.order_id || summary.item_id !== existing.item_id
          ) {
            return { outcome: 'invalid_confirmation' };
          }
          const flowId = flowIdOf(input.confirmationId);
          return {
            outcome: 'submitted',
            application: toApplication(existing),
            // 复用已有回执：没有发生新的写入，轨迹据此区分首次与幂等。
            firstWrite: false,
            ...(flowId ? { flowId } : {})
          };
        }

        // 已提交的幂等回执优先；新确认在同一写事务中检查交接状态。
        if (hasActiveHandoff.get(input.visitorId)) {
          throw new Error('handoff_active');
        }
        if (
          !summary ||
          String(summary.token_hash) !== input.tokenHash ||
          String(summary.visitor_id) !== input.visitorId
        ) {
          // 未知摘要与其他访客的摘要返回同一结果，不泄露摘要是否存在。
          db.exec('COMMIT');
          return { outcome: 'invalid_confirmation' };
        }

        const orderId = String(summary.order_id);
        const itemId = String(summary.item_id);
        // 摘要上的关联标识随首次写入一起回传，供确认轨迹与办理轨迹对齐。
        const summaryFlowId =
          summary.flow_trace_id === null || summary.flow_trace_id === undefined
            ? undefined
            : String(summary.flow_trace_id);
        // 申请采用摘要中的说明，确认请求无法替换；历史摘要的空值不生成说明字段。
        const summaryReasonNote = reasonNoteOf(summary);

        // 已验证摘要归属且没有原换货结果时，先说明已经提交的退货冲突。
        // 退货工具在同一数据库用写事务复核换货申请；先提交的一方才会写入。
        if (submittedReturn.get(input.visitorId, orderId, itemId)) {
          clearIneligibleNote.run(input.confirmationId);
          db.exec('COMMIT');
          return {
            outcome: 'ineligible',
reason: 'return_exists',
            ...(summaryFlowId ? { flowId: summaryFlowId } : {})
          };
        }

        // 已消费的摘要不可再用，与其他无效标识返回同一结果避免泄露状态。
        if (summary.consumed_at !== null) {
          db.exec('COMMIT');
          return { outcome: 'invalid_confirmation' };
        }
        // 被新摘要替换后旧确认一律失效，提示顾客改用最新信息。
        // 旧摘要仍带着当时那次办理的标识，轨迹据此能回到被替换的那一段。
        if (summary.superseded_at !== null) {
          db.exec('COMMIT');
          return {
            outcome: 'superseded',
            ...(summaryFlowId ? { flowId: summaryFlowId } : {})
          };
        }
        // 以写入时刻判断是否过期，跨过有效期的摘要需重新预览。
        if (Number(summary.expires_at) <= now) {
          db.exec('COMMIT');
          return { outcome: 'expired', ...(summaryFlowId ? { flowId: summaryFlowId } : {}) };
        }

        // 对话摘要必须仍对应当前流程；表单摘要只能在没有当前对话办理时首次提交。
        const current = findFlowRow.get(input.visitorId);
        const flowMatches = current?.order_id === orderId && current.item_id === itemId &&
          current.flow_trace_id === summary.flow_trace_id && current.step === 'confirmation' &&
          current.confirmation_id === input.confirmationId &&
          current.expires_at === summary.expires_at && current.needs_review === 0;
        if (
          (summaryFlowId ? !flowMatches : Boolean(current)) ||
          findOwnedApplication.get(input.visitorId, orderId, itemId)
        ) {
          db.exec('COMMIT');
          return { outcome: 'superseded', ...(summaryFlowId ? { flowId: summaryFlowId } : {}) };
        }

        // 同时复核访客、原单号和明细，不能用相邻行的签收和业务结果代替。
        const order = findOrderState.get(input.visitorId, orderId, itemId);
        if (!order) {
          db.exec('COMMIT');
          return { outcome: 'not_found', ...(summaryFlowId ? { flowId: summaryFlowId } : {}) };
        }

        // 预览与确认之间可能跨过期限或订单状态变化，以写入时刻重新判断。
        const eligibility = evaluateExchangeEligibility({
          signedAt: order.status === '已签收' && order.signed_at !== null ? Number(order.signed_at) : null,
          now,
          declaration: {
            itemIntact: Number(summary.item_intact) === 1,
            accessoriesComplete: Number(summary.accessories_complete) === 1,
            originalPackaging: Number(summary.original_packaging) === 1,
            giftComplete: Number(summary.gift_complete) === 1
          }
        });
        // 复核不通过则不写入申请，返回原因由接口附上对应政策。
        if (!eligibility.eligible) {
          clearIneligibleNote.run(input.confirmationId);
          db.exec('COMMIT');
          return {
            outcome: 'ineligible',
            reason: eligibility.reason,
            ...(summaryFlowId ? { flowId: summaryFlowId } : {})
          };
        }

        // 写入申请并把摘要标记为已消费，避免同一确认再次提交。
        const applicationId = createApplicationId();
        db.prepare(
          `INSERT INTO exchange_applications
             (application_id, confirmation_id, visitor_id, order_id, item_id, reason, reason_note, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'submitted', ?)`
        ).run(
          applicationId,
          input.confirmationId,
          input.visitorId,
          orderId,
          itemId,
          String(summary.reason),
          summaryReasonNote ?? null,
          now
        );
        // 摘要已消费：说明只留在申请行，供幂等回执与回读使用。
        db.prepare(
          'UPDATE exchange_summaries SET consumed_at = ?, reason_note = NULL WHERE confirmation_id = ?'
        ).run(now, input.confirmationId);

        // 只删除与本确认绑定的进度，旧回执重试不影响当前办理。
        db.prepare(`DELETE FROM exchange_flows WHERE visitor_id = ? AND order_id = ? AND item_id = ? AND confirmation_id = ?`)
          .run(input.visitorId, orderId, itemId, input.confirmationId);

        const saved = findApplicationByConfirmation.get(input.confirmationId);
        if (!saved) throw new Error('换货申请写入后无法读取原明细。');
        db.exec('COMMIT');
        return {
          outcome: 'submitted',
          application: toApplication(saved),
          firstWrite: true,
          ...(summaryFlowId ? { flowId: summaryFlowId } : {})
        };
      } catch (error) {
        db.exec('ROLLBACK');

        throw error;
      }
    },

    startFlow(input) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const current = findFlowRow.get(input.visitorId);
        if (current) {
          db.exec('COMMIT');
          return String(current.interaction_id ?? '');
        }
        if (otherActiveFlow.get({ visitorId: input.visitorId })) {
          db.exec('COMMIT');
          return '';
        }
        draft.revoke(input.visitorId, input.now);
        const interactionId = draft.start(input);

        db.exec('COMMIT');
        return interactionId;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },

    editReason(visitorId, input, now) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const flow = findFlowRow.get(visitorId);
        if (!flow) {
          db.exec('COMMIT');
          return { outcome: 'invalid' };
        }
        const orderId = String(flow.order_id);
        const itemId = String(flow.item_id);
        // 已受理只回原回执：确认先成功时修改不能重新开启一笔。
        const application = findOwnedApplication.get(visitorId, orderId, itemId);
        if (application) {
          db.exec('COMMIT');
          return { outcome: 'already_submitted', application: toApplication(application) };
        }
        // 人工接管期间禁止一切推进与撤销；触发既有交接守卫。
        if (hasActiveHandoff.get(visitorId)) {
          throw new Error('handoff_active');
        }

        const step = String(flow.step);
        const hasInteraction = typeof input.interactionId === 'string';
        const hasConfirmation = typeof input.confirmationId === 'string';
        if (
          (step !== 'declaration' && step !== 'confirmation') ||
          hasInteraction === hasConfirmation
        ) {
          db.exec('COMMIT');
          return { outcome: 'invalid' };
        }
        if (hasInteraction) {
          if (flow.interaction_id !== input.interactionId) {
            db.exec('COMMIT');
            return { outcome: 'invalid' };
          }
        } else {
          // 摘要标识必须与进度绑定、仍然有效且未被消费或替换。
          const confirmationId = input.confirmationId as string;
          const summary = findSummary.get(confirmationId);
          if (
            flow.confirmation_id !== confirmationId ||
            !summary ||
            String(summary.visitor_id) !== visitorId ||
            String(summary.order_id) !== orderId ||
            String(summary.item_id) !== itemId ||
            summary.superseded_at !== null ||
            summary.consumed_at !== null ||
            Number(summary.expires_at) <= now
          ) {
            db.exec('COMMIT');
            return { outcome: 'invalid' };
          }
        }

        // 同一写事务作废当前明细的未消费摘要，并撤销下游申报与失效说明。
        db.prepare(
          `UPDATE exchange_summaries
              SET superseded_at = ?, reason_note = NULL
            WHERE visitor_id = ? AND order_id = ? AND item_id = ? AND superseded_at IS NULL AND consumed_at IS NULL`
        ).run(now, visitorId, orderId, itemId);
        const interactionId = createInteractionId();
        db.prepare(
          `UPDATE exchange_flows
              SET step = 'reason', reason = NULL, reason_note = NULL,
                  item_intact = 0, accessories_complete = 0,
                  original_packaging = 0, gift_complete = 0,
                  confirmation_id = NULL, expires_at = NULL, needs_review = 0,
                  interaction_id = ?, updated_at = ?
            WHERE visitor_id = ?`
        ).run(interactionId, now, visitorId);

        db.exec('COMMIT');
        return { outcome: 'edited', interactionId };
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },

    restartExpiredFlow(visitorId, now, revision) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const flow = findFlowRow.get(visitorId);
        if (
          !flow || flow.revision !== revision ||
          String(flow.step) !== 'confirmation' ||
          flow.expires_at === null ||
          Number(flow.expires_at) > now
        ) {
          db.exec('COMMIT');
          return { outcome: 'invalid' };
        }
        const orderId = String(flow.order_id);
        const itemId = String(flow.item_id);
        // 已受理或并发提交时只回当前状态，不重开办理、不写第二笔申请。
        if (findOwnedApplication.get(visitorId, orderId, itemId)) {
          db.exec('COMMIT');
          return { outcome: 'invalid' };
        }
        // 人工接管期间禁止恢复；沿用与其他写操作相同的交接守卫。
        if (hasActiveHandoff.get(visitorId)) {
          throw new Error('handoff_active');
        }

        // 旧摘要即使尚未过期戳记也一并作废，说明只随新一轮选择生成。
        db.prepare(
          `UPDATE exchange_summaries
              SET superseded_at = ?, reason_note = NULL
            WHERE visitor_id = ? AND order_id = ? AND item_id = ?
              AND superseded_at IS NULL AND consumed_at IS NULL`
        ).run(now, visitorId, orderId, itemId);

        const interactionId = createInteractionId();
        const flowId = createFlowId();
        db.prepare(
          `UPDATE exchange_flows
              SET step = 'reason', reason = NULL, reason_note = NULL,
                  item_intact = 0, accessories_complete = 0,
                  original_packaging = 0, gift_complete = 0,
                  confirmation_id = NULL, expires_at = NULL, needs_review = 0,
                  interaction_id = ?, flow_trace_id = ?, updated_at = ?
            WHERE visitor_id = ?`
        ).run(interactionId, flowId, now, visitorId);

        db.exec('COMMIT');
        return { outcome: 'restarted', interactionId };
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },

    findFlow(visitorId) {
      const row = findFlowRow.get(visitorId);
      return row ? toFlow(row) : null;
    },

    reopenLegacyFlow(flow, now) {
      const row = db.prepare(`
        UPDATE exchange_flows SET step = 'declaration', confirmation_id = NULL, expires_at = NULL,
          needs_review = 0, interaction_id = ?, updated_at = ?
        WHERE visitor_id = ? AND order_id = ? AND item_id = ? AND confirmation_id = ? AND needs_review = 1 AND ${atRevision}
        RETURNING visitor_id
      `).get(createInteractionId(), now, flow.visitorId, flow.orderId, flow.itemId, flow.confirmationId, flow.revision);
      const updated = row && findFlowRow.get(flow.visitorId);
      return updated ? toFlow(updated) : null;
    },

    setFlowReason(visitorId, reason, now, revision, reasonNote) {
      const interactionId = createInteractionId();
      // 原因和说明同一次写入并轮换标识；改选其他原因或质量问题都会覆盖旧说明。
      const note = reasonNote?.trim() || null;
      const result = db.prepare(
        `UPDATE exchange_flows
            SET step = 'declaration', reason = ?, reason_note = ?, interaction_id = ?,
                confirmation_id = NULL, expires_at = NULL, updated_at = ?
          WHERE visitor_id = ? AND step = 'reason' AND ${atRevision}`
      ).run(reason, note, interactionId, now, visitorId, revision);
      return result.changes === 1 ? interactionId : '';
    },

    rotateFlowInteraction(visitorId, now, revision) {
      const interactionId = createInteractionId();
      const result = db.prepare(
        `UPDATE exchange_flows SET interaction_id = ?, updated_at = ? WHERE visitor_id = ? AND ${atRevision}`
      ).run(interactionId, now, visitorId, revision);
      return result.changes === 1 ? interactionId : null;
    },

    clearFlow(visitorId, revision) {
      remove.run(visitorId, revision);
    },

    cancelFlow(visitorId, now, revision) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const cancelled = remove.run(visitorId, revision).changes === 1;
        if (cancelled) draft.revoke(visitorId, now);
        db.exec('COMMIT');
        return cancelled;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    }
  };
}
