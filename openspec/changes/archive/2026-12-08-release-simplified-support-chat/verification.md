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

## 直答设计复验与调整

- 在 `0accf58` 上通过 SSE 和固定精排替身复现两条误直答。「退货期限我已经知道了，只想知道怎么联系人工」与「我收到货 14 天后还能无理由退货吗」均返回通用期限。精排对 10 条候选仅返回 9 条分数时也能返回直答。模型拒答与非法引文在满足旧回退条件时仍可能返回预置答复。
- 任务 1.2 与 1.3 重新打开。正式直答改为已审核完整问法匹配，先处理当前业务诉求。`98/40` 保留为离线试算结果。以上交付记录反映上一版实现，待按修订后的规格复验。

## 修订后收口验证（2026-12-07，1.3 → 1.2 → 3.1）

### 冻结口径

- 直答集 `content/direct-answers.json`（版本 `2026-12-07.1`，SHA-256 `a05eb6499fcf29d6a1d99029b722ea2f7321d90740d7f8e4bf9501eabba0374d`）：两条完整问法「退货期限是多久？」「退货邮费谁承担？」，各自绑定条款 ID 与冻结答复。
- 语料版本 `content/version.json` 为 `2026-12-02.1`（SHA-256 `ca41272575085c037370988300f6f9fb039135abe72ad26e884edcfe2925017c`），冻结答复与条款结论逐条一致；语料版本或条款权限、有效期不通过时不得直答。
- 服务端只保留 `DIRECT_ANSWER_ENABLED`，默认关闭；`98/40`、单候选 `98` 及三项门槛变量只属于上一版离线试算，已从 Compose 与说明中移除。

### 1.3 修订实现

- 直答改为检索前的完整问法匹配：归一化仅限首尾空白、大小写和句末标点，数字、否定、条件与附加诉求保留；命中后复核冻结答复、绑定条款、语料版本、权限与有效期，执行响应结构和出站脱敏校验。
- 业务路由先处理当前诉求：`src/server/chat/handoff.ts` 识别明确转人工请求（含政策背景混合句），当前部署没有交接能力时返回 `status=handoff` 固定提示；页面增加对应渲染，不展示政策出处。
- 命中时 `mode=direct`，检索、精排与生成调用均为零，HTTP 与 SSE 共用 `answerChatQuestion()`；`direct.answer` 记录 `direct_selected` / `direct_not_matched` / `direct_clause_unavailable` / `direct_not_covered`，页面标签为「已审核问法直答」，流程面板同步。
- 定向测试 `tests/direct-answer.api.test.ts`、`tests/direct-answers.test.ts`、`tests/config.test.ts`、`tests/app.web.test.tsx`：覆盖 HTTP/SSE 零检索零模型、转人工混合句、14 天个案、附加诉求、同主题高分、版本/权限/有效期拒绝、开关对照与页面来源文案。

### 1.4 转人工分流收紧

- `src/server/chat/handoff.ts` 用分句范围判定肯定/否定/转述：只有明确肯定请求直达人工提示；「不用转人工」这类否定只约束所在分句，「我不是问政策，我要转人工」的否定不覆盖转人工，仍按明确请求处理。
- `src/server/chat/handoff-classifier.ts` 对否定、转述和歧义做三分类（`handoff` / `continue_route` / `clarify`），只发送脱敏问句；无 Key、分类失败或结果仍不确定时统一返回「请问你希望办理什么？」。
- 转人工判定移到业务认领之前：办理中明确请求直接返回无法转接，不读取或改写流程进度；后续补原因仍从原步骤继续。HTTP 与 SSE 共用同一分流，`chat.handoff` 阶段记录规则与分类决策。
- `tests/handoff-intent.api.test.ts` 覆盖两种否定范围、三分类结果、分类失败、无 Key 澄清、脱敏请求体、SSE 阶段与办理中保留进度。

### 1.4 收口补充与 1.5 统一意图路由

