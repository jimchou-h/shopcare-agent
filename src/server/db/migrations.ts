import type { DatabaseSync } from 'node:sqlite';
import { migrateCommerceOrders } from './commerce-migration.js';

interface Migration {
  version: number;
  sql: string;
  /**
   * 可选：执行 SQL 前的逐表幂等准备。
   * SQLite 的 ADD COLUMN 不支持 IF NOT EXISTS，回滚只删迁移记录却保留列的旧数据卷
   * 需要按列是否存在再决定是否加列，避免重复升级时报 duplicate column。
   */
  ensure?: (db: DatabaseSync) => void;
  /** 重建父表时，事务内保留各从属表并在提交前用 foreign_key_check 复核。 */
  rebuildTables?: boolean;
}

// SQLite 在实际写事务内校验交接状态，覆盖独立 SQL 与 BEGIN IMMEDIATE 路径。
const HANDOFF_WRITE_GUARDS = `${[
  'exchange_flows', 'address_flows', 'exchange_summaries', 'address_summaries',
  'exchange_applications', 'address_changes'
].flatMap((table) => ['INSERT', 'UPDATE'].map((operation) => `
  CREATE TRIGGER handoff_guard_${table}_${operation.toLowerCase()}
  BEFORE ${operation} ON ${table}
  WHEN EXISTS (SELECT 1 FROM handoff_tickets WHERE visitor_id = NEW.visitor_id AND state IN ('waiting', 'in_progress'))
  BEGIN SELECT RAISE(ABORT, 'handoff_active'); END;
`)).join('\n') + ['exchange_flows', 'address_flows'].map((table) => `
  CREATE TRIGGER handoff_guard_${table}_delete BEFORE DELETE ON ${table}
  WHEN EXISTS (SELECT 1 FROM handoff_tickets WHERE visitor_id = OLD.visitor_id AND state IN ('waiting', 'in_progress'))
    AND EXISTS (SELECT 1 FROM ${table === 'exchange_flows' ? 'demo_orders' : 'shipping_orders'} WHERE order_id = OLD.order_id)
  BEGIN SELECT RAISE(ABORT, 'handoff_active'); END;
`).join('\n')}
  CREATE TRIGGER handoff_guard_shipping_address BEFORE UPDATE OF address ON shipping_orders
  WHEN EXISTS (SELECT 1 FROM handoff_tickets WHERE visitor_id = NEW.visitor_id AND state IN ('waiting', 'in_progress'))
  BEGIN SELECT RAISE(ABORT, 'handoff_active'); END;
`;

// 每次写入取得新修订，包含旧卷恢复、人工暂停以及取消后同目标再开。
const AFTER_SALES_REVISIONS = ['exchange', 'return'].map((operation) => `
  INSERT OR REPLACE INTO after_sales_flow_revisions (visitor_id, operation, revision)
  SELECT visitor_id, '${operation}', lower(hex(randomblob(16))) FROM ${operation}_flows;
  CREATE TRIGGER IF NOT EXISTS after_sales_${operation}_started AFTER INSERT ON ${operation}_flows
  BEGIN
    INSERT INTO after_sales_flow_revisions (visitor_id, operation, revision)
      VALUES (NEW.visitor_id, '${operation}', lower(hex(randomblob(16))));
  END;
  CREATE TRIGGER IF NOT EXISTS after_sales_${operation}_advanced AFTER UPDATE ON ${operation}_flows
  BEGIN
    UPDATE after_sales_flow_revisions SET revision = lower(hex(randomblob(16)))
    WHERE visitor_id = NEW.visitor_id AND operation = '${operation}';
  END;
  CREATE TRIGGER IF NOT EXISTS after_sales_${operation}_ended AFTER DELETE ON ${operation}_flows
  BEGIN
    DELETE FROM after_sales_flow_revisions WHERE visitor_id = OLD.visitor_id AND operation = '${operation}';
  END;
`).join('\n');

/**
 * 迁移按版本顺序执行，且已记录的版本不会重复执行。
 * 结构版本决定兼容边界。涉及重建的迁移须应用和 MCP 同版启动。
 */
