# ShopCare Agent

可部署的电商售后演示。顾客在聊天式页面提交中文售后问题，得到带政策出处的回答，证据不足时可补充信息；也可以领取一笔合成示例订单，在同一条对话里查询订单状态、办理换货。消息按时间顺序追加，输入区固定在页面底部；界面使用 antd 组件库。公开演示与正式部署默认共用服务端配置凭证的简化版 C（`CHAT_MODE=deepseek`、`POLICY_ANSWER_CHAIN=simplified`、`RETRIEVAL_STRATEGY=rrf-rerank`）；缺少 `DEEPSEEK_API_KEY` 时启动报错，不会静默退回预置答复。显式设置 `CHAT_MODE=preset` 才回到无 Key 排障模式。

成品效果、开发边界与验收场景见 [产品目标与验收基线](openspec/product-scope.md)。

按知识点了解项目实现、待验证方向与常见误区，见 [AI Agent 工程知识地图](docs/ai-agent/README.md) 和 [XMind 思维导图](docs/ai-agent/shopcare-agent.xmind)。

## 项目结构与导航

仓库按「页面 → HTTP 入口 → 业务用例 → 外部服务」分层。源码在 `src/`，脚本在 `scripts/`，规格在 `openspec/`，语料在 `content/`，说明文档在 `docs/`。

**业务阅读路径**（按一轮请求的实际调用顺序）：

1. 提交与展示：[src/web/chat/customer-chat.tsx](src/web/chat/customer-chat.tsx) → [src/web/chat/use-chat.ts](src/web/chat/use-chat.ts) → [src/server/chat/route.ts](src/server/chat/route.ts) 与 [src/server/chat/stream-route.ts](src/server/chat/stream-route.ts) → [src/server/chat/handle-chat-request.ts](src/server/chat/handle-chat-request.ts)。意图判断见 [resolve-intent.ts](src/server/chat/resolve-intent.ts)，咨询焦点（含商品与联合焦点的写入判断）见 [conversation-focus.ts](src/server/chat/conversation-focus.ts)，请求句柄与代次解析见 [request-context.ts](src/server/chat/request-context.ts)，展示见 [assistant-message.tsx](src/web/chat/assistant-message.tsx)。
   记忆读取时机：SSE 入口在写首帧之前先解析咨询上下文，句柄不可用（过期、已清除或身份不符）时才能在首帧前写出 `x-shopcare-context-state: reset`；JSON 入口先校验请求体，再解析上下文。一次请求只解析一次、共用同一代次。两种句柄下的行为要分开看：**有效句柄**时，慢分类期间插入空白问题，无插入或 JSON 空白后 Pro 焦点照常写入、配件回答 L1 Pro，SSE 空白因提前读取并推进代次使较早请求无法提交、配件回答 L1；这些空白请求两端都返回 `invalid_request`，且都不带 reset（句柄仍有效）。**过期句柄**时，请求按无记忆处理并由页面重建句柄，两端都返回 `invalid_request`，只有 SSE 在首帧前带 reset 头。这一既有并发基线由 [tests/concurrency-baseline.test.ts](tests/concurrency-baseline.test.ts) 固定（含有效句柄的型号对照与过期句柄的错误帧对照）。
2. 政策取证与引用：编排入口 [src/server/policy/answer-question.ts](src/server/policy/answer-question.ts) 的 `answerChatQuestion` → 候选收集 [src/server/policy/collect-candidates.ts](src/server/policy/collect-candidates.ts) 的 `collectGenerationCandidates`（召回、精排与证据筛选）→ 生成后由 [src/server/policy/validate-generation.ts](src/server/policy/validate-generation.ts) 的 `validateGeneration` 核验；语料在 [src/server/faq/corpus.ts](src/server/faq/corpus.ts)，向量预计算在 [src/server/faq/policy-vectors/](src/server/faq/policy-vectors/)。回归见 `tests/candidate-protection.test.ts` 与 `tests/policy-vector-runtime.test.ts`。
3. 商品追问：[src/server/products/target.ts](src/server/products/target.ts) 与 [src/server/products/answer.ts](src/server/products/answer.ts)，联合问答见 [joint-answer.ts](src/server/products/joint-answer.ts)，回归见 `tests/product-policy-joint.api.test.ts`。
4. 查单：[src/server/orders/query.ts](src/server/orders/query.ts) → [src/server/orders-mcp/client.ts](src/server/orders-mcp/client.ts)；换货见 [src/server/exchange/flow.ts](src/server/exchange/flow.ts)，退货见 [src/server/returns/flow.ts](src/server/returns/flow.ts)，改地址见 [src/server/address/flow.ts](src/server/address/flow.ts)。注意换货与退货各有同名 `flow.ts`、`store.ts`、`eligibility.ts`，按目录区分。
5. 转人工与接续：[src/server/handoff/handoff-store.ts](src/server/handoff/handoff-store.ts)、[handoff-route.ts](src/server/handoff/handoff-route.ts) 与 [handoff-conversation-route.ts](src/server/handoff/handoff-conversation-route.ts)，通用意图规则仍留在 [src/server/chat/handoff.ts](src/server/chat/handoff.ts)，坐席页面见 [src/web/handoff/agent-page.tsx](src/web/handoff/agent-page.tsx)。
6. 链路追踪：[src/server/tracing/index.ts](src/server/tracing/index.ts)；评测入口：[scripts/eval/promptfoo/entry.ts](scripts/eval/promptfoo/entry.ts)，复跑命令见下文「客服评测基线」。

**目录用途**：[tests/](tests/) 为接口与界面回归，[content/](content/) 为政策/FAQ/商品语料，[docs/](docs/) 为设计与排障文档，[.github/workflows/](.github/workflows/) 为 CI。规格分三类：[openspec/specs/](openspec/specs/) 是归档后的现行行为规格，[openspec/changes/](openspec/changes/) 是进行中的提案，[openspec/changes/archive/](openspec/changes/archive/) 是已完成 Change 的历史记录。完整逐文件职责见文末「文件职责索引」。


## 容器启动（推荐验收方式）

需要 Docker 与 Docker Compose。先在 `.env`（可复制 `.env.example`）中配置服务端 `DEEPSEEK_API_KEY`，然后在干净工作区执行：

```bash
docker compose up --build -d
```

未配置 Key 时 `app` 启动即失败并只报告 `DEEPSEEK_API_KEY` 变量名；`docker compose logs app` 可核对原因。Key 配好后访客直接打开页面即可使用 C，不需要在浏览器里选择模式。

服务就绪后：

- 问答页面：<http://localhost:3000>
- 就绪端点：<http://localhost:3000/healthz>，语料有效时返回 `{"status":"ok","faq":{...}}`

Compose 会同时启动 `app`（页面与 HTTP API，映射到宿主机 3000）和 `orders-mcp`（订单查询与退货提交工具，仅容器内 3100）。聊天服务经内网 MCP 调用工具，并通过 `depends_on: service_healthy` 等待工具就绪。两个服务共享数据卷 `shopcare-data`。工具进程使用 SQLite 只读连接查询订单，并使用独立写委托与退货仓储提交申请。

查单演示：

1. 点击「领取示例订单」，页面会显示服务端绑定的示例单号。
2. 点击「查询示例订单」或输入 `查订单 SC-...`，结果直接显示单号、商品名和「已签收」。
3. 只输入 `查订单` 时页面提示补充单号，下一轮直接输入该单号即可完成查询。

对话内换货演示：

4. 在输入框发送「我想换货」，按助手提示依次回复「质量问题」或「其他原因」，再选择商品现状「齐全」或「不齐全」。商品状态以明确选项为准，自由文本无法判断时会继续询问。
5. 助手消息中核对待确认摘要、运费说明与政策出处后点击「确认提交」，页面显示 `EX-` 开头的申请编号和「已提交」。直接发送「确认」只会提示点击按钮，不会写入申请。
6. 办理途中可以插问政策问题，回答后继续补充商品申报；缺单号的查单请求会提示先完成或取消换货。
7. 刷新页面后发送「继续换货」恢复原步骤；发送「取消换货」结束办理并作废未提交的确认摘要。

**对话内退货演示**

