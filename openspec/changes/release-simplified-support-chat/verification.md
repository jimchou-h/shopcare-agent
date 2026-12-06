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

## 已知限制

- **Web DOM 测试环境**：Vitest 下 React 的 ESM import 与 react-dom 内部 CJS require 得到两份 internals，最小 `useState` 渲染即失败；原始页面文件同样失败，属既有环境问题。尝试过依赖内联、`ssr.noExternal`、alias、CJS 解析条件与 React 19.2.0 降版本，均无效。依赖与配置已恢复。本轮以 HTTP 层测试 + 浏览器实测 + 类型检查/构建替代，未把 Web DOM 测试计为通过。
- **真实模型与 Langfuse**：本环境无 DeepSeek Key 与受控 Langfuse 实例，未跑真实模型端到端；按设计这属于受控发布验证，需在部署环境用页面 Trace ID 回查检索、生成、引用与工具阶段，记录模型、路线、首字与端到端 P95 后再做发布判断。
- **独立复评**：若接入改变了候选范围、提示词、校验或回退行为，交由独立评测方按冻结口径复评；开发侧只收聚合结果。本轮 C 复用已验收判定，未自行宣称复评结论。