- 1.4 补上改地址办理中的明确转人工：识别发生在流程认领之前，不消费地址槽位；恢复后正常补齐地址仍到摘要。换货与改地址两条流程均已覆盖。
- `src/server/chat/handoff.ts` 增加统一意图路由规则：明确政策/换货/改地址/转人工/查单请求零分类；「不用转人工，我要改地址」这类带否定的明确办理按分句识别，不被拖进分类。人工否定与转述覆盖「不是」「用不着」「客服说」「我想转人工，不过不用转人工了」等变体，以最后一个相关分句为准。
- `src/server/chat/handoff-classifier.ts` 对歧义请求至多一次三/五意图分类，结果按 schema 校验为 `policy | exchange | address | handoff | clarify`；模型输入只含脱敏问句、流程状态枚举与是否有会话，省略式门牌地址也在入模前遮盖。无 Key、分类失败、非法输出或仍不确定时给针对性澄清，不触碰流程进度。
- 分类选中当前正在办理的流程时不重启、不作废旧摘要；选中政策时直接让路给政策用例；选中另一流程时仍走既有互斥与恢复。查单入口和结构化按钮动作先于文本分流，不被模型结论吞掉。
- 追踪区分路由与生成：`chat.intent_route` 只在路由决策时产生，记录 `intent` / `routeSource` / `reason`；`generation.answer` 独立记录入模名单与生成耗时。`chat.route` 带最终意图，页面阶段标签为「意图分流」。
- `tests/intent-routing.api.test.ts`、`tests/intent-routing-adversarial.test.ts`、`tests/handoff-intent.api.test.ts` 覆盖四类明确请求零分类、单次模型分流、五意图入口、办理中插问/切换/保留、查单与按钮动作优先、无 Key/失败澄清、脱敏与 Trace 分离。

#### 对抗性验收（一轮）

- 两名独立验收者从不同角度给出「不通过」，指出规则正则漏判、分类判政策被流程吞掉、同流程被重启、查单与按钮动作被短路、入模地址脱敏不全等缺陷。
- 已逐项修复并固化为 `tests/intent-routing-adversarial.test.ts` 的 18 项回归：表驱动规则边界、带前缀切换、查单优先、同流程不重启、政策让路、按钮动作优先、门牌地址脱敏。
- 全量 `pnpm test`：**95 个文件、877 项通过**；`pnpm typecheck`、`pnpm build` 通过。

### 路由口径复验修正（2026-12-07 晚）

- 人工快路径只保留少量高频肯定表达（如「转人工」「帮我转人工」「我要人工」「找人工客服」），按分句归一化匹配；「人工客服几点上班？」「我该申请换货还是转人工？」不再直达人工提示，各进入一次模型分类。
- 同句同时明确要求换货和改地址时不固定先办换货：交给一次模型分类；模型仍不确定、无 Key 或分类不可用时只问「你想先办哪一项？」，已有办理流程保留，且不自动启动新流程。
- 歧义入口扩展到没命中业务关键词的纠错问句，例如「我把门牌号写错了，还能改吗？」；模型判断不清给澄清，分类服务超时或失败给可重试错误（SSE 为 error 事件）。
- `chat.route` 的 `routeSource` 按实际决策记录：明确规则直达为 `rule`，采用模型判断为 `model`，无路由决策不写；同流程插问也按实际来源记录，不再写死 `model`。
- 新增回归：`tests/intent-routing-adversarial.test.ts` 覆盖上述四个问句、服务失败重试与 Trace 来源；`pnpm test` 全量 **95 个文件、884 项通过**，`pnpm typecheck`、`pnpm build` 通过。

### 1.2 修订实现