1. 领取示例订单，从顾客页的退货入口发起办理。选择该订单，按页面选项填写原因与商品现状。
2. 符合无理由退货条件时，核对摘要中的订单、寄回运费与政策出处。签收第 7 天仍可核对资格。质量问题可选择转人工。
3. 办理途中可插问退货政策，或取消未确认的草稿。资格核对与摘要阶段只保存办理进度。
4. 核对当前摘要后点击「确认提交」，页面显示 `RT-` 开头的申请编号和「已提交」。同一确认重复操作会返回原编号。该订单已有已提交的换货时，页面说明冲突。
5. 如果提交结果待确认，使用页面的核对或重试按钮。刷新或重启后，原有效会话可点「继续退货」找回原回执或继续核对同一次提交。

**模拟人工交接**

1. 在顾客页 `/` 领取示例订单并发送「转人工」。回执会显示工单编号与状态，交接期间助手和办理暂停。
2. 点击顾客页顶部的「模拟坐席」，在同一浏览器的新标签页打开同源的 `/agent`。坐席页会自动显示当前演示会话的新工单。核对工单编号后点击「接单」，原顾客页同步显示「处理中」。
3. 顾客在原对话的「发给人工客服」输入框发送纯文本，坐席用「发给顾客」回复。两页自动显示双方消息，手机号等个人或订单信息会按演示规则遮盖后展示。
4. 坐席点击「结束交接」并确认，或由顾客撤回，双方都会同步看到结束状态。顾客可继续使用助手，或点击「继续原办理」核对原步骤。摘要过期或资格变化时按提示重新核对，售后提交仍需顾客单独确认。
   接待退货顾客时，坐席页显示原办理步骤。接待期间退货办理暂停，结单后顾客点击「继续原办理」接续。
5. 如有未发送的人工草稿，可点击「带入 AI 输入框」。草稿会追加在已有的 AI 草稿之后。确认文本后再点击「发送」。
6. 刷新或重连后可继续查看当前工单。顾客在原对话点击「查看历史工单」可回读同一有效会话中先前结单的消息。较长的人工对话可继续加载更早的消息。

模拟坐席仅供演示，不会接通真实客服。

所有问答、查单、换货步骤、摘要与回执都显示在同一条对话流中，订单消息只展示单号、商品、状态和办理提示，不再提供独立的换货表单。

演示会话通过 `HttpOnly` Cookie 识别，订单、会话、换货摘要、申请与对话办理进度保存在 SQLite 中。领取和问答接口按来源 IP 限制每分钟 60 次，超限返回 429。同一聊天页另有独立 Cookie 与服务端进程内短期咨询焦点（30 分钟无有效咨询、单实例最多 2000 页），只用于接续「它的配件呢」这类追问，不代表订单或办理权限；刷新、新开页面、更换访客或重启后重新开始。该 Cookie 是浏览器会话 Cookie，不按签发时刻计时，30 分钟空闲失效完全由服务端统一执行；句柄失效的那一轮仍按完整问句作答，页面会说明「本次咨询未续记」，下一轮需要重新说明型号。已确认的商品同样可用于商品与政策的联合追问，例如 L1 之后问「它的充电线丢了还能退吗」仍按 L1 取规格与配件，并用本轮原问检索政策；本轮原问没有明确型号、也没有可核验的回指时只要求补充型号。已登记的完整政策问法可独立成立，带商品焦点时也不会被改判为商品追问，仍按审核直答与公共缓存处理；政策答复成功后焦点切换为该政策主题，旧型号不再自动沿用（未登记但成功作答的政策问法同样切换）。进入查单、换货、改地址、退货办理或转人工后本页咨询焦点退出，办理步骤、订单与提交权限只来自原流程记录；人工接管会同时作废该访客其它页面的焦点，坐席与顾客在接待中的原文都不建立新焦点，结单后需重新提问才能接续商品追问。顾客页右侧「清除咨询记忆」只作废本页的咨询焦点并立即换用新句柄，历史消息、未发送草稿、订单与办理进度都不受影响；服务端未确认清除时页面只声明本页已重置，旧记录会在 30 分钟内自然过期。Docker Compose 使用命名卷 `shopcare-data` 挂载到 `/app/data`；`docker compose down` 会保留数据卷，重建容器后原浏览器仍可继续查询未过期的会话、已提交的换货申请和未提交的办理进度。需要清空演示数据时执行：

```bash
docker compose down -v
```

若本机 3000 端口已被占用，可改用 `APP_PORT=3200 docker compose up --build -d`，并把下文地址中的端口相应替换为 3200。注意 `APP_PORT` 只影响页面对外端口，工具服务仍只在 Compose 内网 3100，不要改成宿主机端口。

两个服务通过 `MCP_INTERNAL_TOKEN`（服务间身份）和 `MCP_DELEGATION_SECRET`（委托签名）通信。默认值仅用于本机开发。服务器上将 `DEMO_ACCESS_MODE` 设为 `restricted`，为每个变量独立生成一个至少 32 字符的随机值，使用干净的演示卷启动服务。受限模式与公开模式的改地址均使用预置合成地址。预检发现来源未确认的旧地址记录时，先改用干净卷或离线处置旧卷。

### 服务器受限验收

Compose 将应用绑定到服务器的 `127.0.0.1`。从已授权的 SSH 客户端转发端口，然后用浏览器访问 `http://127.0.0.1:13000`。MCP 和 Redis 仍在 Compose 内网。

```bash
ssh -N -L 13000:127.0.0.1:3000 user@server
```

受限与公开模式默认最多同时运行 4 个付费问答轮，每 UTC 日最多发起 300 次供应商请求。可通过 `MODEL_CONCURRENT_ROUNDS` 和 `MODEL_DAILY_CALL_LIMIT` 调整。每日计数保存在演示 SQLite 卷，查单、已审核直答和有效缓存可继续使用。

### 开放 HTTPS 入口

HTTPS 就绪后，将 `DEMO_ACCESS_MODE` 设为 `public`，把 `PUBLIC_ORIGIN` 设为实际 HTTPS 源地址（无需路径），把 `TRUSTED_PROXY_ADDRESS` 设为应用容器看到的最后一跳代理 IP。代理转发原始 `Host`，覆盖 `X-Forwarded-Proto` 和 `X-Forwarded-For`，并对问答 SSE 和人工状态与消息 SSE（`GET /api/handoff/events`）关闭响应缓冲。顾客页、坐席页与 API 使用同一 HTTPS 源。公网仅由代理接入，发布前核对浏览器的 `Secure` 会话 Cookie、实际流式正文及双页状态和消息同步。

用仓库内冒烟脚本核对就绪、页面、示例订单领取、查单和政策出处：

```bash
pnpm smoke
```

（脚本默认访问 `http://127.0.0.1:3000`，可通过 `BASE_URL` 覆盖。）

停止并清理：

```bash
docker compose down
```

整个预置流程不需要任何模型 Key 或外部数据。

曾使用浏览器直连版本的访客在打开新版页面时，会自动清除同源存储中的旧 DeepSeek Key；新版页面没有 Key 输入或启用入口。

## 本机用真实 Key 验收（推荐）

真实模式没有页面输入框。Key 通过仓库根目录的 `.env` 提供，服务启动时会自动读取；`.env` 已被 `.gitignore` 忽略，仓库只保留不含真实 Key 的 [.env.example](.env.example)。

先复制示例配置：

```powershell
cd d:\Learn\NewProject\company-agent
Copy-Item .env.example .env
```

编辑 `.env`，至少改成：

```dotenv
CHAT_MODE=deepseek
DEEPSEEK_API_KEY=sk-你的真实Key
PORT=3200
```

本机非容器启动还需要单独启动订单工具进程。打开两个终端，先起工具服务：

```powershell
pnpm dev:mcp
```

另起一个终端构建并启动页面服务：

```powershell
pnpm install
pnpm build
pnpm start
```

`pnpm start` 运行时必须配置三个变量，否则启动即失败（不会静默退化成本地直读）：`ORDER_MCP_URL` 指向工具服务、`MCP_INTERNAL_TOKEN` 与 `MCP_DELEGATION_SECRET` 为两把不同的密钥。在 `.env` 中补齐：

```dotenv
ORDER_MCP_URL=http://127.0.0.1:3100/mcp
MCP_INTERNAL_TOKEN=换成随机值A
MCP_DELEGATION_SECRET=换成不同的随机值B
```

