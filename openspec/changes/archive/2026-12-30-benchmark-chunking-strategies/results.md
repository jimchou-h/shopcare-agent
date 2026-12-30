# 合成资料切分实验

[运行方式与指标定义](../../../../docs/guides/chunking-benchmark.md)

## 固定输入

知识快照 v1 共 14 篇，七类各两篇，摘要 `7e8230ff11e94806b0dbd4a5eed97e38e89bb64c6e52363e20f84ebefcc8365b`。[公开题集](../../../../content/chunking/v1.json) 摘要 `aed96f53aed6a4766e3315ffe98f59631588d36b87ad82fc37f91bf90faf6ffe`。70 题中，56 题有据，14 题无据或过期。各组 10 题，含 2 道双证据题。答复生成、真实嵌入、留出集、线上延迟、忠实度及供应商费用均缺测。

## 锁定运行结果

运行目录为 `reports/chunking/lesson-v1-final`。AMD Ryzen 7 7840HS w/ Radeon 780M Graphics，Windows x64，Node v24.9.0，单进程单并发。预热一遍后交错三轮。计划源摘要 `81f9e73126289b286d250bb9775cff000d2cf4a265de2f81abad22d612a1f0b8`。运行锁验证、命令输出与复算报告可在本地证据目录回读。

| 策略 | 块 | 索引字节 | 重复码点 | Recall@5 | P@5 | MRR@5 | 证据 nDCG@5 | 预算全覆盖 | P95 毫秒 | 复评 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| structure | 204 | 39234 | 0 | 0.786 | 0.186 | 0.695 | 0.679 | 41/56 | 1.791 | — |
| fixed-256 | 63 | 39234 | 0 | 0.875 | 0.207 | 0.740 | 0.733 | 47/56 | 0.842 | 达到门槛 |
| fixed-512 | 33 | 39234 | 0 | 0.964 | 0.200 | 0.804 | 0.829 | 51/56 | 0.592 | 达到门槛 |
| fixed-1024 | 23 | 39234 | 0 | 1.000 | 0.200 | 0.815 | 0.863 | 53/56 | 0.581 | 达到门槛 |
| window-64 | 36 | 42968 | 1408 | 0.929 | 0.196 | 0.782 | 0.802 | 50/56 | 0.685 | 达到门槛 |
| window-128 | 39 | 48240 | 3200 | 0.964 | 0.196 | 0.788 | 0.819 | 52/56 | 0.699 | 达到门槛 |
| recursive | 35 | 39234 | 0 | 0.920 | 0.193 | 0.768 | 0.790 | 50/56 | 0.514 | 达到门槛 |
| semantic | 缺测 | 缺测 | 缺测 | 缺测 | 缺测 | 缺测 | 缺测 | 缺测 | 缺测 | — |
| parent-child | 254 | 39234 | 0 | 0.750 | 0.179 | 0.655 | 0.640 | 39/56 | 1.863 | — |
| parent-fill | 254 | 39234 | 0 | 0.750 | 0.179 | 0.655 | 0.640 | 40/56 | 1.383 | — |
| token-256 | 63 | 39234 | 0 | 0.848 | 0.189 | 0.657 | 0.679 | 45/56 | 0.771 | 达到门槛 |
| token-512 | 34 | 39234 | 0 | 0.955 | 0.200 | 0.781 | 0.820 | 52/56 | 0.465 | 达到门槛 |
| token-1024 | 23 | 39234 | 0 | 1.000 | 0.200 | 0.824 | 0.869 | 53/56 | 0.451 | 达到门槛 |
| faq | 200 | 39234 | 0 | 0.821 | 0.193 | 0.721 | 0.705 | 43/56 | 1.125 | 达到门槛 |
| table | 191 | 39234 | 0 | 0.839 | 0.189 | 0.704 | 0.706 | 44/56 | 1.875 | 达到门槛 |

真实语义组缺测。固定三维余弦夹具单独运行，结果只用于核对工程路径。

| 策略 | 块 | 索引字节 | 重复码点 | Recall@5 | P@5 | MRR@5 | 证据 nDCG@5 | 预算全覆盖 | P95 毫秒 | 复评 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| semantic-fixture | 259 | 39234 | 0 | 0.795 | 0.189 | 0.666 | 0.655 | 42/56 | 2.014 | — |

每个已测变体均完成 210 条执行与 70 条首轮质量记录。真实语义组保留 210 条跳过记录。14 道无据或过期题在每个已测变体上均有干扰返回，空检 0/14。此处只测是否返回候选。

分类型的预算全覆盖题数如下，每组分母为 8。FAQ 与表格方法在适用文档上替换切法，并与全库结果一起保留。