- `src/server/chat/simplified-answer.ts` 移除引用校验失败后的确定性回退：模型主动拒答返回「现有政策依据不足」，引用核验失败返回「引用未能通过核验」，均不复用预置答复；政策细节未说明仍返回固定说明。
- 词面数字与规则意图冲突仅写入 `validationDiagnostics`，合法引用照常作答；上游故障在 HTTP 返回 502、SSE 返回 error 事件，生成阶段标记 `upstream_error`，不发生二次直答或回退。
- `tests/reply-boundary.api.test.ts` 覆盖 HTTP 与 SSE 的拒答、细节未说明、非法引文、词面诊断、出站脱敏与上游故障；连同 1.4/1.5 的分流用例，`pnpm test` 全量 **95 个文件、877 项通过**，`pnpm typecheck`、`pnpm build` 通过。

### 3.1 可复现记录与发布前置

- 复现部署：先在 `.env` 配好 `DEEPSEEK_API_KEY`，再执行 `DIRECT_ANSWER_ENABLED=true TRACE_MODE=langfuse docker compose up -d --build`；Compose 已缺省 `deepseek + simplified + rrf-rerank + 重排开启`，不再依赖显式传链路变量，也不再传分数门槛。
- 复现请求：`POST /api/chat/stream`，`Accept: text/event-stream`，分别发送「退货期限是多久？」（预期 `final.response.mode=direct` 且无检索阶段）、「我收到货 14 天后还能退货嘛？」（预期进入生成）、「退货期限我已经知道了，只想知道怎么联系人工」（预期 `status=handoff`）。
- 回查方式：从响应头 `x-shopcare-trace-id` 取 Trace ID，在 Langfuse 项目 `cmx78mg2x0apaad0jm442hu10` 回查 `shopcare.direct.answer` / `shopcare.generation.answer` / `shopcare.request`，核对决策原因、入模名单、诊断字段与实测耗时。
- 恢复步骤：关闭 `DIRECT_ANSWER_ENABLED` 即回到生成路径；`POLICY_ANSWER_CHAIN=legacy` 回到历史门禁链路；显式 `CHAT_MODE=preset POLICY_ANSWER_CHAIN=legacy RETRIEVAL_STRATEGY=rule` 才回到无 Key 排障演示。缺省部署不再自动回退预置。
- 发布口径：冻结问法、答复与语料版本后，用独立方设计的留出集复跑聚合报告（整轮质量、直答覆盖率、分流/生成调用与 token），并用部署环境凭据复核首字与端到端 P95。本节下方「发布收口实测」记录了本轮结果；3.1 据此收口。

## 已知限制

- **真实模型与 Langfuse**：本机已用 `.env` 中的 DeepSeek 与 Langfuse 凭据跑通简化版 C，并从响应头 Trace ID 回查到生成阶段的原生模型与 token 字段。这属于开发侧实测证据；上生产前仍应用部署环境凭据复核检索路线、引用阶段与工具阶段，并记录该环境的首字与端到端 P95。
- **独立复评**：留出题集由独立方设计，聚合指标由本仓库脚本对冻结配置复跑生成；报告只含聚合值，不含题集、答复或逐题明细。若发布流程要求独立评测方签字确认，仍需其回执，本记录不冒充第三方签署报告。

## 2026-12-07 复验与发布配置调整

- 本地复跑 OpenSpec 严格校验、类型检查、95 个测试文件共 877 项和构建均通过。HTTP 与 SSE 的额外复验发现，「我该申请换货还是转人工？」绕过分类并进入人工分支，「帮我申请换货，我要改收货地址」绕过分类并启动换货。「我把门牌号写错了，还能改吗？」在 HTTP 走政策分支且未分类。SSE 中明确改地址零分类时，`chat.route` 误标 `routeSource=model`。任务 1.5 重开。
- 公开演示与正式部署统一采用服务端配置凭证的 C。此前的无 Key 部署和预置恢复步骤属于历史验证。本轮登记新验收条件，实际部署配置、独立复评和 Langfuse 回查由任务 3.1 完成。

## 发布收口实测（2026-12-07）

### 1.5 HTTP 与 SSE 复验

