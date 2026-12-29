# OpenTelemetry与Langfuse

🟢 已实现 · 核对日期 2026-12-23 · [返回目录](../README.md)

> 让一次请求的各个阶段共用一个追踪标识。先确认走了哪条路，再问目标证据在哪一步消失。

## 解决什么问题

用户只看到“需要补充信息”，开发者怎么知道是检索没找到、生成主动拒答，还是引文没通过？先拿到这一次请求的 Trace ID。

## 基础原理

Trace 关联一轮处理。Span 描述某个阶段，属性携带有限的运行事实。OpenTelemetry 提供记录和导出的基础，Langfuse 负责查看、筛选和分析接收到的轨迹。

## 项目当前实现

[追踪记录器](../../../src/server/tracing/recorder.ts)组织请求和阶段。[属性允许列表](../../../src/server/tracing/attributes.ts)限制出口。[Langfuse 接入](../../../src/server/tracing/langfuse.ts#L256)写服务名、部署环境与版本。按 Trace ID 找到 `shopcare.request` 后，核对运行环境及 release，避免拿旧部署解释新行为。

## 执行流程

```mermaid
flowchart TD
    A[找到本轮 Trace ID] --> B[确认环境和版本]
    B --> C[核对分类与实际检索路由]
    C --> D[查看实际入模 ID]
    D --> E[核对生成与证据原因码]
    E --> F[用公开样例复现]
```

### 假设顾客说“只回答了发起时间，到账呢？”

| 排查顺序 | 看什么 | 能回答的问题 |
| --- | --- | --- |
| 找到请求 | Trace ID、环境、版本 | 看的是否正是顾客这次请求？ |
| 检查路由 | 意图、直答、缓存及降级状态 | 本轮真的执行了检索和生成吗？ |
| 对照候选 | beforeIds、afterIds | 排序前后目标条款位置变了吗？ |
| 核实生成 | modelInputCandidateIds、validationProblem | 目标是否发给模型，是否出现校验问题？ |
| 核对终态 | 业务状态、可见引用与耗时 | 顾客最终拿到什么，慢在哪段？ |

**三个词怎么记？** Trace 是一次请求的整体记录。Span 是其中一段工作，例如检索或生成。Attribute 是这段工作附带的字段，例如条款 ID、耗时或降级原因。OpenTelemetry 负责组织和传递这些观测，Langfuse 是项目可选的查看与分析出口。不同路径产生的阶段不同，不能要求每条记录都填满所有字段。

## 技术选型与取舍

诊断时用 `modelInputCandidateIds` 看本次真实入参。缺字段先确认是否真的发生生成、是否启用导出和字段是否登记。保留枚举与 ID，减少在外部平台存储原问和订单数据的风险。

上下文改写另记固定组别、实际路径、跳过/降级原因、目标条款 ID、召回表数、问题编码条数与耗时，不写原问、改写问、历史、页句柄、Cookie 摘要或凭证。生产默认 B 实际改写时记录这些字段；未触发回退 A 且未显式注入组别时保持原单问轨迹，追踪关闭时同样不产生出口。

## 踩过的坑

看到召回第一名不等于它已入模。看到 `citation_validation_failed` 也只能定位到校验层，仍要查具体原因及版本。[候选追踪测试](../../../tests/generation-trace-candidates.test.ts)给出可复现的观测点。

**为什么只记 ID？** [字段定义](../../../src/server/tracing/attributes.ts#L46)把入模列表、校验问题和诊断分开。ID 能定位证据去向，无法单独证明一句话的意思正确。要判定事实是否遗漏，仍需合规留存的评测材料。不要为了排错把用户原话、提示或凭证塞进自由文本字段。

**没看到轨迹就说明业务失败吗？** [导出测试](../../../tests/support-tracing-export.test.ts#L125)验证导出器运行时报错时业务仍可完成。显式选择 Langfuse 却缺必要凭证则在启动阶段报错。这两个失败时机对可用性的影响不同。

## 局限与演进方向

没有原文时无法仅凭轨迹断定语义对错。离线使用授权样例复盘。并行 span 可能重叠，子阶段时长不要直接求和当整轮耗时。

## 验证要点

**Langfuse 能代替评测吗？** 它能还原一次请求做了什么。判断“本来应该答什么”还需要标注和相同条件下的对照。看[导出边界测试](../../../tests/support-tracing-export.test.ts)。

**有入模 ID，但没有最终答复，怎么判断？** 在[生成轨迹用例](../../../tests/generation-trace-candidates.test.ts)里，上游异常仍可留下已发出的名单。继续查请求结果、拒绝原因与 SSE 终态。历史[任务基线](../../evaluation/task-baseline.md)只导到内存，不能指望在远程界面找到那次记录。

[设计边界](../../../openspec/specs/support-tracing/spec.md) · [返回专题目录](../README.md#模块目录)

```sh
pnpm exec vitest run tests/generation-trace-candidates.test.ts tests/support-tracing-export.test.ts
```