| 组 | 结构 | 固定 1024 | Token 1024 | 问答对 | 表格 |
| --- | ---: | ---: | ---: | ---: | ---: |
| FAQ | 6 | 8 | 8 | 7 | 6 |
| 政策 | 4 | 8 | 8 | 5 | 4 |
| 说明书 | 4 | 6 | 6 | 4 | 6 |
| 表格 | 7 | 8 | 8 | 7 | 8 |
| 活动 | 8 | 8 | 8 | 8 | 8 |
| 指南 | 5 | 7 | 7 | 5 | 5 |
| 自由长文 | 7 | 8 | 8 | 7 | 7 |

本次 11 个变体达到同题复评门槛。固定 1024 与 Token 1024 均覆盖 53/56，结构基线为 41/56。两种 1024 对照在 `guide-06` 均退化，说明较广的召回片段也可能挤压预算。父文回填保住 `manual-06`，总覆盖较仅子块增加一题，仍低于结构基线。保留结构法作为实验基线，后续复评按资料种类及失败题选候选。

复算原始行时以 56 道有据题固定分母，重复来源只在首次补全时得分。建块耗时、按适用日过滤后的索引测量、上下文码点和 Token 总量见 `report.json`。

## 九种切口

| 方法 | 原文与切口 | 命中边界与选法 |
| --- | --- | --- |
| 固定长度 | [退货条款](../../../../content/knowledge/v1/policy-return.md)中“还在申请期限内”跨过码点 512。固定 512 的第二段从“期限内”起。 | `policy-05` 的退款发起证据在固定 512 的前五中未补全，固定 1024 补全。固定法可作下限对照，关键条件临近切口时需逐题回读。 |
| 滑窗 | 同篇的 512/64 滑窗第二段为 `[448,960)`，保留“还在申请期限内”。 | `policy-05` 在 64 重叠下仍未补全，128 重叠才补全。重叠会增加索引体积与重复候选，重复原文不重复得分。 |
| 递归 | 同篇首刀在 `501`，理由为自然段，其后还有按句末、子句及码点回退的入口。 | `policy-04` 比结构基线多保留一题完整证据。“退款发起”的 `policy-05` 仍未补全，提示自然段边界只能维护局部连贯。 |
| 结构 | 同篇开头标题独占 `[0,12)`，“核对申请期限”标题占 `[183,194)`，具体申请条件在正文段内。 | 段落能独立引用，超长段继续按句切。`policy-05` 未补全，标题、正文分别排名时应检查证据是否同时进入前五。 |
| 语义 | 同篇夹具的第一块为 `[0,143)`，边界相邻句余弦为 0.4，低于 0.65。手算向量组还验证 0.8 时续接。 | 夹具的 `policy-05` 未补全。夹具用于解释切口和验证拒绝条件，真实嵌入结果缺测。 |
| 父子 | [L1 Pro 说明书](../../../../content/knowledge/v1/l1-pro-manual.md)的续航段保留结构父块，子块上限 128 码点。 | `manual-06` 的原始召回在两种父子对照中相同，回填使证据可见。检查同父是否只回填一次、末块是否因预算省去例外。 |
| Token | 退货条款中含 ShopCare、英文条款 ID 和中文正文，首个 Token-256 块为 `[0,325)`，复编码 256 tokens。 | Token-512 的 `article-01` 相对结构基线退化。计量随文字构成变化，回查码点跨度、词表版本和真实上下文长度。 |
| 问答对 | [退款去向 FAQ](../../../../content/knowledge/v1/faq-refund-route.md)中“退款能退给我另一张银行卡吗？”及其回答同在 `[122,223)`。 | `faq-01` 的两项证据均可见。相邻问题保持各自归属，长答案拆分时重复的问题算入实际字节。 |
| 表格 | [配件表](../../../../content/knowledge/v1/earbuds-accessories.csv)带型号、键、数量、单位和多行字段。按原始表头与完整资料行打包，行键标识型号与配件。 | `table-07` 从基线未补全变为可见。遇到同名标签时回查型号、列名和数值是否同属一行。 |

命令从同一运行目录查阅上述九种方法。`--doc` 可查看原文和所有切口，`--query` 可查看召回、预算和逐项得分。

```sh
pnpm bench:chunking inspect --run reports/chunking/lesson-v1-final --strategy fixed-512 --doc demo-policy-return
pnpm bench:chunking inspect --run reports/chunking/lesson-v1-final --strategy window-64 --doc demo-policy-return
pnpm bench:chunking inspect --run reports/chunking/lesson-v1-final --strategy recursive --query policy-04
pnpm bench:chunking inspect --run reports/chunking/lesson-v1-final --strategy structure --query policy-05
pnpm bench:chunking inspect --run reports/chunking/lesson-v1-final --strategy semantic-fixture --doc demo-policy-return
pnpm bench:chunking inspect --run reports/chunking/lesson-v1-final --strategy parent-fill --query manual-06
pnpm bench:chunking inspect --run reports/chunking/lesson-v1-final --strategy token-256 --doc demo-policy-return
pnpm bench:chunking inspect --run reports/chunking/lesson-v1-final --strategy faq --query faq-01
pnpm bench:chunking inspect --run reports/chunking/lesson-v1-final --strategy table --query table-07
```
