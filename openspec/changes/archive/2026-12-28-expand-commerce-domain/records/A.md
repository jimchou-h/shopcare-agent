# 票 A · 多笔演示订单与 SQLite 迁移

开发对照父版 `6af737c`。规划对照 `2c40861` 到父版之间变动集中在向量库和应用装配，订单仓储、查单协议、售后确认与数据库结构保持同一基线。候选为本地工作树。业务时钟固定，Node 24.9.0、pnpm 10.28.2，测试使用合成访客、真实 SQLite 文件、回环 MCP 和固定模型替身。

## 父版取证

- 改动前运行八个文件，共 59/59 通过。范围为 `orders.api`、`order-persistence.api`、`order-mcp.api`、`exchange-persistence.api`、`return-mcp-migration.api`、`return-recovery-fault.api`、`return-handoff.api`、`return-confirm.api`。
- 从 `git archive 6af737c` 提取的独立父版源码执行[采集脚本](../../../../../tests/support/generate-commerce-parent-fixture.ts)。固定在 2026-12-12 10:00（Asia/Shanghai），通过领取、缺单号及补号、售后预览与确认、改址及人工工单 HTTP 入口留下 v15 快照。确定性单号读取和越权对照合计三次真实只读 MCP，分类为零。带单号人工诉求一次分类且单号已遮盖，未增加读 MCP，生成总计零。退货写入尝试三次，分别为工具调用前故障、工具已写入后丢响应及成功响应。退换货双历史记录、过期会话与无现行 SKU 的旧商品为注明的合成数据调整。
- 复用文件为 [SQL 快照](../../../../../tests/fixtures/commerce/parent-v15.sql)、[观测及标识](../../../../../tests/fixtures/commerce/parent-v15.json)和[测试装入入口](../../../../../tests/support/commerce-parent.ts)。冻结 SQL 的 SHA-256 为 `C457B05733E108CEB548F4582003F6F86D16FAF1546CF6CCDFF6F5F65E3C4856`。运行采集脚本时传入新建的本机夹具目录，使用仓库测试的进程级网络守卫。标识在重新采集时重新随机生成，测试从同次采集的 JSON 读取。

## 候选结果

| AC | 入口、断言和结果 |
| --- | --- |
| A1 | [SQLite 持久化](../../../../../tests/order-persistence.api.test.ts)覆盖有效 Cookie 三次并发领取、重启回读、后领的访客独立、过期后的旧令牌拒绝、整组订单及活动人工工单等依赖回收。正常每组 3 单、4 明细、1 会话、1 领取标记。模拟订单号唯一约束冲突和写会话前中断分别返回 503、四表均为零，解除故障后每组数量恢复。 |
| A1 | [真实 MCP](../../../../../tests/order-mcp.api.test.ts)核对 P、N、H 逐单返回，P 卡片兼容字段不变，N 返回两个独立明细，H 为历史购买。另一访客查三笔本人单号与查不存在单号一致，模型生成零次。先在候选改造前复现只有一笔订单，实施后同一测试通过。 |
| A2 | [v10/v15 旧卷](../../../../../tests/return-mcp-migration.api.test.ts)由 MCP 先启动迁移，二次启动版本和时间一致。逐表核对迁移前后行数、旧会话有效期／待补／签收时间、全部旧售后行的历史明细、原退货指纹和完成申请。新目录改名后，旧查单仍显示购买时名称。通过实际查单和退货回执入口读同一历史订单的双记录，暂停工单的原确认和触发器仍可用。未落单旧授权标记撤销，已完成记录保留原绑定。悬空操作、错归属和重建中断三组均回滚版本、表结构及既有行。 |

主要实现为[领取事务](../../../../../src/server/demo-session/repository.ts)、[共用访客订单读取](../../../../../src/server/orders/read-store.ts)、[迁移 16](../../../../../src/server/db/commerce-migration.ts)和[只读 MCP 投影](../../../../../src/server/orders-mcp/store.ts)。升级、旧卷备份和同版启动边界见[操作指南](../../../../../docs/operations.md#订单明细迁移与版本边界)。

订单持久化、真实 MCP、MCP 隔离、MCP 故障恢复与旧卷迁移五个文件共 23/23 通过。`openspec validate expand-commerce-domain --strict` 与 `git diff --check` 通过。C 接齐换货写入口后，含既有换货混合路径的 `orders.api` 复验 28/28。未提交旧确认、已写入重试的完整 HTTP 行为由 C2、D2 取证。整合全检与两轮独立验收另在当前 Change 记录。
