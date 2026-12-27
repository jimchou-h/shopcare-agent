-- Synthetic SQLite snapshot captured from ShopCare 6af737c.
CREATE TABLE schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL
    ) STRICT;

CREATE TABLE demo_orders (
        order_id TEXT PRIMARY KEY,
        visitor_id TEXT NOT NULL UNIQUE,
        product_name TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL
      , signed_at INTEGER) STRICT;

CREATE TABLE demo_sessions (
        token_hash TEXT PRIMARY KEY,
        visitor_id TEXT NOT NULL,
        order_id TEXT NOT NULL REFERENCES demo_orders(order_id) ON DELETE CASCADE,
        pending_order_query INTEGER NOT NULL DEFAULT 0 CHECK (pending_order_query IN (0, 1)),
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      ) STRICT;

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
      , flow_trace_id TEXT, reason_note TEXT) STRICT;

CREATE TABLE exchange_applications (
        application_id TEXT PRIMARY KEY,
        confirmation_id TEXT NOT NULL UNIQUE,
        visitor_id TEXT NOT NULL,
        order_id TEXT NOT NULL UNIQUE REFERENCES demo_orders(order_id) ON DELETE CASCADE,
        reason TEXT NOT NULL CHECK (reason IN ('quality', 'other')),
        status TEXT NOT NULL CHECK (status IN ('submitted')),
        created_at INTEGER NOT NULL
      , reason_note TEXT) STRICT;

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
      , interaction_id TEXT, flow_trace_id TEXT, reason_note TEXT) STRICT;

CREATE TABLE shipping_orders (
        order_id TEXT PRIMARY KEY,
        visitor_id TEXT NOT NULL UNIQUE,
        product_name TEXT NOT NULL,
        status TEXT NOT NULL,
        address TEXT NOT NULL,
        created_at INTEGER NOT NULL
      ) STRICT;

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

CREATE TABLE address_changes (
        change_id TEXT PRIMARY KEY,
        confirmation_id TEXT NOT NULL UNIQUE,
        visitor_id TEXT NOT NULL,
        order_id TEXT NOT NULL UNIQUE REFERENCES shipping_orders(order_id) ON DELETE CASCADE,
        address TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('submitted')),
        created_at INTEGER NOT NULL
      ) STRICT;

CREATE TABLE address_flows (
        visitor_id TEXT PRIMARY KEY,
        order_id TEXT NOT NULL REFERENCES shipping_orders(order_id) ON DELETE CASCADE,
        step TEXT NOT NULL CHECK (step IN ('address', 'confirmation')),
        interaction_id TEXT,
        confirmation_id TEXT,
        expires_at INTEGER,
        updated_at INTEGER NOT NULL
      ) STRICT;

CREATE TABLE model_daily_usage (
        day TEXT PRIMARY KEY,
        calls INTEGER NOT NULL CHECK (calls >= 0)
      ) STRICT;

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
      , return_bound INTEGER NOT NULL DEFAULT 0 CHECK (return_bound IN (0, 1))) STRICT;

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
      , manual_reason TEXT CHECK (manual_reason IN ('quality', 'other')), paused_handoff_id TEXT) STRICT;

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

CREATE TABLE production_feedback (
        id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL,
        reason TEXT NOT NULL CHECK (reason IN ('off_topic', 'incorrect', 'incomplete', 'unresolved', 'other')),
        response_status TEXT NOT NULL CHECK (response_status IN ('answered', 'insufficient_evidence', 'multi_policy')),
        release_version TEXT NOT NULL,
        trace_id TEXT
      ) STRICT;

CREATE TABLE production_feedback_review (
        feedback_id TEXT PRIMARY KEY REFERENCES production_feedback(id) ON DELETE CASCADE,
        state TEXT NOT NULL CHECK (state IN ('inconclusive', 'reproduced', 'verified')),
        cause TEXT NOT NULL,
        evidence TEXT NOT NULL
      ) STRICT;

INSERT INTO schema_migrations VALUES (1, '2026-12-27T04:41:42.127Z');

INSERT INTO schema_migrations VALUES (2, '2026-12-27T04:41:42.132Z');

INSERT INTO schema_migrations VALUES (3, '2026-12-27T04:41:42.135Z');

INSERT INTO schema_migrations VALUES (4, '2026-12-27T04:41:42.139Z');

INSERT INTO schema_migrations VALUES (5, '2026-12-27T04:41:42.142Z');

INSERT INTO schema_migrations VALUES (6, '2026-12-27T04:41:42.146Z');

INSERT INTO schema_migrations VALUES (7, '2026-12-27T04:41:42.148Z');

INSERT INTO schema_migrations VALUES (8, '2026-12-27T04:41:42.151Z');

INSERT INTO schema_migrations VALUES (9, '2026-12-27T04:41:42.155Z');

