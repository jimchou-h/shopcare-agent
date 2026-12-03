## Why

现有客服追踪已完成验收。此前的真实导出出现过子阶段早于应用根 Span 约 1 ms，生成阶段也缺少实际模型和 token 用量，维护者难以准确读时间线并比较模型调用开销。

## What Changes

- 将导出的阶段起止时间限制在应用根 Span 的时间范围内，保留有效的阶段时间和并行关系。
- 在 DeepSeek 回答生成的观测中记录供应商返回的模型名与 token 计数，并映射到 Langfuse 的 Generation 字段。
- 补齐导出回归和受控复验说明，覆盖生成结果被拒绝或回退、用量缺失以及遥测脱敏。

## Capabilities

### New Capabilities

### Modified Capabilities

- `support-tracing`：为请求阶段增加导出时间边界，为实际回答生成增加模型和用量观测。规格基线由已验收的 `add-support-tracing` 提供。

## Impact

影响 DeepSeek 响应解析、回答生成观测、本地 Trace 与 Langfuse 导出。范围限于本服务的回答生成和导出时间线。延续现有请求诊断 ID、脱敏白名单和响应契约。
