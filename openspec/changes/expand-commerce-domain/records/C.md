# 票 C · 换货绑定已选订单明细

开发对照父版 `6af737c`，沿用 [A 票旧版取证](A.md)。候选为本地工作树。使用固定业务时钟、合成访客和真实 SQLite；商品咨询仅使用已注入的分类和生成替身。

| AC | 本地结果与证据 |
| --- | --- |
| C1 | [咨询与人工接续](../../../../tests/conversation-memory-flow.api.test.ts)从 L1 的本人购买记录选 N1。选 L1 Pro 的动作被办理冲突拒绝，刷新后的摘要仍绑定 N1，文本确认无写入，人工接待期间首次确认返回 409。结单后恢复原摘要。同源确认返回 N1 回执，最终申请表只写 N1。 |
| C1 | [预览和确认 API](../../../../tests/exchange.api.test.ts)同时核对旧 P 无 `itemId` 可预览、N 缺明细需选择、跨单与跨访客输入和未知明细得到同类拒绝、跨来源确认拒绝。N1 与 N2 各提交一笔，按单号回读按明细返回两条回执。[组件](../../../../tests/exchange-chat.web.test.tsx)核对步骤、摘要及成功回执都显示同一商品名和行号。 |
| C2 | [取消、重选与并发](../../../../tests/conversation-memory-flow.api.test.ts)另用同场景取消 N1 再选 N2，提交旧确认后申请表仍为空，两个同源 N2 确认得到同一回执，最终仅有一条 N2 申请。旧合同保留资格变化后拒绝且零写入的断言。 |
| C2 | [真实写锁](../../../../tests/task-confirm-clock.test.ts)让另一 SQLite 连接保持写事务，确认在摘要到期前到达、取得锁后恰逢到期，返回 `expired`，申请为空且摘要未消费。重核后同一明细可成功。 |
| C2 | [父版确认与回执](../../../../tests/exchange-persistence.api.test.ts)读回已完成的旧确认、原编号及 P 历史明细。未提交旧确认返回失效，跨访客只返回不可用。恢复原草稿保留历史明细、原因与已采集的申报，复核后获得新确认，申请数仅从两笔增至三笔。 |

实现入口为[换货流程](../../../../src/server/exchange/flow.ts)、[预览与确认](../../../../src/server/exchange/route.ts)、[事务仓储](../../../../src/server/exchange/store.ts)和[人工接续](../../../../src/server/handoff/handoff-store.ts)。旧摘要仍可用原编号读取已完成的结果。新申请按具体明细保存，首写须匹配有效会话、当前行与受理资格。预览阶段的申报、摘要写入及推进确认步骤同事务完成。

五个换货与查单回归文件 228/228 通过，包含 `exchange-form-vs-chat.verification`、`exchange.api`、`exchange-flow.api`、`exchange-chat.api` 和 `orders.api`。人工接待 9/9、换货持久化 7/7、换货网页组件 38/38、C 新购买与接续断言 2/2、独立连接持锁断言 1/1。完整跨服务互斥与剩余退货回归由 D 和整合候选取证。