INSERT INTO schema_migrations VALUES (10, '2026-12-27T04:41:42.158Z');

INSERT INTO schema_migrations VALUES (11, '2026-12-27T04:41:42.161Z');

INSERT INTO schema_migrations VALUES (12, '2026-12-27T04:41:42.164Z');

INSERT INTO schema_migrations VALUES (13, '2026-12-27T04:41:42.168Z');

INSERT INTO schema_migrations VALUES (14, '2026-12-27T04:41:42.175Z');

INSERT INTO schema_migrations VALUES (15, '2026-12-27T04:41:42.177Z');

INSERT INTO demo_orders VALUES ('SC-T5XA32YHJQ27', 'visitor_7f1ccab8236ae2c359ec0166', '轻量通勤双肩包', '已签收', 1797040800000, 1797040800000);

INSERT INTO demo_orders VALUES ('SC-NA7QBSLABKPN', 'visitor_43e9c29271627a93256247b0', '轻量通勤双肩包', '已签收', 1797040800000, 1797040800000);

INSERT INTO demo_orders VALUES ('SC-3XK5GAZWCGU2', 'visitor_02ba44ae49592091257c8709', '轻量通勤双肩包', '已签收', 1797040800000, 1797040800000);

INSERT INTO demo_orders VALUES ('SC-JB6E5EPZ8FR4', 'visitor_57740cc9ac99839e88806ab6', '轻量通勤双肩包', '已签收', 1797040800000, 1797040800000);

INSERT INTO demo_orders VALUES ('SC-AWA6333C9WXF', 'visitor_d515227200ed60ef322cd337', '已下架的旧款合成商品', '已签收', 1797040800000, 1797040800000);

INSERT INTO demo_orders VALUES ('SC-PWET7CLRC8Q3', 'visitor_c488a84c1248469ec0a2f6fd', '轻量通勤双肩包', '已签收', 1797040800000, 1797040800000);

INSERT INTO demo_orders VALUES ('SC-NLD4V3U6P67M', 'visitor_2e3a4499b011904f06539993', '轻量通勤双肩包', '已签收', 1797040800000, 1797040800000);

INSERT INTO demo_orders VALUES ('SC-HRJ5E9EK5VWY', 'visitor_5b40751361a1908898ab7829', '轻量通勤双肩包', '已签收', 1797040800000, 1797040800000);

INSERT INTO demo_orders VALUES ('SC-7FJ38J9B8XGX', 'visitor_499b20a807eee1766f76e0d7', '轻量通勤双肩包', '已签收', 1797040800000, 1797040800000);

INSERT INTO demo_orders VALUES ('SC-HB6U7KDQ337A', 'visitor_4f1da46f476e2f3b92abd243', '轻量通勤双肩包', '已签收', 1797040800000, 1797040800000);

INSERT INTO demo_orders VALUES ('SC-5SL772MACPD9', 'visitor_119ed99521bc0b84b3e03c37', '轻量通勤双肩包', '已签收', 1797040800000, 1797040800000);

INSERT INTO demo_orders VALUES ('SC-FGTCLTJW5RG5', 'visitor_cba65c6155b1edc90c248c75', '轻量通勤双肩包', '已签收', 1797040800000, 1797040800000);

INSERT INTO demo_orders VALUES ('SC-EZXGFH8HAXS6', 'visitor_38132c21b6f6bf4b87b41fba', '轻量通勤双肩包', '已签收', 1797040800000, 1797040800000);

INSERT INTO demo_orders VALUES ('SC-XWPNP9WXJCY3', 'visitor_3705780e45832978f79aec7c', '轻量通勤双肩包', '已签收', 1797040800000, 1797040800000);

INSERT INTO demo_orders VALUES ('SC-EGH88XX7X3ZB', 'visitor_9b14dd0cff73c427e9a5892a', '轻量通勤双肩包', '已签收', 1797040800000, 1797040800000);

INSERT INTO demo_orders VALUES ('SC-Q7ZD7ASMLUQQ', 'visitor_0ac7257738391de3a8d12941', '轻量通勤双肩包', '已签收', 1797040800000, 1797040800000);

INSERT INTO demo_orders VALUES ('SC-K7W7BMR77UMD', 'visitor_5813e4b2996d9183ca0486bc', '轻量通勤双肩包', '已签收', 1797040800000, 1797040800000);

INSERT INTO demo_orders VALUES ('SC-A9DACGVCZZKQ', 'visitor_12f652326acb4ca69ae98f0e', '轻量通勤双肩包', '已签收', 1797040800000, 1797040800000);

INSERT INTO demo_orders VALUES ('SC-MK6ZFJ5LLMKG', 'visitor_472b0b67df65e96308f52c5c', '轻量通勤双肩包', '已签收', 1797040800000, 1797040800000);

