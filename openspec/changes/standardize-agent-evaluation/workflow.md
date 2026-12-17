# standardize-agent-evaluation 执行记录

## 2026-12-17 · 规划

用户要求先按 `unified-dev-workflow` 规划 Promptfoo，并判断能否和项目重构并行。当前仅起草方案，未安装依赖、修改应用或运行真实评测。草案范围和实施授权待确认。

| 决策 | 本次安排 |
| --- | --- |
| 级别 | L2。增加本地开发评测和工具依赖，保留业务语义、权限、数据范围和发布判据 |
| 跟踪 | 沿用相邻重构的无票方式，以[任务清单](tasks.md)跟踪 5 项。默认不建新分支或 GitHub 工单 |
| 依据 | [产品验收基线](../../product-scope.md#按影响选择验证范围)、[评测规格](../../specs/support-evaluation-baseline/spec.md)、[分流与办理约束](../../specs/support-intent-routing/spec.md)。核对当前会话记忆与意图分流决策，不改变其归属 |
| 并行 | `ca8e9ec` 时重构 1.1 和 1.2 已提交，2.x 正在准备。按[协作表](design.md#与结构重构并行)先做公开数据和判分。依赖与导航由单一负责人分时写入，重构中的业务文件保持只读 |
| 评测 | 公开开发题与固定替身。此次验收只验证工程能力，无付费调用，不接入独立留出集。后续若改变策略或证明收益，仍按产品规则执行独立评测 |
| 验收 | 各任务定向验证，最终候选做一次整合检查和一名独立验收者复核。拟仅做[本地对比视图实测](tasks.md#workflow-follow-up)，再提交用户签收 |
| 暂不执行 | 安装与开发、远端发布、真实模型、云端分享、部署及归档 |

## 2026-12-17 · 任务 1.1 交付

- **并行核对**　开工时重构已完成 1.1–2.2，随后在其提交 `7f1dab5`、`f18401c`、`53d3d22` 完成 3.1–4.1，当前停在 5.1；分类器 `src/server/chat/handoff-classifier.ts` 路径与导出未变。本项只在 `scripts/eval/promptfoo/` 与对应测试新增文件，`tasks.md`/`workflow.md` 是本 Change 自有记录；未碰 `README.md`、`AGENTS.md`、CI 或重构中的业务文件。
- **父版本与基线**　本项开始前 HEAD `d8445e1`，交付时 HEAD `53d3d22`（他人 3.1–4.1 提交）。`pnpm eval --subset=dev --modes=preset` 两次隔离输出均为 preset 40 题、40/40 通过、Hit@1 分母 10、无答案分母 2；按样本 ID 比较通过状态、失败类别与结果字段一致，忽略每次变化的 Trace ID 与耗时。
- **交付**　意图开发集 `intent-dev-v1`（15 题，九类 core 各一题，六题近邻覆盖政策插问、明确/否定转人工、商品指代与多诉求），政策分组 `policy-groups-v1` 冻结 v1 的 12 道开发题为 10 有依据、1 无依据、1 历史诊断。输入白名单 `toIntentModelInput` 只发问题、流程状态、会话标记与已核实上下文提示；期望标签仅在断言侧。判分区分通过、错标签、未调用、非法结构、超时、替身未匹配、待复核与未执行，并给出守恒汇总。
- **验证**　Node 24.9.0 / pnpm 10.28.2 下 `pnpm typecheck` 通过，`pnpm exec vitest run tests/promptfoo-dataset.test.ts` 7/7 通过，`openspec validate standardize-agent-evaluation --strict` 通过。负例覆盖重复 ID、未知组、未知标签、非开发子集与引用测试题；改一条期望后交给分类器的输入逐字不变。

## 开工前一次确认

确认[提案](proposal.md)、[规格](specs/support-evaluation-baseline/spec.md)、[设计](design.md)和任务 1.1 至 3.2，以及本地对比视图检查。若同一工作区无人可协调依赖写入，先完成 1.1，余项等待可用窗口。开发时按实际父版本记录影响范围、逐题基线、工具版本和验证证据。仅当范围或风险发生实质变化时补确认。
