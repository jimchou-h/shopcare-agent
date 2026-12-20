# Proposal

## Why

[产品目标与验收基线](../../product-scope.md)要求部署者配好服务端凭证，访客直接体验有出处的问答。本地开发者却要理解示例文件中 35 项配置。当前 `pnpm dev` 先写入 preset，服务端后来读取的 .env 无法覆盖它。只填 Key 仍收到预置回答，复制完整模板还可能因 simplified 与 preset 冲突而启动失败。

## What Changes

- **BREAKING** 仅本地 `pnpm dev` 在未指定模式时按非空 DeepSeek Key 选择真实模型。原先留有 Key 的机器可能产生费用。启动前提示生效模式、费用风险与强制预置办法，启动本身不试调供应商。
- 将本地最小示例、部署模板和进阶配置分开。统一模式选择、默认值和冲突报错，显示脱敏的生效配置。保留旧配置入口及评测对照能力。
- 保持生产缺 Key 即失败、工具授权、限额、访客隔离、追踪开关和离线评测边界。不开新外部服务，不调整模型、召回算法、提示词或判分，不删除仍有调用者的旧链路。

## Capabilities

### New Capabilities

- `runtime-configuration` 覆盖开发入口选择、模板分层、跨入口兼容和启动诊断。

### Modified Capabilities

- `server-deepseek` 明确本地一键开发的自动选择例外，部署实例仍需显式指定预置模式。

## Impact

涉及开发启动脚本、服务端配置与启动日志、两份示例、Compose、README 与运行指南、配置和入口回归。无新增 HTTP 接口、数据库迁移或前端凭证输入。本次只规划，后续实施前按 [workflow.md](workflow.md) 确认。