INSERT INTO demo_orders VALUES ('SC-PPZGDRF4HNEE', 'visitor_8614fc961b0ae91f841cac0a', '轻量通勤双肩包', '已签收', 1797040800000, 1797040800000);

INSERT INTO demo_sessions VALUES ('94b92302042452fe45d8db77a92e0a4747b5bc88b3a324f3861f2f18285ec65b', 'visitor_7f1ccab8236ae2c359ec0166', 'SC-T5XA32YHJQ27', 0, 1797127200000, 1797040800000);

INSERT INTO demo_sessions VALUES ('cb44178bf8bc6fdde9ba0c1c438a92d9b6d5d159aff3f18fed3bff5eeaacc52f', 'visitor_43e9c29271627a93256247b0', 'SC-NA7QBSLABKPN', 0, 1797127200000, 1797040800000);

INSERT INTO demo_sessions VALUES ('758c3f37233b7e2556d70da1ef6488960ca87f5ede0f02ad87444c1758b58206', 'visitor_02ba44ae49592091257c8709', 'SC-3XK5GAZWCGU2', 1, 1797127200000, 1797040800000);

INSERT INTO demo_sessions VALUES ('328ab827da74051daa79158bdddc9f93af7608abb47aa8ccbb9580dca1d28d87', 'visitor_57740cc9ac99839e88806ab6', 'SC-JB6E5EPZ8FR4', 0, 1797040799999, 1797040800000);

INSERT INTO demo_sessions VALUES ('7af0eff72526b678cefc6eeb354106846f906796b8caff503e7850538c449725', 'visitor_d515227200ed60ef322cd337', 'SC-AWA6333C9WXF', 0, 1797127200000, 1797040800000);

INSERT INTO demo_sessions VALUES ('f2d2ae7357a012549ef4d2aead6aaa3945f5352b80c99b3eb9d576c4aa83d373', 'visitor_c488a84c1248469ec0a2f6fd', 'SC-PWET7CLRC8Q3', 0, 1797127200000, 1797040800000);

INSERT INTO demo_sessions VALUES ('69d3fde307ecec6579c119b420128be43d269ffa8c8e94db6fa8978f2f56e369', 'visitor_2e3a4499b011904f06539993', 'SC-NLD4V3U6P67M', 0, 1797127200000, 1797040800000);

INSERT INTO demo_sessions VALUES ('cf9580299af1a929da4fb51a3b1b1bb72937e73a6c21290b03336da7a0e027f2', 'visitor_5b40751361a1908898ab7829', 'SC-HRJ5E9EK5VWY', 0, 1797127200000, 1797040800000);

INSERT INTO demo_sessions VALUES ('3388d221a488a2332e07176e83064bc5d8e41081527966e1fff9edc5c5f1bfed', 'visitor_499b20a807eee1766f76e0d7', 'SC-7FJ38J9B8XGX', 0, 1797127200000, 1797040800000);

INSERT INTO demo_sessions VALUES ('aed93df917352aebd0aae0eb981a815a3c47ff886d5dcfa8b7cb39f58fa71f80', 'visitor_4f1da46f476e2f3b92abd243', 'SC-HB6U7KDQ337A', 0, 1797127200000, 1797040800000);

INSERT INTO demo_sessions VALUES ('81258c6204f428e6496a0bd2d1aa049b4c7033a831ed352e25c93d3efac6a263', 'visitor_119ed99521bc0b84b3e03c37', 'SC-5SL772MACPD9', 0, 1797127200000, 1797040800000);

INSERT INTO demo_sessions VALUES ('dc77473aec90b1e9f9d48fb67f126044fd86850b0b32fec523a46729d6af6a91', 'visitor_cba65c6155b1edc90c248c75', 'SC-FGTCLTJW5RG5', 0, 1797127200000, 1797040800000);

INSERT INTO demo_sessions VALUES ('7aa2e2a54ce6e70b87c8229e3ed8a5221c1262eea35a0c875f019ba9e117a872', 'visitor_38132c21b6f6bf4b87b41fba', 'SC-EZXGFH8HAXS6', 0, 1797127200000, 1797040800000);

INSERT INTO demo_sessions VALUES ('249d3b8df5d339db9596241c139ba3e37e16549cc33a919949819a5c4cb5f189', 'visitor_3705780e45832978f79aec7c', 'SC-XWPNP9WXJCY3', 0, 1797127200000, 1797040800000);

INSERT INTO demo_sessions VALUES ('4f411fc4f64d1612a2e36f82612229ec57c0dd84d593ebbc293a35724314a287', 'visitor_9b14dd0cff73c427e9a5892a', 'SC-EGH88XX7X3ZB', 0, 1797127200000, 1797040800000);

