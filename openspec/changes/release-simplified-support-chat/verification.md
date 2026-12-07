# 发布验证记录

本记录对应 [设计](design.md) 与 [tasks.md](tasks.md) 的第 3 组任务。范围与口径见 [产品验收基线](../../product-scope.md)。

## 运行环境

- 本机：`pnpm dev`（MCP 工具进程 + Fastify + Vite），页面 `http://127.0.0.1:5173`。
- 配置：`CHAT_MODE=preset`、`TRACE_MODE=local`、`RETRIEVAL_STRATEGY=rule`（演示默认）；正式链路另用 `CHAT_MODE=deepseek`、`RETRIEVAL_STRATEGY=rrf-rerank`、`POLICY_ANSWER_CHAIN=simplified`。Compose 的 `app.environment` 已显式透传这些链路变量与检索依赖变量，`docker compose config` 在注入宿主机取值后渲染出对应值。
- 构建：`pnpm build`；类型检查：`pnpm typecheck`。

## 已验证

### 无 Key 公开演示

- Docker Compose 部署说明见 README；无 Key 演示已在隔离 Docker 环境跑通，政策问答与 MCP 查单可用，查单 Trace ID 在聊天端与工具端一致。
- 页面可领取合成订单、政策问答带出处、查单、换货逐轮办理到摘要、改地址入口与提示均可用。
- 预置模式不发模型请求；`POST /api/chat` 的 JSON 响应契约不变。

### 正式简化链路 C

- `tests/simplified-chain.api.test.ts` 五项：有据单问只调用一次模型；字面主题未命中但仍有候选时照常生成；无候选时证据不足且不调用模型；模型失败时确定性回退；无 Key 预置模式不受影响。
- 正式发布配置写入 README，可切回 `legacy` 或预置模式。

### 流式与处理流程

- `tests/chat-stream.api.test.ts`：默认 JSON 不变；协商后先收到阶段事件、再收到终态答复，Trace ID 一致；模型生成阶段来自同一次请求。
- `tests/chat-stream-tools.api.test.ts`：政策问答与查单分别展现实际阶段；换货步骤与摘要阶段可见，等待用户输入不进入服务端阶段耗时。
- `tests/stream-decoder.test.ts`：非法事件丢弃、迟到事件按序号去重、无耗时不显示猜测值、同一阶段 running 到 completed 更新而非重复。
- 阶段在 tracing 边界开始时即发 `running`，结束时发 `completed`，页面等待模型时显示真正正在执行的阶段；生成阶段进行中不携带耗时。
- 页面在每轮答复下方可展开处理流程，显示阶段、实测耗时、首字时间与可复制 Trace ID；同一次阶段的 running 与 completed 共用序号，只显示一行。
- 换货确认提交沿用本轮 Trace ID，`business.exchange_confirm` 阶段写回同一条助手消息的流程面板；等待提交时显示进行中，回执后显示完成。
- Web 测试的请求 mock 与断言已按 SSE 契约迁移到 `POST /api/chat/stream`，`pnpm test` 不再排除 `*.web.test.tsx`。

### 回归与构建

- `pnpm test`：**88 个文件、803 项测试全部通过**（含全部 `*.web.test.tsx`）。
- `pnpm typecheck`：通过。
- `pnpm build`：通过（仅有既有的大包体积提示）。
- 本地页面已启动并开放预览，供人工走查三栏布局与交互。

## 对抗性验收与修复

用两个独立验收者分两轮对抗审查，均给出「不通过」，主要缺陷与修复如下：

| 缺陷 | 修复 |
| --- | --- |
| SSE 是伪流式，阶段在响应结束后一次性下发 | `stream-route.ts` 改为 `reply.hijack()` + `reply.raw.write()`，阶段在 tracing 边界实时写出；新增真实 HTTP 测试用 400ms 延迟生成器证明阶段先于终态抵达 |
| 访客无法取消，abort 后状态卡在 pending | `use-chat.ts` 暴露 `cancel()`，所有 abort/断连/异常路径恢复 `idle`；页面增加「取消」按钮 |
| 失败轮次不显示已收到的阶段 | `App.tsx` 对 failure 消息同样渲染 `ProcessPanel`，展示 `endedStatus` |
| 无服务端整轮耗时，用阶段求和冒充 | 终态事件新增 `totalMs`（服务端实测），页面优先展示；无数据时不显示 0 ms |
| 阶段属性只按键值类型过滤 | 改为键名白名单，仅放行已登记的稳定标识字段 |
| 上游失败回退越过能力边界 | 简化链路回退改用本轮硬过滤顶部证据 + 规则意图，执行对象覆盖检查与出站脱敏 |
| 默认追踪关闭时 Trace ID 为 unknown | SSE 请求始终生成本轮 ID 并写入响应头，追踪关闭时不写日志 |
| Web 测试 mock 与新 SSE 契约不匹配 | 测试替身改为真实 SSE Response；请求地址断言统一到 `/api/chat/stream`，领取文案拆节点后按订单号与商品名断言 |

