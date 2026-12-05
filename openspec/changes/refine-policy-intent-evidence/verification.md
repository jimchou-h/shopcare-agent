# refine-policy-intent-evidence 验收记录

## 冻结口径

- 范围：单诉求、退货/退款、影子运行；不切默认、不碰 API/UI、不调发布门槛。
- 题集：`scripts/eval/dataset/shadow-v1.json`（7 题，含 6 条意图标注、1 条无答案题、1 条跨主题题）。
- 运行配置：同一语料 `2026-12-02.1`、同一检索 `rrf-rerank`、同一候选链路 `candidate`、同一无 Key 替身；唯一差别是影子开关。
- 判分：沿用 `scripts/eval/key-facts.ts`；报告只输出聚合指标，不含问句、答复正文、引文或位置。

## 本轮返工（针对暂不通过的验收发现）

1. **实际入模与影子答复**：评测入口改为 `policyAnswerChain: 'candidate'`，生成器把实际收到的候选 ID 交回评测器；证据保留率只按实际入模名单计算，重排名单不再充数。影子侧用保留候选真实调用生成器，并复用线上 `validateGeneration` 与事项适用性校验，误答率取这份实测答复，不再由回退资格、原因码或旧答复反推。错误事项提案的 HTTP 回归确认 `faq-refund-route` 仍进入实际入模名单。
2. **回退事实校验**：除事项词外，用户点名的对象逐个在政策正文或结论中核对事实；只有「商品应保持完好」不再能支撑「原包装有什么要求」。
3. **延迟统计**：关闭影子与开启影子的请求分别实测 P95，影子判断自身耗时单列，不再把内部耗时重复加到端到端；预算按关闭影子的请求 P95 判定。每条链路预热 1 次，预热不计入 P95。
4. **影子判定驱动答复**：影子侧答复完全由 verdict 决定——`out_of_scope`/跳过不调用生成器并沿用基线答复，`missing_conditions` 等不适用判定直接返回证据不足，判定允许回退时才调用生成器；生成器拒答后只用已核验的能力条款做确定性回退。
5. **分母与事实校验**：证据保留率分母按设计取重排预算内已有正确条款的题，分子取影子侧实际入模名单；对象词出现不等于有政策要求，正文只写「商品应保持完好，客服可登记原包装照片」不再支撑原包装退货条件。

## 最新复跑结果

`reports/eval/shadow-v1/shadow-comparison.json`（无 Key 替身）：

| 指标 | 结果 |
| --- | ---: |
| 意图正确率 | 100.0%（6/6） |
| 证据保留率（实际入模） | 66.7%（4/6；分母为重排前五有正确条款的题） |
| 无答案误答率（现有链路实测） | 0/1 |
| 无答案误答率（影子侧实测） | 0/1 |
| 关闭影子请求 P95 | 2.76 ms |
| 开启影子请求 P95 | 3.50 ms（含影子侧生成） |
| 影子判断自身 P95 | 0.74 ms |
| 影子侧生成校验 P95 | 0.51 ms（已含在开启影子请求内） |

决策 `within_budget`（预算 200 ms），默认策略 `rule`。原因码：`no_capability=1`、`missing_conditions=1`、`out_of_scope=1`。

## 验证

- 全量 701 项测试通过；`pnpm typecheck`、`pnpm build`、`openspec validate refine-policy-intent-evidence --strict` 通过。
- 定向覆盖：`tests/policy-intent-adversarial.test.ts`（事实校验）、`tests/shadow-evaluation.test.ts`（实际入模、影子实测答复、双链路延迟、错误提案入模）、`tests/policy-intent-shadow.test.ts`、`tests/policy-intent-fallback.test.ts`。

## 仍待确认

独立评测侧的留出集聚合报告尚未提供，归档与「作为多诉求受控基线」的结论须在明确验收通过后执行。当前默认策略保持 `rule`。
