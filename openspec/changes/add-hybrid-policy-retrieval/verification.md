# 归档前验证记录

> 本文记录 `add-hybrid-policy-retrieval` 在验收阶段的交付证据，对应 spec
> `决定是否切换默认检索策略` 与 tasks 3.1。所有数据来自修复后的最终代码。

## 运行版本与证据

- 代码版本：`7864826`（含重排错答修复与检索阶段计时）
- 语料版本：`2026-12-02.1`，22 条政策条款
- 数据集：v1，独立留出集 `test` 子集（19 题，其中政策题 6 题）
- 配置：真实硅基流动 Key（Embeddings `BAAI/bge-large-zh-v1.5`、Rerank `BAAI/bge-reranker-v2-m3`），
  预置模式经 `POST /api/chat` 实际执行；未调用线上 DeepSeek
- 报告：`reports/eval-holdout/strategy-evaluation.md`、`reports/eval-holdout/summary.md`
- CI：GitHub Actions `ShopCare CI`，无 Key 跑 typecheck / test / build；
  run `46873915193`（headSha `7864826`）结论 success，
  地址 https://github.com/jimchou-h/shopcare-agent/actions/runs/46873915193

## 五策略留出集结果

| 策略 | 执行题数 | 正确率 | 无答案误答 | Hit@5 | 端到端 P95 | 检索 P95 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| rule | 6 | 6/6 | 0/1 | 5/5 | 1.864 ms | 0.096 ms |
| bm25 | 6 | 6/6 | 0/1 | 5/5 | 5.252 ms | 2.12 ms |
| vector | 6 | 6/6 | 0/1 | 5/5 | 762.325 ms | 759.892 ms |
| rrf | 6 | 6/6 | 0/1 | 5/5 | 394.293 ms | 393.557 ms |
| rrf-rerank | 6 | 6/6 | 0/1 | 5/5 | 591.257 ms | 590.44 ms |

全部策略的完整路线各执行 6 题、降级路线 0 题，未执行路线 0。
「检索 P95」从召回开始到候选排序完成，由服务端 route observer 上报，
不含 HTTP 路由与生成开销，与端到端 P95 分开记录。

## 质量门槛与默认策略决定

规格初始目标：有证据题 Hit@5 ≥ 90%，有答案题端到端正确率 ≥ 85%。

- 五策略 Hit@5 均 5/5（100%），端到端正确率均 6/6（100%），达到门槛。
- 但各策略质量**持平**，没有相对同版规则基线的明确收益；
  vector/rrf/rrf-rerank 的检索 P95 比规则基线高 3–4 个数量级（约 393–760 ms 对 0.096 ms）。
- 重排真实改变了候选顺序（早前 v1 全集 `rrf-rerank` 曾出现 17/18，Hit@5 仍 100%），
  留出集 6 题未出现质量差异，样本量有限，不足以证明收益。

**决定：保持 `rule` 为默认检索策略。** 理由：未达到「相对同版规则有明确收益」
与「延迟符合预算」的切换条件；向量/融合作为显式可选策略保留，
需要时通过 `RETRIEVAL_STRATEGY` 启用。该决定与 design「未达标不切换」一致。

## 未在本次覆盖

- 重排错答修复的具体回归（`faq-return-refund` 被重排到第一）由
  `tests/hybrid-chat.api.test.ts` 的专用用例覆盖，不在数据集题集中。
- 线上 DeepSeek 生成模式未参与本次对照；生成相关的替身回归在
  `tests/generation-*.test.ts` 与 `tests/validate-generation.test.ts`。
- CI 结果以 GitHub Actions 运行页为准，本文记录运行标识而不复述结论。
