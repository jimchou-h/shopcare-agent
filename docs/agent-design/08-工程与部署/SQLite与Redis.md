# SQLite 与 Redis

🟢 已实现 · 核对日期 2026-12-21 · [返回目录](../README.md)

> 判断数据放哪里，先问一句“这份数据丢了，能不能从别处安全地重新算出来？”政策答案可以重新生成，顾客昨天提交的申请必须能查回来。

## 解决什么问题

顾客先问退货期限，接着提交申请。服务重启后，他又问“刚才办好了吗？”系统可能已经忘了上一轮谈的型号，却仍能在会话有效、归属匹配时查到申请。原因在于这几份数据的生命周期不同。

## 基础原理

| 数据 | 当前保存位置 | 丢失或不可用时的影响 |
| --- | --- | --- |
| 订单、会话、办理摘要、申请与回执关联 | SQLite | 无法可靠确认原操作结果，不能猜测成功或重新创建 |
| 已审核范围内的公开政策答复 | 可选 Redis | 少一次复用机会，回到正常回答路径 |
| 当前页面正在谈的商品或政策 | 有容量上限的进程内存 | 可能要重新提供型号，办理对象不随之切换 |
| 政策条款和商品原始资料 | 镜像随附的 content 文件 | 缓存不能代替源资料，换版要重新核对适用性 |

[记忆决策](../../adr/0001-page-scoped-conversation-memory.md)解释了为什么短期焦点按页面隔离。把所有“会话相关数据”都塞进 Redis，会把咨询便利性和业务正确性绑在一次缓存故障上。

## 项目当前实现

### 读懂 SQLite 初始化里的三个设置

[打开数据库](../../../src/server/db/database.ts#L19)时，只读连接会提前返回。普通可写连接进行以下设置，并执行[版本迁移](../../../src/server/db/migrations.ts)。

| 设置 | 通俗解释 | 仍然要防什么 |
| --- | --- | --- |
| `busy_timeout = 2000` | 遇到锁占用时允许有限等待，约两秒 | 等到锁时，原先有效的确认可能已过期 |
| `foreign_keys = ON` | 执行表之间声明的约束和级联清理 | 只有明确声明级联关系的数据才会随之清理 |
| 文件库使用 `journal_mode = WAL` | 写入先记入预写日志，读者通常还能读取已有快照 | 同一时刻写事务仍要排队，不能假设多个进程可随意并行修改 |

退货的[流程存储](../../../src/server/returns/store.ts)处理办理进度，[提交存储](../../../src/server/returns/submission-store.ts)的 `submit`处理实际写入。[换货存储](../../../src/server/exchange/store.ts)有自己的确认逻辑。遇到“能恢复卡片却找不到申请”，要分开查这两类记录。

### Redis 到底缓存了什么？

[答案缓存规则](../../../src/server/chat/answer-cache.ts#L207)决定什么可以共享。[Redis 适配器](../../../src/server/chat/redis-answer-cache.ts#L51)负责读写，设置 `PX` 表示按毫秒过期。业务层还要核对当前语料和出处有效性。TTL 限制最长保存时间，不能替代当前权限和政策检查。

## 执行流程

```mermaid
flowchart TD
    A[用户请求] --> B{请求类型}
    B -->|符合复用条件的政策咨询| C{缓存有效且出处可用？}
    C -->|是| D[返回公开答复]
    C -->|否| E[正常检索与生成]
    E --> F[只缓存通过检查的结果]
    B -->|退货确认| G[核验授权与原会话]
    G --> H{同一操作已有申请？}
    H -->|有| I[返回原编号]
    H -->|无| J[在写事务内核对资格和时效再提交]
```

图中省略了审核直答和其他入口。退货分支的已有申请查询也在写事务内完成。Redis 不参与判断一笔申请是否已成功。

## 技术选型与取舍

**为什么不直接用 Redis 防重复提交？** 假设先在 Redis 标记“已处理”，随后写库失败，后续请求就可能被误挡。反过来，先写库后补缓存，若两步之间断电，重试又可能重复写。项目把可回读的申请与操作绑定放在同一数据库事务里，减少跨存储协调。

**什么时候考虑换数据库？** 先测写锁等待、提交尾延迟和失败率，再看是否需要跨主机写入与故障切换。Redis 增加读缓存能力，无法消除 SQLite 的写锁竞争。

## 踩过的坑

| 故障演练 | 应检验的结果 | 本地证据 |
| --- | --- | --- |
| MCP 比应用先启动，挂载旧版数据卷 | 升级 v10 数据卷后保留原订单、换货回执、改址和历史工单 | [迁移测试](../../../tests/return-mcp-migration.api.test.ts) |
| 工具已经写入，响应丢失 | 原有效会话到第八天、重启后仍能找到唯一回执 | [丢包恢复](../../../tests/return-recovery-fault.api.test.ts) |
| 缓存载荷损坏或读取故障 | 不复用错误结果，普通咨询继续处理 | [冷热缓存对照](../../../tests/answer-cache.api.test.ts#L293) |

这三类用例都在本轮本地验证中通过。恢复旧回执不代表到第八天还能新办。缓存测试使用可控替身，真实 Redis 的网络访问是另一项验证。

## 局限与演进方向

[Compose 配置](../../../docker-compose.yml)将 SQLite 放在共享命名卷中，缓存服务则关闭了快照和追加日志。重建容器时保留卷只能解决数据延续，不能代替备份。启用 WAL 时还要考虑尚未合并回主文件的提交，实际恢复方案需要单独演练。

## 验证要点

**两个访客问同一句话，可以共用缓存吗？** 先查它是否是审核过的独立公开问法，是否依赖订单、办理或上文，再查版本和出处。只有全部符合条件才有机会共享。更多例子见[政策快路径](../06-性能与成本/政策快路径与答案缓存.md)。

真实连接另见[Redis 集成测试](../../../tests/answer-cache-redis.integration.test.ts)，下方命令不依赖外部 Redis。

### 本地验证

[answer-cache.api.test.ts](../../../tests/answer-cache.api.test.ts) · [answer-cache-isolation.api.test.ts](../../../tests/answer-cache-isolation.api.test.ts) · [exchange-persistence.api.test.ts](../../../tests/exchange-persistence.api.test.ts) · [return-recovery-fault.api.test.ts](../../../tests/return-recovery-fault.api.test.ts) · [return-mcp-migration.api.test.ts](../../../tests/return-mcp-migration.api.test.ts)

```sh
pnpm exec vitest run tests/answer-cache.api.test.ts tests/answer-cache-isolation.api.test.ts tests/exchange-persistence.api.test.ts tests/return-recovery-fault.api.test.ts tests/return-mcp-migration.api.test.ts
```

[返回专题目录](../README.md#模块目录)
