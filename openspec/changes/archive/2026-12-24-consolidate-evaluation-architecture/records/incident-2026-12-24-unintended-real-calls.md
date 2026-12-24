# 事故记录 · 误触发真实评测外呼（2026-12-24）

## 事实

在票 A 采集迁移前基线时，主会话试图用 `env -u DEEPSEEK_API_KEY -u SILICONFLOW_API_KEY` 运行若干需凭证入口，误以为缺少环境变量即可阻断外呼。实际这些脚本会自行调用 `loadLocalEnv('.env')` 读取仓库根目录 `.env`，其中存在配置好的 `DEEPSEEK_API_KEY` 与 `SILICONFLOW_API_KEY`，因此下列命令发生了真实外呼：

1. `pnpm eval:direct-answer-compare`：完成并写 `reports/eval/direct-answer-compare/aggregate.{json,md}`（旧文件被覆盖）。报告自记 `off` 侧分类 2 次、生成 2 次，输入 1452 / 输出 151 tokens；`on` 侧 0 模型调用。
2. `pnpm eval:after-sales-routing`：完成并仅向 stdout 输出聚合 JSON；14 条合成话术 × baseline/candidate 两侧，`strategy=rrf-rerank`（使用了 SiliconFlow 配置）。具体上游请求数未在本地保留，需以供应商账单/控制台为准。
3. `pnpm eval:release-holdout`：完成并写 `reports/eval/release-holdout/aggregate.{json,md}`（旧文件被覆盖）。报告自记分类 20 次、生成 20 次，输入 19491 / 输出 1647 tokens；检索（向量/重排）调用数未计量。
4. `pnpm eval:contextual-compare:real`：默认上限 600 次（v1 公开集），无参启动后约 2.5 分钟被主会话终止；未落盘报告，**实际外呼次数未知**，可能包含索引准备（向量/重排）与 A→B→C 生成调用。
5. `pnpm eval:agent-security:real` 与 `pnpm eval:three-way-release` 在终止前未到达，未执行。

## 影响

- 违反本次未授权的“仅离线替身、零真实外呼”边界；产生了未预算的模型/向量调用费用（金额未知，须查 DeepSeek / SiliconFlow 控制台与账单）。
- 覆盖了 `reports/eval/direct-answer-compare/` 与 `reports/eval/release-holdout/` 两份本地历史聚合报告（均位于被忽略的 `reports/` 目录，未进入版本库）。
- 未产出可作基线、质量或费用结论的证据；这些输出一律不用于本次迁移对照。
- 事故原因正好印证本变更要解决的问题：脚本读取到凭证即可外呼，缺少与凭证分离的显式授权、数据摘要与预算绑定；且旧脚本自行读取 `.env` 绕过了调用方清空环境变量的尝试。

## 处置与约束

- 立即停止所有可能读取 `.env` 或触发真实外呼的命令；后续只运行明确离线替身/无网络测试。
- 待票 B 统一授权与计量落地前，不再运行 `direct-answer-compare`、`after-sales-routing`、`release-holdout`、`contextual-compare:real`、`agent-security:real`、`tasks --real`、`three-way --generation-mode=real`、`judge`、`eval --mode=real`。
- 建议用户核对两家供应商的调用与费用记录，必要时轮换 `.env` 中的 Key；本仓库与测试中不写入任何 Key。
- 后续为这些入口写测试时，使用注入传输替身或清空 `.env` 的隔离环境，禁止再直接执行可能外呼的命令。