- 按撤回后的验收边界重写规则层：自由文本默认一次模型分类，规则只输出整句审核短指令的 `matched`，其余为 `undetermined`。零分类只给查单请求、「帮我转人工」、「我要改收货地址」与六条换货审核指令；分隔标点、否定、问号和「办完再转人工」这类复合句都交给一次分类，由模型按当前诉求选人工优先或办理顺序。办理流程中针对当前步骤的补答（如「齐全」、完整地址）仍由原流程接住；新的政策插问与切换走分类，不丢原步骤。HTTP 与 SSE 共用同一判定，`tests/intent-routing-release.test.ts`、`tests/intent-routing.api.test.ts` 覆盖调用次数与办理进度。
- 以下真实服务（`http://127.0.0.1:3200`）同源 SSE Trace 记录来自撤回前的旧边界，仅作历史对照，不再作为当前验收结论：
  - 「帮我申请换货，帮我转人工」→ `status=handoff`，`handoff_rule`，模型分类 0 次，Trace `2c4f5a54f245e6af1d89067bc8dc02be`；换货办理插问后原步骤仍接受商品申报并走到摘要。
  - 「先换货，办完再转人工」→ `exchange_flow` / `reason`，模型分类 0 次，Trace `9f8ea9ab6896553dee89e7e86231de8c`。
  - 「我该换货还是转人工？」→ `insufficient_evidence`，`intent_model`，模型分类 1 次，Trace `02ec0c8479627384506c188906dc2e3c`。
  - 「衣服尺码买小了，能帮我处理一下吗？」→ `exchange_flow` / `reason`，`intent_model`，模型分类 1 次，Trace `307c0e64d50e1a5ce91798b0aae203ff`。
  - 真实服务复验两条新反例：「帮我申请换货，帮我换地址」→ `insufficient_evidence`、先问主诉，模型分类 1 次；「帮我申请换货，还是帮我转人工？」→ `insufficient_evidence`，模型分类 1 次，均未启动换货。「请帮我申请换货！」零分类进入换货；「换货」分类 1 次。
  - 疑问语义与整轮选定复验：「帮我申请换货？」不再去掉问号命中指令，走政策路径且零分类、不启动换货；「先换货需要什么条件？」不再命中时序前缀，走政策问答并给出有据答复；「帮我换地址，还是帮我转人工？」改为整轮未选定，分类 1 次并澄清。对照「请帮我申请换货！」仍零分类进入换货，「帮我申请换货，帮我转人工」仍零分类进人工。同样的问号保护也应用到转人工快路径，带问号的人工问句不再直接转接。
- 旧旁路收窄：查单快路径只认整句审核指令或单号，复合句不再按分句认领，统一交给模型判断一次；办理中的步骤补答改为调用流程自身的只读解析判断，政策插问即使含「质量」等步骤词也不再被当补答。HTTP 与 SSE 均复验「不用查订单，帮我转人工」分类 1 次并进入人工分支，「质量问题可以换货吗？」分类 1 次走政策问答且原步骤可继续到摘要；「查订单」「查订单 <单号>」与「齐全？」仍零分类；「查订单，帮我换地址」在 HTTP 与 SSE 均分类 1 次并进入改地址分支。
- 当前边界的定向复验：审核短指令「帮我申请换货」「我要改收货地址」「帮我转人工」仍零分类；「换货期限是多久？帮我转人工」由模型判为转人工并优先处理；「先帮我换货，办完再转人工」由模型按明示顺序进入换货；「不用转人工，我要改地址」与「帮我申请换货，帮我换地址」各分类一次并按结论处理或澄清。办理中的「齐全」不触发分类，「换货期限是多久？」插问分类一次后仍保留原步骤。`chat.route.routeSource` 按实际决策记录：规则直达为 `rule`，采用模型结论为 `model`；分类与生成阶段分别计时。

### 3.1 默认部署、真实请求与 Langfuse

