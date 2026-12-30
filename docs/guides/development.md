# 本地开发与源码阅读

[项目首页](../../README.md) · [部署与反馈](operations.md) · [配置参考](configuration.md)

- [预置模式启动与端口](#开发模式热更新)
- [项目测试与构建](#检查)
- [按业务跟读源码和测试](#业务阅读路径)
- [维护政策语料](#政策语料维护)

## 项目结构与导航

仓库按「页面 → HTTP 入口 → 业务用例 → 外部服务」分层。源码在 `src/`，脚本在 `scripts/`，规格在 `openspec/`，语料在 `content/`，说明文档在 `docs/`。

先从 [服务启动](../../src/server/index.ts) → [应用装配](../../src/server/app.ts) → [运行配置](../../src/server/config.ts) 看服务如何启动；前后端共享契约从 [chat](../../src/shared/chat.ts)、[orders](../../src/shared/orders.ts) 和 [exchange](../../src/shared/exchange.ts) 进入。会话存储与数据库演进分别见 [会话仓储](../../src/server/demo-session/repository.ts) 和 [迁移](../../src/server/db/migrations.ts)。机制与取舍见 [Agent 设计笔记](../agent-design/README.md)，历史决定见 [归档 Change](../../openspec/changes/archive/)。

### 业务阅读路径

先从问题找到对应行。切换咨询商品不会自动切换办理明细，原因见[架构不变量](../../ARCHITECTURE.md#架构不变量)、[会话记忆](../adr/0001-page-scoped-conversation-memory.md)与[输入分流](../adr/0002-intent-routing-and-flow-control.md)。顾客明确确认切换后才会替换旧草稿。

| 想查什么 | 按顺序读 | 验证 |
| --- | --- | --- |
| 从提问到展示 | [页面](../../src/web/App.tsx) → [提问组件](../../src/web/chat/customer-chat.tsx) → [请求状态](../../src/web/chat/use-chat.ts) → [JSON](../../src/server/chat/route.ts) 或 [SSE](../../src/server/chat/stream-route.ts) → [共用处理](../../src/server/chat/handle-chat-request.ts) → [消息展示](../../src/web/chat/assistant-message.tsx) | [普通请求](../../tests/chat.api.test.ts)、[流式请求](../../tests/chat-stream.api.test.ts) |
| 未解决反馈如何复核（JSON 与 SSE 均核对凭据签发、本人归属及重复提交） | [选择原因](../../src/web/chat/feedback-control.tsx) → [反馈契约](../../src/shared/feedback.ts) → [核对归属](../../src/server/feedback/bindings.ts) → [保存](../../src/server/feedback/store.ts) → [本地操作](operations.md#未解决反馈) | [接口和清理](../../tests/production-feedback.api.test.ts)、[复核竞争](../../tests/feedback-review.test.ts)、[合成回归](../../tests/feedback-regression.test.ts) |
| 为什么追问换了商品 | [句柄与代次](../../src/server/chat/request-context.ts) → [意图判断](../../src/server/chat/resolve-intent.ts) → [商品与联合问答焦点](../../src/server/chat/conversation-focus.ts) | [并发基线](../../tests/concurrency-baseline.test.ts) |
| 政策回答引用了哪条依据 | [问答编排](../../src/server/policy/answer-question.ts) → [召回与精排](../../src/server/policy/collect-candidates.ts) → [生成核验](../../src/server/policy/validate-generation.ts)。数据来自 [语料](../../src/server/faq/corpus.ts) 和 [向量索引](../../src/server/faq/policy-vectors/) | [候选保护](../../tests/candidate-protection.test.ts)、[索引加载](../../tests/policy-vector-runtime.test.ts) |
| 可选 Milvus 后端、只读权限、在线绑定、发布与清理 | [向量配置](../../src/server/config.ts) → [轻量查询适配器](../../src/server/faq/policy-vectors/store.ts#L1) → [在线绑定与降级](../../src/server/faq/policy-vectors/online.ts) → [离线发布与未决保护](../../src/server/faq/policy-vectors/publish.ts) → [本机隔离栈与命令](../architecture/vector-store.md) | [配置与回退](../../tests/vector-store.test.ts)、[在线共享召回与恢复](../../tests/vector-online.test.ts)、[发布/回滚/清理](../../tests/vector-publish.test.ts)、[真实固定向量](../../tests/vector-store-milvus.test.ts)、[真实在线绑定](../../tests/vector-online-milvus.test.ts) |
| 商品参数与政策一起问 | [商品定位](../../src/server/products/target.ts) → [模板答复](../../src/server/products/answer.ts) → [联合问答](../../src/server/products/joint-answer.ts) | [联合回归](../../tests/product-policy-joint.api.test.ts) |
| 查单和办理 | [订单归属核验](../../src/server/orders/query.ts) → [订单工具客户端](../../src/server/orders-mcp/client.ts) → [本人订单明细](../../src/server/orders/read-store.ts)。办理入口按目录分为 [换货](../../src/server/exchange/flow.ts)、[退货](../../src/server/returns/flow.ts) 和 [改地址](../../src/server/address/flow.ts) | [查单](../../tests/orders.api.test.ts)、[换货](../../tests/exchange-flow.api.test.ts)、[退货](../../tests/return-flow.api.test.ts)、[改地址](../../tests/address-chat.api.test.ts) |
| 读取指定明细的售后状态或初筛资格 | [订单工具客户端](../../src/server/orders-mcp/client.ts) → [委托](../../src/server/orders-mcp/delegation.ts) → [只读查询](../../src/server/orders-mcp/store.ts) → [结果投影](../../src/server/orders-mcp/item-read-tool.ts) | [真实 MCP、故障和提交交错](../../tests/order-item-mcp.api.test.ts) |
| 从咨询找本人购买 | [当前页购买动作](../../src/server/chat/purchase-actions.ts) → [本人 SKU 查询](../../src/server/orders/read-store.ts) → [候选与办理入口](../../src/web/orders/purchase-message.tsx) | [焦点与隔离](../../tests/conversation-memory.api.test.ts)、[所选明细接续](../../tests/conversation-memory-flow.api.test.ts) |
| 切换正在办理的退换货 | [共享动作](../../src/shared/purchases.ts) → [聊天处理](../../src/server/chat/handle-chat-request.ts) → [切换事务](../../src/server/flows/after-sales-switch.ts) | [切换与旧确认](../../tests/after-sales-switch.api.test.ts) |
| 退货预览与回执 | [对话组件](../../src/web/returns/return-message.tsx) → [明细契约](../../src/shared/returns.ts) → [退货路由](../../src/server/returns/route.ts)。通过 `POST /api/returns/confirm` 确认，按编号回读走 `GET /api/returns/receipts/:applicationId`。 | [办理与恢复](../../tests/return-flow.api.test.ts) |
| 同单两条明细分别退货 | [退货规格](../../openspec/specs/visitor-return-request/spec.md#requirement-顾客明确确认后通过-mcp-提交一次退货) → [确认接口](../../src/server/returns/route.ts) → [MCP 写入](../../src/server/orders-mcp/server.ts) → [提交事务](../../src/server/returns/submission-store.ts)的 `submit` | [同单 N1、N2 与重复确认](../../tests/return-confirm.api.test.ts) |
| 重复确认换货 | [换货规格](../../openspec/specs/visitor-exchange-request/spec.md) → [确认接口](../../src/server/exchange/route.ts) → [换货仓储](../../src/server/exchange/store.ts) 的 `confirmExchange`。核对本人会话、明细与摘要，首次写入在同一事务内检查退换货互斥并保存确认结果。已成功的确认重试回读原申请。 | [同一确认只写一次、跨访客拒绝](../../tests/exchange.api.test.ts)、[中断重试、并发与重建回读](../../tests/exchange-persistence.api.test.ts) |
| 换货步骤与预览 | [步骤与摘要](../../src/web/exchange/exchange-flow-message.tsx) → [共享契约](../../src/shared/exchange.ts) → [流程运行器](../../src/server/flows/runner.ts) | [流程回归](../../tests/exchange-flow.api.test.ts) |
| 人工接待与恢复 | [意图规则](../../src/server/chat/handoff.ts) → [工单路由](../../src/server/handoff/handoff-route.ts) → [工单存储](../../src/server/handoff/handoff-store.ts)。[坐席页面](../../src/web/handoff/agent-page.tsx) 按[消息契约](../../src/shared/handoff.ts)通过 [会话路由](../../src/server/handoff/handoff-conversation-route.ts) 收发消息 | [人工消息](../../tests/handoff-chat.api.test.ts)、[办理接续](../../tests/handoff-intent.api.test.ts) |
| 回放与线上分流的差别 | [应用装配](../../src/server/app.ts) → [受控意图回放](../../src/server/policy/replay-intent.ts)。正式 C 不使用离线影子判定和冻结候选。 | [回放隔离](../../tests/eval-route-replay.test.ts) |
| 旧订单卷升级后查退货 | [会话与订单领取](../../src/server/demo-session/repository.ts) → [历史明细映射](../../src/server/db/commerce-migration.ts) → [退货工具](../../src/server/orders-mcp/server.ts) | [迁移与工具回归](../../tests/return-mcp-migration.api.test.ts) · [版本边界](operations.md#订单明细迁移与版本边界) |
| 合成向量库基准 | [命令入口](../../scripts/bench/vector-store.ts) → [计划与版本](../../scripts/bench/vector-plan.ts) → [查询组与执行](../../scripts/bench/vector-run.ts) → [复算分母和性能](../../scripts/bench/vector-report.ts) | [报告回归](../../tests/vector-benchmark-report.test.ts) · [运行与清理](../evaluation/vector-benchmark.md) |
| 在线依赖熔断 | [应用装配](../../src/server/app.ts) → [许可与结算](../../src/server/service-circuit.ts) → [追踪](troubleshooting.md#在线服务熔断) | [时序契约](../../tests/service-circuit.test.ts) · [检索入口](../../tests/service-circuit.api.test.ts) · [订单工具](../../tests/order-read-circuit.test.ts) |
| 定位一次失败 | [追踪入口](../../src/server/tracing/index.ts) → [评测入口](../../scripts/eval/promptfoo/entry.ts) | [客服评测基线](../evaluation/evaluation.md#客服评测基线) |

<details>
<summary>排查追问时，为什么 JSON 与 SSE 遇到空白输入会有差异？</summary>

每次请求只解析一次上下文。JSON 先校验请求体。SSE 为了在首帧前设置 `x-shopcare-context-state: reset`，会先解析句柄。过期、已清除或身份不符的句柄按无记忆处理，页面需重建句柄。

[并发回归](../../tests/concurrency-baseline.test.ts) 用 L1 → L1 Pro 的慢分类演示这项差异。插入的空白请求都返回 `invalid_request`。

| 句柄 | JSON 空白请求 | SSE 空白请求 |
| --- | --- | --- |
| 有效 | 与未插入空白请求相同，后续配件追问指向 L1 Pro | 代次已推进，较早的 Pro 请求无法提交，追问仍指向 L1 |
| 过期 | 无 reset 头 | 首帧前带 reset 头 |

有效句柄下两端都不发 reset。

</details>

**目录用途**：[tests/](../../tests/) 为接口与界面回归，[content/](../../content/) 为政策/FAQ/商品语料，[docs/](../) 为设计与排障文档，[.github/workflows/](../../.github/workflows/) 为 CI。规格分三类：[openspec/specs/](../../openspec/specs/) 是归档后的现行行为规格，[openspec/changes/](../../openspec/changes/) 是进行中的提案，[openspec/changes/archive/](../../openspec/changes/archive/) 是已完成 Change 的历史记录。逐文件职责见 [README 文件职责索引](../../README.md#文件职责索引)。

## 开发模式（热更新）

只体验预置回答时先按下方命令显式设置 `CHAT_MODE=preset` 再启动。打开顾客页后发送「换货期限是多久？」，预期看到 7 天和政策依据。终端若没有显示 `preset`，请核对当前终端变量和根目录的模式覆盖。

在预置模式试用真实本地向量检索，见[本机中文 Embedding](local-embedding.md)。

首次运行见 [快速启动](../../README.md#本地快速运行)。开发模式下，进程变量优先于仓库根目录的 `.env`。未指定 `CHAT_MODE` 时，非空 DeepSeek Key 会启用真实模型，发送问题可能计费。空模板直接使用预置回答。

默认启动命令为 `pnpm dev`。

一条命令同时拉起三个进程：订单工具服务（默认 3100）、聊天服务（默认 3000）和 Vite 页面（默认 5173）。脚本自动注入 `ORDER_MCP_URL`、演示用的双密钥和 `TRACE_MODE=local`，无需手动配置；Vite 的 `/api` 代理会跟随 API 端口。

从旧版本升级时，先检查是否留有 Key。要临时停用模型，可在 PowerShell 运行以下命令。即使文件里仍有旧的真实模型配置，本次启动也会使用预置链路。

```powershell
$env:CHAT_MODE = "preset"
pnpm dev
```

结束后运行 `Remove-Item Env:CHAT_MODE -ErrorAction SilentlyContinue` 清除本终端覆盖。macOS / Linux 使用 `CHAT_MODE=preset pnpm dev`，已有导出变量用 `unset CHAT_MODE` 清除。若文件里也有 `CHAT_MODE`，删除该行即可恢复按 Key 自动选择。同一来源同时设置 `preset` 和 `simplified` 会报错。切换配置后重启，详见[原配置项对照](configuration.md)。

启动摘要只说明当前模式、可用配置和已知降级。看到「已配置」不代表上游已鉴权。可提问「退款发起后多久到账？」核对实际回答来源。只填 DeepSeek Key 时缺少向量凭证，混合检索回退到 BM25。若显示生成失败，先检查模型额度、鉴权和网络，系统不会自动换成预置文本。仅填 Langfuse 凭证不会开启导出，需显式设置 `TRACE_MODE=langfuse`。

端口冲突时用环境变量覆盖，例如：

```powershell
$env:PORT = "3200"; $env:MCP_PORT = "3100"; $env:VITE_PORT = "5175"; pnpm dev
```

对应的三个地址：页面 `http://127.0.0.1:5175`、API `http://127.0.0.1:3200`、工具服务 `http://127.0.0.1:3100`（仅本机）。单独启动 Vite 时可用 `API_PORT` 指定代理目标，默认 3000。

### 验证本地查单链路

验证开发模式的 MCP 链路（默认访问 Vite 页面 5173；端口不同时用 `VERIFY_BASE` 指向页面地址，脚本自动核对 MCP 直连鉴权）：

```powershell
pnpm verify:local
```

端口不是默认值时：

```powershell
$env:VERIFY_BASE = "http://127.0.0.1:5175"; $env:VERIFY_MCP = "http://127.0.0.1:3100/mcp"; pnpm verify:local
```

7 项检查全为 PASS 即链路正常，覆盖领单、查单、补单号、Trace ID、不存在的订单及无凭证直连工具返回 401。这里的 `VERIFY_BASE`、`VERIFY_MCP` 用于开发链路，`pnpm smoke` 使用 `BASE_URL`。按 Trace ID 可在聊天服务与工具服务的终端日志中分别找到两端轨迹。

## 模型与回答链路配置（默认简化版 C）

公开演示与正式部署共用简化版 C。部署缺少必需的 Key 会拒绝启动。按[容器部署](operations.md#docker-部署)或[本机构建后运行](operations.md#本机构建后运行)配置服务。

配置含义和默认值以[运行配置对照](configuration.md)为准；向量构建、不可用时降级与回滚见[向量发布演练](../architecture/policy-vectors.md)。可选的本机 Milvus 隔离栈、只读身份、全量发布/回滚/清理命令、未决保护与固定向量验证见[政策向量库](../architecture/vector-store.md)。

- 部署 Key 只由 Fastify 运行时读取，只会进入服务端发往 `https://api.deepseek.com/chat/completions` 的鉴权头；浏览器、API 响应、日志和构建产物都不包含 Key。
- 回答会标明「DeepSeek 生成」。生成正文必须通过候选身份、引文来源和脱敏校验；上游失败返回可重试错误，引用或事实核验失败只给澄清提示，不再硬套预置答复。
- 浏览器始终只访问同源问答接口，CSP 不开放外部模型域名。

## 生产构建

```bash
pnpm build
```

`pnpm build` 由 Vite 生成 `dist/web`，TypeScript 编译 `dist/server`。Fastify 同源提供页面、`POST /api/chat`、`POST /api/chat/stream`、`POST /api/chat/context`、`DELETE /api/chat/context`、`POST /api/demo/session`、`POST /api/exchange/preview`、`POST /api/exchange/confirm` 与 `GET /healthz`。

本机用构建产物启动时，先按[本机构建后运行](operations.md#本机构建后运行)一节配好工具服务与双密钥；生产入口不允许缺配置退化成本地直读。镜像内由 Compose 提供这些变量，两个进程使用同一份构建产物，分别以 `dist/server/index.js` 和 `dist/server/orders-mcp/index.js` 为入口。

需要 Node.js 24：服务端使用内置 `node:sqlite` 保存演示会话和订单。默认数据库文件是 `data/shopcare.sqlite`（已被 `.gitignore` 忽略），可用 `DATABASE_PATH` 覆盖；工具进程与聊天服务必须指向同一个文件。

## 政策语料维护

政策正文与 FAQ 问法分别维护在 `content/policies/` 与 `content/faq/` 的 Markdown 中，按 `## <条款ID>` 关联；正文给出「主题」「标题」「结论」，问法给出问题和「关键词」。`content/version.json` 是语料版本，改动正文、问法或版本后服务会按新指纹构建索引，出处自动指向对应版本。FAQ 关联到不存在的条款、条款缺少问法或同一条款重复等关联问题在构建时报告，`/healthz` 会反映语料状态。容器镜像已包含 `content/`，不受数据卷清空影响。

### 政策检索与回答

回答链路由服务端的 `POLICY_ANSWER_CHAIN` 选择，公开演示与正式部署缺省 `simplified`：这是已通过三路对照验收的简化版 C，正式单问只跑这一条，不并行 A/B 对照。它用硬过滤候选一次性生成，只按规则确认的适用条件核对引用，模型超时或上游故障时返回可重试错误，不再用候选排名二次分流或确定性回退。正文数字、起算点、费用归属与规则意图冲突只作诊断，非法引用、引文不可追溯和脱敏边界仍按硬校验处理。`legacy` 是历史门禁链路，只在显式 `CHAT_MODE=preset` 的无 Key 排障中使用；`rewrite`、`candidate` 是历史对照链路。浏览器提交的字段不能切换链路，`CHAT_MODE=preset` 下设置非 `legacy` 会启动失败。在本地运行 `pnpm eval:chains --subset=test`，可用同一批公开题和固定生成替身对照三条历史链路，查看正确率、命中、阶段归因和 P95。

无 Key 排障按[预置模式](#开发模式热更新)启动。页面每轮答复下方的「查看处理流程」会展示实际执行的阶段、服务端实测耗时和 Trace ID。阶段事件只含脱敏标识、状态和计时，已核验的政策正文通过 `answer_delta` 渐进显示。

发布前按[聚合报告与发布条件](../evaluation/evaluation.md#聚合报告与发布条件)核验检索策略。

政策检索策略由 `RETRIEVAL_STRATEGY` 选择，公开部署缺省 `rrf-rerank`；显式 `CHAT_MODE=preset` 时缺省回到 `rule`（规则基线），另有 `bm25`、`vector`、`rrf`。`bm25` 使用确定性中文切词，无需凭证。`vector` 通过服务端适配器调用硅基流动 Embeddings API（`BAAI/bge-large-zh-v1.5`），小语料在内存做精确余弦；适配器以接口隔离，可替换为硅基流动向量库而不动业务用例。`rrf` 融合 BM25 与向量候选并按条款去重，可选经硅基流动 Rerank API（`BAAI/bge-reranker-v2-m3`）重排；公开部署默认开启重排，可用 `RERANK_ENABLED=false` 关闭。向量凭证通过 `SILICONFLOW_API_KEY` 在服务端配置，Key 只进发往硅基流动的鉴权头，查询先脱敏；未配置凭证或向量、重排服务超时/失败时自动降级到可用路线，回答仍带同一语料版本的原文出处。公开部署必须配置 `DEEPSEEK_API_KEY`；硅基流动 Key 属于可选检索增强。

公开政策单问答案缓存由服务端配置，默认关闭。启用方式见[部署指南的 Redis 配置](operations.md#docker-部署)。移除 `REDIS_URL` 并重启即恢复原 C 路径。缓存只复用通过出站校验的 `answered/generated` 答复，按完整问法、语料版本、提示词/模型/检索策略/回答链路指纹和环境命名空间生成键，精确匹配数字、否定与条件；缓存配置项和默认值见[运行配置对照](configuration.md)。查单、办理、转人工、个人信息、依赖上下文与明确日期的问法绕过缓存，已审核直答优先；Redis 未连接、读超时或载荷失效时按 C 链路正常回答，写失败不影响已生成的答复。命中轮不再分类、召回、精排或生成，Trace 与 SSE 的 `cache.lookup` 只记录固定结果码和耗时，不含问句、键、值或连接地址。受控冷/暖对照可在服务端设置 `ANSWER_CACHE_TEST_URL` 后运行 `pnpm vitest run tests/answer-cache-redis.integration.test.ts`，该用例默认跳过，与固定样例回归分开呈现。

自由文本需要模型分类时只取得一个业务标签。单问和同轮多项政策问题都把完整原问交给 C。一次生成逐段核验出处，同一条回复可以包含多条政策出处和缺证提示。`source` 保留首条有效出处，采用多条时 `sources` 列出整组出处。旧客户端仍可发送 `policyResponseVersion: 2`，响应沿用整句 C。部署配置可移除历史拆分试验的 `MULTI_POLICY_ENABLED` 和 `MULTI_POLICY_RETRIEVAL_TIMEOUT_MS`。

正式政策回答通过 [respondToPolicy](../../src/server/chat/policy-response.ts) 结算；[兼容回答](../../src/server/policy/compatibility-answer.ts)保留既有回退链路。正式 C 的条件核对在 [rule-intent](../../src/server/policy-intent/rule-intent.ts)，影子观察和冻结候选选择分别由离线评测的 [policy-intent-shadow](../../scripts/eval/policy-intent-shadow.ts) 与 [frozen-policy-candidates](../../scripts/eval/frozen-policy-candidates.ts) 显式装配。可对照 [条件核对测试](../../tests/scope-and-condition.test.ts)、[影子隔离测试](../../tests/shadow-isolation.test.ts) 和 [候选保护测试](../../tests/candidate-protection.test.ts)。

[历史双问回放](../evaluation/evaluation.md#历史双问回放)与正式分流分别核对。

已审核问法直答由服务端配置，默认关闭：`DIRECT_ANSWER_ENABLED=true` 开启后，按 `content/direct-answers.json` 中冻结的完整问法精确匹配（只容忍首尾空白、大小写与句末标点差异），并复核绑定条款的语料版本、权限和有效期。业务路由默认让自由文本走一次模型分类；模型确认本轮明确转人工时创建模拟交接工单，并优先于同句办理请求。规则只给整句已审核肯定短指令省掉这次调用：整句明确的查单指令或单号（带单号的复合句也由模型按实际诉求分类，模型只看到遮盖后的原问）、「帮我转人工」、「我要改收货地址」以及换货的六条审核指令（我要换货、我想换货、申请换货、办理换货、开始换货、帮我申请换货，允许已审核礼貌前缀与句末标点）。办理话术含分隔标点、否定或问号时，交给模型判断整轮，例如「换货期限是多久？帮我转人工」、「不用转人工，我要改地址」和「先帮我换货，办完再转人工」。模型无法判定或没有分类器时给出澄清，分类服务失败时提示重试。办理流程中只有当前步骤能明确解析的答案（如「齐全」、结构化地址）才由原流程接住；「质量问题可以换货吗？」这类政策插问即使含步骤词也走一次分类，原进度与已收集信息保留，确认与写操作仍按原有契约执行。命中的单问直接返回冻结答复与出处，检索、精排和生成调用均为零；其余问法继续走检索与生成，精排分数只用于排序。HTTP 与 SSE 共用同一分流，Trace 中 `direct.answer` 记录直答或生成及原因。`98/40` 与单候选 `98` 只是离线试算记录，不是直答条件。

简化版 C 默认启用 `POLICY_PRECLASSIFICATION_ENABLED`。当前语料版本下的 `content/policy-route-audit.json` 只授权审核完整单问跳过分类。有效直答优先，其次尝试公共缓存，仍未命中时继续由 C 检索和答复。设置 `POLICY_PRECLASSIFICATION_ENABLED=false` 并重启服务可恢复原分流。办理中、待补单号和带个案内容的提问沿原有入口分流。口语查询订单状态时，模型只选 `order_query`，服务端从原问提取单号、核验访客归属后调用 MCP。

维护政策维度时，对照[Query 改写](../agent-design/01-Query理解/Query改写.md#项目当前实现)核对触发、回退、缓存与追踪边界。改写使用的[版本化维度映射](../../content/policies/policy-aspects.v1.json)与语料保持一致。

## 离线合成知识资料

用[离线知识快照](knowledge-ingestion.md)构建、查阅七类合成资料并复核下游消费契约。[离线切分基准](chunking-benchmark.md)从同一快照生成分块、检索与复算产物。

## 检查

读完源码后可按「提问 → 领取订单 → 查单 → 换货 → 确认提交 → 刷新恢复」复走上面的演示，并对照各步骤的服务端入口与测试。`pnpm typecheck` 和 `pnpm test` 检查类型与回归；启动服务后运行 `pnpm smoke` 检查基本链路。

```bash
pnpm lint
pnpm typecheck
pnpm test
pnpm build
pnpm check:structure
pnpm check:docs
```

`pnpm check:structure` 只读核对 README 文件职责索引与实际工作树：新增、移动或删除 `src/`、`scripts/` 与根配置文件后，它会指出漏登、失效路径、重复主条目、空职责或大小写错误并退出非零；本地与 CI 使用同一条命令。

`pnpm check:docs` 核对根文档、`docs/`、项目部署 Skill、OpenSpec 顶层、现行规格和活动 Change 的出链。相对链接、图片、大小写和锚点问题会标注来源、行号和原因并返回非零。归档内的历史问题单列，现行页指向归档的落点仍须有效。正文的源码行号检查范围，修改源码后仍要核对链接所指逻辑。外部网址无需联网。未忽略新文件视作候选，交付前在只包含拟交付文件的工作树复核。

启动开发服务后，[验证本地查单链路](#验证本地查单链路)。三组真实 MCP SDK 回归可用 `pnpm test tests/order-mcp` 单独跑。

全量检查通过时，各命令均返回零。测试失败时从首个失败用例及其断言入手，可用 `pnpm test <测试路径>` 定向复跑。

若查单返回「订单查询服务暂时不可用，请稍后重试。」，按以下顺序排查：工具进程是否在运行、`ORDER_MCP_URL` 是否指向它、两把密钥是否一致（必须不同）、两个服务是否指向同一个 `DATABASE_PATH`。

### 编码规范检查

在根目录使用 Node 24 和 pnpm 10。先执行 `pnpm install --frozen-lockfile`，再从下表选择入口。CI 在 PR 和 main 推送时执行统一检查。

| 命令 | 范围 |
| --- | --- |
| `pnpm lint` | 依次检查 src、tests、scripts，逐组保留结果 |
| `pnpm --silent lint:src` | 前后端、共享模块和 CSS |
| `pnpm --silent lint:tests` | 测试及辅助代码 |
| `pnpm --silent lint:scripts` | Node 脚本和评测工具 |

使用 `pnpm --silent lint` 获取单一 JSON。三组在 `scopes` 中按名称查找，单项仍直接输出报告。报告保留诊断文件、规则、行列和严重程度，`engines` 也记录没有诊断的实际文件。脚本调用锁定的 ESLint 和 Stylelint 公共接口，沿用仓库配置。检查只读取文件，无需个人快照或凭证。

- **0** 表示检查完整且没有错误，历史警告仍可见。
- **1** 表示检查完整且存在错误。根据 `results[].filePath` 和 `messages[]` 定位。任一目录出现错误都会使 CI 失败。
- **2** 表示故障。先查组内 `runErrors` 或 `failure`。检查失效、解析错误、报告矛盾、静默忽略和空代码范围均属于故障。每组必须有受检 JS 或 TS，只有 CSS 时仍报故障。没有 CSS 时 Stylelint 可为空。任一组故障时仍尝试其他组，汇总优先返回 2。

应检范围包括三目录下的 JS、JSX、MJS、CJS、TS、TSX、MTS、CTS 和 CSS，保留嵌套 `lib`，排除 `node_modules`、`dist`、`coverage` 和 `build`。正常情况下，根配置与文档、语料不在扫描范围。

按差异复核警告时，用相同锁文件、规则和命令在各自工作区复现。逐条对照引擎、文件、规则、消息和源码锚点，记录继承、消失、新增与未决。报告只有总数时无法确定归属。配置或覆盖变化另取证。

首次适配记录（2026-12-21）。以 `c54baa2` 的三个代码目录为固定输入，Node 24.9.0、pnpm 10.28.2，均使用本次锁文件。每阶段 ESLint 报告 431 个文件、Stylelint 报告 2 个文件。第一行有一个脚本解析失败。

| 检查口径 | 错误 | 警告 | 需要关注的变化 |
| --- | ---: | ---: | --- |
| 脚手架默认规则 | 7,661 | 1,279 | 商品构建脚本未被 TS 项目收录 |
| 区分运行环境，纳入构建脚本 | 7,341 | 1,291 | 未定义变量从 348 条降至 28 条，新增覆盖也带来诊断 |
| 允许多行结构省略尾逗号 | 1,685 | 1,291 | 上一步的 5,656 条尾逗号诊断消失 |

项目最终还限定了 Node 类型命名空间和测试初始化文件的 `window` 使用范围。以下为新增入口与回归文件后的复测起点（`c54baa2` 加本次配置），三个入口均退出 1，未出现引擎故障或 TS 解析失败。JS/TS 与 CSS 以外的文件不计入分母。后续对照请使用当前项目配置，勿直接拿上表推算代码修复数。

| 入口 | ESLint | Stylelint | 错误 | 警告 |
| --- | ---: | ---: | ---: | ---: |
| lint:src | 157 | 2 | 283 | 399 |
| lint:tests | 198 | 无 CSS | 991 | 527 |
| lint:scripts | 78 | 无 CSS | 383 | 365 |

首次适配期间的 2,948 条诊断没有逐行历史归属。复核示例包括 [重排结果回写](../../src/server/policy/collect-candidates.ts) 的异步状态、[人工草稿](../../src/web/handoff/handoff-composer.tsx) 的渲染期 ref 读取和 [MCP 客户端](../../src/server/orders-mcp/client.ts) 的包导出解析。处理时分别检查同一请求是否有并发写入、重试视图是否及时刷新、类型与运行时能否解析同一入口，勿直接自动修复。

[ESLint 配置](../../eslint.config.cjs)区分浏览器、Node ESM、共享模块和测试，允许多行结构保留或省略尾逗号。[顶层脚本检查](../../tsconfig.scripts.json)仅在不输出文件时允许直接导入 TS，服务端构建配置保持独立。[CSS 配置](../../.stylelintrc.cjs)沿用共享规则。[回归样例](../../tests/quality-cli.test.ts)验证诊断位置与异常处理。升级 React Hooks 插件时，复验它对 `zod-validation-error/v4` 的加载，再决定是否移除当前仅作用于 7.1.1 的依赖覆盖。
