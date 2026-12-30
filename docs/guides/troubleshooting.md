# 请求追踪与排障

一份轨迹回答三件事：这轮请求走了哪条路、证据为什么被采纳或拒绝、卡在哪一段。部署默认关闭追踪，`pnpm dev` 默认只在本机记录。

## 三种模式

| `TRACE_MODE` | 行为 | 凭证 |
| --- | --- | --- |
| `off`（默认） | 不生成 ID、不记录、不导出；响应与未接入追踪时一致 | 无 |
| `local` | 每次请求向标准输出写一行脱敏 JSON | 无 |
| `langfuse` | 同一份记录转成 OpenTelemetry Span 导出到 Langfuse | `LANGFUSE_PUBLIC_KEY`、`LANGFUSE_SECRET_KEY` |

本地排障见[按 Trace ID 回读](#本地按-trace-id-回读)。仅在获准向指定实例导出轨迹时使用下例。先在受控环境中注入凭证，自建实例另设 `LANGFUSE_BASE_URL`。不要把真实凭证写进命令历史。

```bash
TRACE_MODE=langfuse CHAT_MODE=preset pnpm dev
```

`langfuse` 模式缺任一凭证时**启动即失败**，错误只提变量名，不回显凭证。拼错模式同样直接报错，不会静默退回 `off`。

## 服务、发布与环境标识

开启追踪时，导出的每条 Span 都带同一组 OpenTelemetry Resource 属性，用来在 Langfuse 里区分服务和发布：

| 属性 | 取值 | 配置 |
| --- | --- | --- |
| `service.name` | 固定 `shopcare-agent` | 不可配置 |
| `service.version` | 发布版本或 Git SHA | `SERVICE_VERSION` → `GIT_SHA` → `package.json` 的 `version` |
| `deployment.environment.name` | 部署环境 | `DEPLOYMENT_ENVIRONMENT`，缺省 `local` |

同一组值也会写进 Langfuse 的 `release` 与 `environment` 字段，所以查看端按环境筛选、按发布对比时看到的是同一口径。两个变量只在开启追踪时解析；未开追踪的部署不受影响。取值有格式约束（版本：字母数字与 `._+-`；环境：小写标识符），拼错会在启动时报出变量名，不会把任意文案带进导出。

## 诊断 ID 在哪里

启用追踪后，`POST /api/chat`、`POST /api/chat/stream` 与 `POST /api/exchange/confirm` 的响应头带 `x-shopcare-trace-id`（32 位十六进制）。响应体契约不变，浏览器拿不到轨迹内容。

先按[本地步骤](#本地按-trace-id-回读)确认终端显示 `preset`，再从另一终端请求本机 API。端口变更时使用实际 API 端口。

```bash
curl -si -X POST 127.0.0.1:3000/api/chat \
  -H 'content-type: application/json' \
  -d '{"question":"换货期限是多久？"}' | sed -n '1,12p'
```

## 从未解决反馈定位

按[本地复核步骤](operations.md#未解决反馈)查看单条记录的 `trace_id`，在对应环境和发布版本中查询。关闭追踪时该值为空，SSE 的进度 ID 不代表已有轨迹。找不到记录时先核对时间窗、导出延迟和保留期，不用相近时间的其他请求代替。缓存命中轮只能说明本次复用结果。没有原文时，候选与生成状态只能作为排查线索，不能凭一次评价确认错误。

## 本地按 Trace ID 回读

先在仓库根目录用 Node 24 与 pnpm 10 执行 `pnpm install --frozen-lockfile`，端口与启动故障见[本地开发](development.md#开发模式热更新)。使用干净的开发配置和合成问句，避免真实模型费用或外部导出。在新终端进入仓库根目录，任选一组启动。以下日志仅留本机。

```powershell
$env:CHAT_MODE = "preset"
$env:TRACE_MODE = "local"
pnpm dev
```

```bash
# macOS / Linux。若需保存脱敏记录，使用权限受限的临时文件
umask 077
CHAT_MODE=preset TRACE_MODE=local pnpm dev 2>&1 | tee -a trace.log
```

1. 确认终端显示 `问答模式 preset`、工具与 API 就绪，再打开 Vite 地址。若模式不符，先停服并检查终端与 `.env` 的[配置覆盖](configuration.md)，不要发送问题。
2. 在浏览器网络面板中查看发送「换货期限是多久？」时的 `POST /api/chat/stream`，复制响应头 `x-shopcare-trace-id`。也可用[普通请求](#诊断-id-在哪里)取得 ID。
3. 在终端搜索该值，找到 `[server]` 后 `traceId` 一致的 JSON，按 `spans` 查看各阶段的 `name`、`endedAt`、`durationMs`、`attributes`。缺响应头先核对 `TRACE_MODE` 并重启。已有 ID 却查不到时，确认请求发往当前实例，重试要用新 ID。

保存了日志且装有 jq 时，可在另一终端去掉进程前缀再解析。把占位符换成实际 ID。

```bash
grep -F '<trace-id>' trace.log | sed -n 's/^\[server\] //p' | jq .
```

结束后按 Ctrl+C 并关闭临时终端，按本地保留要求清理记录。

一次政策问答通常包含：

| Span | 关键属性 | 用途 |
| --- | --- | --- |
| `chat.guardrail` | `decision`、`guardrailReason` | 判断是否被输入护栏拦下 |
| `chat.intent_route` | `decision`、`intent`、`routeSource`、`reason`、`handoffRule` | 统一意图路由决策：规则直达或一次模型分类，不确定时转澄清 |
| `chat.policy_plan` | `modelPlanKind`、`planKind`、`itemCount`、`splitConfidence`、`planReason`、`planDetail` | 仅历史离线回放记录分类器给出的数量判断和计划，正式请求记录 `chat.intent_route` |
| `chat.route` | `capability`、`outcome`、`step`、`flowId`、`memoryDecision` | 本轮由查单、换货、改地址还是政策问答处理；商品单问与商品政策联合问答另记本次咨询记忆决策 |
| `retrieval.candidates` | `requested`、`actualRoute`、`degraded`、`reason`、`candidateIds`、`candidateCount`、`itemId` | 实际走完的检索路线与候选名次；双诉求每项独立记录且带服务端分配的子项 ID |
| `retrieval.candidates`（向量后端） | `indexSource`、`vectorBackend`、`vectorActualBackend`、`vectorBinding`、`vectorIndexType`、`vectorResult`、`vectorEncodeCalls`、`vectorEncodedQueries`、`vectorSearchCalls`、`vectorRecheckMs`、`vectorSearchMs`、`vectorRawHits`、`vectorCandidateCount`、`vectorFailure` | 选定后端与实际执行后端分开记录；`vectorBinding` 只放安全发布标识（`pub_*`），降级原因用稳定码；直答、暖缓存、规则与仅 BM25 记 `vectorResult=skipped`、`vectorActualBackend=none` 与零编码零搜索，不冒充已执行 |
| `retrieval.rerank` | `applied`、`reason`、`beforeIds`、`afterIds` | 重排是否生效，以及前后的名次变化 |
| `evidence.decision` | `decision`、`evidenceId`、`evidenceIds`、`reasonCode`、`itemId`、`itemReason` | 实际采用的依据或澄清原因；多来源记录所有已核验的条款 ID |
| `direct.answer` | `decision`、`reason` | 已审核问法是否直答，以及未命中时的具体原因 |
| `cache.lookup` | `decision`、`reason` | 公开政策单问缓存的命中、未命中、绕过、写入与失效原因；不含问句、键、值或连接地址 |
| `generation.answer` | `status`、`modelInputCandidateIds`、`generationReasonCode`、`validationProblem`、`validationDiagnostics`、`evidenceId`、`model`、`inputTokens`、`outputTokens` | 实际入模的条款名单与顺序、生成阶段原因码、硬校验问题与诊断信号，以及本次调用的模型与 token 用量 |
| `business.order_query` | `outcome` | 查单结果 |
| `business.exchange_confirm` | `outcome`、`firstWrite`、`flowId` | 确认是否真正写入，还是幂等回执 |

`memoryDecision` 只取固定枚举 `none`、`current`、`reuse`、`variant`、`clarify`、`reset`，分别表示未使用记忆、本轮明确给出、沿用上轮同款、家族内换款、无法唯一确定与句柄失效重置。商品单问与商品政策联合问答都按同一商品对象判定记录该字段：联合追问沿用旧款记 `reuse`，联合轮里换变体记 `variant`，商品歧义、未收录或资料不可用记 `clarify`。独立政策答复、查单、办理与人工建单不写该字段，只切换或作废焦点且不出现在轨迹值里。页句柄、Cookie 摘要、访客标识、问句和记忆快照都不进入轨迹；关闭追踪时业务结果不变。

显式协商且启用 v2 的政策分类会记录 `chat.policy_plan`。`modelPlanKind` 是模型提出的数量判断。`planKind=multiple` 表示两个原文问段已核验，`single` 表示模型判断一个事项，`fallback` 表示完整原问走 C，可按 `planReason` 与 `planDetail` 核对原因。`splitConfidence` 是 0 至 1 的模型自评，缺失或非法时省略。该阶段耗时为本地校验，模型时间继续记录在 `chat.intent_route`。子项用 `q1/q2` 关联候选、入模、出站引用和耗时。`itemReason` 使用 `no_evidence`、`capability_missing`、`missing_context`、`invalid_evidence`、`retrieval_timeout`、`retrieval_unavailable`、`generation_timeout`、`generation_unavailable`、`invalid_generation`、`invalid_item`。

证据拒绝的原因码是稳定值，评测与排障共用：`ambiguous_request`（问法落在多条政策之间）、`topic_mismatch`（问题主题与首位候选不一致）、`insufficient_support`（关键词或分数不足）、`no_candidate`（没有可用候选）、`intent_mismatch`（同主题但不回答该诉求）。

`chat.intent_route` 只在路由需要决策时出现（明确转人工、歧义分流）：`intent` 为 `policy` / `exchange` / `address` / `handoff` / `clarify`，`routeSource` 为 `rule` / `model` / `none`，`reason` 为 `handoff_rule`、`rule_continue`、`intent_model` 或 `intent_unavailable`。没有该 Span 的请求表示明确办理或政策问句直接由 `chat.route` 进入既有入口，`chat.route` 同时带最终 `intent`。模型分类请求只携带脱敏问句、流程状态枚举和是否有会话；它与 `generation.answer` 分别计时，不互相冒用。

生成阶段另有独立原因码 `generationReasonCode`，只出现在 `generation.answer`：`model_insufficient_evidence`（模型主动报证据不足）、`policy_detail_not_specified`（政策未说明所问细节）、`citation_validation_failed`（服务端引用或事实校验未通过）、`upstream_error`（模型上游异常）。当原因码是 `citation_validation_failed` 时，`validationProblem` 记录 `validateGeneration()` 已有的固定问题枚举：`unknown_candidate`、`quote_mismatch`、`answer_invalid`、`fact_mismatch`、`topic_mismatch`；校验通过时不写该字段。词面事实与规则意图冲突已降为诊断，通过校验时以 `validationDiagnostics` 数组记录 `fact_mismatch` 或 `topic_mismatch`，不再否决答复。`modelInputCandidateIds` 直接来自本次 `generate()` 收到的 `candidates[].faqId`，保留顺序；没有发起模型调用时不写该属性。`retrieval.candidates.candidateIds` 与 `evidence.selection.candidateIds` 仍分别记录各自阶段的候选，三者不要互相替代。

开启直答时，`direct.answer.reason` 使用固定枚举：`direct_selected`、`direct_disabled`、`direct_not_matched`、`direct_clause_unavailable`、`direct_not_covered`；`decision=direct` 表示该轮在检索前命中冻结问法，没有调用检索、精排和模型。

开启答案缓存时，`cache.lookup` 的 `decision` 为 `hit`（命中）、`miss`（未命中）、`skip`（资格不足或未生成）、`write`（已写入）或 `error`（读取故障）；`reason` 只使用固定枚举：`cache_hit`、`cache_miss`、`cache_ineligible`、`cache_unavailable`、`cache_read_failed`、`cache_read_timeout`、`cache_invalid_payload`、`cache_stale`、`cache_expired`、`cache_clause_unavailable`、`cache_clause_inapplicable`、`cache_clause_expired`、`cache_content_changed`、`cache_stored`、`cache_not_generated`、`cache_write_failed`、`cache_write_timeout`。其中 `cache_read_timeout` / `cache_write_timeout` 表示等待预算耗尽（底层写入可能最终生效），`cache_unavailable` 表示缓存未连接或已断开，不按普通未命中统计；`cache_read_failed` 表示存储异常。命中轮在分类之前短路，因此没有检索、分类与生成阶段；该阶段不记录问句、完整键、缓存值或 Redis 地址。

## 在线服务熔断

在 `local` 或 Langfuse 轨迹中查看 `dependency.circuit`。每条记录给出固定的 `circuitOperation`、许可前的 `circuitState`、`circuitSettlement` 与真实出站数 `circuitOutboundCount`。第三次计入的连续失败标为 `opened`。冷却后的自然请求以 `half_open` 进入，失败记 `reopened`，合法完成记 `closed`。`short_circuit` 的出站数为 0，没有供应商耗时或 Token。`auth_rejected` 可独立检索，Langfuse 将其标为 `upstream_auth`。取消与授权拒绝释放探测名额，合规的 `not_found` 或 `blocked` 可以证明服务已恢复。缓存命中、直答与无绑定阶段不会占用保护槽。

失败阈值为最近 30 秒左开右闭窗口内连续三次。Milvus 失效会先撤销已核验绑定，默认每 30 秒后台复核。低并发下可能先由无绑定保护跳过编码，累计未达熔断阈值。若同一时间窗内已达到阈值，重新取得绑定后仍先检查搜索熔断；开路期间向量编码与搜索次数均为 0。后台 Alias 复核沿用原定时与只读权限。

Milvus 的出站数按应用实际调用 SDK `search` 的次数计算。SDK 内部已有的 gRPC 重试沿用原配置，更细的传输次数需对照 Milvus 的服务端指标。每个在线搜索批次只结算一次熔断结果。

已识别的 DNS、连接中断、主机或网络不可达按同一套 Fetch/Node 错误码结算。MCP 仍按握手、RPC 和响应流的实际终态判定。演示模型预算拒绝在客户端传输前发生，并发问段各自记录中立、零出站。

## 向量后端排障路径

同一公开问句（如「换货期限是多久？」）可按 `indexSource` 与向量字段区分四类结果：

| 路径 | 关键观察 |
| --- | --- |
| Memory 有效制品 | `indexSource=snapshot`（逐次构建为 `online`）、`vectorBackend=memory`、`vectorActualBackend=memory`、`vectorResult=ok`；只记录问题编码与进程内搜索次数 |
| 已核验 Milvus | `indexSource=remote`、`vectorBackend=milvus`、`vectorActualBackend=milvus`、`vectorBinding=pub_*`、`vectorIndexType`、`vectorResult=ok`，`vectorRecheckMs` 是绑定复核耗时，`vectorSearchMs` 是实际搜索耗时 |
| Milvus 故障后在线 BM25 | `actualRoute=*-fallback-bm25`、`degraded=true`、`indexSource=unavailable`、`vectorActualBackend=bm25`、`vectorResult=degraded` 与稳定 `vectorFailure`；未取得绑定时 `vectorEncodeCalls`、`vectorSearchCalls` 为零 |
| 暖缓存 / 直答 / 仅规则或 BM25 | 不出现 `retrieval.candidates` 或 `indexSource=unused`、`vectorResult=skipped`、`vectorActualBackend=none`，编码与搜索次数均为零 |

`vectorActualBackend` 只取 `memory`、`milvus`、`bm25` 或 `none`，`vectorFailure` 与 `vectorResult` 只接受 `src/server/tracing/attributes.ts` 登记的安全枚举。合法空候选记 `vectorResult=ok` 且 `vectorCandidateCount=0`，与搜索失败和精排降级分开；地址、凭证、向量、问句、正文与 SDK 原始异常都不进入轨迹或导出。历史实测见[四路径追踪记录](../architecture/vector-store.md#真实-c1d1-固定向量验证)。严格评测入口与分组口径见[政策向量库](../architecture/vector-store.md#严格评测)和[评测指南](../evaluation/evaluation.md#客服评测基线)。

## 案例一：重排把期限条款挤下去

固定替身下询问「换货期限是多久？」，重排故意压低含「7 天」的条款：

1. `retrieval.rerank.attributes.beforeIds[0]` 是 `faq-exchange-window`；
2. `afterIds[0]` 已不是它，`afterIds.indexOf('faq-exchange-window') > 0`；
3. `retrieval.candidates.actualRoute` 为 `rrf-rerank` 且 `degraded=false`；
4. `evidence.decision.evidenceId` 仍是 `faq-exchange-window` —— 重排改变名次，但唯一适用的条款没被换掉，回答依旧引用期限政策。

若第 3 步显示 `rrf-rerank-fallback-rrf`，看 `reason` 判断是重排报错还是空结果；若 `evidence.decision.reasonCode` 有值，说明名次变化后证据被拒，需要对照 `candidateIds` 检查召回。

## 案例二：查单、换货与重复确认

同一条办理的若干请求共用一个服务端生成的 `flow_*` 关联标识，但每个请求仍有独立 Trace ID：

1. 「我想换货」的 `chat.route` 记录 `capability=exchange`、`outcome=step`，请求级 `flowId` 首次出现；
2. 后续原因、申报与摘要步骤带同一个 `flowId`；
3. `POST /api/exchange/confirm` 的 `business.exchange_confirm` 首次为 `firstWrite=true`；
4. 对同一摘要再次确认，`firstWrite=false`，`flowId` 不变，隔离库里仍只有一条申请。

按 `flowId` 过滤本地轨迹即可把整段办理拉出来：

```bash
grep '"flowId":"flow_' trace.log | sed -n 's/^\[server\] //p' | jq -c '{traceId, spans: [.spans[].name]}'
```

查单请求本身也会带上当前进行中办理的 `flowId`，所以「查单 → 换货 → 确认」可以用一个 ID 串起来。从迁移前就开始、尚未结束的旧办理没有关联标识，轨迹中省略；重新发起后会生成新标识。

确认失败时同样保留原办理标识：`expired`、`superseded`、`ineligible` 与 `not_found` 的 `business.exchange_confirm.flowId` 指向该摘要所属的那次办理，`invalid_confirmation` 不带，避免借用他人的标识。同一访客重复或并发发起时，后一次会覆盖进度并生成新 `flowId`，先返回的轨迹指向已被替换的办理——这也正是需要用失败确认上的 `flowId` 回查旧办理的原因。

### 退换货切换

先按本轮 Trace ID 查看 `chat.route`。切换前后的办理是两个流程实例，应沿各自流程查看。核对当前办理要从有效页面恢复服务端步骤，历史消息只用来定位当时显示的提示。

点保留后沿原办理验证。切换成功后应看到新原因步骤，只有新摘要经明确确认并提交后才应出现申请。原退货待核实则沿原确认或回执入口排查，不能用授权到期推断本次提交失败。记录日志和故障样例时只保留状态枚举、耗时和已脱敏的 Trace ID。

## 评测报告回查

先按[客服评测报告查看步骤](../evaluation/evaluation.md#查看本次报告)打开对应运行，在逐题文件中按 `vars.sampleId` 定位样本，再用该题的 `traceId` 到对应环境的 Langfuse 查询。公开离线替身没有外部 Trace 时显示「未采集」。

旧 `results.json`、`traces.json` 和 `summary.md` 保留于切换前的 Git 历史和已有产物。当前评测使用新的原生结果结构。

## 在 Langfuse 查看

`TRACE_MODE=langfuse` 时，同一批 Span 以 `shopcare.*` 命名导出；父 Span 是 `shopcare.request`，子 Span 保留阶段名与属性。导出的 Trace ID 与响应头里的诊断 ID 相同，可直接按 ID 在查看端检索。根 Span 的父上下文来自诊断 ID 本身，导出端按 `is_app_root` 识别根节点；只导出本服务选定的阶段，不会把其它库的 Span 一起送出。

导出是异步批处理：队列满、网络超时或上游报错都只丢轨迹，不影响问答与换货写入；关闭进程时会尽力刷新，失败也不阻塞退出。

Langfuse Cloud 分区域，Key 只对所属区域有效：EU 用 `https://cloud.langfuse.com`（默认），US 用 `https://us.cloud.langfuse.com`。区域填错会全部 401，轨迹被静默丢弃。为此启动时和导出失败时都会留日志：

- 显式设置 `TRACE_MODE=langfuse` 时，启动后异步请求一次 `GET /api/public/projects` 核对凭证和区域。失败提示如 `[tracing] Langfuse 凭证校验失败（HTTP 401）`，不打印服务地址，不阻塞启动。
- 批量导出失败时按 60 秒间隔打印 `[tracing] Langfuse 导出失败（HTTP 401）…`，只含状态码或错误类型，不含地址凭证、请求头与异常正文。

这两条日志只用于自证「发没发」，业务响应与写入不受影响。

Span 状态按实际结果设置，不是一律 `OK`：

- `shopcare.request`：`httpStatus >= 500` 记为 Error，消息为 `http_502` 这类固定码；4xx（限流、跨源、参数错误）按 OpenTelemetry 对服务端 Span 的约定不标 Error。
- 阶段 Span：生成 `status=error`（上游不可用）或 `rejected`（输出未通过校验）、确认 `outcome=unavailable` 记为 Error，消息取已裁剪的 `reason` 或状态码。
- 简化链路生成超时或上游故障现在返回 502，`shopcare.generation.answer` 为 Error、`shopcare.request` 同时为 Error；不会再出现「生成失败但用候选排名二次直答」。证据不足与正常澄清不算失败。

子阶段的时间在导出时会被夹紧到根 Span 区间 `[startedAt, startedAt + durationMs]`：先夹结束，再夹起点，保证非负数且不晚于结束。这样反推起点与根开始之间约 1 ms 的时钟精度偏差不会画出「子阶段早于父请求」的时间线；原本落在区间内的阶段（含并行重叠）保持原样，本地 JSONL 里的 `endedAt` 与 `durationMs` 也仍是原始计时。

`generationOutboundCalls` 记录生成阶段已观测的出站次数。熔断或本地预算拒绝时，该值为 0，`shopcare.generation.answer` 保留业务状态和本地耗时，以普通 Span 导出。该阶段省略实际入模名单、模型、用量和上游耗时。字段缺失的历史记录沿用原映射。

实际发出的生成调用（包括供应商失败）会额外映射为 Langfuse 的 Generation 观测（原生属性 `langfuse.observation.type` 取值小写 `generation`），写入原生字段：`langfuse.observation.model.name` 是供应商回传并校验过的模型名，`langfuse.observation.usage_details` 是 `{"input":N,"output":M}` 形式的 token 计数。模型名只接受登记的官方名（`deepseek-chat`、`deepseek-reasoner`、`deepseek-flash`），模型标识或用量非法时只省略对应遥测字段、不让有效回答降级；输入、输出计数必须同时为非负安全整数（零合法），缺失或非法时不编造计数。用量归属单次调用：回答被证据拒绝并回退时仍只有一条生成观测，带同一份模型与用量；简化版 C 的成功、模型拒答与引用核验失败分支同样带上这一次调用的 `model`、`inputTokens`、`outputTokens`，不会只记业务结论。预置模式不发模型请求，没有生成阶段与用量。

### 受控实例复验

自动化验收用固定响应和导出替身完成；真实 Langfuse Generation 需要在受控实例上按 Trace ID 回查一次：

1. 以 `TRACE_MODE=langfuse` 启动，配置 `CHAT_MODE=deepseek` 与受控凭证，发一条合成政策问答（如「换货期限是多久？」），从响应头取 `x-shopcare-trace-id`。
2. 打开本地追踪输出，确认该 ID 的 `generation.answer` 带 `model`、`inputTokens`、`outputTokens`；若回答被证据拒绝，确认只有一条生成观测且用量仍在。
3. 在 Langfuse 按该 ID 检索，确认 `shopcare.generation.answer` 的类型显示为 Generation，原生模型字段等于本地 `model`，用量字段显示为本地的 input/output 值；同一条轨迹的其它阶段仍是普通 Span，时间线不早于根 Span。
4. 记录模型名、token 数与是否符合预期。真实用量随供应商响应变化，费用显示不是通过条件。

受控实例已回查过一条真机轨迹：5 个子 Span 均落在根 Span 区间内，导出未含问答正文；该次 DeepSeek 回传模型 `deepseek-flash`、输入 257 / 输出 74 token，Generation 类型与用量字段都正确，仅原生模型名为空——根因是该模型名未登记进白名单，已纳入 `deepseek-flash` 并用同形状固定响应复验。供应商新增回传名时按同样方式登记，避免只靠本地替身发现不了真机差异。

## 开发模式中的流式追踪

`pnpm dev` 默认使用 `TRACE_MODE=local`，显式选择 Langfuse 时仅开发 API 进程接收外部追踪凭证，开发工具进程保留本地追踪；三个进程各自输出带前缀的日志，聊天服务和工具服务用同一个 Trace ID。单独用 `pnpm dev:server` / `pnpm dev:mcp` 时需要自行提供 `ORDER_MCP_URL` 与双密钥。

页面通过同源 `POST /api/chat/stream` 接收 SSE。阶段事件随处理进度到达。页面以 `x-shopcare-answer-stream: 1` 协商流式正文，DeepSeek 生成的完整句子经过服务端引文核验和脱敏后，随 `answer_delta` 追加到同一条助手回复。`final` 提供出处与最终结果，直答或缓存命中时可直接显示。默认 `POST /api/chat` 继续返回 JSON。用页面每轮流程里的 Trace ID 可在本地轨迹或 Langfuse 回查同一轮阶段。取消会终止本轮浏览器连接和在途生成，重试建立新请求并独立记录流程。

## 数据边界

导出前统一按允许列表裁剪，未登记的键直接丢弃；枚举字段（`capability`、`status`、`outcome`、`decision`）只接受小写标识符，`evidenceId` 必须是 `faq-*` 语料 ID，`reason` 只接受登记过的稳定码（其它一律折叠为 `upstream_error`）。新增的 `model` 只接受登记过的标识符形式，`inputTokens` / `outputTokens` 只接受非负安全整数。轨迹里不会出现：顾客问句与回答正文、订单号、访客标识、地址、手机号与证件号、Cookie、模型凭证、模型完整输入输出、异常堆栈。

被限流或跨源拒绝的请求也会留一条轨迹，`capability` 与 `httpStatus` 能区分「被拦截」与「业务失败」；如果导出量成为负担，应在网关层先限流。

新增字段时先改 `src/server/tracing/attributes.ts` 的允许列表与取值约束，再写轨迹；本地输出与 Langfuse 使用同一份裁剪结果。