### 复验发现的遗留问题（已修复）

第三轮独立复验又发现三项，均已修复并补测试：

- 改地址是路由里唯一漏掉结果捕获的出口，SSE 下只有阶段没有终态；已补结果捕获回调，并新增改地址 SSE 终态测试。
- 前端读取的 Trace 响应头与服务端写入的不一致，导致 Trace ID 恒为占位值；已统一为服务端写出的追踪响应头。
- 并发提交时旧请求的迟到 catch 会把新请求的 pending 覆盖为 idle；已加请求身份守卫。

另补 SSE 限流错误路径测试，确认 4xx 以 error 事件呈现而非空阶段流；实时性测试的生成器延迟从 200ms 拉到 400ms 以降低抖动。

## 发布验收反馈修复（2026-12-07）

首轮发布验收给出「暂不通过」，四项反馈均已修复并补验证：

1. **Docker 没有启用 C**：`docker-compose.yml` 的 `app.environment` 原先只透传 `CHAT_MODE` 与 Key，没有透传 `POLICY_ANSWER_CHAIN` 与 `RETRIEVAL_STRATEGY`。现已补齐链路与检索依赖变量，README 同步更新启动命令；`docker compose config` 注入宿主机取值后确认容器收到 `simplified` 与 `rrf-rerank`。
2. **Web 回归 14 项失败**：全量 `pnpm test` 复现后，按 SSE 契约迁移 `tests/app.web.test.tsx` 与 `tests/exchange-chat.web.test.tsx` 的 mock/断言；另修正三栏布局拆分领取文案后的断言。最终 **803/803 通过**。
3. **流程面板缺 running 与换货确认**：tracing 监听器新增 `startSpan`，服务端在生成、召回、重排、证据筛选、影子判定、查单、换货步骤与确认开始时发布 running 事件；前端把同序号的 running 更新为 completed。换货确认复用本轮 Trace ID，并把 `business.exchange_confirm` 阶段写回同一条助手消息。
4. **验收记录失实**：删除「Web DOM 环境阻塞」「阶段只有 completed」「换货确认未接入流程」三条已不成立的限制；保留真实模型、Langfuse 与独立复评作为受控发布待办。

### 第二轮复验：处理流程面板

复验用「换货期限是多久？」跑实际 SSE，再按页面合并逻辑处理事件，发现三项显示缺陷，均已修复：

1. **同一阶段显示两行**：SSE 监听器原先每发一帧就自增 `sequence`，running 与 completed 被当成两个实例。现在按阶段名维护待完成队列，同一次执行的 running 与终态共用序号，完成事件更新原行并填耗时；测试断言两者序号相同。
2. **政策问答混入订单查询**：`business.order_query` 的开始事件原先在路由判断前就发出，政策问句因此留下悬挂的「进行中」。现在由 `handleOrderQuestion` 在真正认领请求时才发开始事件；`chat.route` 也改为先 running 后 completed，并在业务分支结束后结算。测试断言政策问答没有订单查询阶段，且能力路由顺序正确。
3. **`TRACE_MODE=off` 没有阶段**：页面进度原先依赖遥测导出器。现在 SSE 在追踪关闭时使用只发布进度的 trace 句柄，正常发阶段与 Trace ID，但不写日志、不导出；测试覆盖默认 Compose 配置下的阶段流。

计时口径复验一致：`firstTokenMs` 由浏览器从发请求计到收到可展示正文，`totalMs` 由服务端计到结果就绪；两者相差的传输与浏览器处理时间符合预期。

### 第三轮复验：取消与回退留痕

复验又发现两项流程记录缺口，均已修复：