INSERT INTO demo_sessions VALUES ('0cf3e8aa2aa353a0a11b3f56fe45566c88100bf7d02148aa00111781efca05f5', 'visitor_0ac7257738391de3a8d12941', 'SC-Q7ZD7ASMLUQQ', 0, 1797127200000, 1797040800000);

INSERT INTO demo_sessions VALUES ('d31678811796f7560419d3c30418fd2721786a47cc4015ab1edb812751d29313', 'visitor_5813e4b2996d9183ca0486bc', 'SC-K7W7BMR77UMD', 0, 1797127200000, 1797040800000);

INSERT INTO demo_sessions VALUES ('d59176b620b8e611d9e1d686bba9ffe4be4563df1a3e1a2e4ed1a90687a8746c', 'visitor_12f652326acb4ca69ae98f0e', 'SC-A9DACGVCZZKQ', 0, 1797127200000, 1797040800000);

INSERT INTO demo_sessions VALUES ('717d422f7791f272ea7a4e66c9d4a61fc907dd333abb865ba2e7dd5b3e79f6e9', 'visitor_472b0b67df65e96308f52c5c', 'SC-MK6ZFJ5LLMKG', 0, 1797127200000, 1797040800000);

INSERT INTO demo_sessions VALUES ('1158a495de3302a11809f77f3ab3f88b9af850b5fa00e839525b7f856898c819', 'visitor_8614fc961b0ae91f841cac0a', 'SC-PPZGDRF4HNEE', 0, 1797127200000, 1797040800000);

INSERT INTO exchange_summaries VALUES ('euRdVy3zPYD43EGbcJ3ssXKj', 'f2d2ae7357a012549ef4d2aead6aaa3945f5352b80c99b3eb9d576c4aa83d373', 'visitor_c488a84c1248469ec0a2f6fd', 'SC-PWET7CLRC8Q3', 'quality', 1, 1, 1, 1, 1797040800000, 1797041400000, NULL, 1797040800000, NULL, NULL);

INSERT INTO exchange_summaries VALUES ('b2kYlUMK5D4DPkYcWajo-RaM', '69d3fde307ecec6579c119b420128be43d269ffa8c8e94db6fa8978f2f56e369', 'visitor_2e3a4499b011904f06539993', 'SC-NLD4V3U6P67M', 'quality', 1, 1, 1, 1, 1797040800000, 1797041400000, NULL, NULL, NULL, NULL);

INSERT INTO exchange_summaries VALUES ('wxOwRg1_Da5QKFdUqcmnkwnw', 'aed93df917352aebd0aae0eb981a815a3c47ff886d5dcfa8b7cb39f58fa71f80', 'visitor_4f1da46f476e2f3b92abd243', 'SC-HB6U7KDQ337A', 'quality', 1, 1, 1, 1, 1797040800000, 1797041400000, NULL, NULL, 'flow_183VEX6OZpF9', NULL);

INSERT INTO exchange_summaries VALUES ('A_lZKplk8QsaekyPeDebRp47', '717d422f7791f272ea7a4e66c9d4a61fc907dd333abb865ba2e7dd5b3e79f6e9', 'visitor_472b0b67df65e96308f52c5c', 'SC-MK6ZFJ5LLMKG', 'quality', 1, 1, 1, 1, 1797040800000, 1797041400000, NULL, 1797040800000, NULL, NULL);

INSERT INTO exchange_applications VALUES ('EX-VBLQLF6N83LG', 'euRdVy3zPYD43EGbcJ3ssXKj', 'visitor_c488a84c1248469ec0a2f6fd', 'SC-PWET7CLRC8Q3', 'quality', 'submitted', 1797040800000, NULL);

INSERT INTO exchange_applications VALUES ('EX-LEGACYDUAL12', 'A_lZKplk8QsaekyPeDebRp47', 'visitor_472b0b67df65e96308f52c5c', 'SC-MK6ZFJ5LLMKG', 'quality', 'submitted', 1797040800000, NULL);

INSERT INTO exchange_flows VALUES ('visitor_5b40751361a1908898ab7829', 'SC-HRJ5E9EK5VWY', 'reason', NULL, 0, 0, 0, 0, NULL, NULL, 1797040800000, '_kKtC0JTD14p', 'flow_TyWOhbPq6q3r', NULL);

INSERT INTO exchange_flows VALUES ('visitor_499b20a807eee1766f76e0d7', 'SC-7FJ38J9B8XGX', 'declaration', 'quality', 0, 0, 0, 0, NULL, NULL, 1797040800000, 'WV82y3y8Icp6', 'flow_daclFBYsddJe', NULL);

INSERT INTO exchange_flows VALUES ('visitor_4f1da46f476e2f3b92abd243', 'SC-HB6U7KDQ337A', 'confirmation', 'quality', 1, 1, 1, 1, 'wxOwRg1_Da5QKFdUqcmnkwnw', 1797041400000, 1797040800000, 'HuH5TjLYGyPK', 'flow_183VEX6OZpF9', NULL);