- 启动配置：`loadDeploymentConfig()`、Compose、`.env.example` 与 README 缺省均为 `deepseek + simplified + rrf-rerank + 重排开启`；显式 `CHAT_MODE=preset` 才回到 `preset + legacy + rule`。空 `DEEPSEEK_API_KEY` 启动实测输出「真实模式缺少必填环境变量 DEEPSEEK_API_KEY。」并以退出码 1 结束，不回退预置答复。
- 真实服务实测（同源 SSE，按正文到达口径）：直答问句「退货期限是多久？」首个流程事件约 0.030 s、正文 0.044 s，`mode=direct`、`direct_selected`，Trace `f7ddb398b70850e9f84c796a3748a48b`；生成问句「我收到货14天后还能退货嘛？」首个流程事件 105.3 ms、携带正文的终态事件 1989.6 ms、端到端 1990.2 ms，Trace `3cebec6340abbd83828de6d065c49c00`，`mode=generated`、证据 `faq-return-window`。此前记录的 0.023 s 是首个 SSE 字节（阶段事件）到达时间，不是正文首字；正文应按含 `final.response.answer` 的事件到达时间计量，早先复验约 2.04 s 与此一致。
- Langfuse 回查：用 `GET /api/public/v2/observations` 并显式传 `fields=core,basic,metadata,model,usage,metrics`，Trace `c8cc249097746155f8fd38366fc6aed9` 的 `shopcare.generation.answer` 类型为 `GENERATION`，原生 `model=deepseek-flash`、`usageDetails={"input":660,"output":87,"total":747}`，metadata 中 `attributes.shopcare.inputTokens=660`、`outputTokens=87`、`model=deepseek-flash` 与入模名单一致；直答 Trace 只有 `shopcare.direct.answer`（`decision=direct`、`reason=direct_selected`），没有生成观测。正文首字重测对应的新 Trace `3cebec6340abbd83828de6d065c49c00` 同样回查到 `model=deepseek-flash`、`usageDetails={"input":660,"output":87,"total":747}`。此前用量为空是因为公共 API v2 默认只返回 `core,basic` 字段组。
- 冻结口径：问法集 `content/direct-answers.json` 版本 `2026-12-07.1`（SHA-256 `a05eb649…a0374d`），语料版本 `2026-12-02.1`（`content/version.json` SHA-256 `ca412725…25017c`）。代码版本记为当前 HEAD `0accf58`；本轮修复尚未提交，复跑时以工作区为准。
- 独立留出集聚合报告通过 `pnpm eval:release-holdout` 写入 `reports/eval/release-holdout/aggregate.json` 和 `.md`。报告 `holdout-c-2026-12-07T16-46-57-320Z` 使用 `independent-holdout-subagent-v1` 共 20 题，整轮通过 95.0% (19/20)，有答案题正确率 93.3% (14/15)，无答案误答 0/5，直答覆盖 0/20（留出题不含冻结问法）。分类调用 20 次，生成调用 20 次，生成输入/输出 token 为 12676/1235，端到端 P95 为 2308.062 ms。报告仅含聚合指标。
- 直答收益单独对照：`pnpm eval:direct-answer-compare` → `reports/eval/direct-answer-compare/aggregate.json` / `.md`。冻结问法 2 条，直答关闭时分类调用 2、生成调用 2、输入/输出 token 1271/151、返回冻结答复 0、出处一致 2、端到端 P95 2212.980 ms；开启时直答命中 2、分类与生成调用均为 0、token 0/0、返回冻结答复 2、出处一致 2、端到端 P95 4.326 ms。该对照证明冻结问法的直答收益，不把留出集 0/20 误读为直答无效。
- 发布判断：按撤回后的边界实现，复杂句走模型是预期结果；审核短指令零分类、其余请求由模型接住，HTTP/SSE 定向测试覆盖调用次数与办理进度。正文首字口径按终态事件重测，冻结问法直答收益有单独 on/off 对照。按留出集门槛（有答案题 ≥85%、整轮 ≥90%、无答案误答 0）本轮达标；其中一条政策问句曾被分类器误判为办理，已在分类提示中明确「询问规则/条件/时限/费用归属输出 policy」，复跑后回到门槛内。限制：P95 是真实模型+重排的端到端值，不适用旧 `rule` 策略的 200 ms 预算；部署环境凭据下的首字/P95 与独立评测方签字回执仍由发布方补齐。
- 全量验证：`pnpm test` **97 个文件、932 项通过**，`pnpm typecheck`、`pnpm build` 通过。`openspec validate --strict` 被安全策略拦截，未能复跑（规格文档侧已由用户确认严格校验通过）。

