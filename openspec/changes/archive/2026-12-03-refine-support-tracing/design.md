## Context

`add-support-tracing` 已通过验收并归档。本 Change 基于 `openspec/specs/support-tracing/spec.md` 提供的本地记录、Langfuse 导出和诊断 Trace ID。现有阶段用结束时间和耗时恢复起点，两种计时精度可能带来毫秒级偏差。现有回答生成会校验供应商输出，校验结论和调用是否消耗 token 是两个独立事实。

## Goals / Non-Goals

**Goals:** 在 Langfuse 导出中保证父子时间区间有效，并以同一条生成观测记录调用结果和供应商返回的模型用量。

**Non-Goals:** 调整应用根 Span 的父上下文、补齐其他模型调用阶段的用量、估算账单成本、采集提示词或回答原文。

## Decisions

- 在 OTel 导出边界修正时间。用根请求的开始与结束确定有效区间，先把阶段结束时间夹到区间内，再把原阶段起点夹到根开始与修正后的阶段结束之间。有效阶段保持原样，完全越界的阶段缩至最近的边界。保留原始阶段排序、并行关系及本地计时记录，避免用展示修正影响阶段耗时统计。
- DeepSeek 客户端独立解析可选遥测元数据。模型标识执行长度、格式和服务端允许值校验。输入、输出计数取自响应的 `usage.prompt_tokens` 和 `usage.completion_tokens`，仅在两项均为非负安全整数时记录，零是合法值。元数据缺失或非法时省略相应遥测，按原路径处理业务结果。
- 供应商响应解析后随同一次回答生成传递模型元数据，在接受、拒绝或回退时都记录同一次调用，防止重复计数。用量随实际调用产生，缺失时留空。预置回答不产生模型用量。
- 本地 Trace 扩充生成阶段的允许字段。Langfuse 将实际调用的回答生成阶段映射为 `GENERATION`，用官方模型和用量属性写入原生字段。导出保持无输入、输出、凭证和原始错误文本。先用固定响应和导出替身自动验收，再在受控实例用合成问句回查一次真实 Generation。

## Risks / Trade-offs

- 时间夹紧会缩短越界阶段的展示区间。对齐结果只用于导出时间线，保留本地原始耗时以便诊断。
- 真实用量随供应商响应而异。验收核对模型与输入、输出数值的映射，费用显示不属于通过条件。

## References

- [DeepSeek Chat Completions 响应契约](https://api-docs.deepseek.com/api/create-chat-completion/)
- [Langfuse OpenTelemetry 字段映射](https://langfuse.com/integrations/native/opentelemetry)