INSERT INTO shipping_orders VALUES ('SC-XK2F3XD7ZY2E', 'visitor_7f1ccab8236ae2c359ec0166', '轻量通勤居家收纳套装', '待发货', '{"recipient":"李梅","phone":"13900000000","region":"北京市朝阳区","detail":"建国路 88 号"}', 1797040800000);

INSERT INTO shipping_orders VALUES ('SC-G692THEEZ4TJ', 'visitor_43e9c29271627a93256247b0', '轻量通勤居家收纳套装', '待发货', '{"recipient":"李梅","phone":"13900000000","region":"北京市朝阳区","detail":"建国路 88 号"}', 1797040800000);

INSERT INTO shipping_orders VALUES ('SC-MR9YCQML23CX', 'visitor_02ba44ae49592091257c8709', '轻量通勤居家收纳套装', '待发货', '{"recipient":"李梅","phone":"13900000000","region":"北京市朝阳区","detail":"建国路 88 号"}', 1797040800000);

INSERT INTO shipping_orders VALUES ('SC-AJJMYC2GFEDD', 'visitor_119ed99521bc0b84b3e03c37', '轻量通勤居家收纳套装', '待发货', '{"recipient":"张三","phone":"13812345678","region":"上海市浦东新区","detail":"世纪大道100号"}', 1797040800000);

INSERT INTO address_summaries VALUES ('fSUOcOpcBEzy3SocXJE4ElJ9', '81258c6204f428e6496a0bd2d1aa049b4c7033a831ed352e25c93d3efac6a263', 'visitor_119ed99521bc0b84b3e03c37', 'SC-AJJMYC2GFEDD', '{"recipient":"张三","phone":"13812345678","region":"上海市浦东新区","detail":"世纪大道100号"}', 1797040800000, 1797041400000, NULL, 1797040800000);

INSERT INTO address_changes VALUES ('AD-TEZBNNCF7ECH', 'fSUOcOpcBEzy3SocXJE4ElJ9', 'visitor_119ed99521bc0b84b3e03c37', 'SC-AJJMYC2GFEDD', '{"recipient":"张三","phone":"13812345678","region":"上海市浦东新区","detail":"世纪大道100号"}', 'submitted', 1797040800000);

INSERT INTO handoff_tickets VALUES ('HT-81fa538ebbf894827b2e6e9e', 'visitor_7f1ccab8236ae2c359ec0166', 'SC-T5XA32YHJQ27', 'waiting', NULL, 1797040800000, NULL, NULL, NULL, NULL, NULL, 0);

INSERT INTO handoff_tickets VALUES ('HT-1513909534801d877ca69f70', 'visitor_cba65c6155b1edc90c248c75', 'SC-FGTCLTJW5RG5', 'closed', 'demo_completed', 1797040800000, 1797040800000, 1797040800000, NULL, NULL, NULL, 0);

INSERT INTO handoff_tickets VALUES ('HT-2a9b330034e155fbd30ee807', 'visitor_8614fc961b0ae91f841cac0a', 'SC-PPZGDRF4HNEE', 'in_progress', NULL, 1797040800000, 1797040800000, NULL, NULL, 'confirmation', 'd158b80a822465ec1045707b524db5b75e0496a3e74555ab91583499191f7361', 1);

INSERT INTO handoff_messages VALUES ('069d5aeb-4f3c-4eef-9ada-5d9cf816b416', 'HT-1513909534801d877ca69f70', 'customer', 'commerce-parent-history-fixture', '这是升级前保存的演示工单消息。', 3, 1797040800000);

INSERT INTO handoff_messages VALUES ('de01d889-1412-48f3-acbb-9d2d226f8707', 'HT-2a9b330034e155fbd30ee807', 'customer', 'commerce-parent-fixture', '升级前合成会话消息。', 3, 1797040800000);

INSERT INTO handoff_events VALUES ('visitor_7f1ccab8236ae2c359ec0166', 1, 'HT-81fa538ebbf894827b2e6e9e', '{"ticketId":"HT-81fa538ebbf894827b2e6e9e","state":"waiting","closeReason":null,"createdAt":1797040800000,"claimedAt":null,"closedAt":null,"flowKind":null,"flowStep":null}', NULL);

INSERT INTO handoff_events VALUES ('visitor_cba65c6155b1edc90c248c75', 1, 'HT-1513909534801d877ca69f70', '{"ticketId":"HT-1513909534801d877ca69f70","state":"waiting","closeReason":null,"createdAt":1797040800000,"claimedAt":null,"closedAt":null,"flowKind":null,"flowStep":null}', NULL);