- 不需要管理员权限；`pnpm start` 需要构建产物，所以先执行 `pnpm build`。
- 已存在的环境变量优先于 `.env`，临时覆盖时仍可在 PowerShell 里 `$env:CHAT_MODE = "preset"` 等。
- 修改 `.env` 后需要重启服务；关闭服务不会删除文件。
- 当前仓库默认端口 3000，示例使用 `PORT=3200` 避开本机已占用的 3000。工具服务默认 3100，可用 `MCP_PORT` 覆盖；改了工具端口要同步改 `ORDER_MCP_URL`。
- 用 `pnpm dev` 开发模式时，它会一键拉起两个服务并自动配好这些变量，无需手动设置。

浏览器打开 <http://localhost:3200>。提问「换货期限是多久？」：

- 显示「DeepSeek 生成」：真实 Key 和上游调用成功，正文通过了服务端校验。
- 显示「引用未能通过核验」或「现有政策依据不足」：模型拒答或引用/事实校验未通过，简化版 C 不再硬套预置答复。
- 显示「生成服务暂时不可用，请稍后重试。」：上游鉴权、额度、网络或超时故障，检查 Key、额度或网络后重试。

停止服务用 `Ctrl+C`。`.env` 不要提交；如果不小心把 Key 写进其他文件，请立即在 DeepSeek 控制台轮换。

## 开发模式（热更新）

```powershell
pnpm dev
```

一条命令同时拉起三个进程：订单工具服务（默认 3100）、聊天服务（默认 3000）和 Vite 页面（默认 5173）。脚本自动注入 `ORDER_MCP_URL`、演示用的双密钥和 `TRACE_MODE=local`，无需手动配置；Vite 的 `/api` 代理会跟随 API 端口。

本地查看真实流式回复时，在 `.env` 配置 `DEEPSEEK_API_KEY`，然后在运行 `pnpm dev` 的同一个 PowerShell 窗口设置 `$env:CHAT_MODE = 'deepseek'`。开发脚本默认使用预置模式。可用「退款发起后多久到账？」体验生成提示、正文增量和出处展示。

端口冲突时用环境变量覆盖，例如：

```powershell
$env:PORT = "3200"; $env:MCP_PORT = "3100"; $env:VITE_PORT = "5175"; pnpm dev
```

对应的三个地址：页面 `http://127.0.0.1:5175`、API `http://127.0.0.1:3200`、工具服务 `http://127.0.0.1:3100`（仅本机）。单独启动 Vite 时可用 `API_PORT` 指定代理目标，默认 3000。

验证开发模式的 MCP 链路（默认访问 Vite 页面 5173；端口不同时用 `VERIFY_BASE` 指向页面地址，脚本自动核对 MCP 直连鉴权）：

```powershell
pnpm verify:local
```

端口不是默认值时：

```powershell
$env:VERIFY_BASE = "http://127.0.0.1:5175"; $env:VERIFY_MCP = "http://127.0.0.1:3100/mcp"; pnpm verify:local
```

7 项检查全为 PASS 即链路正常。按 Trace ID 可在聊天服务与工具服务的终端日志中分别找到两端轨迹。

## 模型与回答链路配置（默认简化版 C）

公开演示与正式部署使用同一套服务端配置，缺省就是简化版 C：

```bash
DEEPSEEK_API_KEY=sk-... pnpm start
# 或
DEEPSEEK_API_KEY=sk-... docker compose up --build -d
```

`CHAT_MODE` 未显式设置时为 `deepseek`，`POLICY_ANSWER_CHAIN` 未显式设置时为 `simplified`，`RETRIEVAL_STRATEGY` 未显式设置时为 `rrf-rerank`，重排默认开启。缺少 Key 时启动报错，错误只报告变量名，不会退回预置答复。

简化链路启用精排时，普通政策问答将 RRF 融合后的前 10 条候选一次送去精排，硬过滤后最多给回答模型 5 条。商品与政策联合问答仍精排前 5 条，成功时最多使用 3 条政策和 2 片商品资料。扩大精排候选范围可以让原本排在第 6–10 位的依据参与竞争，同一句涉及多项政策时仍有遗漏的可能。无需新增环境变量。

Windows PowerShell：

```powershell
$env:DEEPSEEK_API_KEY = "sk-你的真实Key"
$env:APP_PORT = "3200"
docker compose up --build -d
```

只在本地无 Key 排障时显式切回历史演示：

```bash
CHAT_MODE=preset POLICY_ANSWER_CHAIN=legacy RETRIEVAL_STRATEGY=rule docker compose up --build -d
```

Compose 不会自动继承宿主机变量；`docker-compose.yml` 的 `app.environment` 必须显式声明这些键，浏览器也无法覆盖。部署前可用下面的命令核对渲染结果：

```bash
docker compose config
```

容器方式不需要本机 Node 或管理员权限，但需要 Docker Desktop 正在运行；首次启动会构建镜像。停止用 `docker compose down`。

- 部署 Key 只由 Fastify 运行时读取，只会进入服务端发往 `https://api.deepseek.com/chat/completions` 的鉴权头；浏览器、API 响应、日志和构建产物都不包含 Key。
- 回答会标明「DeepSeek 生成」。生成正文必须通过候选身份、引文来源和脱敏校验；上游失败返回可重试错误，引用或事实核验失败只给澄清提示，不再硬套预置答复。
- 浏览器始终只访问同源问答接口，CSP 不开放外部模型域名。

## 生产构建

```bash
pnpm build
pnpm start
```

`pnpm build` 由 Vite 生成 `dist/web`，TypeScript 编译 `dist/server`。Fastify 同源提供页面、`POST /api/chat`、`POST /api/chat/stream`、`POST /api/chat/context`、`DELETE /api/chat/context`、`POST /api/demo/session`、`POST /api/exchange/preview`、`POST /api/exchange/confirm` 与 `GET /healthz`。

本机用构建产物启动时，先按上文`本机用真实 Key 验收`一节配好工具服务与双密钥；生产入口不允许缺配置退化成本地直读。镜像内由 Compose 提供这些变量，两个进程使用同一份构建产物，分别以 `dist/server/index.js` 和 `dist/server/orders-mcp/index.js` 为入口。

需要 Node.js 24：服务端使用内置 `node:sqlite` 保存演示会话和订单。默认数据库文件是 `data/shopcare.sqlite`（已被 `.gitignore` 忽略），可用 `DATABASE_PATH` 覆盖；工具进程与聊天服务必须指向同一个文件。

## 政策语料维护

政策正文与 FAQ 问法分别维护在 `content/policies/` 与 `content/faq/` 的 Markdown 中，按 `## <条款ID>` 关联；正文给出「主题」「标题」「结论」，问法给出问题和「关键词」。`content/version.json` 是语料版本，改动正文、问法或版本后服务会按新指纹构建索引，出处自动指向对应版本。FAQ 关联到不存在的条款、条款缺少问法或同一条款重复等关联问题在构建时报告，`/healthz` 会反映语料状态。容器镜像已包含 `content/`，不受数据卷清空影响。

回答链路由服务端的 `POLICY_ANSWER_CHAIN` 选择，公开演示与正式部署缺省 `simplified`：这是已通过三路对照验收的简化版 C，正式单问只跑这一条，不并行 A/B 对照。它用硬过滤候选一次性生成，只按规则确认的适用条件核对引用，模型超时或上游故障时返回可重试错误，不再用候选排名二次分流或确定性回退。正文数字、起算点、费用归属与规则意图冲突只作诊断，非法引用、引文不可追溯和脱敏边界仍按硬校验处理。`legacy` 是历史门禁链路，只在显式 `CHAT_MODE=preset` 的无 Key 排障中使用；`rewrite`、`candidate` 是历史对照链路。浏览器提交的字段不能切换链路，`CHAT_MODE=preset` 下设置非 `legacy` 会启动失败。在本地运行 `pnpm eval:chains --subset=test`，可用同一批公开题和固定生成替身对照三条历史链路，查看正确率、命中、阶段归因和 P95。

正式发布启用简化链路时配置：

```bash
CHAT_MODE=deepseek DEEPSEEK_API_KEY=sk-... \
RETRIEVAL_STRATEGY=rrf-rerank POLICY_ANSWER_CHAIN=simplified pnpm start
```

切回历史版本使用 `POLICY_ANSWER_CHAIN=legacy`；切回无 Key 排障需显式设置 `CHAT_MODE=preset` 且不配置非 `legacy` 链路。页面每轮答复下方的「查看处理流程」会展示实际执行的阶段、服务端实测耗时和 Trace ID。阶段事件只含脱敏标识、状态和计时，已核验的政策正文通过 `answer_delta` 渐进显示。