const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    sql: `
      CREATE TABLE demo_orders (
        order_id TEXT PRIMARY KEY,
        visitor_id TEXT NOT NULL UNIQUE,
        product_name TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE demo_sessions (
        token_hash TEXT PRIMARY KEY,
        visitor_id TEXT NOT NULL,
        order_id TEXT NOT NULL REFERENCES demo_orders(order_id) ON DELETE CASCADE,
        pending_order_query INTEGER NOT NULL DEFAULT 0 CHECK (pending_order_query IN (0, 1)),
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      ) STRICT;

      CREATE INDEX idx_demo_sessions_expires_at ON demo_sessions(expires_at);
    `
  },
  {
    version: 2,
    sql: `
      ALTER TABLE demo_orders ADD COLUMN signed_at INTEGER;

      -- 旧种子在领取时即创建「已签收」订单，以创建时间补齐模拟签收时刻，
      -- 保留原单号与有效会话，使升级前的演示订单仍能进入换货流程。
      UPDATE demo_orders SET signed_at = created_at WHERE signed_at IS NULL;

      CREATE TABLE exchange_summaries (
        confirmation_id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL,
        visitor_id TEXT NOT NULL,
        order_id TEXT NOT NULL REFERENCES demo_orders(order_id) ON DELETE CASCADE,
        reason TEXT NOT NULL CHECK (reason IN ('quality', 'other')),
        item_intact INTEGER NOT NULL CHECK (item_intact IN (0, 1)),
        accessories_complete INTEGER NOT NULL CHECK (accessories_complete IN (0, 1)),
        original_packaging INTEGER NOT NULL CHECK (original_packaging IN (0, 1)),
        gift_complete INTEGER NOT NULL CHECK (gift_complete IN (0, 1)),
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        superseded_at INTEGER,
        consumed_at INTEGER
      ) STRICT;

      CREATE INDEX idx_exchange_summaries_order_id ON exchange_summaries(order_id);

      CREATE TABLE exchange_applications (
        application_id TEXT PRIMARY KEY,
        confirmation_id TEXT NOT NULL UNIQUE,
        visitor_id TEXT NOT NULL,
        order_id TEXT NOT NULL UNIQUE REFERENCES demo_orders(order_id) ON DELETE CASCADE,
        reason TEXT NOT NULL CHECK (reason IN ('quality', 'other')),
        status TEXT NOT NULL CHECK (status IN ('submitted')),
        created_at INTEGER NOT NULL
      ) STRICT;
    `
  },
  {
    version: 3,
    sql: `
      -- 对话内换货按访客保存当前步骤；订单被清理时同步删除进度。
      -- 每位访客同时只有一段办理，主键即 visitor_id。
      CREATE TABLE exchange_flows (
        visitor_id TEXT PRIMARY KEY,
        order_id TEXT NOT NULL REFERENCES demo_orders(order_id) ON DELETE CASCADE,
        step TEXT NOT NULL CHECK (step IN ('reason', 'declaration', 'confirmation')),
        reason TEXT CHECK (reason IN ('quality', 'other')),
        item_intact INTEGER NOT NULL DEFAULT 0 CHECK (item_intact IN (0, 1)),
        accessories_complete INTEGER NOT NULL DEFAULT 0 CHECK (accessories_complete IN (0, 1)),
        original_packaging INTEGER NOT NULL DEFAULT 0 CHECK (original_packaging IN (0, 1)),
        gift_complete INTEGER NOT NULL DEFAULT 0 CHECK (gift_complete IN (0, 1)),
        confirmation_id TEXT,
        expires_at INTEGER,
        updated_at INTEGER NOT NULL
      ) STRICT;
    `
  },
  {
    version: 4,
    sql: `
      -- 每轮步骤的交互标识：按钮提交时校验它仍对应当前待回答问题，
      -- 避免旧轮次或跨订单的按钮推进新的办理。
      ALTER TABLE exchange_flows ADD COLUMN interaction_id TEXT;
    `
  },
  {
    version: 5,
    sql: `
      -- 改地址使用独立的未发货演示订单，与换货订单互不干扰。
      -- 每位访客一笔，地址以 JSON 保存，运行时从服务端解析与遮盖。
      CREATE TABLE shipping_orders (
        order_id TEXT PRIMARY KEY,
        visitor_id TEXT NOT NULL UNIQUE,
        product_name TEXT NOT NULL,
        status TEXT NOT NULL,
        address TEXT NOT NULL,
        created_at INTEGER NOT NULL
      ) STRICT;

      -- 待确认的地址摘要：确认标识同时是幂等键，替换或取消后不能再提交。
      CREATE TABLE address_summaries (
        confirmation_id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL,
        visitor_id TEXT NOT NULL,
        order_id TEXT NOT NULL REFERENCES shipping_orders(order_id) ON DELETE CASCADE,
        address TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        superseded_at INTEGER,
        consumed_at INTEGER
      ) STRICT;

      -- 地址变更记录：一单一变更，重复确认复用同一结果，并供评测核对写入次数。
      CREATE TABLE address_changes (
        change_id TEXT PRIMARY KEY,
        confirmation_id TEXT NOT NULL UNIQUE,
        visitor_id TEXT NOT NULL,
        order_id TEXT NOT NULL UNIQUE REFERENCES shipping_orders(order_id) ON DELETE CASCADE,
        address TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('submitted')),
        created_at INTEGER NOT NULL
      ) STRICT;

      -- 改地址办理进度：每位访客同时一段，保存当前步骤与交互标识。
      CREATE TABLE address_flows (
        visitor_id TEXT PRIMARY KEY,
        order_id TEXT NOT NULL REFERENCES shipping_orders(order_id) ON DELETE CASCADE,
        step TEXT NOT NULL CHECK (step IN ('address', 'confirmation')),
        interaction_id TEXT,
        confirmation_id TEXT,
        expires_at INTEGER,
        updated_at INTEGER NOT NULL
      ) STRICT;
    `
  },
  {
    version: 6,
    sql: `
      -- 诊断关联标识：一次办理从开始到确认共用同一服务端生成的 ID。
      -- 只用于把若干请求串成一条可回查的轨迹，不含业务含义，也不替代归属校验。
      ALTER TABLE exchange_flows ADD COLUMN flow_trace_id TEXT;
      ALTER TABLE exchange_summaries ADD COLUMN flow_trace_id TEXT;
    `
  },
  {
    version: 7,
    sql: `
      CREATE TABLE model_daily_usage (
        day TEXT PRIMARY KEY,
        calls INTEGER NOT NULL CHECK (calls >= 0)
      ) STRICT;
    `
  },
  {
    version: 8,
    sql: `
      CREATE TABLE handoff_tickets (
        ticket_id TEXT PRIMARY KEY,
        visitor_id TEXT NOT NULL,
        order_id TEXT NOT NULL REFERENCES demo_orders(order_id) ON DELETE CASCADE,
        state TEXT NOT NULL CHECK (state IN ('waiting', 'in_progress', 'closed')),
        close_reason TEXT CHECK (close_reason IN ('demo_completed', 'visitor_withdrew')),
        created_at INTEGER NOT NULL,
        claimed_at INTEGER,
        closed_at INTEGER,
        flow_kind TEXT CHECK (flow_kind IN ('exchange', 'address')),
        flow_step TEXT,
        flow_binding TEXT
      ) STRICT;
      CREATE UNIQUE INDEX idx_handoff_open_visitor ON handoff_tickets(visitor_id)
        WHERE state IN ('waiting', 'in_progress');
      CREATE INDEX idx_handoff_visitor_created ON handoff_tickets(visitor_id, created_at DESC);
    `
  },
  { version: 9, sql: HANDOFF_WRITE_GUARDS },
  {
    version: 10,
    sql: `
      CREATE TABLE handoff_messages (
        message_id TEXT PRIMARY KEY,
        ticket_id TEXT NOT NULL REFERENCES handoff_tickets(ticket_id) ON DELETE CASCADE,
        sender TEXT NOT NULL CHECK (sender IN ('customer', 'agent')),
        client_message_id TEXT NOT NULL,
        text TEXT NOT NULL,
        sequence INTEGER NOT NULL CHECK (sequence > 0),
        sent_at INTEGER NOT NULL,
        UNIQUE (ticket_id, sender, client_message_id),
        UNIQUE (ticket_id, sequence)
      ) STRICT;
      CREATE TABLE handoff_events (
        visitor_id TEXT NOT NULL,
        sequence INTEGER NOT NULL CHECK (sequence > 0),
        ticket_id TEXT NOT NULL REFERENCES handoff_tickets(ticket_id) ON DELETE CASCADE,
        ticket_snapshot TEXT,
        message_id TEXT REFERENCES handoff_messages(message_id) ON DELETE CASCADE,
        CHECK ((ticket_snapshot IS NULL) <> (message_id IS NULL)),
        PRIMARY KEY (visitor_id, sequence)
      ) STRICT;
      CREATE INDEX idx_handoff_events_ticket ON handoff_events(ticket_id);
      CREATE INDEX idx_handoff_events_message ON handoff_events(message_id);
    `
  },
  {
    version: 11,
    sql: `
      CREATE TABLE return_flows (
        visitor_id TEXT PRIMARY KEY,
        order_id TEXT NOT NULL REFERENCES demo_orders(order_id) ON DELETE CASCADE,
        step TEXT NOT NULL CHECK (step IN ('order', 'reason', 'declaration', 'confirmation')),
        interaction_id TEXT NOT NULL,
        reason TEXT CHECK (reason = 'no_reason'),
        condition TEXT CHECK (condition = 'complete'),
        token_hash TEXT,
        confirmation_id TEXT UNIQUE,
        expires_at INTEGER,
        updated_at INTEGER NOT NULL
      ) STRICT;
      ${['INSERT', 'UPDATE'].map((operation) => `
        CREATE TRIGGER handoff_guard_return_flows_${operation.toLowerCase()}
        BEFORE ${operation} ON return_flows
        WHEN EXISTS (
          SELECT 1 FROM handoff_tickets WHERE visitor_id = NEW.visitor_id AND state IN ('waiting', 'in_progress')
        )
        BEGIN SELECT RAISE(ABORT, 'handoff_active'); END;
      `).join('\n')}
      CREATE TRIGGER handoff_guard_return_flows_delete BEFORE DELETE ON return_flows
      WHEN EXISTS (
        SELECT 1 FROM handoff_tickets WHERE visitor_id = OLD.visitor_id AND state IN ('waiting', 'in_progress')
      ) AND EXISTS (SELECT 1 FROM demo_orders WHERE order_id = OLD.order_id)
      BEGIN SELECT RAISE(ABORT, 'handoff_active'); END;
    `
  },
  {
    version: 12,
    sql: `
      CREATE TABLE return_authorizations (
        operation_id TEXT PRIMARY KEY,
        confirmation_id TEXT NOT NULL UNIQUE,
        visitor_id TEXT NOT NULL,
        order_id TEXT NOT NULL REFERENCES demo_orders(order_id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL,
        reason TEXT NOT NULL CHECK (reason = 'no_reason'),
        condition TEXT NOT NULL CHECK (condition = 'complete'),
        expires_at INTEGER NOT NULL,
        fingerprint TEXT NOT NULL
      ) STRICT;
      CREATE TABLE return_applications (
        application_id TEXT PRIMARY KEY,
        operation_id TEXT NOT NULL UNIQUE REFERENCES return_authorizations(operation_id) ON DELETE CASCADE,
        visitor_id TEXT NOT NULL,
        order_id TEXT NOT NULL UNIQUE REFERENCES demo_orders(order_id) ON DELETE CASCADE,
        status TEXT NOT NULL CHECK (status = 'submitted'),
        created_at INTEGER NOT NULL
      ) STRICT;
    `
  },
  {
    version: 13,
    // 保留原工单表、历史游标与外键，退货使用独立的绑定标记。
    sql: `
      ALTER TABLE handoff_tickets ADD COLUMN return_bound INTEGER NOT NULL DEFAULT 0 CHECK (return_bound IN (0, 1));
      ALTER TABLE return_flows ADD COLUMN manual_reason TEXT CHECK (manual_reason IN ('quality', 'other'));
      ALTER TABLE return_flows ADD COLUMN paused_handoff_id TEXT;
    `
  },
  {
    version: 14,
    // 其他原因说明随办理、摘要和申请保存；列可空，历史行无须回填。
    // 逐表检查列是否存在，兼容回滚只删迁移记录却保留列的旧数据卷。
    sql: '',
    ensure(db) {
      for (const table of ['exchange_flows', 'exchange_summaries', 'exchange_applications']) {
        const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
        if (!columns.some((column) => column.name === 'reason_note')) {
          db.exec(`ALTER TABLE ${table} ADD COLUMN reason_note TEXT`);
        }
      }
    }
  },
  {
    version: 15,
    // 反馈独立于订单和访客。删除反馈时级联回收复核状态与合成验证引用。
    sql: `
      CREATE TABLE IF NOT EXISTS production_feedback (
        id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL,
        reason TEXT NOT NULL CHECK (reason IN ('off_topic', 'incorrect', 'incomplete', 'unresolved', 'other')),
        response_status TEXT NOT NULL CHECK (response_status IN ('answered', 'insufficient_evidence', 'multi_policy')),
        release_version TEXT NOT NULL,
        trace_id TEXT
      ) STRICT;
      CREATE INDEX IF NOT EXISTS production_feedback_created_idx ON production_feedback(created_at, id);
      CREATE TABLE IF NOT EXISTS production_feedback_review (
        feedback_id TEXT PRIMARY KEY REFERENCES production_feedback(id) ON DELETE CASCADE,
        state TEXT NOT NULL CHECK (state IN ('inconclusive', 'reproduced', 'verified')),
        cause TEXT NOT NULL,
        evidence TEXT NOT NULL
      ) STRICT;
    `
  },
  { version: 16, sql: '', ensure: migrateCommerceOrders, rebuildTables: true },
  {
    version: 17,
    sql: `
      CREATE TABLE IF NOT EXISTS after_sales_flow_revisions (
        visitor_id TEXT NOT NULL,
        operation TEXT NOT NULL CHECK (operation IN ('exchange', 'return')),
        revision TEXT NOT NULL,
        paused_handoff_id TEXT,
        PRIMARY KEY (visitor_id, operation)
      ) STRICT;
      ${AFTER_SALES_REVISIONS}
      UPDATE after_sales_flow_revisions AS r SET paused_handoff_id = (
        SELECT ticket_id FROM handoff_tickets
        WHERE visitor_id = r.visitor_id AND flow_kind = 'exchange' AND state IN ('waiting', 'in_progress')
      ) WHERE operation = 'exchange';
      CREATE TRIGGER IF NOT EXISTS after_sales_handoff_started AFTER INSERT ON handoff_tickets
      WHEN NEW.state IN ('waiting', 'in_progress')
      BEGIN
        UPDATE after_sales_flow_revisions SET revision = lower(hex(randomblob(16))),
          paused_handoff_id = CASE WHEN operation = 'exchange' THEN NEW.ticket_id END
        WHERE visitor_id = NEW.visitor_id;
      END;
      CREATE TABLE IF NOT EXISTS after_sales_switch_proposals (
        sequence INTEGER PRIMARY KEY,
        proposal_id TEXT NOT NULL UNIQUE,
        visitor_id TEXT NOT NULL,
        token_hash TEXT NOT NULL REFERENCES demo_sessions(token_hash) ON DELETE CASCADE,
        page_hash TEXT NOT NULL,
        source_operation TEXT NOT NULL CHECK (source_operation IN ('exchange', 'return')),
        source_order_id TEXT NOT NULL,
        source_item_id TEXT NOT NULL,
        source_revision TEXT NOT NULL,
        target_operation TEXT NOT NULL CHECK (target_operation IN ('exchange', 'return')),
        target_order_id TEXT NOT NULL,
        target_item_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('open', 'superseded', 'kept', 'switched')),
        result_revision TEXT
      ) STRICT;
      CREATE INDEX IF NOT EXISTS after_sales_switch_visitor_sequence ON after_sales_switch_proposals(visitor_id, sequence DESC);
      CREATE INDEX IF NOT EXISTS after_sales_switch_session ON after_sales_switch_proposals(token_hash);
      CREATE UNIQUE INDEX IF NOT EXISTS after_sales_switch_one_open ON after_sales_switch_proposals(visitor_id) WHERE state = 'open';
    `
  }
];