1. **取消后流程丢失**：原先取消分支只清空 `liveProcess`，已抵达的阶段没有写进会话。现在取消会新增一条 `role=cancelled` 消息，复制已收到的阶段并标记 `endedStatus=cancelled`；页面展示「本轮请求已取消」并可展开回看。被新请求取代的旧请求不写回，避免串线。
2. **回退看不出来**：模型失败并走确定性回退时，`generation.answer` 原先仍以 completed 呈现。现在简化链路与既有链路的上游失败、校验失败、证据不足回退都把该阶段标为 `failed` 并带 `fallback: true`；前端时间线保留该标记，流程面板在「生成答复」旁显示「回退」。

计时口径保持不变：浏览器首字时间与服务端整轮耗时各自独立，不因取消或回退改成估算值。

### Langfuse 追踪完善（2026-12-07）

- `generation.answer` 新增 `modelInputCandidateIds`：直接取本次 `generate()` 收到的 `candidates[].faqId`，保留调用顺序；没有发起模型调用时不写该属性。`retrieval.candidates.candidateIds` 与 `evidence.selection.candidateIds` 仍分别记录各自阶段的候选，三者互不替代。
- 新增固定枚举 `generationReasonCode`，区分 `model_insufficient_evidence`（模型主动报证据不足）、`policy_detail_not_specified`（政策未说明所问细节）、`citation_validation_failed`（服务端引用/事实校验失败）与 `upstream_error`（上游异常）。二者都登记在既有遥测允许列表中；入模名单按条款 ID 数组裁剪，原因码只接受固定枚举。
- `generation.answer` 在 `citation_validation_failed` 时再补 `validationProblem`，直接复用 `validateGeneration()` 返回的固定枚举 `unknown_candidate` / `quote_mismatch` / `answer_invalid` / `fact_mismatch` / `topic_mismatch`；校验通过时省略。业务校验规则与 Prompt 未改动，允许列表同样只放行这些枚举。
- 新增 `tests/generation-trace-candidates.test.ts`，断言追踪里的入模名单与模型替身实际收到的名单一致且保序，并覆盖模型主动拒答、政策未说明细节、引用校验失败、上游异常、未调用模型与允许列表收紧。
- 更新 `docs/tracing.md` 的 Span 属性表与原因码说明；检索、提示词与回答行为均未改动。

验收实测：本地简化版 C + Langfuse 用「我收到货14天后还能退货嘛？」跑一轮，Trace ID `8a031cd6a9c778714b92a6a311efa629`。SSE 的 `generation.answer` 与同一 Trace 的 Langfuse observation 一致：`modelInputCandidateIds` 为 `faq-return-window`、`faq-return-refund`、`faq-exchange-window`、`faq-return-condition`、`faq-exchange-condition`，说明 `faq-return-window` 确实实际入模且排在第一位；`generationReasonCode` 为 `citation_validation_failed`，最终答复为 `insufficient_evidence`。Langfuse 中该 observation 类型为 `GENERATION`，元数据属性与页面事件逐项一致。

诊断字段复测：同一问句再跑一轮，Trace ID `8e93659da6938d94d3372c4323d2cd2f`。SSE 的 `generation.answer` 为 `generationReasonCode=citation_validation_failed`、`validationProblem=fact_mismatch`，最终 `insufficient_evidence`；`faq-return-window` 仍实际入模且排在第一位。说明这次卡在数字事实核对：模型正文中的期限与 `faq-return-window` 原文不一致，而不是引文不匹配或主题不匹配。
Langfuse 同一 Trace 的 `shopcare.generation.answer` observation 回查到相同属性：类型 `GENERATION`、`status=clarify`、`generationReasonCode=citation_validation_failed`、`validationProblem=fact_mismatch`，入模名单逐项一致。

验证：`pnpm test` 89 个文件 / 811 项通过，`pnpm typecheck`、`pnpm build`、`openspec validate --strict` 全部通过。

## 2026-12-07 精排直答门槛试算