是否切换默认策略由独立评测侧的聚合报告决定：`pnpm eval:release --report=<聚合报告.json> --out=reports/eval/release`。命令只接受分母、指标、版本与降级字段；夹带题集、问句或逐题作答会被拒绝。门槛为有证据题 Hit@5 ≥ 90%、有答案题端到端正确率 ≥ 85%、相对同版规则有明确收益、关键回归与新增误答为零、P95 不超预算；缺报告或真机未评估记为 `not_evaluated` 并保持 `rule`。

政策检索策略由 `RETRIEVAL_STRATEGY` 选择，公开部署缺省 `rrf-rerank`；显式 `CHAT_MODE=preset` 时缺省回到 `rule`（规则基线），另有 `bm25`、`vector`、`rrf`。`bm25` 使用确定性中文切词，无需凭证。`vector` 通过服务端适配器调用硅基流动 Embeddings API（`BAAI/bge-large-zh-v1.5`），小语料在内存做精确余弦；适配器以接口隔离，可替换为硅基流动向量库而不动业务用例。`rrf` 融合 BM25 与向量候选并按条款去重，可选经硅基流动 Rerank API（`BAAI/bge-reranker-v2-m3`）重排；公开部署默认开启重排，可用 `RERANK_ENABLED=false` 关闭。向量凭证通过 `SILICONFLOW_API_KEY` 在服务端配置，Key 只进发往硅基流动的鉴权头，查询先脱敏；未配置凭证或向量、重排服务超时/失败时自动降级到可用路线，回答仍带同一语料版本的原文出处。公开部署必须配置 `DEEPSEEK_API_KEY`；硅基流动 Key 属于可选检索增强。

公开政策单问答案缓存由服务端配置，默认关闭。设置 `REDIS_URL`（Compose 内网可用 `redis://answer-cache:6379/0`）才启用，移除并重启即恢复原 C 路径；Compose 中的 Redis 服务位于可选 `cache` profile，默认 `docker compose up` 只启动应用与订单工具，不启动也不依赖 Redis；需要缓存时用 `docker compose --profile cache up` 启动，Redis 只供服务端访问，不映射宿主机端口。缓存只复用通过出站校验的 `answered/generated` 答复，按完整问法、语料版本、提示词/模型/检索策略/回答链路指纹和环境命名空间生成键，精确匹配数字、否定与条件；`ANSWER_CACHE_TTL_MS` 默认 600000 毫秒，`ANSWER_CACHE_TIMEOUT_MS` 默认 50 毫秒，`ANSWER_CACHE_NAMESPACE` 默认 `local`。查单、办理、转人工、个人信息、依赖上下文与明确日期的问法绕过缓存，已审核直答优先；Redis 未连接、读超时或载荷失效时按 C 链路正常回答，写失败不影响已生成的答复。命中轮不再分类、召回、精排或生成，Trace 与 SSE 的 `cache.lookup` 只记录固定结果码和耗时，不含问句、键、值或连接地址。受控冷/暖对照可在服务端设置 `ANSWER_CACHE_TEST_URL` 后运行 `pnpm vitest run tests/answer-cache-redis.integration.test.ts`，该用例默认跳过，与固定样例回归分开呈现。

自由文本需要模型分类时只取得一个业务标签。单问和同轮多项政策问题都把完整原问交给 C。一次生成逐段核验出处，同一条回复可以包含多条政策出处和缺证提示。`source` 保留首条有效出处，采用多条时 `sources` 列出整组出处。旧客户端仍可发送 `policyResponseVersion: 2`，响应沿用整句 C。部署配置可移除历史拆分试验的 `MULTI_POLICY_ENABLED` 和 `MULTI_POLICY_RETRIEVAL_TIMEOUT_MS`。

用 `pnpm eval:multi-policy` 可以回放历史拆分的固定样例和模型替身，输出 `reports/eval/multi-policy/` 的 JSON 与中文报告。`--subset=holdout` 可运行配置的留出子集，`--dataset=` 可指定同 schema 的数据集。整句多事项答复的独立复评按当前 OpenSpec Change 记录题集、运行配置和判分口径。

已审核问法直答由服务端配置，默认关闭：`DIRECT_ANSWER_ENABLED=true` 开启后，按 `content/direct-answers.json` 中冻结的完整问法精确匹配（只容忍首尾空白、大小写与句末标点差异），并复核绑定条款的语料版本、权限和有效期。业务路由默认让自由文本走一次模型分类；模型确认本轮明确转人工时创建模拟交接工单，并优先于同句办理请求。规则只给整句已审核肯定短指令省掉这次调用：整句明确的查单指令或单号（带单号的复合句也由模型按实际诉求分类，模型只看到遮盖后的原问）、「帮我转人工」、「我要改收货地址」以及换货的六条审核指令（我要换货、我想换货、申请换货、办理换货、开始换货、帮我申请换货，允许已审核礼貌前缀与句末标点）。办理话术含分隔标点、否定或问号时，交给模型判断整轮，例如「换货期限是多久？帮我转人工」、「不用转人工，我要改地址」和「先帮我换货，办完再转人工」。模型无法判定或没有分类器时给出澄清，分类服务失败时提示重试。办理流程中只有当前步骤能明确解析的答案（如「齐全」、结构化地址）才由原流程接住；「质量问题可以换货吗？」这类政策插问即使含步骤词也走一次分类，原进度与已收集信息保留，确认与写操作仍按原有契约执行。命中的单问直接返回冻结答复与出处，检索、精排和生成调用均为零；其余问法继续走检索与生成，精排分数只用于排序。HTTP 与 SSE 共用同一分流，Trace 中 `direct.answer` 记录直答或生成及原因。`98/40` 与单候选 `98` 只是离线试算记录，不是直答条件。

简化版 C 默认启用 `POLICY_PRECLASSIFICATION_ENABLED`。当前语料版本下的 `content/policy-route-audit.json` 只授权审核完整单问跳过分类。有效直答优先，其次尝试公共缓存，仍未命中时继续由 C 检索和答复。设置 `POLICY_PRECLASSIFICATION_ENABLED=false` 并重启服务可恢复原分流。办理中、待补单号和带个案内容的提问沿原有入口分流。口语查询订单状态时，模型只选 `order_query`，服务端从原问提取单号、核验访客归属后调用 MCP。

## 检查

```bash
pnpm typecheck
pnpm test
pnpm build
pnpm check:structure
```

`pnpm check:structure` 只读核对 README 文件职责索引与实际工作树：新增、移动或删除 `src/`、`scripts/` 与根配置文件后，它会指出漏登、失效路径、重复主条目、空职责或大小写错误并退出非零；本地与 CI 使用同一条命令。
MCP 查单链路的端到端检查：

```bash
pnpm dev            # 另开终端，或在当前终端后台运行
pnpm verify:local   # 7 项检查，全 PASS 即链路正常
```

覆盖领取订单、直接查单、补单号、Trace ID、不存在的订单，以及无凭证直连工具服务被拒 401。默认访问开发模式的 Vite 页面 `http://127.0.0.1:5173` 与工具服务 `http://127.0.0.1:3100/mcp`，用 `VERIFY_BASE` / `VERIFY_MCP` 覆盖（注意与 `pnpm smoke` 用的 `BASE_URL` 是两个不同脚本的变量）。三组走真实 MCP SDK 的测试也可用 `pnpm test tests/order-mcp` 单独跑。

若查单返回「订单查询服务暂时不可用，请稍后重试。」，按以下顺序排查：工具进程是否在运行、`ORDER_MCP_URL` 是否指向它、两把密钥是否一致（必须不同）、两个服务是否指向同一个 `DATABASE_PATH`。

## 请求追踪（排障）

追踪默认关闭。需要按请求回查检索、证据判定或换货确认时，用 `TRACE_MODE` 显式开启：

```bash
# 本地：每次请求向标准输出写一行脱敏 JSON，无需凭证
TRACE_MODE=local pnpm dev
```

`pnpm dev` 默认已开启 `TRACE_MODE=local`；三个进程各自输出带前缀的日志，聊天服务和工具服务用同一个 Trace ID。单独用 `pnpm dev:server` / `pnpm dev:mcp` 时需要自行提供 `ORDER_MCP_URL` 与双密钥。

