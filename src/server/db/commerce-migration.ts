import type { DatabaseSync } from 'node:sqlite';

const REBUILT_TABLES = [
  'demo_orders', 'exchange_summaries', 'exchange_applications', 'exchange_flows',
  'return_flows', 'return_authorizations', 'return_applications'
] as const;
const OWNED_ORDER = 'FOREIGN KEY (order_id, visitor_id) REFERENCES demo_orders(order_id, visitor_id) ON DELETE CASCADE';
const ORDER_ITEM = 'FOREIGN KEY (order_id, item_id) REFERENCES demo_order_items(order_id, item_id) ON DELETE CASCADE';
const DECLARATION = `
  item_intact INTEGER NOT NULL CHECK (item_intact IN (0, 1)),
  accessories_complete INTEGER NOT NULL CHECK (accessories_complete IN (0, 1)),
  original_packaging INTEGER NOT NULL CHECK (original_packaging IN (0, 1)),
  gift_complete INTEGER NOT NULL CHECK (gift_complete IN (0, 1))
`;
const EXCHANGE_FLOW_DECLARATION = DECLARATION.replaceAll('NOT NULL CHECK', 'NOT NULL DEFAULT 0 CHECK');
const NOW = "CAST(unixepoch('subsec') * 1000 AS INTEGER)";

/**
 * 在迁移写事务中重建订单及售后表。调用方在事务外暂时停用外键联动，
 * 保持原从属表和工单触发器，提交前重新核验全部外键和历史绑定。
 */
