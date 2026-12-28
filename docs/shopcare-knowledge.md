# ShopCare 前后端工程速查

[前端工程](#frontend) · [后端工程](#backend) · [Agent 设计入口](#agent) · [运行与源码导航](development.md#项目结构与导航)

**最近更新 · 2026-12-21**　保留前后端例子与固定锚点。AI 机制、评测和排障分别指向维护它们的页面。

## 从一个现象开始

| 顾客遇到的情况 | 从哪里看起 |
| --- | --- |
| 我已经在写下一句了，上一条回复会清空输入框吗？ | [React 状态](#react) → [取消与重试](#cancel) |
| 回答还没写完，怎么确定每句话都有出处？ | [检索与精排](#retrieval) → [引用核验](#evidence) → [流式展示](#stream) |
| 刷新后，为什么忘了刚问的商品，却记得退货办到哪一步？ | [咨询记忆](#memory) → [业务状态机](#flow) → [数据持久化](#sqlite) |
| 提交退货后断网，再点一次会创建两笔申请吗？ | [页面反馈](#confirm) → [工具授权](#mcp) → [事务与幂等](#idempotency) |
| 有政策却漏答了，怎么找到原因？ | [链路追踪](#tracing) → [对照评测](#evaluation) |

<a id="frontend"></a>

## 前端工程

<a id="react"></a>

### React 状态与副作用 · 更新于 2026-12-17

**概念**　`useState` 保存影响界面的数据。`useRef` 跨渲染保存可变值，改动 `current` 本身不会触发渲染。`useEffect` 用来同步组件和外部资源，返回的清理函数负责收尾。

**项目里**　顾客输入的文字、消息列表和等待状态放在 state。正在用的请求控制器和下一个消息编号放在 ref。离开页面时中止未完成的请求，人工消息订阅也要关闭，避免旧连接继续推送。

[聊天状态](../src/web/chat/use-chat.ts#L64-L80) · [订阅与清理](../src/web/handoff/use-handoff-conversation.ts#L38-L112)

<a id="types"></a>

### TypeScript 与运行时校验 · 更新于 2026-12-17

**概念**　判别联合让多种数据共用一个标记字段，判断它就能缩小类型范围。TypeScript 在开发时检查类型，Zod 在运行时检查实际收到的数据。

**项目里**　聊天流有四类事件。`stage` 更新进度，`answer_delta` 追加正文，`final` 带回最终结果，`error` 表示失败。解析器先校验事件，组件再按 `type` 取字段。例如只有正文增量才从 `text` 读片段。

[事件定义](../src/shared/chat-stream.ts#L47-L86) · [数据解析](../src/web/chat/stream-decoder.ts#L51-L72)

<a id="stream"></a>

### Fetch 与 SSE 流式展示 · 更新于 2026-12-17

**概念**　Fetch 可以让浏览器逐块读取响应。SSE 给文本事件规定了分隔方式。一次网络读取可能只收到半个汉字，也可能收到好几个事件。

**项目里**　顾客通过 `POST /api/chat/stream` 提问。`TextDecoder` 用流模式解码跨块字符，缓冲区按空行拆出完整事件，末尾半帧留到下次。页面把通过校验的正文追加到同一条消息，最后用完整结果收尾并展示出处。

**容易混淆**　模型生成的 JSONL 每行是一条记录。服务端核验后，再通过 SSE 发给浏览器。页面的打字效果只能逐步展示已经收到的文字。

[浏览器读流](../src/web/chat/use-chat.ts#L216-L269) · [逐段展示](../src/web/chat/policy-reply.tsx#L29-L93) · [首段先于终态的测试](../tests/chat-stream.api.test.ts#L175)

<a id="cancel"></a>

### 异步竞态、取消与重试 · 更新于 2026-12-17

**概念**　请求返回顺序可能与发出顺序不同，这会引发竞态。取消负责停止等待，编号和版本负责判断旧结果还能改哪些内容。

**项目里**　提交 A 后继续输入 B。回复按消息编号更新，结束时仅在编辑版本没变的情况下清空草稿。即使用户把 B 改回 A，编辑版本也已经变了。点取消会触发 `AbortController`，断流后手动重试会重新发送失败请求的内容。

**建议补学**　让 A、B 先后失败，输入 C 后点 A 的重试。当前回调会查找最近的失败项，试着验证发出的到底是哪一条，再考虑按消息编号重试。

[更新与取消](../src/web/chat/use-chat.ts#L124-L162) · [编辑与重试](../src/web/chat/use-chat.ts#L345-L395) · [保护新草稿的测试](../tests/app.web.test.tsx#L443)

<a id="confirm"></a>

### 操作卡片与提交反馈 · 更新于 2026-12-17

**概念**　一次写操作可能成功、明确被拒，或暂时无法确定结果。界面要根据状态给出下一步动作。

**项目里**　顾客点退货确认，页面在提交中禁用按钮。收到回执就显示申请编号，明确被拒就解释原因。如果网络中断，页面提供“核对提交结果”，因为服务端可能已经写入。防止重复建单还依赖[后端幂等](#idempotency)。

[退货确认卡片](../src/web/returns/return-summary-card.tsx#L39-L79) · [写入前后两种超时](../tests/return-chat.web.test.tsx#L248-L323)

<a id="handoff"></a>

### 人工消息的同步与重连 · 更新于 2026-12-17

**概念**　快照提供某个时刻的完整状态，游标记录已经收到哪里。恢复连接后，从这个位置继续收后面的事件。

**项目里**　顾客页和模拟坐席页先读工单快照，再用 `EventSource` 订阅。断线后服务端优先根据 `Last-Event-ID` 补发，发现事件缺口时通知前端重新获取快照。发送回执和推送可能带来同一条消息，页面按工单隔离、按消息编号去重、按序号排序。

[消息合并与订阅](../src/web/handoff/use-handoff-conversation.ts#L15-L99) · [断线接续测试](../tests/handoff-chat.api.test.ts#L358)

<a id="backend"></a>

## 后端工程

<a id="node"></a>

### Node.js 与 Fastify · 更新于 2026-12-17

**概念**　Node.js 运行服务端 JavaScript。等待异步网络请求时，事件循环可以继续处理其他工作。Fastify 负责接收 HTTP 请求，按路径找到处理函数。

**项目里**　`index.ts` 读取配置并启动服务，`buildApp` 组装模型、数据库、缓存和路由。等待模型响应时，其他请求仍可处理。项目使用同步 SQLite API，耗时很长的 SQL 会占住当前线程。

**建议补学**　比较等待一次异步请求和执行一段耗时计算时，第二个请求何时能开始处理。

[启动入口](../src/server/index.ts#L41-L68) · [应用装配 buildApp](../src/server/app.ts) · [同步数据库连接](../src/server/db/database.ts#L10-L34)

<a id="http"></a>

### HTTP 接口与限流 · 更新于 2026-12-21

**概念**　HTTP 方法和路径描述请求的动作与对象。限流控制一段时间内接受多少请求，并发限制控制同一时刻有多少工作在执行。

**项目里**　`POST /api/chat` 提交问题，`GET /api/returns/receipts/:applicationId` 回读退货回执。普通问答入口按 IP 限流，超限返回 429，来源不受信任返回 403，请求格式错误返回 400。

**计数单位**　一次咨询可能触发分类、检索和生成等多次外呼。并发按轮计，日预算按受控请求计，实际限额见[配置参考](runtime-configuration.md)。

[问答入口](../src/server/chat/route.ts#L14) · [回执接口](../src/server/returns/route.ts#L51-L67) · [模型调用预算](../src/server/chat/model-budget.ts#L9-L50)

<a id="auth"></a>

### Cookie、Session 与权限 · 更新于 2026-12-17

**概念**　浏览器通过 Cookie 携带会话凭证，服务端据此找到 Session。认证回答“当前是谁”，授权回答“他能访问这笔订单吗”。

**项目里**　领取示例订单后，浏览器保存 HttpOnly Cookie，页面脚本无法直接读取它。查单时服务端从有效会话取得访客 ID，最终用访客 ID 和订单号一起查。查别人的订单和查一个不存在的订单，看到的结果相同。

[设置 Cookie](../src/server/http/cookies.ts#L33) · [从会话查单](../src/server/orders/query.ts#L132-L159) · [跨访客测试](../tests/order-mcp-isolation.test.ts#L116)

<a id="sqlite"></a>

### SQLite 与数据持久化 · 更新于 2026-12-17

**概念**　持久化让数据在页面刷新或进程重启后仍可读取。主键定位一条记录，外键约束记录之间的关系，唯一约束限制重复值。迁移脚本按版本更新表结构。

**项目里**　订单、办理进度、申请和工单保存在 SQLite。更新退货进度时，SQL 同时匹配访客、当前步骤和交互编号。用户按下旧卡片的按钮，条件已经对不上，就不能覆盖新进度。

**建议补学**　先读懂一次 `SELECT` 和带 `WHERE` 的 `UPDATE`，再用 `EXPLAIN QUERY PLAN` 看数据库如何查找记录。

[建表与约束](../src/server/db/migrations.ts#L272-L290) · [办理进度读写](../src/server/returns/store.ts#L32-L55) · [旧按钮测试](../tests/return-flow.api.test.ts#L228)

<a id="idempotency"></a>

### 事务、并发与幂等 · 更新于 2026-12-28

**等锁期间过期怎么办？**　例如换货确认发出时还剩 1 毫秒，拿到数据库写锁时已过期。服务端拿锁后再读时钟，复核会话、摘要和换货期限，首次确认过期就不写入。改址遵循相同的会话和摘要规则。已经办成的操作，即使摘要到期，有效本人会话仍能查回原回执。见[换货仓储](../src/server/exchange/store.ts)、[改址仓储](../src/server/address/store.ts)和[时间边界测试](../tests/task-confirm-clock.test.ts)。

**概念**　事务让一组数据库修改一起提交或回滚。并发指多次操作在时间上重叠。幂等要求同一次业务请求重试时，不额外产生一笔业务结果。

**项目里**　顾客确认一份退货摘要后，应用用一个事务建立或复用操作编号。退货工具在另一个事务里核验授权和会话，先查旧结果，首次写入才复核资格。申请表按操作编号唯一，也按订单与商品明细的组合唯一。同一订单的两条合格明细可以分别办理。同一明细上的退货与换货互斥，首次写入在事务内再次核对。重试已办操作返回原申请编号。完整规则见[退货提交规格](../openspec/specs/visitor-return-request/spec.md#requirement-顾客明确确认后通过-mcp-提交一次退货)。

**用两个第八天记住区别**　若第七天已成功写入，只是回包丢了，第八天仍可在有效会话内找回原回执。若第七天根本没写入，第八天首次提交时已超过演示期限，应当拒绝。

[提交事务的 `submit`](../src/server/returns/submission-store.ts) · [联合唯一约束](../src/server/db/commerce-migration.ts) · [同单 N1 / N2 和重复确认](../tests/return-confirm.api.test.ts) · [已写入后丢包](../tests/return-recovery-fault.api.test.ts)

<a id="redis"></a>

### Redis 答案缓存 · 更新于 2026-12-21

**概念**　按键保存可以复用的结果，命中时省去重复计算。TTL 限制可存多久，版本和配置指纹决定同一个问题还能不能沿用旧结果。

**项目里**　独立公共问法可以跨访客复用，订单和上下文相关回答不可复用。见[缓存资格、核验顺序与故障处理](agent-design/06-性能与成本/政策快路径与答案缓存.md)。

**建议补学**　缓存击穿。想象一条热门政策刚好过期，几十个用户同时问同一个问题，可以怎样合并重复生成请求？

[启用条件](runtime-configuration.md) · [缓存资格与键](../src/server/chat/answer-cache.ts#L152-L223) · [命中与故障测试](../tests/answer-cache.api.test.ts#L293)

<a id="deploy"></a>

### Docker 与服务部署 · 更新于 2026-12-28

**概念**　镜像打包程序和运行环境，容器是运行中的实例。Compose 描述多个服务如何连接，数据卷保存需要跨容器重建保留的数据。

**项目里**　应用服务提供页面和 HTTP 接口，订单工具服务在容器内网提供 MCP。两者挂载同一数据卷访问 SQLite，Redis 可选。上线排查“所有文字一起出现”时，除了查前端读流，也要检查反向代理是否缓冲了 SSE 响应。

[Compose 服务与挂载](../docker-compose.yml#L11-L97) · [反向代理配置说明](operations.md#开放-https-入口)

<a id="agent"></a>

## Agent 设计入口

- <a id="intent"></a>[判断用户要咨询还是办理](agent-design/01-Query理解/意图识别.md)
- <a id="memory"></a>[用页面焦点回答“那 Pro 呢”](agent-design/01-Query理解/对话记忆与指代消解.md)
- <a id="retrieval"></a>[核对候选与索引来源](agent-design/02-RAG知识检索/证据筛选与上下文组装.md)
- <a id="evidence"></a>[核对多事项的证据与引文](agent-design/03-LLM生成/多证据回答与引用校验.md)
- <a id="flow"></a>[恢复退换货流程](agent-design/04-Agent编排/状态机与多轮业务办理.md)
- <a id="mcp"></a>[确认工具访问权限](agent-design/04-Agent编排/MCP与工具调用.md)
- <a id="safety"></a>[检查供应商请求和输出](agent-design/05-安全与可靠性/输出脱敏与安全校验.md)
- <a id="tracing"></a>[按 Trace ID 定位问题](tracing.md)
- <a id="evaluation"></a>[选用评测集和指标](agent-design/07-可观测性与评测/Promptfoo与评测指标.md)

## 沿请求做三次核对

### 两条政策为什么只答了一条

顾客问“验收后多久发起退款，发起后多久到账”。假设需要条款 A 和 B。比较下面两组前五，观察同一个 Hit@5 能掩盖什么差异。

| 排名 | 首个命中的倒数排名 | Recall@5 | Precision@5 |
| --- | ---: | ---: | ---: |
| C、A、D、E、F | 1/2 | 1/2 | 1/5 |
| A、C、B、D、E | 1 | 1 | 2/5 |

两组都至少命中一条。若第二组实际入模只有 A 和 C，先查硬过滤与截断预算。若 A 和 B 都已入模，再查生成记录、引文和页面终态。见[评测入口](../scripts/eval/promptfoo/entry.ts)、[专项链路对照](../scripts/eval/chain-runner.ts)与[按改动选择验证范围](../openspec/product-scope.md#按影响选择验证范围)。

### 三种“没答出来”分别怎么处理

| 现象 | 预期行为 | 回读位置 |
| --- | --- | --- |
| 当前页没有商品焦点，顾客问“那 Pro 呢” | 需要确认型号。上一页聊过 L1 也不代表当前页使用同一个商品 | [对象解析](../src/server/products/target.ts) |
| 能回答到账时间，条款没说明手续费 | 回答有依据的部分，并点明缺少哪项说明 | [分句核验](../src/server/policy/policy-reply-stream.ts) |
| 分类服务超时 | 保留可重试故障，避免让顾客误以为自己没说清楚 | [意图选择](../src/server/chat/resolve-intent.ts) |

### 从回执倒查一次退货提交

| 标识 | 要核对什么 |
| --- | --- |
| `interactionId` | 当前按钮是否对应仍有效的步骤 |
| `confirmationId` | 顾客看过并确认的是哪份摘要 |
| `operationId` | 重试是否属于同一次已授权操作 |
| `applicationId` | 申请是否已创建，应当读回哪笔结果 |

从[退货步骤](../src/server/returns/flow.ts)查摘要，沿[工具委托](../src/server/orders-mcp/delegation.ts)看用途与会话绑定，再看[提交事务](../src/server/returns/submission-store.ts)的 `submit`。在[同单 N1、N2 回归](../tests/return-confirm.api.test.ts)中，第二条明细另获一个申请编号，再次提交第一条明细的原确认仍返回第一笔结果。用[回执恢复测试](../tests/return-recovery-fault.api.test.ts)核对接到重复请求后实际申请数，完整任务口径见[售后任务基线](agent-task-baseline.md)。

## 容易混淆的技术选项

下表保留旧知识地图中用于方案比较的概念。右列是重新选型时应追问的问题，不能当成已上线能力清单。

| 选择 | 区别 | 先查什么 |
| --- | --- | --- |
| 实体链接、指代消解与查询改写 | 找到目录中的唯一 SKU、判断“它”指谁、构造适合检索的问题，是三个不同动作 | 确定 SKU 就能读取模板时，额外改写能补什么信息？ |
| 短期焦点与长期记忆 | 前者服务同页追问，后者需要跨会话保存提醒、偏好或摘要 | 何时遗忘，如何处理偏好更新和撤回？ |
| 多路召回与多查询 | 同一问句用不同检索器，或为同一个目标生成多条查询 | 额外调用带来多少独有命中？是否引入错误前提？ |
| HyDE 与 Step-back | 前者生成假设文档帮助检索，后者先抽象问题寻找上位规则 | 生成内容只能提供搜索线索。是否仍有真实条款支持结论？ |
| 近似近邻、图检索与自适应检索 | 分别针对向量搜索规模、实体关系、按问题选择检索路径 | 现有失败源自扫描耗时、缺少关系，还是需要多次取证？ |
| 模型选工具、MCP 与 ReAct | 分别涉及由谁选工具、如何通信、能否根据观察继续计划 | 哪一步必须独立授权？失败后是否允许重试？ |
| 多智能体与 A2A | 分工协作和跨系统互通是两个问题 | 多次交接是否值得增加延迟、权限边界和排错成本？ |
| 采样、上下文预算和请求调度 | 影响回答波动、可用材料和排队等待 | 先分辨相同输入的输出变化、证据截断和服务排队，再调整对应环节 |