- 按任务 1.3 试算多候选 `top1 >= 0.98 && top2 < 0.40` 与真实单候选 `score >= 0.98`。运行政策问答正常检索入口，使用真实硅基流动向量模型 `BAAI/bge-large-zh-v1.5`、重排模型 `BAAI/bge-reranker-v2-m3` 和语料版本 `2026-12-02.1`。通过重排适配器的包装记录每条原始分数，生成使用固定替身，按原始分数模拟分流。直接答复的初步判断沿用公开标注的出处与关键事实。
- 公开 `v1` 开发集的 12 条政策题全部实际执行 `rrf-rerank`，均获得 5 条完整分数。多候选门槛命中 **0/12**，预估节省生成调用 **0 次**，直答准确率无样本可计算。有三题第一名达到 `0.98`，其第二名分别为 `0.89580`、`0.77281`、`0.91878`。
- 全库开发集未自然出现单候选。单独使用一条退货期限条款构造三个单候选夹具，标准期限问、签收 14 天和未收录手续费的分数分别为 `0.97928`、`0.72383`、`0.00642`，命中 **0/3**。夹具只用于观察单候选评分口径。
- 用同一批开发分数试算，`0.88 / 0.40` 选出 1/12，`0.98 / 0.90` 选出 2/12，`0.98 / 0.93` 选出 3/12。入选条目的预置答复均通过对应的出处与关键事实检查。这是探索结果，尚需覆盖无答案、相近政策和个案问法的开发样本，以及冻结门槛后的独立复评。
- `98/40` 保留为试算对照，任务 1.3 的发布门槛待定。以上结果对应离线分流模拟，实际 HTTP 和 SSE 仍使用当前问答逻辑。

## 任务 1.2 与 1.3 交付记录

### 1.2 模型答复验收诊断化

- `validateGeneration()` 现在把自由文本数字、起算点、费用归属等词面事实结果，以及规则意图/诉求白名单冲突，放进 `diagnostics` 诊断数组；它们不再否决答复。非法引用、引文不可追溯、响应结构异常与出站脱敏仍是硬校验。
- `generation.answer` 以 `validationDiagnostics` 记录固定枚举诊断；`validationProblem` 只保留真正否决答复的问题枚举。
- 简化链路进入生成后，模型超时或上游故障返回 502 可重试错误，不再用候选排名二次直答或确定性回退；HTTP 与 SSE 共用同一用例，SSE 以 error 事件呈现，生成阶段标记 `generationReasonCode=upstream_error`。
- 更新既有回归：词面事实冲突改为期望正常答复并带诊断，脱敏回退用例改用非法引文触发，SSE 上游故障改为可重试错误。

### 1.3 精排后直答

- 服务端新增 `DIRECT_ANSWER_ENABLED`、`DIRECT_ANSWER_MULTI_TOP1_MIN`、`DIRECT_ANSWER_MULTI_TOP2_MAX`、`DIRECT_ANSWER_SINGLE_MIN`，默认关闭；门槛未冻结前继续走生成。Compose 与 README 已透传/说明。
- 保留精排器按条款 ID 返回的原始分数与执行状态；融合分数不参与直答。开启直答时对本轮全部候选完整打分，供应商漏分、只请求 Top N、检索或重排降级都不满足直答条件。
- 多候选要求第一名达到下限且第二名低于上限；真实单候选单独使用单候选下限。还要求精确问法命中已维护条款、单一主题、答复与出处可执行脱敏与响应结构校验，个案、多事项和低分问法继续走生成。
- 命中时返回 `mode=direct` 的带出处答复，DeepSeek 调用为零；HTTP 与 SSE 共用 `answerChatQuestion()` 中的同一分流，`direct.answer` 阶段记录 `direct_selected` 或具体未命中原因，页面标签显示「精排直答」。
- 定向测试覆盖 HTTP 命中、SSE 命中、真实单候选、低分、近分、供应商漏分、Top 1 截断、个案问法和重排降级。

验证：`pnpm test` 90 个文件 / 825 项通过，`pnpm typecheck`、`pnpm build`、`openspec validate --strict` 全部通过。正式直答门槛仍以冻结配置后的独立评测为准，task 3.1 不因开发集试算而关闭。

## 已知限制

- **真实模型与 Langfuse**：本机已用 `.env` 中的 DeepSeek 与 Langfuse 凭据跑通简化版 C，并用页面 Trace ID 回查生成阶段；这属于本地联调证据，不替代受控发布验证。正式发布仍需用部署环境凭据复核模型链路、检索路线、引用阶段与工具阶段，记录首字与端到端 P95 后再做发布判断。
- **独立复评**：若接入改变了候选范围、提示词、校验或回退行为，交由独立评测方按冻结口径复评；开发侧只收聚合结果。本轮 C 复用已验收判定，未自行宣称复评结论。
