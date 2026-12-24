## Why

维护者新增一组业务评测时，应能复用执行、计量和结果查看，只补题目及业务证据。现有日常评测已使用 Promptfoo，但安全和上下文专项又各自处理调度、统计和报告。直接运行部分历史命令还可能在本机有 Key 时发出真实请求。按[产品基线](/openspec/product-scope.md#按影响选择验证范围)，本次验证的是迁移等价性与调用边界。

## What Changes

- 先固定现有命令、数据、调用方和结果，再统一所有可达的真实外呼授权与计量。**BREAKING**：过去读取到凭证就能运行的脚本，缺显式授权或预算时将在外呼前失败。无参日常回归保持离线。
- 用公开安全专项走通第一条路径，再迁移上下文改写、历史双问回放与端到端任务入口。Promptfoo 负责执行及原生结果，项目只保留场景准备、观测、领域断言、隐私和发布约束。
- 按逐题证据移除重复执行、判分和报告实现。保留有消费者的专项命令、历史结果读取和独立发布判断。用一次只增同类数据的演练验证扩展成本。
- 不改变顾客或坐席功能、生产策略、题目及阈值。不重做模型选型、不升级 Promptfoo、不新增付费对照或盲题。本次不以删代码行数作为通过条件。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `support-evaluation-baseline`：将统一调度、外呼授权、来源隔离、逐题等价和可回退退出条件扩展到在用专项。

## Impact

影响 [评测命令](/package.json)、[评测实现](/scripts/eval/)、相关测试、[CI](/.github/workflows/ci.yml) 和使用说明。沿用 [安全护栏](/openspec/changes/harden-agent-security-guardrails/design.md) 与 [上下文改写](/openspec/changes/add-contextual-query-rewrite/design.md) 已有契约。两者在研期间按版本交接共享文件，不同时修改同一入口。