### 路由验收边界调整

- 自由文本采用模型分类作为默认路径，规则只用于审核过的肯定整句短指令。上一轮把「换货期限是多久？帮我转人工」和「先帮我换货，办完再转人工」当成必须零分类的反例，该验收结论撤回。两句都按一次模型分类验收，分别核对人工优先和用户给出的办理顺序。
- 1.5 按新边界复验：审核短指令零分类，复合句每次只分类一次，办理中的步骤补答不被分类吞掉。先前的质量、调用次数、token 与耗时来自旧路由，作为对照记录保留；3.1 的留出集与直答对照已在新路由实现后复跑并写入本节。

### 2026-12-08 查单快路径复验

- JSON 和 SSE 的 12 项定向检查通过。无单号的「查订单，帮我换地址」只分类一次。模型选改地址时进入地址流程，返回澄清时询问当前诉求。明确查单和带归属单号的查单均零分类。真实 DeepSeek 的同源 SSE 复验返回改地址，分类一次、生成零次。
- OpenSpec 严格校验、类型检查、97 个文件共 934 项测试和构建通过。发布记录的聚合指标按报告 ID 对齐。

### 2026-12-08 本地验收与部署排期

- 1.5 的双入口复验与 3.1 的受控本地证据用于验收 C、SSE 和部署配置。路由、直答、真实模型、Langfuse、正文首字与留出集指标见前文。
- Redis 缓存和多诉求政策问答各自通过验收后，使用合并后的版本在目标服务器统一部署与回归。政策消息的对话式呈现在多诉求 Change 的网页任务交付。统一部署步骤见[成品路线图](../../roadmap.md)。

### 2026-12-08 变更验收复核（归档前）

按 proposal / design / tasks / 三份 delta spec 逐项复核实现与测试，结论为通过：

- 完整性：tasks.md 9/9 项完成；三份 delta spec 的 4 个 Requirement 与全部 Scenario 均有实现和测试对应。
- 正确性：自由文本默认一次模型分类、规则仅认审核整句；问号/否定/分隔/多意图/时序交模型，办理中步骤补答不被吞；查单与按钮动作先于分流；分类与生成分计时，`routeSource` 按实际来源记录。直答在检索前命中、零检索零生成；生成拒答与非法引文分别返回且失败可重试；发布默认 deepseek+simplified+rrf-rerank，缺 Key 启动即报错。
- 一致性：SSE 与 JSON 共用 `handleChatRequest` 真流式，阶段属性走键名白名单；页面流程面板绑定本轮请求、取消/回退留痕。
- 实测复跑：`pnpm test` 97 文件 / 934 项通过；`pnpm typecheck`、`pnpm build` 通过；`openspec validate release-simplified-support-chat --strict` 通过。发布证据 `reports/eval/release-holdout/aggregate.json`（19/20、有答案 14/15、误答 0、P95 2308.062 ms）与 `reports/eval/direct-answer-compare/aggregate.json`（直答开/关 P95 4.326/2212.980 ms）与记录一致。
- 遗留（不阻塞归档）：目标部署环境的首字/P95 复核与独立评测方签字回执仍由发布方按路线图补齐；统一部署排在 Redis 缓存与多诉求问答之后。
