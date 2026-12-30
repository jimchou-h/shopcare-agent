# ShopCare Agent 更新日志

## 待发布

- **订单明细售后查询**　可信服务可查询指定本人明细的已提交售后记录，并初筛退换货资格。初筛不能替代最终确认。复用原配置和数据卷，旧版订单工具服务对新增读取返回 `unavailable`。[调用与兼容性](docs/guides/operations.md#内网订单明细售后读取) · [行为规格](openspec/specs/visitor-order-item-after-sales-query/spec.md)

## 历史演进

以下日期来自 OpenSpec 归档，表示变更归档时间。各项的正式发布日期和线上版本尚未核实。

### 升级注意事项

- **2026-12-29 · SQLite 迁移 17**　新增[办理版本与切换提议记录](src/server/db/migrations.ts#L369-L409)。升级前生成但尚未提交的换货确认需要重新核对。在原会话仍有效时，重试已成功的确认会返回原申请编号。[旧确认与回执](openspec/changes/archive/2026-12-29-switch-active-after-sales-flow/specs/visitor-exchange-request/spec.md#scenario-旧确认升级与回读)
- **2026-12-28 · SQLite 迁移 16**　旧订单映射到历史明细。已提交的退换货保留原回执，未提交的旧摘要需要重新核对。升级前先做一致性备份。迁移后已有新业务写入时，保留数据库并前滚修复。[备份与恢复条件](docs/guides/operations.md#订单明细迁移与版本边界)

### 新增

| 归档日期 | 能力 |
| --- | --- |
| 2026-12-29 | [切换售后办理](openspec/changes/archive/2026-12-29-switch-active-after-sales-flow/proposal.md)。顾客可以在同一件商品上互转退货与换货，或保持办理类型、改选本人购买的另一件商品。确认切换只替换草稿，提交申请仍需单独确认。 |
| 2026-12-28 | [多订单与明细选择](openspec/changes/archive/2026-12-28-expand-commerce-domain/proposal.md)。同款买过多次时，顾客可以选定具体购买记录。同一订单的不同明细可以分别办理售后，同一明细的退换货仍互斥。 |
| 2026-12-26 | [政策向量库支持 Milvus](openspec/changes/archive/2026-12-26-add-vector-store/proposal.md)。默认仍使用进程内存，已有部署无需加装服务。 |
| 2026-12-20 | [端到端售后评测](openspec/changes/archive/2026-12-20-add-agent-task-baseline/verification.md)用合成场景核对顾客最终能否办成业务，并记录模型调用情况。 |
| 2026-12-12 | 顾客可在对话中[确认退货申请](openspec/changes/archive/2026-12-12-add-return-request-mcp/proposal.md)，也可在转人工后与[模拟坐席实时交谈](openspec/changes/archive/2026-12-12-add-human-support-chat/proposal.md)。 |
| 2026-12-07 | [查单接入只读 MCP 工具](openspec/changes/archive/2026-12-07-add-order-mcp-tools/proposal.md)，由工具服务核验委托和订单归属。 |
| 2026-12-02 | [政策检索](openspec/changes/archive/2026-12-02-add-hybrid-policy-retrieval/proposal.md)支持合并关键词与向量检索结果，并可选用重排。 |
| 2026-11-26 | [政策问答](openspec/changes/archive/2026-11-26-add-grounded-faq/proposal.md)提供可查阅的条款出处，证据不足时提示顾客补充信息。 |

### 变更

- **2026-12-24 · 政策追问**　如果上轮只有一个可沿用的政策条件，本轮又是符合改写条件的跨主题短问，系统会[补全问题后再检索](openspec/changes/archive/2026-12-24-add-contextual-query-rewrite/proposal.md#adoption)。条件不成立或改写失效时沿用原问。
