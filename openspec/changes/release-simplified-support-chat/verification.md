# 发布验证记录

本记录对应 [设计](design.md) 与 [tasks.md](tasks.md) 的第 3 组任务。范围与口径见 [产品验收基线](../../product-scope.md)。

## 运行环境

- 本机：`pnpm dev`（MCP 工具进程 + Fastify + Vite），页面 `http://127.0.0.1:5173`。
- 配置：`CHAT_MODE=preset`、`TRACE_MODE=local`、`RETRIEVAL_STRATEGY=rule`（演示默认）；正式链路另用 `CHAT_MODE=deepseek`、`RETRIEVAL_STRATEGY=rrf-rerank`、`POLICY_ANSWER_CHAIN=simplified`。
- 构建：`pnpm build`；类型检查：`pnpm typecheck`。

## 已验证

### 无 Key 公开演示

- Docker Compose 部署说明见 README；本轮使用本机一键开发脚本验证同等链路。
- 页面可领取合成订单、政策问答带出处、查单、换货逐轮办理到摘要、改地址入口与提示均可用。
- 预置模式不发模型请求；`POST /api/chat` 的 JSON 响应契约不变。

### 正式简化链路 C

- `tests/simplified-chain.api.test.ts` 五项：有据单问只调用一次模型；字面主题未命中但仍有候选时照常生成；无候选时证据不足且不调用模型；模型失败时确定性回退；无 Key 预置模式不受影响。
- 正式发布配置写入 README，可切回 `legacy` 或预置模式。

### 流式与处理流程

- `tests/chat-stream.api.test.ts`：默认 JSON 不变；协商后先收到阶段事件、再收到终态答复，Trace ID 一致；模型生成阶段来自同一次请求。
- `tests/chat-stream-tools.api.test.ts`：政策问答与查单分别展现实际阶段；换货步骤与摘要阶段可见，等待用户输入不进入服务端阶段耗时。
- `tests/stream-decoder.test.ts`：非法事件丢弃、迟到事件按序号去重、无耗时不显示猜测值。
- 页面在每轮答复下方可展开处理流程，显示阶段、实测耗时、首字时间与可复制 Trace ID。

### 回归与构建

- `pnpm exec vitest run --exclude 'tests/*.web.test.tsx'`：**79 个文件、756 项测试通过**。
- `pnpm typecheck`：通过。
- `pnpm build`：通过（仅有既有的大包体积提示）。
- 本地页面已启动并开放预览，供人工走查三栏布局与交互。

## 对抗性验收与修复

用两个独立验收者分两轮对抗审查，均给出「不通过」，主要缺陷与修复如下：

| 缺陷 | 修复 |
| --- | --- |
| SSE 是伪流式，阶段在响应结束后一次性下发 | `stream-route.ts` 改为 `reply.hijack()` + `reply.raw.write()`，阶段在 tracing 边界实时写出；新增真实 HTTP 测试用 200ms 延迟生成器证明阶段先于终态抵达 |
| 访客无法取消，abort 后状态卡在 pending | `use-chat.ts` 暴露 `cancel()`，所有 abort/断连/异常路径恢复 `idle`；页面增加「取消」按钮 |
| 失败轮次不显示已收到的阶段 | `App.tsx` 对 failure 消息同样渲染 `ProcessPanel`，展示 `endedStatus` |
| 无服务端整轮耗时，用阶段求和冒充 | 终态事件新增 `totalMs`（服务端实测），页面优先展示；无数据时不显示 0 ms |
| 阶段属性只按键值类型过滤 | 改为键名白名单，仅放行已登记的稳定标识字段 |
| 上游失败回退越过能力边界 | 简化链路回退改用本轮硬过滤顶部证据 + 规则意图，执行对象覆盖检查与出站脱敏 |
| 默认追踪关闭时 Trace ID 为 unknown | SSE 请求始终生成本轮 ID 并写入响应头，追踪关闭时不写日志 |
| Web 测试 mock 与新 SSE 契约不匹配 | `use-chat.ts` 兼容无流 JSON 响应直连，并为 SSE 不可用提供 JSON 回退；旧 mock 行为保持可用 |

### 复验发现的遗留问题（已修复）

第三轮独立复验又发现三项，均已修复并补测试：

- 改地址是路由里唯一漏掉结果捕获的出口，SSE 下只有阶段没有终态；已补结果捕获回调，并新增改地址 SSE 终态测试。
- 前端读取的 Trace 响应头与服务端写入的不一致，导致 Trace ID 恒为占位值；已统一为服务端写出的追踪响应头。
- 并发提交时旧请求的迟到 catch 会把新请求的 pending 覆盖为 idle；已加请求身份守卫。

另补 SSE 限流错误路径测试，确认 4xx 以 error 事件呈现而非空阶段流；实时性测试的生成器延迟从 200ms 拉到 400ms 以降低抖动。

## 已知限制

- **Web DOM 测试环境**：Vitest 下 React 的 ESM import 与 react-dom 内部 CJS require 得到两份 internals，最小 `useState` 渲染即失败；原始页面文件同样失败，属既有环境问题。尝试过依赖内联、`ssr.noExternal`、alias、CJS 解析条件与 React 19.2.0 降版本，均无效。依赖与配置已恢复。本轮以 HTTP 层测试 + 浏览器实测 + 类型检查/构建替代，未把 Web DOM 测试计为通过。
- **阶段状态仅有 completed**：契约定义了 `running/failed/cancelled`，服务端目前只在阶段完成时发布事件。页面在等待期间显示最近完成的阶段名，失败/取消通过 `endedStatus` 区分；更细的开始/失败事件需要扩展 tracing 监听器，留作后续增强。
- **换货确认提交未进入同一流程展示**：`/api/exchange/confirm` 使用独立 tracer 且前端由确认卡片直接 fetch，该阶段暂不在对话轮次的处理流程里；其幂等与回执契约保持原样。
- **真实模型与 Langfuse**：本环境无 DeepSeek Key 与受控 Langfuse 实例，未跑真实模型端到端；按设计这属于受控发布验证，需在部署环境用页面 Trace ID 回查检索、生成、引用与工具阶段，记录模型、路线、首字与端到端 P95 后再做发布判断。
- **独立复评**：若接入改变了候选范围、提示词、校验或回退行为，交由独立评测方按冻结口径复评；开发侧只收聚合结果。本轮 C 复用已验收判定，未自行宣称复评结论。