INSERT INTO handoff_events VALUES ('visitor_cba65c6155b1edc90c248c75', 2, 'HT-1513909534801d877ca69f70', '{"ticketId":"HT-1513909534801d877ca69f70","state":"in_progress","closeReason":null,"createdAt":1797040800000,"claimedAt":1797040800000,"closedAt":null,"flowKind":null,"flowStep":null}', NULL);

INSERT INTO handoff_events VALUES ('visitor_cba65c6155b1edc90c248c75', 3, 'HT-1513909534801d877ca69f70', NULL, '069d5aeb-4f3c-4eef-9ada-5d9cf816b416');

INSERT INTO handoff_events VALUES ('visitor_cba65c6155b1edc90c248c75', 4, 'HT-1513909534801d877ca69f70', '{"ticketId":"HT-1513909534801d877ca69f70","state":"closed","closeReason":"demo_completed","createdAt":1797040800000,"claimedAt":1797040800000,"closedAt":1797040800000,"flowKind":null,"flowStep":null}', NULL);

INSERT INTO handoff_events VALUES ('visitor_8614fc961b0ae91f841cac0a', 1, 'HT-2a9b330034e155fbd30ee807', '{"ticketId":"HT-2a9b330034e155fbd30ee807","state":"waiting","closeReason":null,"createdAt":1797040800000,"claimedAt":null,"closedAt":null,"flowKind":"return","flowStep":"confirmation"}', NULL);

INSERT INTO handoff_events VALUES ('visitor_8614fc961b0ae91f841cac0a', 2, 'HT-2a9b330034e155fbd30ee807', '{"ticketId":"HT-2a9b330034e155fbd30ee807","state":"in_progress","closeReason":null,"createdAt":1797040800000,"claimedAt":1797040800000,"closedAt":null,"flowKind":"return","flowStep":"confirmation"}', NULL);

INSERT INTO handoff_events VALUES ('visitor_8614fc961b0ae91f841cac0a', 3, 'HT-2a9b330034e155fbd30ee807', NULL, 'de01d889-1412-48f3-acbb-9d2d226f8707');

INSERT INTO return_flows VALUES ('visitor_38132c21b6f6bf4b87b41fba', 'SC-EZXGFH8HAXS6', 'confirmation', 'aac7fea5-dfe7-4a26-9f09-2e5d6cda0cf9', 'no_reason', 'complete', '7aa2e2a54ce6e70b87c8229e3ed8a5221c1262eea35a0c875f019ba9e117a872', '7bd575d8-f0ab-4557-bc23-4ef8ceed37ec', 1797041400000, 1797040800000, NULL, NULL);

INSERT INTO return_flows VALUES ('visitor_3705780e45832978f79aec7c', 'SC-XWPNP9WXJCY3', 'order', 'cae7d980-a48a-488c-ab4f-4223177e29ce', NULL, NULL, NULL, NULL, NULL, 1797040800000, NULL, NULL);

INSERT INTO return_flows VALUES ('visitor_9b14dd0cff73c427e9a5892a', 'SC-EGH88XX7X3ZB', 'reason', '6323e9ad-65b3-4504-8539-e3f906c5ea28', NULL, NULL, NULL, NULL, NULL, 1797040800000, NULL, NULL);

INSERT INTO return_flows VALUES ('visitor_0ac7257738391de3a8d12941', 'SC-Q7ZD7ASMLUQQ', 'declaration', '821a7e1f-b601-40f4-bb11-226336764e1c', 'no_reason', NULL, NULL, NULL, NULL, 1797040800000, NULL, NULL);

INSERT INTO return_flows VALUES ('visitor_5813e4b2996d9183ca0486bc', 'SC-K7W7BMR77UMD', 'confirmation', '9465924d-f847-4a1d-9c0a-ec44f02195bc', 'no_reason', 'complete', 'd31678811796f7560419d3c30418fd2721786a47cc4015ab1edb812751d29313', 'a6821942-83cb-4725-8c64-2cdabbe1ef93', 1797041400000, 1797040800000, NULL, NULL);

INSERT INTO return_flows VALUES ('visitor_8614fc961b0ae91f841cac0a', 'SC-PPZGDRF4HNEE', 'confirmation', '3f7e0078-e015-4bae-85ff-0fc091d74fef', 'no_reason', 'complete', '1158a495de3302a11809f77f3ab3f88b9af850b5fa00e839525b7f856898c819', 'ac2f4902-3380-49eb-9986-8cb9da3b3047', 1797041400000, 1797040800000, NULL, 'HT-2a9b330034e155fbd30ee807');

