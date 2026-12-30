import { randomUUID } from 'node:crypto';
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import type { AfterSalesSwitchResponse } from '../../shared/chat.js';
import type { AfterSalesOperation, PurchaseTarget } from '../../shared/purchases.js';
import type { DemoRepository } from '../demo-session/repository.js';
import { isWithinExchangeWindow } from '../exchange/eligibility.js';
import { reasonStep as exchangeReasonStep } from '../exchange/flow.js';
import { createExchangeDraftWrites } from '../exchange/store.js';
import { checkReturnOrder } from '../returns/eligibility.js';
import { reasonStep as returnReasonStep } from '../returns/flow.js';
import type { ReturnStore } from '../returns/store.js';
import { liveReturnAuthorization } from '../returns/submission-store.js';

const PROPOSAL_TTL_MS = 5 * 60 * 1000;
const STATUS = 'after_sales_switch' as const;
export const SWITCH_UNAVAILABLE = {
  status: STATUS, outcome: 'unavailable', message: '这张切换卡已不可用，请继续当前办理或重新选择。'
} as const;
const PENDING = {
  status: STATUS, outcome: 'pending', message: '原退货提交结果待核实，请继续退货查询原操作，或联系人工。'
} as const;
const SAME_TARGET = {
  status: STATUS, outcome: 'same_target', message: '这就是当前办理的商品，可以继续原步骤。'
} as const;
export const CHOOSE_SWITCH_ITEM = {
  status: STATUS, outcome: 'choose_item', message: '请先从当前办理选择一件商品。改办业务与更换商品需分开确认。'
} as const;

type Row = Record<string, SQLOutputValue>;
interface PageBinding {
  visitorId: string;
  tokenHash: string;
  pageHash: string;
  validAt: (now: number) => boolean;
}
interface SwitchTarget extends PurchaseTarget {
  operation: AfterSalesOperation;
}
export interface SwitchSnapshot {
  revision: string;
  proposal: string | null;
  proposalState: string | null;
}
type SwitchStep = 'reason' | 'declaration' | 'confirmation';
interface Source extends SwitchTarget {
  step: SwitchStep;
  revision: string;
  reference: string | null;
  expiresAt: number | null;
}

function describe(target: SwitchTarget, purchase: NonNullable<ReturnType<DemoRepository['findOrderItem']>>) {
  return { operation: target.operation, orderId: target.orderId, purchasedAt: purchase.order.purchasedAt, item: purchase.item };
}

