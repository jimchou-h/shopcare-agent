# 归档前验证记录

> 本文记录 `add-hybrid-policy-retrieval` 在验收阶段的交付证据，对应 spec
> `决定是否切换默认检索策略` 与 tasks 3.1。区分三类证据：
> **修复后真实服务回归**（仓库内 v1 题集）、**诊断集 v1**（曾用于门禁修复与标注调整，
> 只作诊断/回归）、**正式独立留出**（后续由评测侧保管新题，本次 Change 未产生）。

## 工程检查

- OpenSpec 严格校验通过；`pnpm typecheck`、518→539 项测试、`pnpm build` 全绿。
- GitHub Actions `ShopCare CI`（无 Key）跑 typecheck / test / build：
  run `46884247395`（headSha `064e3a0`）结论 success，
  地址 https://github.com/jimchou-h/shopcare-agent/actions/runs/46884247395
- 语料版本 `2026-12-02.1`，22 条政策条款。
- 配置：真实硅基流动 Key（Embeddings `BAAI/bge-large-zh-v1.5`、Rerank `BAAI/bge-reranker-v2-m3`），
  预置模式经 `POST /api/chat` 实际执行；未调用线上 DeepSeek。

## 证据一：修复后真实服务回归（v1 题集）

- 数据集：仓库内 `v1` 的 `test` 子集（19 题，其中政策题 6 题）。
- **定性**：这组题在仓库公开、参与过本轮修复与调参，**不作为独立留出**；
  仅用于验证修复后真实服务的回归。
- 报告：`reports/eval-holdout/strategy-evaluation.md`、`reports/eval-holdout/summary.md`
  （代码版本 `7864826`）。

| 策略 | 执行题数 | 正确率 | 无答案误答 | Hit@5 | 端到端 P95 | 检索 P95 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| rule | 6 | 6/6 | 0/1 | 5/5 | 1.864 ms | 0.096 ms |
| bm25 | 6 | 6/6 | 0/1 | 5/5 | 5.252 ms | 2.12 ms |
| vector | 6 | 6/6 | 0/1 | 5/5 | 762.325 ms | 759.892 ms |
| rrf | 6 | 6/6 | 0/1 | 5/5 | 394.293 ms | 393.557 ms |
| rrf-rerank | 6 | 6/6 | 0/1 | 5/5 | 591.257 ms | 590.44 ms |

五策略完整路线各执行 6 题、降级路线 0 题。「检索 P95」从召回开始到候选排序完成，
由服务端 route observer 上报，不含 HTTP 路由与生成开销。

## 证据二：诊断集 v1（隔离出题，但已参与修复，不作正式留出）

按 design「先用开发集调参，定稿后由与修复会话隔离的环境跑留出集」出题，
但这批题随后推动了门禁修复、也调整过 keyFacts 标注，**已失去留出独立性**，
按约定归为**诊断集 v1**：仅用于复跑已知问题、对照修复前后结果，
日常修复可在报告里称其为诊断/回归结果，不作为正式留出结论。

- **题集 ID**：`holdout-independent-1`（备份归档名 `diagnostic-v1`），27 道政策题，
  覆盖全部 22 个条款，含同义改写、相近政策易混、无答案与歧义分组。
- **持久化位置**：`D:/Learn/NewProject/company-agent-holdout/diagnostic-v1/`
  （题集、逐题报告、汇总、manifest 一并备份，仓库外保存）。
- **标注变更**：题集 question / evidenceIds 全程未改；
  按评测契约语义收紧过一次 keyFacts（只保留与该问句诉求对应的关键事实，
  而非条款全文事实）；门禁修复 `10ba92a` 后重跑。
- **执行版本**：同一隔离 agent 在 `10ba92a` 上重跑，`summary.md` 的
  codeVersion 为 `10ba92a`。报告见备份目录下 `strategy-evaluation.md` 与
  `strategy-evaluation.json`。

| 策略 | 执行题数 | 正确率 | 无答案误答 | Hit@5 | MRR@5 | 端到端 P95 | 检索 P95 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| rule | 27 | 33.3% (9/27) | 0/3 | 25.0% (6/24) | 0.250 | 1.97 ms | 0.147 ms |
| bm25 | 27 | 48.1% (13/27) | 0/3 | 100.0% (24/24) | 0.906 | 7.999 ms | 1.26 ms |
| vector | 27 | 63.0% (17/27) | 0/3 | 100.0% (24/24) | 1.000 | 912.461 ms | 909.865 ms |
| rrf | 27 | 51.9% (14/27) | 0/3 | 100.0% (24/24) | 0.958 | 477.153 ms | 476.051 ms |
| rrf-rerank | 27 | 51.9% (14/27) | 0/3 | 100.0% (24/24) | 1.000 | 529.342 ms | 528.459 ms |

五策略均零降级、无答案题误答 0/3。相对修复前的同题集（rule 9、bm25 9、vector 12、
rrf 10、rrf-rerank 10），门禁放宽后共提升 17 题正确答案；该修复已提交为 `10ba92a`。

## 质量门槛与默认策略决定

规格初始目标：有证据题 Hit@5 ≥ 90%，有答案题端到端正确率 ≥ 85%。

- 诊断集 v1 上，bm25 / vector / rrf / rrf-rerank 的 Hit@5 均 24/24（100%）达标；
  rule 为 6/24（25%）未达标。
- **端到端正确率五策略全部未达 85%**：rule 33.3%、bm25 48.1%、vector 63.0%、
  rrf 51.9%、rrf-rerank 51.9%。
- 主要差距来自语义首位已命中正确条款、但证据门禁仍返回 `insufficient_evidence`
  的同义改写（如"瑕疵"未覆盖关键词"质量问题"、退款/退货主题映射等）。
  这是保守门禁的已知行为：宁可澄清也不误答；独立题集暴露了 v1 公开题未覆盖的盲点。
- 向量/融合检索 P95（约 476–910 ms）仍远高于规则与 BM25（约 0.1–8 ms）。

**决定：保持 `rule` 为默认检索策略。** 诊断集 v1 未达到端到端正确率目标，
候选策略也没有相对同版规则基线的明确收益且延迟高 3–4 个数量级，
不满足「质量达标 + 明确收益 + 延迟符合预算」的切换条件。
向量/融合作为显式可选策略保留，需要时通过 `RETRIEVAL_STRATEGY` 启用。
该决定与 design「目标未达到时记录差距并保留原默认策略」一致。

## 未在本次覆盖

- 重排错答修复的具体回归（`faq-return-refund` 被重排到第一）由
  `tests/hybrid-chat.api.test.ts` 的专用用例覆盖，不在数据集题集中。
- 线上 DeepSeek 生成模式未参与本次对照；生成相关的替身回归在
  `tests/generation-*.test.ts` 与 `tests/validate-generation.test.ts`。
- 诊断集 v1 题集与报告备份于仓库外 `D:/Learn/NewProject/company-agent-holdout/diagnostic-v1/`（含 manifest），不入库；正式留出集由评测侧另出一批新题、在修复 AI 读不到的受控环境保管，跑分前冻结题集 ID / 语料版本 / 判分规则 / 发布门槛，只回传汇总。
- CI 结果以 GitHub Actions 运行页为准，本文记录运行标识而不复述结论。