页面通过同源 `POST /api/chat/stream` 接收 SSE。阶段事件随处理进度到达。页面以 `x-shopcare-answer-stream: 1` 协商流式正文，DeepSeek 生成的完整句子经过服务端引文核验和脱敏后，随 `answer_delta` 追加到同一条助手回复。`final` 提供出处与最终结果，直答或缓存命中时可直接显示。默认 `POST /api/chat` 继续返回 JSON。用页面每轮流程里的 Trace ID 可在本地轨迹或 Langfuse 回查同一轮阶段。取消会终止本轮浏览器连接和在途生成，重试建立新请求并独立记录流程。

启用后 `POST /api/chat` 与 `POST /api/exchange/confirm` 的响应头带 `x-shopcare-trace-id`；按该 ID 可看到护栏、检索实际路线与降级原因、重排前后候选名次、证据采纳或澄清原因、查单结果，以及换货首次写入与幂等回执。`TRACE_MODE=langfuse` 会把同一套脱敏 Span 导出到 Langfuse（需 `LANGFUSE_PUBLIC_KEY` / `LANGFUSE_SECRET_KEY`）。字段允许列表、两个诊断案例与评测联动见 [docs/tracing.md](docs/tracing.md)。

## 客服评测基线

Linux 和 macOS 首次安装依赖后，在仓库根目录执行下列命令。Promptfoo 0.120.0 在这些系统上从包根目录读取 SQLite 迁移，安装包把文件放在 `dist/drizzle`。CI 自动完成这一步，Windows 无需执行。

```sh
(cd node_modules/promptfoo && test -f dist/drizzle/meta/_journal.json && { test -e drizzle || ln -s dist/drizzle drizzle; })
```

维护者用一条命令复跑已登记的公开开发套件，默认离线、无需模型 Key，也不访问外部网络：

```bash
pnpm eval                       # intent + rag 两个套件
pnpm eval --suite=intent        # 只测分类器
pnpm eval --suite=rag           # 只测政策回答与引用
pnpm eval:view reports/eval/promptfoo  # 仅在 127.0.0.1 打开原生结果视图
```

原生运行历史写入共用的 `reports/eval/promptfoo` 项目库，`eval:view` 用同一路径可读回多次运行并按样本 ID 对照；逐题 JSON 导出仍按 `--run-id` 隔离在 `reports/eval/promptfoo/<run-id>/<suite>/`。其中 `promptfoo-results.json` 是唯一逐题明细，`report.json` 只投影冻结分母下的分组、指标、代码提交版本与结果引用，`summary.json` 只留运行引用，三处不再重复保存逐题数据。必测缺题、失败、执行错误、模式或身份冲突会让命令非零退出；历史歧义诊断与未授权的两项语义分只记说明（含预定/有效/未评数量），不阻断。

护栏、换货、脱敏和改地址的确定性回归由 `pnpm test` 承接。以下专项只读取仓库的公开题集，使用本地替身，可选 `--subset=dev`（默认）、`test` 或 `all`。

```bash
pnpm eval:strategies --subset=test   # 核对请求的检索策略和服务端实际路线
pnpm eval:chains --subset=test       # 固定检索配置，对照 legacy、rewrite、candidate
pnpm eval:generation --subset=test   # 按旧 ID 回放生成样本，核对状态、引用与脱敏
```

专项结果默认写入 `reports/eval/specialized`，可用 `--out=<目录>` 隔离不同轮次。完整路线和降级路线分开统计。缺少外部适配器时，实际走 BM25 的题只计入降级组，未执行的完整路线命中率显示 N/A。生成回放按题集预定必测 ID，漏测会让命令失败，诊断题单列。

真实模式只对单个套件生效，须显式指定步骤、模型、调用上限与预算确认；凭证只进入服务端鉴权头：

```bash
pnpm eval --suite=rag --mode=real --step=generate --model=<已批准模型> --max-calls=<上限> --confirm-budget
```

真实模式缺少 Key 或必填参数时会在外呼前退出。日常入口 `pnpm eval` 已移除旧的 `--subset`、`--modes`、`--strategies`、`--chains` 和 `--real`，复跑历史专项请使用上面的独立命令。新旧题集分母不同，不比较总通过率。

## 文件职责索引

<!-- structure:begin -->
<details>
<summary>根目录 · 配置与入口</summary>

| 文件 | 职责 |
| --- | --- |
| [AGENTS.md](AGENTS.md) | 仓库协作约定：分级流程、代码边界与验证要求 |
| [CONTEXT.md](CONTEXT.md) | 领域术语表：顾客咨询、咨询焦点与办理对象的口径 |
| [Dockerfile](Dockerfile) | 应用镜像构建步骤与运行入口 |
| [docker-compose.yml](docker-compose.yml) | app、orders-mcp 与可选 redis 的服务编排 |
| [package.json](package.json) | 包命令、依赖与引擎版本清单 |
| [pnpm-lock.yaml](pnpm-lock.yaml) | pnpm 依赖锁定文件 |
| [tsconfig.base.json](tsconfig.base.json) | TypeScript 严格编译公共配置 |
| [tsconfig.json](tsconfig.json) | 前端、测试与脚本的类型检查配置 |
| [tsconfig.server.json](tsconfig.server.json) | 服务端编译输出配置 |
| [vite.config.ts](vite.config.ts) | Vite 前端构建与 /api 代理配置 |
| [vitest.config.ts](vitest.config.ts) | Vitest 测试环境配置 |
| [.env.example](.env.example) | 环境变量示例模板，不含真实凭证 |
| [.gitignore](.gitignore) | Git 忽略规则，排除数据、产物与本地凭证 |
| [.dockerignore](.dockerignore) | Docker 构建上下文忽略规则 |

</details>

<details>
<summary>src/server · 应用装配</summary>

| 文件 | 职责 |
| --- | --- |
| [index.ts](src/server/index.ts) | 生产启动入口，读取配置并启动 Fastify |
| [app.ts](src/server/app.ts) | 应用装配：构建依赖并向 JSON、SSE 等路由注册入口 |
| [config.ts](src/server/config.ts) | 环境变量解析、校验与部署模式默认值 |

</details>

<details>
<summary>src/server/chat · 问答入口与咨询记忆</summary>

| 文件 | 职责 |
| --- | --- |
| [route.ts](src/server/chat/route.ts) | 注册 JSON 问答入口，负责 HTTP 状态与请求 Trace |
| [stream-route.ts](src/server/chat/stream-route.ts) | 注册 SSE 问答入口，负责响应头、阶段帧与终态 |
| [handle-chat-request.ts](src/server/chat/handle-chat-request.ts) | JSON 与 SSE 共用的分流、状态重读与业务处理协调 |
| [resolve-intent.ts](src/server/chat/resolve-intent.ts) | 单轮意图分流：快路径、模型分类与计划校验 |
| [conversation-focus.ts](src/server/chat/conversation-focus.ts) | 咨询焦点推导、按代次提交与按访客作废 |
| [request-context.ts](src/server/chat/request-context.ts) | 请求级咨询上下文档案，避免同轮重复读取 |
| [context-route.ts](src/server/chat/context-route.ts) | 咨询上下文句柄签发与清除的 HTTP 路由 |
| [context-store.ts](src/server/chat/context-store.ts) | 同页咨询焦点的进程内存储与代次校验 |
| [handoff.ts](src/server/chat/handoff.ts) | 跨业务意图规则、多意图识别与澄清文案 |
| [handoff-classifier.ts](src/server/chat/handoff-classifier.ts) | 多业务意图的模型分类器：单轮归一类，涵盖政策、换货、退货、改地址、查单、商品问答与转人工 |
| [input-guardrail.ts](src/server/chat/input-guardrail.ts) | 输入护栏：提示注入与跑题识别 |
| [model-budget.ts](src/server/chat/model-budget.ts) | 演示模型并发与每日调用额度控制 |
| [answer-cache.ts](src/server/chat/answer-cache.ts) | 答案缓存资格、指纹与命中判定 |
| [redis-answer-cache.ts](src/server/chat/redis-answer-cache.ts) | Redis 答案缓存存储适配器 |
| [candidate-evidence.ts](src/server/chat/candidate-evidence.ts) | 候选硬过滤与证据选择规则 |
| [retrieval-route.ts](src/server/chat/retrieval-route.ts) | 检索路线类型与评测观测接口 |
| [guardrail-samples.ts](src/server/chat/guardrail-samples.ts) | 护栏误拦与漏拦的固定评测样例 |

</details>

<details>
<summary>src/server/policy · 政策回答与检索</summary>

