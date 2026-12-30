# 离线知识快照

从仓库根目录执行以下命令。每次构建会读 `content/knowledge/<version>/sources.jsonl` 和清单登记的文件。默认产物位于 `reports/knowledge`，可给两条命令传同一个 `--out <目录>` 做隔离实验。

```bash
pnpm knowledge:build --version v1
pnpm knowledge:inspect --snapshot <摘要>
pnpm knowledge:inspect --snapshot <摘要> --doc demo-policy-return
pnpm knowledge:inspect --snapshot <摘要> --doc demo-policy-return --span 0:12
pnpm knowledge:inspect --snapshot <摘要> --scope demo --on 2026-06-30
```

构建输出中的 `digest` 标识整个快照。v1 构建会与仓库登记的[冻结摘要](../../content/knowledge/v1/snapshot.sha256)核对。查阅省略 `--doc` 时列出登记与结构信息，指定文档则返回规范全文和结构。`--span` 为零基、左闭右开的 Unicode 码点区间，必须同时指定文档 ID。结果包含精确切片和相交块，可据其原始物理行号打开源文件。日历以明确传入的 UTC 日期筛选，起止日均包含。有日期范围的同名资料使用各自 ID，无期限和日期未知各自有独立标记。

## 七类资料阅读路径

| 类型 | 阅读入口 | 对照 |
| --- | --- | --- |
| FAQ | `demo-faq-refund-route`、`demo-faq-refund-value` | 按同名章节的父 ID 区分问答，分别核对退款去向、部分金额和发起条件 |
| 长政策 | `demo-policy-return`、`demo-policy-exchange` | 问“还在第七天但缺配件，签收退件后多久发起退款”时，分别定位申请期限、商品条件和验收无误后的时限 |
| 商品说明书 | 查清单中 `kind=manual` 的 L1 与 L1 Pro | 对照型号标识、随附物和排查顺序，在型号段落与故障段落分别定位 |
| 参数表 | 查清单中 `kind=table` 的规格与配件表 | 对照 `table_header` 与 `table_row` 独立范围，以及列名、SKU、行值和单位 |
| 活动 | `demo-promotion-summer-june`、`demo-promotion-summer-july` | 分别传 2026-06-30 和 2026-07-01，查看同名活动的有效版本及叠加条件 |
| 操作指南 | `demo-guide-return-inspection`、`demo-guide-exchange-shipping` | 分开核对申请、审核、寄回、签收、验收各自的前置条件 |
| 自由长文 | `demo-article-commute`、`demo-article-care` | 七小时连续使用的问题要比对中途回盒的限制与参数段对单次续航的定义 |

## 快照消费与恢复

每个已登记版本目录含 `manifest.json`、`documents.jsonl` 和 `COMPLETE`。下游调用 [openSnapshot](../../scripts/knowledge/snapshot.ts)，提供可信任的冻结摘要，由入口复核整包后再取结构或调用 `readSpan`。编码为 UTF-8，输入去 BOM 并统一为 LF。记录固定字段顺序，按 `docId` 排序。SHA-256 分别绑定原始字节、规范全文、块结构、有序 JSONL 以及除自身之外的清单字段。

同一语料版本只登记一个摘要。同一文档修订的内容或出处有变化时，先更新该文档的 `revision`，再在受控的 `v2` 目录准备完整材料、运行一次新构建。坏批次输出位置和固定原因，修正后重跑。已登记旧版可按旧摘要继续读取。中断遗留的 `.staging-*` 目录不会参与查阅，确认输出目录无正在运行的构建后可清理对应暂存目录。若已登记产物损坏，应从先前核验过的快照副本恢复；也可在新的输出目录重建并与冻结摘要核对。

实验材料与生产镜像、线上问答和可见出处隔离。快照记录中出现的命令、活动规则和操作例子是合成材料。生产政策版本、商品目录和向量索引沿原有入口维护。