export function migrateCommerceOrders(db: DatabaseSync): void {
  const inconsistent = (query: string) => db.prepare(query).get() !== undefined;
  const fail = (relationship: string) => {
    throw new Error(`订单数据迁移拒绝不一致的旧关联：${relationship}`);
  };
  if (inconsistent('PRAGMA foreign_key_check')) fail('foreign_keys');
  for (const table of [...REBUILT_TABLES.slice(1), 'demo_sessions', 'handoff_tickets']) {
    if (inconsistent(`
      SELECT 1 FROM ${table} child JOIN demo_orders parent USING (order_id)
      WHERE child.visitor_id <> parent.visitor_id LIMIT 1
    `)) fail(table);
  }
  if (inconsistent(`
    SELECT 1 FROM exchange_applications app LEFT JOIN exchange_summaries summary USING (confirmation_id)
    WHERE summary.confirmation_id IS NULL OR app.visitor_id <> summary.visitor_id
      OR app.order_id <> summary.order_id LIMIT 1
  `)) fail('exchange_confirmation');
  if (inconsistent(`
    SELECT 1 FROM exchange_flows flow LEFT JOIN exchange_summaries summary USING (confirmation_id)
    WHERE flow.confirmation_id IS NOT NULL
      AND (summary.confirmation_id IS NULL OR flow.visitor_id <> summary.visitor_id OR flow.order_id <> summary.order_id)
    LIMIT 1
  `)) fail('exchange_flow_confirmation');
  for (const table of ['exchange_summaries', 'return_authorizations', 'return_flows']) {
    if (inconsistent(`
      SELECT 1 FROM ${table} record LEFT JOIN demo_sessions session USING (token_hash)
      WHERE record.token_hash IS NOT NULL AND
        (session.token_hash IS NULL OR record.visitor_id <> session.visitor_id OR record.order_id <> session.order_id)
      LIMIT 1
    `)) fail(`${table}_session`);
  }
  if (inconsistent(`
    SELECT 1 FROM return_flows flow JOIN return_authorizations auth USING (confirmation_id)
    WHERE flow.visitor_id <> auth.visitor_id OR flow.order_id <> auth.order_id OR flow.token_hash IS NOT auth.token_hash
    LIMIT 1
  `)) fail('return_flow_authorization');
  if (inconsistent(`
    SELECT 1 FROM return_flows flow LEFT JOIN handoff_tickets ticket ON ticket.ticket_id = flow.paused_handoff_id
    WHERE flow.paused_handoff_id IS NOT NULL AND
      (ticket.ticket_id IS NULL OR ticket.visitor_id <> flow.visitor_id OR ticket.order_id <> flow.order_id OR ticket.return_bound <> 1)
    LIMIT 1
  `)) fail('return_handoff');
  if (inconsistent(`
    SELECT 1 FROM handoff_events event JOIN handoff_tickets ticket USING (ticket_id)
    LEFT JOIN handoff_messages message ON message.message_id = event.message_id
    WHERE event.visitor_id <> ticket.visitor_id OR message.ticket_id <> event.ticket_id LIMIT 1
  `)) fail('handoff_history');

  // 订单、售后索引和暂停触发器用原始定义恢复；自动索引由表的键约束重建。
  const objects = db.prepare(`
    SELECT sql FROM sqlite_schema WHERE type IN ('index', 'trigger') AND sql IS NOT NULL
      AND tbl_name IN (${REBUILT_TABLES.map(() => '?').join(', ')}) ORDER BY rowid
  `).all(...REBUILT_TABLES);
  for (const table of REBUILT_TABLES) {
    db.exec(`ALTER TABLE ${table} RENAME TO commerce_v15_${table}`);
  }

  db.exec(`
    CREATE TABLE demo_orders (
      order_id TEXT PRIMARY KEY, visitor_id TEXT NOT NULL, product_name TEXT NOT NULL,
      status TEXT NOT NULL, created_at INTEGER NOT NULL, signed_at INTEGER,
      UNIQUE (order_id, visitor_id)
    ) STRICT;
    CREATE INDEX idx_demo_orders_visitor ON demo_orders(visitor_id);

    CREATE TABLE demo_order_items (
      order_id TEXT NOT NULL REFERENCES demo_orders(order_id) ON DELETE CASCADE,
      item_id TEXT NOT NULL, line_number INTEGER NOT NULL CHECK (line_number > 0),
      sku_id TEXT, product_name TEXT NOT NULL,
      PRIMARY KEY (order_id, item_id), UNIQUE (order_id, line_number)
    ) STRICT;
    CREATE INDEX idx_demo_order_items_sku ON demo_order_items(sku_id, order_id);
    CREATE TABLE demo_order_collections (
      visitor_id TEXT PRIMARY KEY,
      order_id TEXT NOT NULL UNIQUE,
      ${OWNED_ORDER}
    ) STRICT;

    CREATE TABLE exchange_summaries (
      confirmation_id TEXT PRIMARY KEY, token_hash TEXT NOT NULL, visitor_id TEXT NOT NULL,
      order_id TEXT NOT NULL, item_id TEXT NOT NULL,
      reason TEXT NOT NULL CHECK (reason IN ('quality', 'other')), ${DECLARATION},
      created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, superseded_at INTEGER, consumed_at INTEGER,
      flow_trace_id TEXT, reason_note TEXT,
      ${OWNED_ORDER}, ${ORDER_ITEM}
    ) STRICT;
    CREATE TABLE exchange_applications (
      application_id TEXT PRIMARY KEY, confirmation_id TEXT NOT NULL UNIQUE, visitor_id TEXT NOT NULL,
      order_id TEXT NOT NULL, item_id TEXT NOT NULL, reason TEXT NOT NULL CHECK (reason IN ('quality', 'other')),
      status TEXT NOT NULL CHECK (status = 'submitted'), created_at INTEGER NOT NULL, reason_note TEXT,
      UNIQUE (order_id, item_id), ${OWNED_ORDER}, ${ORDER_ITEM}
    ) STRICT;
    CREATE TABLE exchange_flows (
      visitor_id TEXT PRIMARY KEY, order_id TEXT NOT NULL, item_id TEXT NOT NULL,
      step TEXT NOT NULL CHECK (step IN ('reason', 'declaration', 'confirmation')),
      reason TEXT CHECK (reason IN ('quality', 'other')), ${EXCHANGE_FLOW_DECLARATION},
      confirmation_id TEXT, expires_at INTEGER, updated_at INTEGER NOT NULL, interaction_id TEXT,
      flow_trace_id TEXT, reason_note TEXT,
      needs_review INTEGER NOT NULL DEFAULT 0 CHECK (needs_review IN (0, 1)),
      ${OWNED_ORDER}, ${ORDER_ITEM}
    ) STRICT;
    CREATE TABLE return_flows (
      visitor_id TEXT PRIMARY KEY, order_id TEXT NOT NULL, item_id TEXT,
      step TEXT NOT NULL CHECK (step IN ('order', 'reason', 'declaration', 'confirmation')),
      interaction_id TEXT NOT NULL, reason TEXT CHECK (reason = 'no_reason'), condition TEXT CHECK (condition = 'complete'),
      token_hash TEXT, confirmation_id TEXT UNIQUE, expires_at INTEGER, updated_at INTEGER NOT NULL,
      manual_reason TEXT CHECK (manual_reason IN ('quality', 'other')), paused_handoff_id TEXT,
      needs_review INTEGER NOT NULL DEFAULT 0 CHECK (needs_review IN (0, 1)),
      CHECK (step = 'order' OR item_id IS NOT NULL),
      ${OWNED_ORDER}, ${ORDER_ITEM}
    ) STRICT;
    CREATE TABLE return_authorizations (
      operation_id TEXT PRIMARY KEY, confirmation_id TEXT NOT NULL UNIQUE, visitor_id TEXT NOT NULL,
      order_id TEXT NOT NULL, item_id TEXT NOT NULL, token_hash TEXT NOT NULL,
      reason TEXT NOT NULL CHECK (reason = 'no_reason'), condition TEXT NOT NULL CHECK (condition = 'complete'),
      expires_at INTEGER NOT NULL, fingerprint TEXT NOT NULL, revoked_at INTEGER,
      UNIQUE (operation_id, visitor_id, order_id, item_id), ${OWNED_ORDER}, ${ORDER_ITEM}
    ) STRICT;
    CREATE TABLE return_applications (
      application_id TEXT PRIMARY KEY, operation_id TEXT NOT NULL UNIQUE, visitor_id TEXT NOT NULL,
      order_id TEXT NOT NULL, item_id TEXT NOT NULL, status TEXT NOT NULL CHECK (status = 'submitted'),
      created_at INTEGER NOT NULL,
      UNIQUE (order_id, item_id), ${OWNED_ORDER}, ${ORDER_ITEM},
      FOREIGN KEY (operation_id, visitor_id, order_id, item_id)
        REFERENCES return_authorizations(operation_id, visitor_id, order_id, item_id) ON DELETE CASCADE
    ) STRICT;

    INSERT INTO demo_orders SELECT * FROM commerce_v15_demo_orders;
    INSERT INTO demo_order_items (order_id, item_id, line_number, sku_id, product_name)
    SELECT order_id, 'legacy', 1,
      CASE WHEN product_name = '轻量通勤双肩包' THEN 'commuter-backpack' ELSE NULL END,
      product_name
    FROM demo_orders;
  `);

  for (const table of REBUILT_TABLES.slice(1)) {
    const columns = db.prepare(`PRAGMA table_info(commerce_v15_${table})`).all()
      .map((row) => String(row.name));
    db.exec(`INSERT INTO ${table} (${columns.join(', ')}, item_id)
      SELECT ${columns.join(', ')}, 'legacy' FROM commerce_v15_${table}`);
  }

  // 人工暂停绑定仍使用原确认与交互号；仅失效写资格，保留完整申报与操作指纹。
  db.exec(`
    UPDATE exchange_summaries SET superseded_at = COALESCE(superseded_at, ${NOW})
    WHERE NOT EXISTS (SELECT 1 FROM exchange_applications WHERE confirmation_id = exchange_summaries.confirmation_id);
    UPDATE exchange_flows SET needs_review = 1
    WHERE step = 'confirmation' AND NOT EXISTS (
      SELECT 1 FROM exchange_applications WHERE confirmation_id = exchange_flows.confirmation_id
    );
    UPDATE return_authorizations SET revoked_at = ${NOW}
    WHERE NOT EXISTS (SELECT 1 FROM return_applications WHERE operation_id = return_authorizations.operation_id);
    UPDATE return_flows SET needs_review = 1, expires_at = 0
    WHERE step = 'confirmation' AND NOT EXISTS (
      SELECT 1 FROM return_authorizations authorization JOIN return_applications application USING (operation_id)
      WHERE authorization.confirmation_id = return_flows.confirmation_id
    );
  `);
  for (const table of REBUILT_TABLES) {
    if (inconsistent(`
      SELECT 1 WHERE (SELECT COUNT(*) FROM ${table}) <> (SELECT COUNT(*) FROM commerce_v15_${table})
    `)) fail(`${table}_count`);
    db.exec(`DROP TABLE commerce_v15_${table}`);
  }
  for (const { sql } of objects) db.exec(String(sql));
  if (inconsistent('PRAGMA foreign_key_check')) fail('rebuilt_foreign_keys');
}