| 文件 | 职责 |
| --- | --- |
| [answer-question.ts](src/server/policy/answer-question.ts) | 问答编排层：预置、生成、直答与降级 |
| [collect-candidates.ts](src/server/policy/collect-candidates.ts) | 候选收集、召回融合、重排与证据门禁 |
| [simplified-answer.ts](src/server/policy/simplified-answer.ts) | 简化版 C 回答链路 |
| [multi-policy.ts](src/server/policy/multi-policy.ts) | 多事项回放编排 |
| [policy-reply-stream.ts](src/server/policy/policy-reply-stream.ts) | 已核验正文的分段推送输出 |
| [query-rewrite.ts](src/server/policy/query-rewrite.ts) | 检索问法改写，仅用于召回 |
| [validate-generation.ts](src/server/policy/validate-generation.ts) | 生成正文的引用、事实与脱敏校验 |

</details>

<details>
<summary>src/server/policy-intent · 意图提案</summary>

| 文件 | 职责 |
| --- | --- |
| [multi-plan.ts](src/server/policy-intent/multi-plan.ts) | 模型多事项计划的校验 |
| [shadow.ts](src/server/policy-intent/shadow.ts) | 影子意图提案与确定性回退 |
| [types.ts](src/server/policy-intent/types.ts) | 意图提案的公共类型 |

</details>

<details>
<summary>src/server/faq · 政策语料与检索</summary>

| 文件 | 职责 |
| --- | --- |
| [answer.ts](src/server/faq/answer.ts) | 规则基线问答与证据不足判定 |
| [bm25.ts](src/server/faq/bm25.ts) | 确定性中文 BM25 检索 |
| [candidates.ts](src/server/faq/candidates.ts) | 关键词与主题候选收集 |
| [capabilities.ts](src/server/faq/capabilities.ts) | FAQ 能力声明 |
| [corpus.ts](src/server/faq/corpus.ts) | FAQ 语料装配、版本与索引清单 |
| [build.ts](src/server/faq/corpus/build.ts) | 语料条款与问法的索引构建 |
| [direct-answers.ts](src/server/faq/direct-answers.ts) | 已审核问法直答匹配与冻结集 |
| [hybrid.ts](src/server/faq/hybrid.ts) | RRF 融合与重排调用 |
| [policy-route-audit.ts](src/server/faq/policy-route-audit.ts) | 可跳过分类的审核问法清单 |
| [retrieve.ts](src/server/faq/retrieve.ts) | FAQ 检索与条款适用判定 |
| [validate.ts](src/server/faq/validate.ts) | 语料关联一致性校验 |
| [vector.ts](src/server/faq/vector.ts) | 硅基流动向量适配器与精确余弦 |

</details>

<details>
<summary>src/server/faq/policy-vectors · 政策向量预计算</summary>

| 文件 | 职责 |
| --- | --- |
| [artifact.ts](src/server/faq/policy-vectors/artifact.ts) | 向量制品的序列化与反序列化 |
| [build.ts](src/server/faq/policy-vectors/build.ts) | 政策文档向量的离线构建 |
| [cli.ts](src/server/faq/policy-vectors/cli.ts) | 向量构建命令行入口 |
| [index.ts](src/server/faq/policy-vectors/index.ts) | 政策向量模块公共导出 |
| [runtime.ts](src/server/faq/policy-vectors/runtime.ts) | 实例级索引加载、签名校验与三态结果 |
| [types.ts](src/server/faq/policy-vectors/types.ts) | 向量索引与制品的类型 |
| [verify.ts](src/server/faq/policy-vectors/verify.ts) | 向量制品一致性与版本校验 |

</details>

<details>
<summary>src/server/products · 商品问答</summary>

| 文件 | 职责 |
| --- | --- |
| [answer.ts](src/server/products/answer.ts) | 商品单问回答，零生成 |
| [joint-answer.ts](src/server/products/joint-answer.ts) | 商品与政策联合问答编排 |
| [target.ts](src/server/products/target.ts) | 商品型号解析与回指判定 |
| [catalog.ts](src/server/products/catalog.ts) | 版本化商品目录类型与查询 |
| [catalog-format.ts](src/server/products/catalog-format.ts) | 商品目录格式校验 |
| [catalog-import.ts](src/server/products/catalog-import.ts) | 商品目录导入 |
| [corpus.ts](src/server/products/corpus.ts) | 商品语料加载入口 |

</details>

<details>
<summary>src/server/exchange · 换货办理</summary>

| 文件 | 职责 |
| --- | --- |
| [eligibility.ts](src/server/exchange/eligibility.ts) | 依据签收时间与申报判断换货资格 |
| [flow.ts](src/server/exchange/flow.ts) | 换货步骤状态机与动作处理 |
| [messages.ts](src/server/exchange/messages.ts) | 换货流程回复文案 |
| [policies.ts](src/server/exchange/policies.ts) | 换货政策约束 |
| [route.ts](src/server/exchange/route.ts) | 换货预览与确认的 HTTP 路由 |
| [store.ts](src/server/exchange/store.ts) | 换货申请与确认摘要持久化 |

</details>

<details>
<summary>src/server/returns · 退货办理</summary>

| 文件 | 职责 |
| --- | --- |
| [eligibility.ts](src/server/returns/eligibility.ts) | 退货资格与质量问题的转人工判定 |
| [flow.ts](src/server/returns/flow.ts) | 退货步骤状态机与恢复 |
| [route.ts](src/server/returns/route.ts) | 退货提交与回执的 HTTP 路由 |
| [store.ts](src/server/returns/store.ts) | 退货办理进度存储 |
| [submission-store.ts](src/server/returns/submission-store.ts) | 退货提交幂等记录存储 |

</details>

<details>
<summary>src/server/address · 改地址办理</summary>

| 文件 | 职责 |
| --- | --- |
| [demo-addresses.ts](src/server/address/demo-addresses.ts) | 演示用合成地址数据 |
| [flow.ts](src/server/address/flow.ts) | 改地址步骤、资格与确认流程 |
| [messages.ts](src/server/address/messages.ts) | 改地址流程回复文案 |
| [parse.ts](src/server/address/parse.ts) | 改地址输入解析与字段校验 |
| [route.ts](src/server/address/route.ts) | 改地址确认 HTTP 路由 |
| [store.ts](src/server/address/store.ts) | 改地址申请持久化 |

</details>

<details>
<summary>src/server/handoff · 人工接待</summary>

| 文件 | 职责 |
| --- | --- |
| [handoff-store.ts](src/server/handoff/handoff-store.ts) | 工单与办理暂停记录存储 |
| [handoff-conversation-store.ts](src/server/handoff/handoff-conversation-store.ts) | 人工消息存储 |
| [handoff-route.ts](src/server/handoff/handoff-route.ts) | 工单读写与状态的 HTTP 路由 |
| [handoff-conversation-route.ts](src/server/handoff/handoff-conversation-route.ts) | 人工消息订阅与历史 SSE 路由 |
| [handoff-pause.ts](src/server/handoff/handoff-pause.ts) | 办理暂停与工单冲突判定 |

</details>

<details>
<summary>src/server/demo-session · 演示会话</summary>

| 文件 | 职责 |
| --- | --- |
| [repository.ts](src/server/demo-session/repository.ts) | 会话、订单、工单与办理进度仓储 |
| [route.ts](src/server/demo-session/route.ts) | 演示会话领取 HTTP 路由 |
| [token.ts](src/server/demo-session/token.ts) | 会话令牌摘要与哈希 |

</details>

<details>
<summary>src/server/orders · 查单</summary>

| 文件 | 职责 |
| --- | --- |
| [order-id.ts](src/server/orders/order-id.ts) | 订单号提取与格式校验 |
| [query.ts](src/server/orders/query.ts) | 查单用例与访客归属核验 |

</details>

<details>
<summary>src/server/orders-mcp · 订单工具服务</summary>

| 文件 | 职责 |
| --- | --- |
| [client.ts](src/server/orders-mcp/client.ts) | 订单工具的 MCP 客户端 |
| [delegation.ts](src/server/orders-mcp/delegation.ts) | 写操作委托签名 |
| [index.ts](src/server/orders-mcp/index.ts) | 订单工具进程启动入口 |
| [local-client.ts](src/server/orders-mcp/local-client.ts) | 本地直读订单客户端 |
| [return-tool.ts](src/server/orders-mcp/return-tool.ts) | 退货提交工具 |
| [server.ts](src/server/orders-mcp/server.ts) | MCP 服务端工具注册 |
| [store.ts](src/server/orders-mcp/store.ts) | 订单工具侧按访客与单号只读查单的仓储；退货申请的写入不在此处 |

