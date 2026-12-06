## Why

顾客已经能在对话里查自己的示例订单。为后续复用订单工具和跨进程排障，需要把这条已有路径接入可独立运行的 MCP 服务，并验证协议边界上的会话归属和故障处理。[产品目标与验收基线](../../product-scope.md)

## What Changes

- 通过内部 MCP 服务提供一个只读查单工具。聊天服务继续负责识别意图、补问单号和解析会话，工具服务核验委托和订单归属。
- 沿用已有订单数据和页面交互，支持 Docker Compose 无模型 Key 演示。工具超时或不可用时提供可重试反馈，并保留当前会话和待补状态。
- 用同一个 Trace ID 核对 HTTP 查单与 MCP 执行结果。轨迹只记录耗时、工具名和稳定结果码。

## Capabilities

### New Capabilities

### Modified Capabilities

- `visitor-order-query`：访客从同一对话通过 MCP 安全查询自己的订单，工具故障可诊断和重试。

## Impact

涉及聊天查询用例、订单读取、独立 MCP 服务、Docker Compose 和脱敏追踪。MCP 首版范围为只读查单。已有售后办理继续走原流程。后续 `release-simplified-support-chat` 统一交付简化版 C、网页 SSE、页面样式优化与上线验收。