export function createAfterSalesSwitch(
  db: DatabaseSync, repository: Pick<DemoRepository, 'findOrderItem' | 'findExchangeApplication' | 'hasSubmittedReturn'>,
  returns: ReturnStore, clock: () => number
) {
  const exchange = createExchangeDraftWrites(db);
  const session = db.prepare('SELECT expires_at FROM demo_sessions WHERE token_hash = ? AND visitor_id = ? AND expires_at > ?');
  const activeHandoff = db.prepare("SELECT 1 FROM handoff_tickets WHERE visitor_id = ? AND state IN ('waiting', 'in_progress')");
  const address = db.prepare('SELECT 1 FROM address_flows WHERE visitor_id = ?');
  const flows = db.prepare(`
    SELECT r.operation, r.revision, f.order_id, f.item_id, f.step, f.interaction_id, f.confirmation_id, f.expires_at,
           f.needs_review, NULL AS token_hash, r.paused_handoff_id IS NOT NULL AS paused, 0 AS pending
    FROM after_sales_flow_revisions r JOIN exchange_flows f USING (visitor_id)
    WHERE r.visitor_id = $visitorId AND r.operation = 'exchange'
    UNION ALL
    SELECT r.operation, r.revision, f.order_id, f.item_id, f.step, f.interaction_id, f.confirmation_id, f.expires_at,
           f.needs_review, f.token_hash, f.paused_handoff_id IS NOT NULL, ${liveReturnAuthorization}
    FROM after_sales_flow_revisions r JOIN return_flows f USING (visitor_id)
    WHERE r.visitor_id = $visitorId AND r.operation = 'return'
  `);
  const liveExchangeSummary = db.prepare(`
    SELECT 1 FROM exchange_summaries WHERE visitor_id = ? AND token_hash = ? AND order_id = ? AND item_id = ?
      AND confirmation_id = ? AND expires_at = ? AND consumed_at IS NULL AND superseded_at IS NULL
  `);
  const latest = db.prepare(`
    SELECT proposal_id, state, expires_at FROM after_sales_switch_proposals
    WHERE visitor_id = ? ORDER BY sequence DESC LIMIT 1
  `);
  const supersede = db.prepare(`
    UPDATE after_sales_switch_proposals SET state = 'superseded' WHERE visitor_id = ? AND state = 'open'
  `);
  const find = db.prepare(`
    SELECT * FROM after_sales_switch_proposals WHERE proposal_id = ? AND visitor_id = ? AND token_hash = ? AND page_hash = ?
  `);
  const insert = db.prepare(`
    INSERT INTO after_sales_switch_proposals (proposal_id, visitor_id, token_hash, page_hash, source_operation,
      source_order_id, source_item_id, source_revision, target_operation, target_order_id, target_item_id, expires_at, state)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open')
  `);
  const settle = db.prepare(`
    UPDATE after_sales_switch_proposals SET state = ?, result_revision = ? WHERE proposal_id = ? AND state = 'open'
  `);
  const end = {
    exchange: db.prepare(`DELETE FROM exchange_flows WHERE visitor_id = ? AND EXISTS (
      SELECT 1 FROM after_sales_flow_revisions WHERE visitor_id = exchange_flows.visitor_id AND operation = 'exchange' AND revision = ?
    )`),
    return: db.prepare(`DELETE FROM return_flows WHERE visitor_id = ? AND EXISTS (
      SELECT 1 FROM after_sales_flow_revisions WHERE visitor_id = return_flows.visitor_id AND operation = 'return' AND revision = ?
    )`)
  };

  function oneFlow(visitorId: string): Row | undefined {
    const rows = flows.all({ visitorId });
    return rows.length === 1 ? rows[0] : undefined;
  }

  function snapshot(visitorId: string, flow = oneFlow(visitorId), now = clock()): SwitchSnapshot | undefined {
    if (!flow) return undefined;
    const decision = latest.get(visitorId);
    // 到期是一次失效，即使还没有请求写回处置状态，也会阻止此前开始的请求重新签发。
    const expired = decision?.state === 'open' && Number(decision.expires_at) <= now;
    const disposition = decision ? String(decision.state) : null;
    return {
      revision: String(flow.revision),
      proposal: decision ? String(decision.proposal_id) : null,
      proposalState: expired ? 'expired' : disposition
    };
  }

  function sourceFor(page: PageBinding, flow: Row | undefined, now: number): Source | undefined {
    const { visitorId, tokenHash } = page;
    if (!flow || flow.paused || flow.needs_review || address.get(visitorId) || activeHandoff.get(visitorId)) return undefined;
    const { step, order_id: orderId, item_id: itemId, operation } = flow;
    if ((step !== 'reason' && step !== 'declaration' && step !== 'confirmation') ||
        typeof orderId !== 'string' || typeof itemId !== 'string' || (operation !== 'exchange' && operation !== 'return')) {
      return undefined;
    }
    const expiresAt = typeof flow.expires_at === 'number' ? flow.expires_at : null;
    const reference = step === 'confirmation' ? flow.confirmation_id : flow.interaction_id;
    if (step === 'confirmation') {
      if (typeof reference !== 'string' || expiresAt === null || expiresAt <= now) return undefined;
      const activeSummary = operation === 'exchange'
        ? liveExchangeSummary.get(visitorId, tokenHash, orderId, itemId, reference, expiresAt)
        : flow.token_hash === tokenHash;
      if (!activeSummary) return undefined;
    }
    if (repository.findExchangeApplication(visitorId, orderId, itemId) || repository.hasSubmittedReturn(visitorId, orderId, itemId)) {
      return undefined;
    }
    return {
      operation,
      step,
      orderId,
      itemId,
      expiresAt,
      revision: String(flow.revision),
      reference: typeof reference === 'string' ? reference : null
    };
  }

  function sessionFor(page: PageBinding, now: number) {
    return page.validAt(now) ? session.get(page.tokenHash, page.visitorId, now) : undefined;
  }

  function preflight(visitorId: string, target: SwitchTarget, now: number) {
    const purchase = repository.findOrderItem(visitorId, target.orderId, target.itemId);
    if (!purchase || repository.findExchangeApplication(visitorId, target.orderId, target.itemId) ||
        repository.hasSubmittedReturn(visitorId, target.orderId, target.itemId)) return undefined;
    const { order } = purchase;
    const eligible = target.operation === 'return'
      ? checkReturnOrder(order, now, false) === null
      : order.status === '已签收' && order.signedAt !== null && isWithinExchangeWindow(order.signedAt, now);
    return eligible ? purchase : undefined;
  }

  function ineligible(): AfterSalesSwitchResponse {
    return { status: STATUS, outcome: 'ineligible', message: '这件商品暂不能办理所选售后，请核对签收时间、办理期限或原申请。' };
  }

  function write<T>(execute: (now: number) => T): T {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = execute(clock());
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function switched(visitorId: string, proposalId: string, resultRevision: string, firstWrite: boolean): AfterSalesSwitchResponse {
    const flow = oneFlow(visitorId);
    const operation = flow?.operation;
    const step = flow?.step;
    if ((operation !== 'exchange' && operation !== 'return') ||
        (step !== 'reason' && step !== 'declaration' && step !== 'confirmation' && step !== 'order')) {
      return { status: STATUS, outcome: 'switched', proposalId, firstWrite, message: '此前已完成切换。当前没有进行中的退换货。' };
    }
    const result: AfterSalesSwitchResponse = {
      status: STATUS,
      outcome: 'switched',
      proposalId,
      firstWrite,
      current: { operation, step },
      message: '已取消原办理并完成切换。请按当前进度继续办理。'
    };
    if (flow?.revision !== resultRevision || step !== 'reason' || typeof flow.interaction_id !== 'string' || activeHandoff.get(visitorId)) {
      return result;
    }
    const orderId = String(flow.order_id);
    const purchase = repository.findOrderItem(visitorId, orderId, String(flow.item_id));
    if (!purchase) return result;
    const target = { orderId, item: purchase.item };
    const progress = operation === 'exchange'
      ? exchangeReasonStep(target, flow.interaction_id)
      : returnReasonStep({ orderId, interactionId: flow.interaction_id }, purchase.item);
    return { ...result, progress };
  }

  return {
    snapshot,
    /** 核对当前办理卡，再交给购买入口读取本人购买列表。 */
    selectionOperation(page: PageBinding, reference: string): AfterSalesOperation | AfterSalesSwitchResponse {
      const now = clock();
      if (!sessionFor(page, now)) return SWITCH_UNAVAILABLE;
      const flow = oneFlow(page.visitorId);
      if (flow?.pending) return PENDING;
      const source = sourceFor(page, flow, now);
      return source?.reference === reference ? source.operation : SWITCH_UNAVAILABLE;
    },
    /** 比较异步分流开始时的办理和提议处置，之后只预检并签发当前页可执行的提议。 */
    propose(page: PageBinding, expected: SwitchSnapshot | undefined, input: {
      target?: SwitchTarget; sourceActionId?: string; needsSelection?: boolean;
    } = {}): AfterSalesSwitchResponse {
      return write((now) => {
        const { visitorId } = page;
        const validSession = sessionFor(page, now);
        if (!validSession) return SWITCH_UNAVAILABLE;
        const flow = oneFlow(visitorId);
        const current = snapshot(visitorId, flow, now);
        if (!current || current.revision !== expected?.revision || current.proposal !== expected.proposal ||
            current.proposalState !== expected.proposalState) return SWITCH_UNAVAILABLE;
        if (flow?.pending) return PENDING;
        const source = sourceFor(page, flow, now);
        if (!source || (input.sourceActionId !== undefined && input.sourceActionId !== source.reference)) return SWITCH_UNAVAILABLE;
        if (input.needsSelection) return CHOOSE_SWITCH_ITEM;
        const target = input.target ?? { ...source, operation: source.operation === 'exchange' ? 'return' : 'exchange' };
        const sameItem = source.orderId === target.orderId && source.itemId === target.itemId;
        const sameOperation = source.operation === target.operation;
        if (sameItem && sameOperation) return SAME_TARGET;
        if (!sameItem && !sameOperation) return CHOOSE_SWITCH_ITEM;
        const ownedSource = repository.findOrderItem(visitorId, source.orderId, source.itemId);
        const ownedTarget = preflight(visitorId, target, now);
        if (!ownedSource) return SWITCH_UNAVAILABLE;
        if (!ownedTarget) return ineligible();
        const proposalId = randomUUID();
        const expiresAt = Math.min(now + PROPOSAL_TTL_MS, Number(validSession.expires_at), source.expiresAt ?? Infinity);
        supersede.run(visitorId);
        insert.run(proposalId, visitorId, page.tokenHash, page.pageHash, source.operation, source.orderId, source.itemId,
          source.revision, target.operation, target.orderId, target.itemId, expiresAt);
        return {
          status: STATUS,
          outcome: 'proposal',
          proposalId,
          expiresAt,
          sourceFlow: { ...describe(source, ownedSource), step: source.step },
          targetFlow: describe(target, ownedTarget),
          message: '切换会放弃原草稿，原确认卡将失效。新办理需要重新填写并确认提交。'
        };
      });
    },
    /** 同一写锁内复核并结束源办理、建立新原因步骤和保存确认结果。 */
    decide(page: PageBinding, proposalId: string, keep: boolean): AfterSalesSwitchResponse {
      return write((now) => {
        const { visitorId } = page;
        if (!sessionFor(page, now)) return SWITCH_UNAVAILABLE;
        const proposal = find.get(proposalId, visitorId, page.tokenHash, page.pageHash);
        if (!proposal) return SWITCH_UNAVAILABLE;
        if (proposal.state === 'switched' && !keep) return switched(visitorId, proposalId, String(proposal.result_revision), false);
        if (proposal.state !== 'open' || Number(proposal.expires_at) <= now) return SWITCH_UNAVAILABLE;
        const flow = oneFlow(visitorId);
        if (flow?.pending && flow.revision === proposal.source_revision) return PENDING;
        const source = sourceFor(page, flow, now);
        if (!source || source.revision !== proposal.source_revision || source.operation !== proposal.source_operation ||
            source.orderId !== proposal.source_order_id || source.itemId !== proposal.source_item_id) return SWITCH_UNAVAILABLE;
        if (keep) {
          if (settle.run('kept', null, proposalId).changes !== 1) throw new Error('无法保存保留决定。');
          return { status: STATUS, outcome: 'kept', message: '已保留当前办理，可以继续填写或确认。' };
        }
        const target = {
          operation: proposal.target_operation === 'exchange' ? 'exchange' as const : 'return' as const,
          orderId: String(proposal.target_order_id),
          itemId: String(proposal.target_item_id)
        };
        if (!preflight(visitorId, target, now)) return ineligible();
        if (end[source.operation].run(visitorId, source.revision).changes !== 1) throw new Error('原售后办理已变化。');
        exchange.revoke(visitorId, now);
        if (target.operation === 'exchange') exchange.start({ ...target, visitorId, now });
        else if (!returns.startForItem(visitorId, target, now)) throw new Error('无法创建退货办理。');
        const next = oneFlow(visitorId);
        if (typeof next?.revision !== 'string' || settle.run('switched', next.revision, proposalId).changes !== 1) throw new Error('无法保存切换结果。');
        return switched(visitorId, proposalId, next.revision, true);
      });
    }
  };
}

export type AfterSalesSwitch = ReturnType<typeof createAfterSalesSwitch>;
