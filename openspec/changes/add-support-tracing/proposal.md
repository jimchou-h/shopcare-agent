## Why

评测能指出哪道政策题失败，但开发者仍需从不同入口找线索，才能判断是召回、重排、证据判定还是业务执行出了问题。需要把一轮请求与后续确认关联起来，为日常排障和后续 MCP 接入提供可回查的链路。

## What Changes

- 为聊天和换货确认请求提供 Trace ID，并记录护栏、检索、证据判定、响应和业务执行的关键步骤。
- 使用 OpenTelemetry 采集追踪。本地支持无凭证输出，受控环境可将同一类脱敏轨迹导出到 Langfuse 查看。
- 将离线评测明细关联到 Trace ID，交付可复跑的重排、拒答与换货诊断示例。

## Capabilities

### New Capabilities

- `support-tracing`：提供可关联、可脱敏的客服请求追踪与评测诊断。

### Modified Capabilities

## Impact

涉及 Fastify 应用装配、聊天与换货确认入口、检索与业务执行观察点、评测报告以及开发环境配置。浏览器可获得诊断 ID，受控环境负责保存和查看详细 Trace。