INSERT INTO return_authorizations VALUES ('e573c3cb-6b93-406d-93d8-b06ebccc8bfd', 'a6821942-83cb-4725-8c64-2cdabbe1ef93', 'visitor_5813e4b2996d9183ca0486bc', 'SC-K7W7BMR77UMD', 'd31678811796f7560419d3c30418fd2721786a47cc4015ab1edb812751d29313', 'no_reason', 'complete', 1797041400000, '5de2f1a7d7a1bb12ca6cdcb48341199e51f53c33dc049d6bd9eb6f5f79e7da10');

INSERT INTO return_authorizations VALUES ('c0b8670a-28fb-4f6b-93bb-32f65f0e371f', '180aa42b-cf23-45e7-9e34-eb45646e3358', 'visitor_12f652326acb4ca69ae98f0e', 'SC-A9DACGVCZZKQ', 'd59176b620b8e611d9e1d686bba9ffe4be4563df1a3e1a2e4ed1a90687a8746c', 'no_reason', 'complete', 1797041400000, '84e3a9cc3047320b255013893c6e58500a9373c72a3b516bfe35455e8ec3449e');

INSERT INTO return_authorizations VALUES ('d11dd485-e487-4d53-aeb0-8073290a6e40', '9044487b-7d19-48c5-85c5-c62a1067b038', 'visitor_472b0b67df65e96308f52c5c', 'SC-MK6ZFJ5LLMKG', '717d422f7791f272ea7a4e66c9d4a61fc907dd333abb865ba2e7dd5b3e79f6e9', 'no_reason', 'complete', 1797041400000, 'f3cd721584218e209a8470201c7b21fed6df2a820f30586571276d7878b0b449');

INSERT INTO return_applications VALUES ('RT-0168BD619541214C44', 'c0b8670a-28fb-4f6b-93bb-32f65f0e371f', 'visitor_12f652326acb4ca69ae98f0e', 'SC-A9DACGVCZZKQ', 'submitted', 1797040800000);

INSERT INTO return_applications VALUES ('RT-7BEE0C5DF2EA98730A', 'd11dd485-e487-4d53-aeb0-8073290a6e40', 'visitor_472b0b67df65e96308f52c5c', 'SC-MK6ZFJ5LLMKG', 'submitted', 1797040800000);

CREATE INDEX idx_demo_sessions_expires_at ON demo_sessions(expires_at);

CREATE INDEX idx_exchange_summaries_order_id ON exchange_summaries(order_id);

CREATE UNIQUE INDEX idx_handoff_open_visitor ON handoff_tickets(visitor_id)
        WHERE state IN ('waiting', 'in_progress');

CREATE INDEX idx_handoff_visitor_created ON handoff_tickets(visitor_id, created_at DESC);

CREATE INDEX idx_handoff_events_ticket ON handoff_events(ticket_id);

CREATE INDEX idx_handoff_events_message ON handoff_events(message_id);

CREATE INDEX production_feedback_created_idx ON production_feedback(created_at, id);

CREATE TRIGGER handoff_guard_exchange_flows_insert
  BEFORE INSERT ON exchange_flows
  WHEN EXISTS (SELECT 1 FROM handoff_tickets WHERE visitor_id = NEW.visitor_id AND state IN ('waiting', 'in_progress'))
  BEGIN SELECT RAISE(ABORT, 'handoff_active'); END;

CREATE TRIGGER handoff_guard_exchange_flows_update
  BEFORE UPDATE ON exchange_flows
  WHEN EXISTS (SELECT 1 FROM handoff_tickets WHERE visitor_id = NEW.visitor_id AND state IN ('waiting', 'in_progress'))
  BEGIN SELECT RAISE(ABORT, 'handoff_active'); END;

CREATE TRIGGER handoff_guard_address_flows_insert
  BEFORE INSERT ON address_flows
  WHEN EXISTS (SELECT 1 FROM handoff_tickets WHERE visitor_id = NEW.visitor_id AND state IN ('waiting', 'in_progress'))
  BEGIN SELECT RAISE(ABORT, 'handoff_active'); END;

CREATE TRIGGER handoff_guard_address_flows_update
  BEFORE UPDATE ON address_flows
  WHEN EXISTS (SELECT 1 FROM handoff_tickets WHERE visitor_id = NEW.visitor_id AND state IN ('waiting', 'in_progress'))
  BEGIN SELECT RAISE(ABORT, 'handoff_active'); END;

CREATE TRIGGER handoff_guard_exchange_summaries_insert
  BEFORE INSERT ON exchange_summaries
  WHEN EXISTS (SELECT 1 FROM handoff_tickets WHERE visitor_id = NEW.visitor_id AND state IN ('waiting', 'in_progress'))
  BEGIN SELECT RAISE(ABORT, 'handoff_active'); END;

CREATE TRIGGER handoff_guard_exchange_summaries_update
  BEFORE UPDATE ON exchange_summaries
  WHEN EXISTS (SELECT 1 FROM handoff_tickets WHERE visitor_id = NEW.visitor_id AND state IN ('waiting', 'in_progress'))
  BEGIN SELECT RAISE(ABORT, 'handoff_active'); END;