</details>

<details>
<summary>src/server/db · 持久化</summary>

| 文件 | 职责 |
| --- | --- |
| [database.ts](src/server/db/database.ts) | SQLite 连接打开与关闭 |
| [migrations.ts](src/server/db/migrations.ts) | SQLite 表结构迁移 |

</details>

<details>
<summary>src/server/deepseek · 模型接入</summary>

| 文件 | 职责 |
| --- | --- |
| [client.ts](src/server/deepseek/client.ts) | DeepSeek 官方客户端与生成接口 |
| [stream-output.ts](src/server/deepseek/stream-output.ts) | DeepSeek 流式输出解析 |

</details>

<details>
<summary>src/server/http · HTTP 基础</summary>

| 文件 | 职责 |
| --- | --- |
| [cookies.ts](src/server/http/cookies.ts) | 同源 Cookie 读取与写入 |
| [csp.ts](src/server/http/csp.ts) | 内容安全策略与 nonce 生成 |
| [rate-limit.ts](src/server/http/rate-limit.ts) | 按来源 IP 的固定窗口限流 |
| [same-origin.ts](src/server/http/same-origin.ts) | 请求来源信任判定 |

</details>

<details>
<summary>src/server/guardrails · 脱敏</summary>

| 文件 | 职责 |
| --- | --- |
| [redact.ts](src/server/guardrails/redact.ts) | 正文与模型输入的个人信息脱敏 |
| [redaction-samples.ts](src/server/guardrails/redaction-samples.ts) | 脱敏规则的固定样例 |

</details>

<details>
<summary>src/server/tracing · 请求追踪</summary>

| 文件 | 职责 |
| --- | --- |
| [attributes.ts](src/server/tracing/attributes.ts) | Span 属性构造 |
| [index.ts](src/server/tracing/index.ts) | 追踪装配、导出与 Trace 上下文 |
| [langfuse.ts](src/server/tracing/langfuse.ts) | Langfuse 导出适配器 |
| [recorder.ts](src/server/tracing/recorder.ts) | 阶段事件记录器 |
| [timing.ts](src/server/tracing/timing.ts) | 分段计时与索引来源标记 |
| [types.ts](src/server/tracing/types.ts) | 追踪公共类型 |

</details>

<details>
<summary>src/server/flows · 流程运行</summary>

| 文件 | 职责 |
| --- | --- |
| [runner.ts](src/server/flows/runner.ts) | 通用办理流程运行器 |

</details>

<details>
<summary>src/shared · 站内契约</summary>

| 文件 | 职责 |
| --- | --- |
| [chat.ts](src/shared/chat.ts) | 问答请求、响应与错误码契约 |
| [chat-stream.ts](src/shared/chat-stream.ts) | SSE 阶段、增量与终态事件契约 |
| [context.ts](src/shared/context.ts) | 咨询上下文句柄与状态头契约 |
| [exchange.ts](src/shared/exchange.ts) | 换货动作、摘要与回执契约 |
| [returns.ts](src/shared/returns.ts) | 退货动作与回执契约 |
| [address.ts](src/shared/address.ts) | 改地址动作契约 |
| [handoff.ts](src/shared/handoff.ts) | 人工工单与消息契约 |
| [orders.ts](src/shared/orders.ts) | 会话领取与订单查询契约 |
| [order-tool.ts](src/shared/order-tool.ts) | 订单工具调用契约 |
| [faq.ts](src/shared/faq.ts) | FAQ 出处与引用契约 |

</details>

<details>
<summary>src/web · 页面外壳</summary>

| 文件 | 职责 |
| --- | --- |
| [main.tsx](src/web/main.tsx) | 前端挂载入口与全局样式加载 |
| [App.tsx](src/web/App.tsx) | 应用外壳：CSP nonce、主题与顾客/坐席页面选择 |
| [index.html](src/web/index.html) | 页面 HTML 模板 |
| [styles.css](src/web/styles.css) | 顾客页全局布局与组件样式 |

</details>

<details>
<summary>src/web/chat · 顾客对话</summary>

| 文件 | 职责 |
| --- | --- |
| [customer-chat.tsx](src/web/chat/customer-chat.tsx) | 顾客对话页面：输入、滚动、草稿与人工订阅 |
| [assistant-message.tsx](src/web/chat/assistant-message.tsx) | 助手消息按响应状态分发渲染 |
| [failure-message.tsx](src/web/chat/failure-message.tsx) | 失败消息与单轮重试入口 |
| [use-chat.ts](src/web/chat/use-chat.ts) | 聊天消息、草稿与请求状态管理 |
| [context-client.ts](src/web/chat/context-client.ts) | 咨询上下文句柄的页面客户端 |
| [policy-reply.tsx](src/web/chat/policy-reply.tsx) | 政策答复、出处与流式正文渲染 |
| [process-panel.tsx](src/web/chat/process-panel.tsx) | 每轮处理流程与耗时展示 |
| [stream-decoder.ts](src/web/chat/stream-decoder.ts) | SSE 事件解码与阶段归并 |

</details>

<details>
<summary>src/web/orders · 订单展示</summary>

| 文件 | 职责 |
| --- | --- |
| [order-message.tsx](src/web/orders/order-message.tsx) | 查单命中卡片与未命中引导 |

</details>

<details>
<summary>src/web/exchange · 换货展示</summary>

| 文件 | 职责 |
| --- | --- |
| [exchange-flow-message.tsx](src/web/exchange/exchange-flow-message.tsx) | 换货步骤、摘要、通知与回执卡片 |
| [exchange-message.tsx](src/web/exchange/exchange-message.tsx) | 换货摘要、申请回执与出处列表 |

</details>

<details>
<summary>src/web/returns · 退货展示</summary>

| 文件 | 职责 |
| --- | --- |
| [return-message.tsx](src/web/returns/return-message.tsx) | 退货办理消息与步骤卡片 |
| [return-summary-card.tsx](src/web/returns/return-summary-card.tsx) | 退货摘要与提交反馈卡片 |

</details>

<details>
<summary>src/web/address · 改地址展示</summary>

| 文件 | 职责 |
| --- | --- |
| [address-message.tsx](src/web/address/address-message.tsx) | 改地址办理消息卡片 |

</details>

<details>
<summary>src/web/demo-session · 会话状态</summary>

| 文件 | 职责 |
| --- | --- |
| [use-demo-session.ts](src/web/demo-session/use-demo-session.ts) | 演示会话领取状态 Hook |

</details>

<details>
<summary>src/web/handoff · 坐席接待</summary>

| 文件 | 职责 |
| --- | --- |
| [agent-page.tsx](src/web/handoff/agent-page.tsx) | 模拟坐席页面 |
| [handoff-client.ts](src/web/handoff/handoff-client.ts) | 工单操作与人工消息客户端 |
| [handoff-composer.tsx](src/web/handoff/handoff-composer.tsx) | 人工消息输入框 |
| [handoff-history-client.ts](src/web/handoff/handoff-history-client.ts) | 历史工单加载客户端 |
| [handoff-history.tsx](src/web/handoff/handoff-history.tsx) | 历史工单列表展示 |
| [handoff-history.css](src/web/handoff/handoff-history.css) | 历史工单展示样式 |
| [handoff-labels.ts](src/web/handoff/handoff-labels.ts) | 工单状态展示文案 |
| [handoff-messages.tsx](src/web/handoff/handoff-messages.tsx) | 人工消息渲染 |
| [handoff-transcript.tsx](src/web/handoff/handoff-transcript.tsx) | 实时人工对话记录 |
| [use-handoff-conversation.ts](src/web/handoff/use-handoff-conversation.ts) | 工单订阅与消息状态 Hook |
| [use-handoff-message-scroll.ts](src/web/handoff/use-handoff-message-scroll.ts) | 人工消息滚动位置 Hook |

</details>

<details>
<summary>scripts · 开发与验证工具</summary>

| 文件 | 职责 |
| --- | --- |
| [dev.mjs](scripts/dev.mjs) | 一键启动订单工具、聊天服务与 Vite 的开发脚本 |
| [build-products.ts](scripts/build-products.ts) | 商品目录构建脚本 |
| [smoke.mjs](scripts/smoke.mjs) | 容器就绪与问答冒烟检查 |
| [verify-local.mjs](scripts/verify-local.mjs) | 本机 MCP 链路端到端检查 |
| [check-structure.mjs](scripts/check-structure.mjs) | 只读核对 README 文件索引与工作树是否一致 |

