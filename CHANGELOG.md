# ShopCare Agent 更新日志

## 待发布

- **订单明细售后查询**　可信服务可查询指定本人明细的已提交售后记录，并初筛退换货资格。初筛不能替代最终确认。复用原配置和数据卷，旧版订单工具服务对新增读取返回 `unavailable`。[调用与兼容性](docs/guides/operations.md#内网订单明细售后读取) · [行为规格](openspec/specs/visitor-order-item-after-sales-query/spec.md)

## 2026-12-30 · 本地政策检索与服务可靠性

实际上线提交为 `9dd815c38b111de096a80b890caead4ce2acf574`。

- **知识入库**　支持离线导入七类公开合成资料，生成可核验版本、来源和原文位置的快照，供离线实验复用。[知识入库指南](docs/guides/knowledge-ingestion.md)
- **切分基准**　按固定题集、检索口径和上下文预算比较多种切法，支持按题检查原文覆盖和复算结果。[切分基准指南](docs/guides/chunking-benchmark.md)
- **本地 Embedding**　支持使用本机中文模型计算 512 维向量，校验政策索引的提供方、模型和维度，并为切分对照生成离线输入。[本地编码指南](docs/guides/local-embedding.md)
- **本地 Embedding 部署**　演示环境的 app 已启用本地编码和预计算政策索引。专用镜像在监听前核对只读模型、发布摘要并完成预热。切换时订单工具使用配套镜像，SQLite 已由 15 升级至 17。恢复旧版前须核对数据库版本和迁移后写入。[部署验收](openspec/changes/archive/2026-12-30-add-local-embedding-deployment/target-host-checklist.md#上线记录) · [备份与恢复条件](docs/guides/operations.md#订单明细迁移与版本边界)
- **服务熔断**　服务端可显式启用按操作计数的外部调用熔断。故障冷却后放行一次恢复探测，短路与本地预算拒绝按零出站记录。线上沿用原有调用方式。[启用与排障](docs/guides/troubleshooting.md#在线服务熔断) · [行为规格](openspec/specs/service-circuit-breaker/spec.md)

## 历史演进

本节日期来自 OpenSpec 归档。已核实的上线版本见上方发布记录。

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