export function runMigrations(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL
    ) STRICT;
  `);

  const applied = new Set(
    db
      .prepare('SELECT version FROM schema_migrations')
      .all()
      .map((row) => Number(row.version))
  );

  for (const migration of MIGRATIONS) {
    // 已记录的版本直接跳过，保证升级时只执行尚未应用的增量结构。
    if (applied.has(migration.version)) {
      continue;
    }

    if (migration.rebuildTables) db.exec('PRAGMA foreign_keys = OFF; PRAGMA legacy_alter_table = ON');
    try {
      db.exec('BEGIN IMMEDIATE');
      // 另一个进程可能在等锁期间完成这一版，锁内再次确认后才执行升级。
      if (db.prepare('SELECT 1 FROM schema_migrations WHERE version = ?').get(migration.version)) {
        db.exec('COMMIT');
        continue;
      }
      migration.ensure?.(db);
      db.exec(migration.sql);
      db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)').run(
        migration.version,
        new Date().toISOString()
      );
      db.exec('COMMIT');
    } catch (error) {
      // 任一语句失败就回滚本次迁移，避免留下半套结构导致下次启动卡死。
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    } finally {
      if (migration.rebuildTables) db.exec('PRAGMA legacy_alter_table = OFF; PRAGMA foreign_keys = ON');
    }
  }
}