</details>

<details>
<summary>scripts/eval · 评测脚本</summary>

| 文件 | 职责 |
| --- | --- |
| [chain-runner.ts](scripts/eval/chain-runner.ts) | 回答链路对照运行器 |
| [diagnosis.ts](scripts/eval/diagnosis.ts) | 失败用例诊断 |
| [contracts.ts](scripts/eval/contracts.ts) | 评测输入契约校验 |
| [dataset.ts](scripts/eval/dataset.ts) | 标注数据集加载 |
| [key-facts.ts](scripts/eval/key-facts.ts) | 关键事实判分 |
| [generation-replay.ts](scripts/eval/generation-replay.ts) | 旧生成样本按 ID 经真实业务链路回放，逐项核对状态、引用与脱敏 |
| [specialized.ts](scripts/eval/specialized.ts) | 按公开子集对照检索策略、回答链路，回放生成故障并核对漏测 |
| [report.ts](scripts/eval/report.ts) | 策略与回答链路专项对照的 Markdown 格式器 |
| [release.ts](scripts/eval/release.ts) | 发布评测入口 |
| [release-decision.ts](scripts/eval/release-decision.ts) | 发布决策判定 |
| [release-holdout.ts](scripts/eval/release-holdout.ts) | 留出集发布评测 |
| [direct-answer-compare.ts](scripts/eval/direct-answer-compare.ts) | 直答对照评测 |
| [after-sales-routing.ts](scripts/eval/after-sales-routing.ts) | 售后路由评测 |
| [multi-policy.ts](scripts/eval/multi-policy.ts) | 多事项回放评测 |
| [shadow.ts](scripts/eval/shadow.ts) | 影子意图评测入口 |
| [shadow-contracts.ts](scripts/eval/shadow-contracts.ts) | 影子评测输入契约 |
| [shadow-runner.ts](scripts/eval/shadow-runner.ts) | 影子评测运行器 |
| [strategy-compare.ts](scripts/eval/strategy-compare.ts) | 检索策略对照 |
| [strategy-runner.ts](scripts/eval/strategy-runner.ts) | 检索策略运行器 |
| [strategy-types.ts](scripts/eval/strategy-types.ts) | 检索策略评测类型 |
| [three-way.ts](scripts/eval/three-way.ts) | 三路对照评测入口 |
| [three-way-contracts.ts](scripts/eval/three-way-contracts.ts) | 三路对照输入契约 |
| [three-way-release.ts](scripts/eval/three-way-release.ts) | 三路发布评测 |
| [three-way-runner.ts](scripts/eval/three-way-runner.ts) | 三路对照运行器 |
| [three-way-runtime.ts](scripts/eval/three-way-runtime.ts) | 三路对照运行配置 |

</details>

<details>
<summary>scripts/eval/dataset · 标注题集</summary>

| 文件 | 职责 |
| --- | --- |
| [v1.json](scripts/eval/dataset/v1.json) | 公开开发/测试标注题集 |
| [multi-v1.json](scripts/eval/dataset/multi-v1.json) | 多事项标注题集 |
| [shadow-v1.json](scripts/eval/dataset/shadow-v1.json) | 影子意图标注题集 |
| [independent-holdout-subagent-v1.json](scripts/eval/dataset/independent-holdout-subagent-v1.json) | 独立留出题集样本 |

</details>

<details>
<summary>scripts/eval/promptfoo · 意图与政策判分</summary>

| 文件 | 职责 |
| --- | --- |
| [contracts.ts](scripts/eval/promptfoo/contracts.ts) | promptfoo 评测样本契约与意图标签 |
| [dataset.ts](scripts/eval/promptfoo/dataset.ts) | promptfoo 意图与政策题集加载 |
| [manifest.ts](scripts/eval/promptfoo/manifest.ts) | promptfoo 套件版本、分组与题量清单 |
| [rubric.ts](scripts/eval/promptfoo/rubric.ts) | promptfoo 判分口径与失败分类 |
| [metrics.ts](scripts/eval/promptfoo/metrics.ts) | 从同次原生结果派生 Accuracy 与九类 Macro F1 |
| [policy-metrics.ts](scripts/eval/promptfoo/policy-metrics.ts) | 从一次判定的布尔结论与冻结分母计数检索与业务六项指标 |
| [semantic-judge.ts](scripts/eval/promptfoo/semantic-judge.ts) | 原生语义评分门控：默认关闭、独立授权、输入白名单与硬预算 |
| [native-gate.ts](scripts/eval/promptfoo/native-gate.ts) | 原生结果 CI 门禁：必测异常非零退出，诊断与语义缺测放行 |
| [native-verdict.ts](scripts/eval/promptfoo/native-verdict.ts) | 意图逐题只取原生 equals，零调用等完整性检查单独把关；政策回读见 policy-verdict.ts |
| [intent-fixtures.ts](scripts/eval/promptfoo/intent-fixtures.ts) | 意图套件固定上游响应夹具加载 |
| [intent-provider.ts](scripts/eval/promptfoo/intent-provider.ts) | promptfoo 意图分类 provider 与断言 |
| [intent-suite.ts](scripts/eval/promptfoo/intent-suite.ts) | 意图评测测试套件构造 |
| [policy-fixtures.ts](scripts/eval/promptfoo/policy-fixtures.ts) | 政策套件固定上游流式响应夹具加载 |
| [policy-provider.ts](scripts/eval/promptfoo/policy-provider.ts) | promptfoo 政策判分 provider 与唯一业务断言 |
| [policy-verdict.ts](scripts/eval/promptfoo/policy-verdict.ts) | 政策业务结论的原生 metadata 契约与唯一回读入口 |
| [policy-retrieval.ts](scripts/eval/promptfoo/policy-retrieval.ts) | 政策评测的固定检索替身，无网络无 Key |
| [policy-suite.ts](scripts/eval/promptfoo/policy-suite.ts) | 政策评测测试套件构造 |
| [real-mode.ts](scripts/eval/promptfoo/real-mode.ts) | 真机模式边界：单套件单步骤、显式模型与调用上限，外呼前校验凭证与预算 |
| [run.ts](scripts/eval/promptfoo/run.ts) | 意图与政策评测运行入口、预算与数据边界、报告落盘与统一门禁退出码 |
| [entry.ts](scripts/eval/promptfoo/entry.ts) | 默认评测入口：先过覆盖门禁再走 Promptfoo，旧参数与对照参数给出明确迁移提示 |
| [migration.ts](scripts/eval/promptfoo/migration.ts) | 旧题到新入口的覆盖映射与切换前置门禁 |
| [storage.ts](scripts/eval/promptfoo/storage.ts) | 评测与查看器共用的原生项目库路径解析 |
| [code-version.ts](scripts/eval/promptfoo/code-version.ts) | 只读本地 git 提交版本，失败脱敏，写入评测身份 |
| [frozen-manifest.ts](scripts/eval/promptfoo/frozen-manifest.ts) | 冻结题集、分组与内容摘要，提供对照分母 |
| [scoring.ts](scripts/eval/promptfoo/scoring.ts) | 模型表现、引用校验与端到端结果共用的三层判分 |
| [policy-trace.ts](scripts/eval/promptfoo/policy-trace.ts) | 采集生成阶段的入模证据与引用校验观测 |
| [offline-guard.ts](scripts/eval/promptfoo/offline-guard.ts) | 框架导入前阻断非必要外发的离线闸门 |
| [view.ts](scripts/eval/promptfoo/view.ts) | 仅在回环地址启动 Promptfoo 本地查看器 |
| [intent-dev-v1.json](scripts/eval/promptfoo/dataset/intent-dev-v1.json) | 意图判分开发题集 |
| [intent-fixtures-v1.json](scripts/eval/promptfoo/dataset/intent-fixtures-v1.json) | 意图套件固定上游响应题集 |
| [policy-fixtures-v1.json](scripts/eval/promptfoo/dataset/policy-fixtures-v1.json) | 政策套件固定上游流式响应题集 |
| [policy-groups-v1.json](scripts/eval/promptfoo/dataset/policy-groups-v1.json) | 政策分组判分题集 |

</details>

<!-- structure:end -->
