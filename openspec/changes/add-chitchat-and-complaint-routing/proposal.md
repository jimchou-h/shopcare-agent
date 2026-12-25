# Proposal

## Why

访客说「谢谢」不需要再被追问主诉，说「我要投诉」需要知道下一步能做什么。现有业务分类没有这两个出口。复用[产品边界](../../product-scope.md)的单意图分类和服务端授权，让顾客在交流中随时回到办理流程。

## What Changes

- 增加闲聊和独立投诉两个只读出口。明确的业务请求继续处理，明确请求人工沿用原流程。
- 仅少数整句寒暄走本地短答，其余自由文本共用一次分类。保留安全护栏和跑题限制。
- JSON、SSE 和聊天页展示一致的短回复。无需新增页面、投诉工单、情绪识别或通用聊天模型。

## Capabilities

### New Capabilities

- 无。

### Modified Capabilities

- `support-intent-routing` 增加只读对话分支、混合表达优先级和办理接续要求。

## Impact

涉及聊天分流、分类提示与解析、共享响应和网页展示、公开分类集及端到端验证。无数据库迁移。沿用已归档的 [Query Rewrite](../archive/2026-12-24-add-contextual-query-rewrite/design.md) 入口与焦点契约。
