# Tasks

无 GitHub 票，按本文件跟踪。级别 L2，见[流程记录](workflow.md)。

## 1. 复现与基线

- [x] 1.1 复现三个入口的存量诊断，前置无。执行 `node scripts/lint.mjs src|tests|scripts`，保存 JSON 报告，核对 `engines` 无故障、无解析失败。AC：`lint:src` 283 错误 / 399 警告、`lint:tests` 991 / 527、`lint:scripts` 383 / 365，合计 1,657 / 1,291，与[操作指南](../../docs/operations.md#编码规范检查)记录的基线一致。验证方式：命令退出码与报告计数。

## 2. 机械修复

- [x] 2.1 纯格式修复，依赖 1.1。对 `src`、`tests`、`scripts` 执行 `npx eslint --fix`。AC：仅格式类规则改动，无语义变化；`pnpm typecheck` 通过。验证方式：`git diff --stat` 与类型检查。
- [x] 2.2 消掉对象字面量断言、未使用变量和变量遮蔽，依赖 2.1。AC：`@typescript-eslint/consistent-type-assertions` 101 条、`no-shadow` 37 条清零，`@typescript-eslint/no-unused-vars` 由 59 降至 23；不使用 `eslint-disable`。验证方式：`npx eslint --format json` 复扫。
- [x] 2.3 手工修复循环内闭包与运算符优先级，依赖 2.1。改动 `src/server/index.ts`、`scripts/smoke.mjs`（`no-loop-func`）、`scripts/eval/multi-policy.ts`、`scripts/eval/promptfoo/expanded-data.ts`（`no-mixed-operators`）、`scripts/eval/promptfoo/policy-fixtures.ts`（`no-empty`）。AC：行为等价，注释说明改动原因。验证方式：复扫加类型检查。

## 3. 整合验证

- [x] 3.1 整合检查，依赖 2.1–2.3。AC：`pnpm typecheck` 通过；Node 24 下 `pnpm test` 通过。验证方式：命令实际输出。
- [x] 3.2 独立规格验收，依赖 3.1。由未参与修改者核对"行为不变、不新增豁免、规则与范围未改"。AC：逐项结论与例外记录在[流程记录](workflow.md)。验证方式：独立复扫与 diff 抽查。结论：五项全部通过，可交付。

## 4. 剩余待办（不在本次范围）

以下 164 条按用户要求不处理，仅登记：

| 条数 | 规则 | 不处理原因 |
| ---: | --- | --- |
| 65 | `no-nested-ternary` | 需改逻辑结构，行为风险高 |
| 47 | `no-void` | 有意的 fire-and-forget 写法 |
| 23 | `@typescript-eslint/no-unused-vars` | 需逐个确认签名兼容性 |
| 9 | `import/no-unresolved` | 包 exports 子路径误报 |
| 8 | `react/jsx-indent` | 与其他规则冲突，`--fix` 产生 circular fix |
| 1 | `react/jsx-closing-tag-location` | 同上 |
| 5 | `react-hooks/set-state-in-effect` | 涉及渲染行为 |
| 3 | `react-hooks/refs` | 涉及渲染行为 |
| 2 | `@typescript-eslint/no-invalid-void-type` | 改类型会波及调用方 |
| 1 | `@typescript-eslint/no-empty-function` | 测试桩，需决定豁免方式 |