CREATE TRIGGER handoff_guard_address_summaries_insert
  BEFORE INSERT ON address_summaries
  WHEN EXISTS (SELECT 1 FROM handoff_tickets WHERE visitor_id = NEW.visitor_id AND state IN ('waiting', 'in_progress'))
  BEGIN SELECT RAISE(ABORT, 'handoff_active'); END;

CREATE TRIGGER handoff_guard_address_summaries_update
  BEFORE UPDATE ON address_summaries
  WHEN EXISTS (SELECT 1 FROM handoff_tickets WHERE visitor_id = NEW.visitor_id AND state IN ('waiting', 'in_progress'))
  BEGIN SELECT RAISE(ABORT, 'handoff_active'); END;

CREATE TRIGGER handoff_guard_exchange_applications_insert
  BEFORE INSERT ON exchange_applications
  WHEN EXISTS (SELECT 1 FROM handoff_tickets WHERE visitor_id = NEW.visitor_id AND state IN ('waiting', 'in_progress'))
  BEGIN SELECT RAISE(ABORT, 'handoff_active'); END;

CREATE TRIGGER handoff_guard_exchange_applications_update
  BEFORE UPDATE ON exchange_applications
  WHEN EXISTS (SELECT 1 FROM handoff_tickets WHERE visitor_id = NEW.visitor_id AND state IN ('waiting', 'in_progress'))
  BEGIN SELECT RAISE(ABORT, 'handoff_active'); END;

CREATE TRIGGER handoff_guard_address_changes_insert
  BEFORE INSERT ON address_changes
  WHEN EXISTS (SELECT 1 FROM handoff_tickets WHERE visitor_id = NEW.visitor_id AND state IN ('waiting', 'in_progress'))
  BEGIN SELECT RAISE(ABORT, 'handoff_active'); END;

CREATE TRIGGER handoff_guard_address_changes_update
  BEFORE UPDATE ON address_changes
  WHEN EXISTS (SELECT 1 FROM handoff_tickets WHERE visitor_id = NEW.visitor_id AND state IN ('waiting', 'in_progress'))
  BEGIN SELECT RAISE(ABORT, 'handoff_active'); END;

CREATE TRIGGER handoff_guard_exchange_flows_delete BEFORE DELETE ON exchange_flows
  WHEN EXISTS (SELECT 1 FROM handoff_tickets WHERE visitor_id = OLD.visitor_id AND state IN ('waiting', 'in_progress'))
    AND EXISTS (SELECT 1 FROM demo_orders WHERE order_id = OLD.order_id)
  BEGIN SELECT RAISE(ABORT, 'handoff_active'); END;

CREATE TRIGGER handoff_guard_address_flows_delete BEFORE DELETE ON address_flows
  WHEN EXISTS (SELECT 1 FROM handoff_tickets WHERE visitor_id = OLD.visitor_id AND state IN ('waiting', 'in_progress'))
    AND EXISTS (SELECT 1 FROM shipping_orders WHERE order_id = OLD.order_id)
  BEGIN SELECT RAISE(ABORT, 'handoff_active'); END;

CREATE TRIGGER handoff_guard_shipping_address BEFORE UPDATE OF address ON shipping_orders
  WHEN EXISTS (SELECT 1 FROM handoff_tickets WHERE visitor_id = NEW.visitor_id AND state IN ('waiting', 'in_progress'))
  BEGIN SELECT RAISE(ABORT, 'handoff_active'); END;

CREATE TRIGGER handoff_guard_return_flows_insert
        BEFORE INSERT ON return_flows
        WHEN EXISTS (
          SELECT 1 FROM handoff_tickets WHERE visitor_id = NEW.visitor_id AND state IN ('waiting', 'in_progress')
        )
        BEGIN SELECT RAISE(ABORT, 'handoff_active'); END;

CREATE TRIGGER handoff_guard_return_flows_update
        BEFORE UPDATE ON return_flows
        WHEN EXISTS (
          SELECT 1 FROM handoff_tickets WHERE visitor_id = NEW.visitor_id AND state IN ('waiting', 'in_progress')
        )
        BEGIN SELECT RAISE(ABORT, 'handoff_active'); END;

CREATE TRIGGER handoff_guard_return_flows_delete BEFORE DELETE ON return_flows
      WHEN EXISTS (
        SELECT 1 FROM handoff_tickets WHERE visitor_id = OLD.visitor_id AND state IN ('waiting', 'in_progress')
      ) AND EXISTS (SELECT 1 FROM demo_orders WHERE order_id = OLD.order_id)
      BEGIN SELECT RAISE(ABORT, 'handoff_active'); END;
