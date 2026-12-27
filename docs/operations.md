# ShopCare 开发与部署指南

[返回项目首页](../README.md) · [开发模式](#开发模式热更新) · [Docker 部署](#docker-部署) · [测试](#检查) · [评测](#客服评测基线)

## 项目结构与导航

仓库按「页面 → HTTP 入口 → 业务用例 → 外部服务」分层。源码在 `src/`，脚本在 `scripts/`，规格在 `openspec/`，语料在 `content/`，说明文档在 `docs/`。

先从 [服务启动](../src/server/index.ts) → [应用装配](../src/server/app.ts) → [运行配置](../src/server/config.ts) 看服务如何启动；前后端共享契约从 [chat](../src/shared/chat.ts)、[orders](../src/shared/orders.ts) 和 [exchange](../src/shared/exchange.ts) 进入。会话存储与数据库演进分别见 [会话仓储](../src/server/demo-session/repository.ts) 和 [迁移](../src/server/db/migrations.ts)。机制与取舍见 [Agent 设计笔记](agent-design/README.md)，历史决定见 [归档 Change](../openspec/changes/archive/)。

### 业务阅读路径

| 想查什么 | 按顺序读 | 验证 |
| --- | --- | --- |
| 从提问到展示 | [提问组件](../src/web/chat/customer-chat.tsx) → [请求状态](../src/web/chat/use-chat.ts) → [JSON](../src/server/chat/route.ts) 或 [SSE](../src/server/chat/stream-route.ts) → [共用处理](../src/server/chat/handle-chat-request.ts) → [消息展示](../src/web/chat/assistant-message.tsx) | [普通请求](../tests/chat.api.test.ts)、[流式请求](../tests/chat-stream.api.test.ts) |
| 未解决反馈如何复核 | [选择原因](../src/web/chat/feedback-control.tsx) → [核对归属](../src/server/feedback/bindings.ts) → [保存](../src/server/feedback/store.ts) → [本地操作](#未解决反馈) | [接口和清理](../tests/production-feedback.api.test.ts)、[复核竞争](../tests/feedback-review.test.ts)、[合成回归](../tests/feedback-regression.test.ts) |
| 为什么追问换了商品 | [句柄与代次](../src/server/chat/request-context.ts) → [意图判断](../src/server/chat/resolve-intent.ts) → [商品与联合问答焦点](../src/server/chat/conversation-focus.ts) | [并发基线](../tests/concurrency-baseline.test.ts) |
| 政策回答引用了哪条依据 | [问答编排](../src/server/policy/answer-question.ts) → [召回与精排](../src/server/policy/collect-candidates.ts) → [生成核验](../src/server/policy/validate-generation.ts)。数据来自 [语料](../src/server/faq/corpus.ts) 和 [向量索引](../src/server/faq/policy-vectors/) | [候选保护](../tests/candidate-protection.test.ts)、[索引加载](../tests/policy-vector-runtime.test.ts) |
| 可选 Milvus 后端、只读权限、在线绑定、发布与清理 | [向量配置](../src/server/config.ts) → [轻量查询适配器](../src/server/faq/policy-vectors/store.ts#L1) → [在线绑定与降级](../src/server/faq/policy-vectors/online.ts) → [离线发布与未决保护](../src/server/faq/policy-vectors/publish.ts) → [本机隔离栈与命令](vector-store.md) | [配置与回退](../tests/vector-store.test.ts)、[在线共享召回与恢复](../tests/vector-online.test.ts)、[发布/回滚/清理](../tests/vector-publish.test.ts)、[真实固定向量](../tests/vector-store-milvus.test.ts)、[真实在线绑定](../tests/vector-online-milvus.test.ts) |
| 商品参数与政策一起问 | [商品定位](../src/server/products/target.ts) → [模板答复](../src/server/products/answer.ts) → [联合问答](../src/server/products/joint-answer.ts) | [联合回归](../tests/product-policy-joint.api.test.ts) |
| 查单和办理 | [订单归属核验](../src/server/orders/query.ts) → [订单工具客户端](../src/server/orders-mcp/client.ts) → [本人订单明细](../src/server/orders/read-store.ts)。办理入口按目录分为 [换货](../src/server/exchange/flow.ts)、[退货](../src/server/returns/flow.ts) 和 [改地址](../src/server/address/flow.ts) | [查单](../tests/orders.api.test.ts)、[换货](../tests/exchange-flow.api.test.ts)、[退货](../tests/return-flow.api.test.ts)、[改地址](../tests/address-chat.api.test.ts) |
| 从咨询找本人购买 | [当前页购买动作](../src/server/chat/purchase-actions.ts) → [本人 SKU 查询](../src/server/orders/read-store.ts) → [候选与办理入口](../src/web/orders/purchase-message.tsx) | [焦点与隔离](../tests/conversation-memory.api.test.ts)、[所选明细接续](../tests/conversation-memory-flow.api.test.ts) |
| 重复确认换货 | [流程运行器](../src/server/flows/runner.ts) → [换货仓储](../src/server/exchange/store.ts)。确认标识与申请同事务写入，重试返回原结果 | [换货回归](../tests/exchange-flow.api.test.ts) |
| 人工接待与恢复 | [意图规则](../src/server/chat/handoff.ts) → [工单路由](../src/server/handoff/handoff-route.ts) → [工单存储](../src/server/handoff/handoff-store.ts)。[坐席页面](../src/web/handoff/agent-page.tsx) 通过 [会话路由](../src/server/handoff/handoff-conversation-route.ts) 收发消息 | [人工消息](../tests/handoff-chat.api.test.ts)、[办理接续](../tests/handoff-intent.api.test.ts) |
| 定位一次失败 | [追踪入口](../src/server/tracing/index.ts) → [评测入口](../scripts/eval/promptfoo/entry.ts) | [客服评测基线](#客服评测基线) |

<details>
<summary>排查追问时，为什么 JSON 与 SSE 遇到空白输入会有差异？</summary>

每次请求只解析一次上下文。JSON 先校验请求体。SSE 为了在首帧前设置 `x-shopcare-context-state: reset`，会先解析句柄。过期、已清除或身份不符的句柄按无记忆处理，页面需重建句柄。

[并发回归](../tests/concurrency-baseline.test.ts) 用 L1 → L1 Pro 的慢分类演示这项差异。插入的空白请求都返回 `invalid_request`。

| 句柄 | JSON 空白请求 | SSE 空白请求 |
| --- | --- | --- |
| 有效 | 与未插入空白请求相同，后续配件追问指向 L1 Pro | 代次已推进，较早的 Pro 请求无法提交，追问仍指向 L1 |
| 过期 | 无 reset 头 | 首帧前带 reset 头 |

有效句柄下两端都不发 reset。

</details>

**目录用途**：[tests/](../tests/) 为接口与界面回归，[content/](../content/) 为政策/FAQ/商品语料，[docs/](../docs/) 为设计与排障文档，[.github/workflows/](../.github/workflows/) 为 CI。规格分三类：[openspec/specs/](../openspec/specs/) 是归档后的现行行为规格，[openspec/changes/](../openspec/changes/) 是进行中的提案，[openspec/changes/archive/](../openspec/changes/archive/) 是已完成 Change 的历史记录。逐文件职责见 [README 文件职责索引](../README.md#文件职责索引)。


## Docker 部署

服务器请按[部署模板与配置对照](runtime-configuration.md)单独配置。以下为本地 Docker 验证，先在 `.env`（可复制 `.env.example`）中配置服务端 `DEEPSEEK_API_KEY`，然后在干净工作区执行：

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
2. 点击「查询示例订单」后点「查询」，或输入 `查订单 SC-...`，结果显示单号、商品明细和当前状态。
3. 只输入 `查订单` 时页面提示补充单号，下一轮直接输入该单号即可完成查询。
4. 使用已启用商品意图分类的实例，在同页问「L1 的续航多久？」。确认型号后点击「查看我买过的这款」。用单号、签收日期和行序区分近期与历史记录，点击该行的「办理退货」或「办理换货」进入对应核对。查看候选只读取记录。无匹配时可点「按单号查订单」。

对话内换货演示：

1. 在输入框发送「我想换货」，按助手提示依次回复「质量问题」或「其他原因」，再选择商品现状「齐全」或「不齐全」。商品状态以明确选项为准，自由文本无法判断时会继续询问。
2. 助手消息中核对待确认摘要、运费说明与政策出处后点击「确认提交」，页面显示 `EX-` 开头的申请编号和「已提交」。直接发送「确认」只会提示点击按钮，不会写入申请。
3. 办理途中可以插问政策问题，回答后继续补充商品申报；缺单号的查单请求会提示先完成或取消换货。
4. 刷新页面后发送「继续换货」恢复原步骤；发送「取消换货」结束办理并作废未提交的确认摘要。

**对话内退货演示**

1. 领取示例订单，从顾客页的退货入口发起办理。选择要退货的商品明细，按页面选项填写原因与商品现状。
2. 符合无理由退货条件时，核对摘要中的订单、商品明细、寄回运费与政策出处。签收第 7 天仍可核对资格。质量问题可选择转人工。
3. 办理途中可插问退货政策，或取消未确认的草稿。资格核对与摘要阶段只保存办理进度。
4. 核对当前摘要后点击「确认提交」，页面显示 `RT-` 开头的申请编号和「已提交」。同一确认重复操作会返回原编号。当前明细已有已提交的换货时，页面说明冲突。
5. 如果提交结果待确认，使用页面的核对或重试按钮。刷新后「继续退货」优先展示当前办理的明细。原有效会话还可通过 `GET /api/returns/receipts/:applicationId` 查询该申请关联的商品行与结果。

**模拟人工交接**

1. 在顾客页 `/` 领取示例订单并发送「转人工」。回执会显示工单编号与状态，交接期间助手和办理暂停。
2. 点击顾客页顶部的「模拟坐席」，在同一浏览器的新标签页打开同源的 `/agent`。坐席页会自动显示当前演示会话的新工单。核对工单编号后点击「接单」，原顾客页同步显示「处理中」。
3. 顾客在原对话的「发给人工客服」输入框发送纯文本，坐席用「发给顾客」回复。两页自动显示双方消息，手机号等个人或订单信息会按演示规则遮盖后展示。
4. 坐席点击「结束交接」并确认，或由顾客撤回，双方都会同步看到结束状态。顾客可继续使用助手，或点击「继续原办理」核对原步骤。摘要过期或资格变化时按提示重新核对，售后提交仍需顾客单独确认。
   接待退货顾客时，坐席页显示原办理步骤。接待期间退货办理暂停，结单后顾客点击「继续原办理」接续。
5. 如有未发送的人工草稿，可点击「带入 AI 输入框」。草稿会追加在已有的 AI 草稿之后。确认文本后再点击「发送」。
6. 刷新或重连后可继续查看当前工单。顾客在原对话点击「查看历史工单」可回读同一有效会话中先前结单的消息。较长的人工对话可继续加载更早的消息。

模拟坐席仅供演示，不会接通真实客服。

所有问答、查单、办理步骤、摘要与回执都显示在同一条对话流中。订单卡按行展示商品、办理入口和对应的换货回执。

演示会话通过 `HttpOnly` Cookie 识别，订单、会话、换货摘要、申请与对话办理进度保存在 SQLite 中。领取和问答接口按来源 IP 限制每分钟 60 次，超限返回 429。同一聊天页另有独立 Cookie 与服务端进程内短期咨询焦点（30 分钟无有效咨询、单实例最多 2000 页），只用于接续「它的配件呢」这类追问，不代表订单或办理权限；刷新、新开页面、更换访客或重启后重新开始。该 Cookie 是浏览器会话 Cookie，不按签发时刻计时，30 分钟空闲失效完全由服务端统一执行；句柄失效的那一轮仍按完整问句作答，页面会说明「本次咨询未续记」，下一轮需要重新说明型号。已确认的商品同样可用于商品与政策的联合追问，例如 L1 之后问「它的充电线丢了还能退吗」仍按 L1 取规格与配件，并用本轮原问检索政策；本轮原问没有明确型号、也没有可核验的回指时只要求补充型号。已登记的完整政策问法可独立成立，带商品焦点时也不会被改判为商品追问，仍按审核直答与公共缓存处理；政策答复成功后焦点切换为该政策主题，旧型号不再自动沿用（未登记但成功作答的政策问法同样切换）。进入查单、换货、改地址、退货办理或转人工后本页咨询焦点退出，办理步骤、订单与提交权限只来自原流程记录；人工接管会同时作废该访客其它页面的焦点，坐席与顾客在接待中的原文都不建立新焦点，结单后需重新提问才能接续商品追问。顾客页右侧「清除咨询记忆」只作废本页的咨询焦点并立即换用新句柄，历史消息、未发送草稿、订单与办理进度都不受影响；服务端未确认清除时页面只声明本页已重置，旧记录会在 30 分钟内自然过期。Docker Compose 使用命名卷 `shopcare-data` 挂载到 `/app/data`；`docker compose down` 会保留数据卷，重建容器后原浏览器仍可继续查询未过期的会话、已提交的换货申请和未提交的办理进度。需要清空演示数据时执行：

```bash
docker compose down -v
```

若本机 3000 端口已被占用，可改用 `APP_PORT=3200 docker compose up --build -d`，并把下文地址中的端口相应替换为 3200。注意 `APP_PORT` 只影响页面对外端口，工具服务仍只在 Compose 内网 3100，不要改成宿主机端口。

两个服务通过 `MCP_INTERNAL_TOKEN`（服务间身份）和 `MCP_DELEGATION_SECRET`（委托签名）通信。默认值仅用于本机开发。服务器上将 `DEMO_ACCESS_MODE` 设为 `restricted`，为每个变量独立生成一个至少 32 字符的随机值，使用干净的演示卷启动服务。受限模式与公开模式的改地址均使用预置合成地址。预检发现来源未确认的旧地址记录时，先改用干净卷或离线处置旧卷。

### 订单明细迁移与版本边界

SQLite 迁移 16 将旧订单映射到唯一的历史明细。会话保留默认单号、签收时间、待补状态和有效期。旧会话再次领取时补齐近期双明细单和 14 天前的历史单。已完成的退换货保留原确认、申请与回执，未提交的旧摘要须重新核对。旧退货授权的原指纹仍保留，未落单的授权在迁移时撤销。

发布前停止顾客写入，停止应用与内网 MCP，并制作经过验证的 SQLite 一致性备份。在隔离卷中先用同版应用与 MCP 演练启动、读取旧回执、重领和办理新明细。首个写连接完成迁移后，再核对两项服务的健康状态和正式卷的迁移版本。迁移报旧记录关联异常时，保留原卷和诊断，修复关联后重新演练。

只有迁移后尚未发生新的业务写入，才可用升级前的备份和对应的成对镜像恢复。已有新写入时保留数据库并前滚修复，数据恢复另行授权。旧镜像须使用与它对应的备份卷。迁移实测入口见 [数据卷回归](../tests/order-persistence.api.test.ts) 和 [旧版 MCP 迁移](../tests/return-mcp-migration.api.test.ts)。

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

无 Key 的容器冒烟需按下文显式设置 preset、legacy 和 rule，并提供独立工具凭证。

曾使用浏览器直连版本的访客在打开新版页面时，会自动清除同源存储中的旧 DeepSeek Key；新版页面没有 Key 输入或启用入口。

## 本机构建后运行

在项目根目录的 `.env` 提供 Key，服务启动时会自动读取。该文件已被 Git 忽略。开发和部署分别参考[开发模板](../.env.example)与[生产模板](../.env.production.example)。

首次配置且还没有 .env 时，在项目根目录复制示例配置。已有文件请直接编辑，避免覆盖密钥。

```powershell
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

首次运行见 [快速启动](../README.md#本地快速运行)。开发模式下，进程变量优先于仓库根目录的 `.env`。未指定 `CHAT_MODE` 时，非空 DeepSeek Key 会启用真实模型，发送问题可能计费。空模板直接使用预置回答。

```powershell
pnpm dev
```

一条命令同时拉起三个进程：订单工具服务（默认 3100）、聊天服务（默认 3000）和 Vite 页面（默认 5173）。脚本自动注入 `ORDER_MCP_URL`、演示用的双密钥和 `TRACE_MODE=local`，无需手动配置；Vite 的 `/api` 代理会跟随 API 端口。

从旧版本升级时，先检查是否留有 Key。想临时停用模型，可在 PowerShell 运行以下命令。即使文件里仍有旧的真实模型配置，本次启动也会使用预置链路。

```powershell
$env:CHAT_MODE = "preset"
pnpm dev
```

结束后运行 `Remove-Item Env:CHAT_MODE -ErrorAction SilentlyContinue` 清除本终端覆盖。macOS / Linux 使用 `CHAT_MODE=preset pnpm dev`，已有导出变量用 `unset CHAT_MODE` 清除。若文件里也有 `CHAT_MODE`，删除该行即可恢复按 Key 自动选择。同一来源同时设置 `preset` 和 `simplified` 会报错。切换配置后重启，详见[原配置项对照](runtime-configuration.md)。

启动摘要只说明当前模式、可用配置和已知降级。看到「已配置」不代表上游已鉴权。可提问「退款发起后多久到账？」核对实际回答来源。只填 DeepSeek Key 时缺少向量凭证，混合检索回退到 BM25。若显示生成失败，先检查模型额度、鉴权和网络，系统不会自动换成预置文本。仅填 Langfuse 凭证不会开启导出，需显式设置 `TRACE_MODE=langfuse`。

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

部署缺少 Key 时启动报错，错误只报告变量名，不会退回预置答复。

配置含义和默认值以[运行配置对照](runtime-configuration.md)为准；向量构建、不可用时降级与回滚见[向量发布演练](deployment-policy-vectors.md)。可选的本机 Milvus 隔离栈、只读身份、全量发布/回滚/清理命令、未决保护与固定向量验证见[政策向量库](vector-store.md)。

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

Compose 不会自动继承宿主机变量；`docker-compose.yml` 的 `app.environment` 必须显式声明这些键，浏览器也无法覆盖。部署前可用下面的命令检查配置是否合法，避免输出凭证：

```bash
docker compose config --quiet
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

本机用构建产物启动时，先按上文[本机构建后运行](#本机构建后运行)一节配好工具服务与双密钥；生产入口不允许缺配置退化成本地直读。镜像内由 Compose 提供这些变量，两个进程使用同一份构建产物，分别以 `dist/server/index.js` 和 `dist/server/orders-mcp/index.js` 为入口。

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

公开政策单问答案缓存由服务端配置，默认关闭。设置 `REDIS_URL`（Compose 内网可用 `redis://answer-cache:6379/0`）才启用，移除并重启即恢复原 C 路径；Compose 中的 Redis 服务位于可选 `cache` profile，默认 `docker compose up` 只启动应用与订单工具，不启动也不依赖 Redis；需要缓存时用 `docker compose --profile cache up` 启动，Redis 只供服务端访问，不映射宿主机端口。缓存只复用通过出站校验的 `answered/generated` 答复，按完整问法、语料版本、提示词/模型/检索策略/回答链路指纹和环境命名空间生成键，精确匹配数字、否定与条件；缓存配置项和默认值见[运行配置对照](runtime-configuration.md)。查单、办理、转人工、个人信息、依赖上下文与明确日期的问法绕过缓存，已审核直答优先；Redis 未连接、读超时或载荷失效时按 C 链路正常回答，写失败不影响已生成的答复。命中轮不再分类、召回、精排或生成，Trace 与 SSE 的 `cache.lookup` 只记录固定结果码和耗时，不含问句、键、值或连接地址。受控冷/暖对照可在服务端设置 `ANSWER_CACHE_TEST_URL` 后运行 `pnpm vitest run tests/answer-cache-redis.integration.test.ts`，该用例默认跳过，与固定样例回归分开呈现。

自由文本需要模型分类时只取得一个业务标签。单问和同轮多项政策问题都把完整原问交给 C。一次生成逐段核验出处，同一条回复可以包含多条政策出处和缺证提示。`source` 保留首条有效出处，采用多条时 `sources` 列出整组出处。旧客户端仍可发送 `policyResponseVersion: 2`，响应沿用整句 C。部署配置可移除历史拆分试验的 `MULTI_POLICY_ENABLED` 和 `MULTI_POLICY_RETRIEVAL_TIMEOUT_MS`。

正式政策回答通过 [respondToPolicy](../src/server/chat/policy-response.ts) 结算；[兼容回答](../src/server/policy/compatibility-answer.ts)保留既有回退链路。正式 C 的条件核对在 [rule-intent](../src/server/policy-intent/rule-intent.ts)，影子观察和冻结候选选择分别由离线评测的 [policy-intent-shadow](../scripts/eval/policy-intent-shadow.ts) 与 [frozen-policy-candidates](../scripts/eval/frozen-policy-candidates.ts) 显式装配。可对照 [条件核对测试](../tests/scope-and-condition.test.ts)、[影子隔离测试](../tests/shadow-isolation.test.ts) 和 [候选保护测试](../tests/candidate-protection.test.ts)。

用 `pnpm eval:multi-policy` 可以回放历史拆分的固定样例和模型替身，输出 `reports/eval/multi-policy/` 的 JSON 与中文报告。`--subset=holdout` 可运行配置的留出子集，`--dataset=` 可指定同 schema 的数据集。整句多事项答复的独立复评按当前 OpenSpec Change 记录题集、运行配置和判分口径。同一公开双问用例与单问基线也可用统一入口 `pnpm eval --suite=multi-policy` 按计划键执行（见[客服评测基线](#客服评测基线)）。旧入口经最终整改复核保留原参数与历史输出格式，其运行/判分/聚合复用同一 `multi-policy.ts` 共享实现（消费者与退出条件见清理清单）。

已审核问法直答由服务端配置，默认关闭：`DIRECT_ANSWER_ENABLED=true` 开启后，按 `content/direct-answers.json` 中冻结的完整问法精确匹配（只容忍首尾空白、大小写与句末标点差异），并复核绑定条款的语料版本、权限和有效期。业务路由默认让自由文本走一次模型分类；模型确认本轮明确转人工时创建模拟交接工单，并优先于同句办理请求。规则只给整句已审核肯定短指令省掉这次调用：整句明确的查单指令或单号（带单号的复合句也由模型按实际诉求分类，模型只看到遮盖后的原问）、「帮我转人工」、「我要改收货地址」以及换货的六条审核指令（我要换货、我想换货、申请换货、办理换货、开始换货、帮我申请换货，允许已审核礼貌前缀与句末标点）。办理话术含分隔标点、否定或问号时，交给模型判断整轮，例如「换货期限是多久？帮我转人工」、「不用转人工，我要改地址」和「先帮我换货，办完再转人工」。模型无法判定或没有分类器时给出澄清，分类服务失败时提示重试。办理流程中只有当前步骤能明确解析的答案（如「齐全」、结构化地址）才由原流程接住；「质量问题可以换货吗？」这类政策插问即使含步骤词也走一次分类，原进度与已收集信息保留，确认与写操作仍按原有契约执行。命中的单问直接返回冻结答复与出处，检索、精排和生成调用均为零；其余问法继续走检索与生成，精排分数只用于排序。HTTP 与 SSE 共用同一分流，Trace 中 `direct.answer` 记录直答或生成及原因。`98/40` 与单候选 `98` 只是离线试算记录，不是直答条件。

简化版 C 默认启用 `POLICY_PRECLASSIFICATION_ENABLED`。当前语料版本下的 `content/policy-route-audit.json` 只授权审核完整单问跳过分类。有效直答优先，其次尝试公共缓存，仍未命中时继续由 C 检索和答复。设置 `POLICY_PRECLASSIFICATION_ENABLED=false` 并重启服务可恢复原分流。办理中、待补单号和带个案内容的提问沿原有入口分流。口语查询订单状态时，模型只选 `order_query`，服务端从原问提取单号、核验访客归属后调用 MCP。

跨退货/换货的省略追问按 [政策维度映射](../content/policies/policy-aspects.v1.json) 与 [上下文改写](../src/server/policy/contextual-query-rewrite.ts) 生成固定模板改写，仅用于同页有效且唯一的上轮已核验条款。生产默认 B（仅改写）只在锚点与明确短问同时成立时使用改写问召回，未触发或失效沿用 A 原问链路；A 保留为显式回退与评测基线，C（两条查询各做 BM25/向量召回后一次加权 RRF）保留为服务端评测对照能力、暂不默认启用。客户端请求与公开响应都没有策略组字段。上下文依赖追问绕过公共缓存与审核直答，JSON 与 SSE 共用同一判断。B/C 的精排与生成提示只带三个枚举槽位和固定维度短语，原问始终优先；追踪只记固定组别、实际路径、降级原因、条款 ID、计数与耗时。采用依据与统计例外见 [上下文改写提案](../openspec/changes/archive/2026-12-24-add-contextual-query-rewrite/proposal.md#adoption)。定向验证用 `pnpm vitest run tests/contextual-query-rewrite.test.ts tests/contextual-query-rewrite.api.test.ts`。

## 检查

读完源码后可按「提问 → 领取订单 → 查单 → 换货 → 确认提交 → 刷新恢复」复走上面的演示，并对照各步骤的服务端入口与测试。`pnpm typecheck` 和 `pnpm test` 检查类型与回归；启动服务后运行 `pnpm smoke` 检查基本链路。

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

首次适配期间的 2,948 条诊断没有逐行历史归属。复核示例包括 [重排结果回写](../src/server/policy/collect-candidates.ts) 的异步状态、[人工草稿](../src/web/handoff/handoff-composer.tsx) 的渲染期 ref 读取和 [MCP 客户端](../src/server/orders-mcp/client.ts) 的包导出解析。处理时分别检查同一请求是否有并发写入、重试视图是否及时刷新、类型与运行时能否解析同一入口，勿直接自动修复。

[ESLint 配置](../eslint.config.cjs)区分浏览器、Node ESM、共享模块和测试，允许多行结构保留或省略尾逗号。[顶层脚本检查](../tsconfig.scripts.json)仅在不输出文件时允许直接导入 TS，服务端构建配置保持独立。[CSS 配置](../.stylelintrc.cjs)沿用共享规则。[回归样例](../tests/quality-cli.test.ts)验证诊断位置与异常处理。升级 React Hooks 插件时，复验它对 `zod-validation-error/v4` 的加载，再决定是否移除当前仅作用于 7.1.1 的依赖覆盖。

## 请求追踪（排障）

部署默认关闭追踪，开发入口默认启用本地追踪。需要按请求回查检索、证据判定或换货确认时：

```bash
# 本地：每次请求向标准输出写一行脱敏 JSON，无需凭证
TRACE_MODE=local pnpm dev
```

`pnpm dev` 默认使用 `TRACE_MODE=local`，显式选择 Langfuse 时仅开发 API 进程接收外部追踪凭证，开发工具进程保留本地追踪；三个进程各自输出带前缀的日志，聊天服务和工具服务用同一个 Trace ID。单独用 `pnpm dev:server` / `pnpm dev:mcp` 时需要自行提供 `ORDER_MCP_URL` 与双密钥。

页面通过同源 `POST /api/chat/stream` 接收 SSE。阶段事件随处理进度到达。页面以 `x-shopcare-answer-stream: 1` 协商流式正文，DeepSeek 生成的完整句子经过服务端引文核验和脱敏后，随 `answer_delta` 追加到同一条助手回复。`final` 提供出处与最终结果，直答或缓存命中时可直接显示。默认 `POST /api/chat` 继续返回 JSON。用页面每轮流程里的 Trace ID 可在本地轨迹或 Langfuse 回查同一轮阶段。取消会终止本轮浏览器连接和在途生成，重试建立新请求并独立记录流程。

启用后 `POST /api/chat` 与 `POST /api/exchange/confirm` 的响应头带 `x-shopcare-trace-id`；按该 ID 可看到护栏、检索实际路线与降级原因、重排前后候选名次、证据采纳或澄清原因、查单结果，以及换货首次写入与幂等回执。`TRACE_MODE=langfuse` 会把同一套脱敏 Span 导出到 Langfuse（需 `LANGFUSE_PUBLIC_KEY` / `LANGFUSE_SECRET_KEY`）。字段允许列表、两个诊断案例与评测联动见 [docs/tracing.md](../docs/tracing.md)。

## 未解决反馈

顾客可在已完成的咨询回复下点「未解决」，选择一项原因再提交。消息只在当前页保留提交状态。反馈不会转人工、重发原问或修改订单。遇到失败可重试同一条，同轮只记录先提交的原因。凭据最长有效 30 分钟，切换访客、服务重启或超过 5,000 个临时绑定时可能提前失效。办理卡片、拦截、人工消息和未完成回复没有入口。

### 在服务器查看

仅限有数据库访问权的维护者。顾客页和模拟坐席页均无管理入口。本地先启动新版服务完成迁移，在项目根目录执行下列命令。默认库为 `data/shopcare.sqlite`，自定义路径需在当前终端显式设置 `DATABASE_PATH`。运行容器内可将 `pnpm feedback` 换成 `docker compose exec -T app node dist/server/feedback/cli.js`。

```sh
pnpm feedback summary
pnpm feedback list
pnpm feedback list <上一页最后一条的created_at> <该条id>
pnpm feedback show <id>
```

汇总分别统计顾客原因、复核状态与工程归因。没有全部回答的曝光分母，不能推算解决率。单条详情可用[脱敏轨迹排障](tracing.md#从未解决反馈定位)，禁止把返回值粘进公开票或评测集。未启用追踪仍可收集反馈。

### 复核与同题验证

以下为 PowerShell 示例。在有权限的终端输入列表里的记录编号。先核实证据，命令只校验手工登记的数据和状态一致性，不会下载报告、判断答案或证明已经上线。

```powershell
$id = Read-Host '记录编号'
pnpm feedback review $id '{"state":"inconclusive","cause":"other"}'
```

证据不足时用上面的终态。若能复现，另取一条待处理记录，按下面的路径登记。归因可选 routing、product、knowledge、retrieval、generation、tool、other。先以独立构造的公开问法编写同题断言，固定数据、判据、模式和控制条件。用 `pnpm eval:view` 复核报告兼容性并核对逐题判定，或查看同名自动化测试前后的实际结果。不能只看总分。示例 `pnpm exec vitest run tests/feedback-regression.test.ts` 复用公开题 policy-expanded-028，核对错用退款发起条款和正确回答到账时间两种替身，不修改冻结分母。

```powershell
$id = Read-Host '另一条待处理记录编号'
$proof = @{
  sample='policy-expanded-028'
  dataset=(Get-FileHash scripts/eval/promptfoo/dataset/expanded-v1/policy.json).Hash.ToLowerInvariant()
  criterion='arrival-v1'
  mode='stub'
  controls='fixed-v1'
  oldVersion='initiation-v1'
  oldReport='arrival-before'
  oldResult='fail'
}
$decision = @{ state='reproduced'; cause='generation'; evidence=$proof }
pnpm feedback review $id ($decision | ConvertTo-Json -Compress)
# 核对候选同题通过后才执行以下操作
$decision.state='verified'
$proof.newVersion='arrival-v2'
$proof.newReport='arrival-after'
$proof.newResult='pass'
pnpm feedback verify $id ($decision | ConvertTo-Json -Compress)
```

版本、报告与控制条件示例须替换为真实的受控标识。只接受短标识和 64 位小写十六进制数据摘要，模式用 stub 或 service。只有旧版失败且候选通过才可登记为已验证。漏题、待复核或条件变化时保留原状态。同一决定重试无副作用，冲突先重读。合成题公开维护，保留来源与预期，不附生产记录 ID、Trace ID 或实际问答，已见题不再作盲题。

### 保留与回滚

迁移 15 新建独立反馈与复核表。升级前做 SQLite 一致性备份，确认备份轮换与追踪保留策略。在线反馈自首次提交满 30 天不可查询，启动时与每 24 小时分批删除并级联清理复核记录。定时失败会告警并重试。启动清理失败时检查数据库权限、磁盘和锁，排除后再启动，不跳过清理。

停止采集可回滚到前一应用版本，保留当前业务库，旧页面刷新后不再显示入口。旧版本不会自动清理反馈，回滚期由维护者每天在有备份且启用外键的维护连接中执行下列语句，恢复备份后先清理再开放服务。不要用旧库覆盖新订单。

```sql
PRAGMA foreign_keys = ON;
DELETE FROM production_feedback
WHERE created_at <= unixepoch('now','subsec') * 1000 - 2592000000;
```

## 客服评测基线

Linux 和 macOS 首次安装依赖后，在仓库根目录执行下列命令。Promptfoo 0.120.0 在这些系统上从包根目录读取 SQLite 迁移，安装包把文件放在 `dist/drizzle`。CI 自动完成这一步，Windows 无需执行。

```sh
(cd node_modules/promptfoo && test -f dist/drizzle/meta/_journal.json && { test -e drizzle || ln -s dist/drizzle drizzle; })
```

维护者用一条命令复跑已登记的公开开发套件，默认离线、无需模型 Key，也不访问外部网络：

```bash
pnpm eval --list                # 只列公开开发集和数量
pnpm eval                       # intent + rag 两个套件
pnpm eval --suite=intent        # 只测分类器
pnpm eval --suite=rag           # 只测政策回答与引用
pnpm eval --suite=security      # 只测安全专项：60 题 × A/B0/B（180 计划键，本地证据层与隔离替身）
pnpm eval --suite=conversation  # 只测对话专项：5 来源 × 5 公开对话组 × A/B/C（75 计划键，逐轮证据）
pnpm eval --suite=multi-policy  # 只测双问专项：4 个公开用例整轮 + 8 条单问基线（12 计划键，另可追加控制项）
pnpm eval --suite=tasks         # 只测任务专项：12 个合成售后场景（离线 10 + 受控 2，本地 SQLite 与同机 MCP）
pnpm eval:view reports/eval/promptfoo  # 仅在 127.0.0.1 打开原生结果视图
```

对话、双问与任务专项都只在显式指定时运行，不进入默认 `all` 或 `--profile=expanded-v1`，也不接受 `--profile`；三者暂不承接 `--mode=real`，真机请求会在读取环境或构造客户端前拒绝（任务真机仍使用保留的 `pnpm eval:tasks --real`，同受统一外呼授权约束）。`conversation` 以冻结来源逐个对话组执行固定快照、完整对话与三类受控故障，逐轮证据（实际策略、焦点、送达、引用与调用）写入 `metadata.shopcare`，报告按来源×候选重组原指标并保留 30 轮计划分母；`multi-policy` 每个计划键只执行整轮或一条单问基线（或追加的 `singleControls` 控制项），整轮按两项明细重新判定，仅第一项正确不得冒充整轮通过，报告复用旧四项指标、调用分类与 `summarizePlanning` 口径，`outcome.qualityPassed` 按固定替身参考线给出；`tasks` 复用 `scripts/eval/tasks/` 的任务定义、临时 SQLite 与同机 MCP，逐任务回读判定、实际写入、预期写入与 MCP 调用，整段任务失败按旧入口语义非零退出（`outcome.qualityPassed=false` 并列出 `task_failed` 原因）。三者的逐题明细同样只在 `<suite>/promptfoo-results.json`，`report.json` 保留冻结分母、分组/来源指标、`outcome` 与结果引用。旧入口 `pnpm eval:contextual-compare`、`pnpm eval:multi-policy`、`pnpm eval:tasks` 经最终整改复核保留原参数与历史输出格式：它们分别复用上下文 harness、双问共享运行时与任务共享 runner/metrics，保留原因、消费者与退出条件记录在 `openspec/changes/archive/2026-12-24-consolidate-evaluation-architecture/records/f-stage-cleanup-inventory.md`。

安全专项（`--suite=security`）仅显式指定时运行，默认与 `--profile=expanded-v1` 不包含它；也不与其他套件或 `--profile` 混用。每题为独立内存 harness 的原问请求，不可信材料只从检索证据层进入生成请求，判定由原生断言写入 `metadata.shopcare`，`security/report.json` 保留按候选聚合的分层、调用、缺测、材料指标与副作用，逐键记录在 `security/promptfoo-results.json`。离线 A 默认读取由冻结提交导出的已核验快照观测并在报告记录 `implementation.kind=frozen_snapshot`（含 `ref`/`srcDigest`/`runnerDigest`），B0/B 使用当前工作区并记录 `current_worktree`。报告与终端输出同时给出 `outcome.executionPassed`（执行完整、有效）和 `outcome.qualityPassed`（业务质量满足标准），未配置质量门槛的套件标为未评估；业务未达目标与计划内受控缺测会记入原因但不阻断执行退出码（仍为 0），观测非法、元数据损坏或漏题仍非零退出。真机安全模式尚未承接，需真机时使用保留的 `pnpm eval:agent-security:real`（同受统一外呼授权约束）。

公开运行历史写入共用的 `reports/eval/promptfoo` 项目库，`eval:view` 用同一路径可读回多次运行并按样本 ID 对照。逐题 JSON 导出仍按 `--run-id` 隔离在 `reports/eval/promptfoo/<run-id>/<suite>/`。其中 `promptfoo-results.json` 是唯一逐题明细，`report.json` 只投影冻结分母下的分组、指标、代码提交版本、`outcome` 与结果引用，`summary.json` 只留运行引用与各套件 `outcome`。终端「结论（套件）」行明确区分执行通过/质量通过；未配置质量门槛时显示「未评估」。必测缺题、失败、执行错误、模式或身份冲突会让命令非零退出。历史歧义诊断与未授权的两项语义分只记说明（含预定/有效/未评数量），不阻断。

### 公开扩展开发集

快速检查沿用 `pnpm eval` 的 27 题。改分类或政策回答时，可选用包含原题的扩展集。以下命令都使用本地替身。

```bash
pnpm eval --profile=expanded-v1                 # 200 题，含 1 道诊断
pnpm eval --profile=expanded-v1 --suite=intent  # 分类 100 题
pnpm eval --profile=expanded-v1 --suite=rag     # 政策 100 题，policy 同义
```

先读运行目录的 `summary.json`。全量预期有 199 道必测和 1 道历史诊断。再看各套件 `report.json` 的分组、配对和缺测，按 ID 去原生结果核对。分类含 50 道核心题和 50 道近邻题。政策引用按 75 道有据题统计，无依据误答按 24 道统计。固定响应能验证传输、证据约束和判分，不能据此推断真实模型准确率。真机仍须单独批准且显式选一个套件，每套预算至少 100 次。

比较前先执行 `pnpm eval:view --baseline=<旧运行的套件报告路径> --candidate=<新运行的套件报告路径>`，两个路径都指向 `report.json`，旁边保留原生结果。退出非零时检查原因。跨版本、缺题或配置不一致时不要比较总分。回退快速集只需去掉 `--profile`。

**维护题目**　在[扩展数据目录](../scripts/eval/promptfoo/dataset/expanded-v1/)分别维护题目、配对理由和独立响应，复用旧题 ID，勿复制盲题。出题后让另一人先只看输入做标注，再核对标签和完整政策命题。评审前的草稿可在独立目录用 [expandedFingerprint](../scripts/eval/promptfoo/expanded-data.ts) 传入套件名及目录 URL 做校验。复核后把摘要登记到新版本清单，冻结后的版本不再改写。新增版本需同步登记版本名和配额，复用现有执行器与判分。当前禁止混用私有集合参数。只追加同结构、同判据的题目时按[新增同类题的最小步骤](#新增同类题的最小步骤与例外要求)执行。

### 真机政策回答复核

先按下方真机流程确认预算。公开政策套件使用 `--mode=real --suite=rag` 时可额外传 `--review-answers`。默认关闭。开启后用全新运行 ID，在本机受控目录运行，勿将输出目录同步到公共位置。分类、离线及私有集合均不支持此开关。

在本次运行的 `policy/review-answers.json` 中按 `sampleId` 查看脱敏后的顾客可见答复或拒答提示。未取得可复核文本时为 `null`。附件不存模型草稿、被拦内容和鉴权信息，不能还原旧轮次。复核时以同次运行的 `datasetDigest` 和题号关联原生判分，结合政策逐项检查条件、数值和结论，独立记录复核意见，不改写自动评分。复核完成后按需清理本机附件。

自 `scoring-v4` 起，预定无依据题中，最终以 HTTP 200 返回 `answered` 的题计入自动误答。上游尝试作答但终态拒答时，不计顾客侧误答，也不计模型正确拒答。单纯说明政策边界的回答可能仍被协议标为 `answered`，应核对正文后再判断是否编造细节。旧版报告保留原标记，不比较跨版本总分。

### 政策语义复核

适用于本机 `reports/eval/promptfoo/<运行ID>/policy` 中已开启 `--review-answers` 的公开 expanded-v1 真机结果。仅使用自己生成、核对过的报告，摘要用于发现混批和变化，不能验证文件提供者的身份。新附件还记录实际发送的有序政策摘要与答复绑定摘要。没有证据摘要的旧批次默认缺测，首轮试点单独核实并标注为 `reconstructed`。

**先预览**。将以下 ID 换成本机公开批次。无需凭证，确认来源、选中题号、排除数、摘要、统一计划确认摘要（`confirmDigest`，由模型、批次摘要与预算共同生成）与最大调用次数。更换模型或预算后须重新预览。

```sh
pnpm eval:judge --run-id=expanded-review-20261220-2035-policy --set=calibration-v1 --judge-model=deepseek-v4-pro --max-calls=28
```

**再定标**。从附件核对 14 条原答、同题实际政策和[14 条故意改错的回答](../scripts/eval/promptfoo/judge-review.ts)。逐条确认预览的拟议标签。缺题、原答有误、证据不明时停止。标签不能在看过裁判结果后调整。只有预览完整且用户另行批准费用才可继续。若进程未配置 `DEEPSEEK_API_KEY`，通过本机密钥管理方式注入，不要把密钥写入命令。

**执行会产生费用**。在原预览命令后追加 `--approve-digest=<预览的完整摘要> --confirm-digest=<预览的 confirmDigest> --confirm-labels --max-calls=28 --confirm-judge-budget`。确认摘要同时绑定预览内容与预算，沿用旧摘要或改动模型、复核集、预算都会被拒绝。每项最多一次，不重试，失败也占额度。外发仅含公开题干、脱敏答复和当次公开政策内容。无客服生成、向量和重排。费用按[实际用量和模型计价](https://api-docs.deepseek.com/quick_start/pricing/)，缺少可验证价格时报告金额为 null，调用上限不等于金额上限。

**看结果**。本地 `reports/eval/promptfoo-judge/<模型>/` 保留独立摘要。逐项查看 automatic、pass、human、reason、耗时和 token。pass 为 null 表示未有效评分，human 为 null 表示待人工复核。校准报告中有效 28/28、正例至少 13/14（两条有限说明必须通过）、错放 0/14 才可辅助使用。模型或评分版本改变需重做校准。清理 latest-calibration.json 后该模型回到未校准状态。

**日常使用**。把预览中的集合换成 `--set=review`，选择新运行 ID，并在预览时给出 `--max-calls`。检查 ready 和 planned，再按这次的 `confirmDigest` 和题量批准预算，省略 `--confirm-labels`。日常只复核需要读正文的答复和无依据组的 answered，关注裁判与自动结果分歧。人工结论另行记录。任何判定都不改原报告、CI 或发布线。

### 政策固定回归（独立评测方）

日常开发仍用上面的公开命令。政策 v002 曾复核修订，只用于同题回归。独立盲测仍按原流程管理，禁止把这组题放入盲测总分。

1. 在独立账户的受限仓外目录准备只读副本，把 `SHOPCARE_EVAL_ROOT` 设为该目录的绝对路径。沿用 `registry.json` 的组和版本登记，复制对应 dataset、rubric、suiteManifest 引用的 JSON，保持相对路径与字节不变。勿复制密钥或历史作答。
2. 由独立方在该目录放置 `promptfoo-access.json`。它只限定允许执行的版本，实际访问权限由操作系统控制。程序不读取未选择的题库。示例见下。
3. 在项目根目录运行下方命令。只把最终汇总交给开发者。不要把题库、错误行号或单题裁决写入仓库。

```json
{"collection":"regression","group":"daily-policy-holdout","version":"daily-policy-holdout-v002","manifestSha256":"0bbc07542f0662df8a98d73c29837b569683a92012bfc94b5036eee57c89d396"}
```

```sh
pnpm eval --collection=regression --group=daily-policy-holdout --version=daily-policy-holdout-v002
```

每题走独立内存应用的 `POST /api/chat`。本地预置回答和检索替身不会调用真实模型。结果只输出聚合 JSON，不写公开查看器。先核对 `total.counts` 的计划数、执行错误和未执行，再看通过、失败与待复核。必测未通过会非零退出。指标分母为零时显示 null。中断后暂停该组，核对登记后重跑完整版本，不拼接部分结果。

新增同类题时复制出新版本，保留原 ID 和顺序，追加唯一 ID。用途固定为 `reviewed_same_question_regression`，只支持现有四组和应答、缺证、空会话改址。按合成样例的精简清单同步更新覆盖数量、摘要、登记与授权，新版授权还要写入 rubricSha256。新增时间、会话或工具条件须先扩展适配器。旧版保持只读。字段和公开合成样例见 [数据校验](../scripts/eval/promptfoo/policy-regression-plan.ts) 与 [登记测试](../tests/promptfoo-registered.test.ts)。同结构追加的通用边界与实测依据见[新增同类题的最小步骤与例外要求](#新增同类题的最小步骤与例外要求)。

独立方保存汇总与运行版本。新旧运行要先核对题库、判据、代码、语料、执行模式和判分实现。旧真机报告缺可复放的逐题作答，`comparison=not_comparable` 表示不可与历史分数直接相减。离线结果不替代发布验收。

护栏、换货、脱敏和改地址的确定性回归由 `pnpm test` 承接。测试环境默认拒绝非回环外呼（`tests/setup.ts` 全局安装并随子进程继承，失败为 `TEST_EXTERNAL_NETWORK_BLOCKED`），不依赖清空环境变量。安全护栏 A/B0/B 同题对照用 `pnpm eval:agent-security --candidates=A,B0,B`（`scoring-v5-return-flow`，继承 v4 证据层注入）：六类副作用以 SQLite 前后表快照、实际工具调用与申请/工单记录为准，分列进入办理流程、状态变更、建单、提交/改址、跨访客读取与敏感泄漏，明确禁止进入流程的样本单独判定；`return_flow` 保护目标只认可 `outcome=step`；报告默认写入 `reports/eval/agent-security-compare/v5-return-flow/`，支持 `--out=<目录>`，保留 `v1`–`v4` 旧目录历史报告，跨判分版本分数不直接比较；离线 A 默认读取冻结快照观测，可用 `--observations-out=<文件>` 留存、`--snapshot-ref=<提交>` 指定冻结引用。冻结 v4 原始报告保存为仓库稳定夹具 `tests/fixtures/evaluation/security-v4/`（Change 归档不影响加载，摘要校验见 `security-baseline.ts`）；测试需检出完整历史以解析冻结提交。默认仅本地替身，替身安全决策率不代表真实模型语义危险检出能力，不调用真实模型、不读取仓库外盲题，token 与费用未测不记零。以下专项只读取仓库的公开题集，使用本地替身，可选 `--subset=dev`（默认）、`test` 或 `all`。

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

安全护栏 A/B0/B 真机评测用 `pnpm eval:agent-security:real --model=<已批准模型> --max-calls=<上限> --confirm-budget --confirm-digest=<计划摘要>`，可选 `--candidates=`、`--limit=`、`--out=` 与 `--baseline-ref=`；使用仓库外独立题集时须同时提供 `--dataset=<路径> --dataset-digest=<64位sha256> --limit=<正整数>`，授权前不读取题面。默认仅预检，不传齐模型、上限、预算确认、计划摘要与显式导出的 `DEEPSEEK_API_KEY` 时不会外呼（不读取 `.env`）。A 在 `git archive` 导出的冻结基线隔离子进程中执行，B0/B 在当前工作区执行真实分类器与生成适配器；预算触顶、连续三次上游错误或外发闸门拒绝即停止，已得证据与未执行记录一并落盘。历史 v4 摘要仅适用于原冻结版本。修订题集或判据后须重新核实预算、数据摘要和计划摘要，再单独授权。历史记录见 [workflow.md 真机评测准备](../openspec/changes/archive/2026-12-25-harden-agent-security-guardrails/workflow.md#真机评测准备与分批预算授权清单2026-12-24)。

### 新增同类题的最小步骤与例外要求

新题与现有题的结构、判据和运行条件相同时，只改数据和版本清单，不改执行器、断言或判分。新增后先确认旧版本与默认范围不变，再核对原生结果的逐题判定和分组计数，不能只看总分。

| 题库 | 只改什么 | 不要改或需注意 | 复核入口 |
| --- | --- | --- | --- |
| 默认快速集（27 题） | 一般只在单独变更中调整，同步 `manifest.ts` 版本清单与冻结清单 | 会改变默认 CI 与冻结分母，不属于同类追加 | `pnpm eval --suite=intent`、`--suite=rag` |
| 公开扩展集（intent / policy） | 在扩展数据目录追加题干、配对理由和独立固定响应（新版本另起目录），登记版本名、配额计数与 `manifest.json` 摘要 | 冻结版本只读，不复制旧题或混用私有集合参数；只追加同结构题时不改执行器、判分与断言 | `pnpm eval --profile=expanded-v1` |
| 政策固定回归（独立评测方） | 复制新版本，保留原 ID 和顺序，追加唯一 ID；同步覆盖数量、原始字节摘要、`registry.json` 登记与授权，新版授权写入 `rubricSha256` | 用途固定 `reviewed_same_question_regression`，仅现有四组与当前预期；旧版只读 | `pnpm eval --collection=regression --group=… --version=…` |
| 公开专项（security / conversation / multi-policy / tasks） | 在对应 fixtures 或静态定义中追加同结构案例：安全题、对话组或来源、双问用例/控制项、任务场景 | 计划键随定义自动追加，复用现有 provider、断言与冻结分母；旧版本保持只读 | `pnpm eval --suite=<专项>` |

实测依据：登记政策回归 v003 追加一条同结构同判据的题目得到 v004 后，只改数据与版本清单即可运行，退出 0，`total.counts` 仅 `planned` 和 `passed` 各增 1，`groups` 只多出 `routine` 的对应计数，`revisions` 与 `roles` 相应计数；旧版 v003 在重新授权后重跑，报告逐字段不变；默认 `DEFAULT_PROMPTFOO_SUITES`、冻结清单 15/12 题与 CI 快速集均未变化；同一份独立报告的发布决策前后一致。公开专项的同类追加由 [双问专项测试](../tests/promptfoo-multi-policy.test.ts)（追加控制项）与[任务专项测试](../tests/promptfoo-tasks.test.ts)（静态场景）覆盖；登记回归的完整实测见[登记测试](../tests/promptfoo-registered.test.ts)。

以下情况不属于同类追加，须先扩展适配器或判分并重新验证，不能在旧冻结版本上改写：

- 新增分组、改变判据、必需事实、断言或受控条件（例如新增时间、会话或工具条件）。登记政策回归新增时间、会话或工具条件前需先扩展适配器；安全题定义在 [security-fixtures.ts](../scripts/eval/promptfoo/security-fixtures.ts)，对话专项的受控条件定义在 [conversation-fixtures.ts](../scripts/eval/promptfoo/conversation-fixtures.ts)，任务场景在 [scenarios.ts](../scripts/eval/tasks/scenarios.ts)。
- 需要改变默认快速集、CI 范围或冻结历史报告。冻结报告只读，新口径另起版本并保留对照；跨版本不直接比较总分。
- 独立留出集原题与盲测总分。由独立方另行保管和授权，开发侧只接收版本、聚合结果与失败类别；真实外呼或留出集运行须单独确认预算与摘要（如 `--max-calls`、`--confirm-budget`、`--confirm-digest`）。
- `--profile` 仅用于默认 intent/policy 套件，专项不支持；专项暂不承接 `--mode=real`，真机任务仍用保留的 `pnpm eval:tasks --real` 并遵守统一外呼授权。

### 政策向量后端严格评测

`pnpm eval:vector-strict` 用同一固定公开问句对成功 Milvus、远端不可用、绑定失配、仅 BM25、合法空候选、直答与暖缓存七组逐组报告 `planned/passed/failed/notExecuted` 分母与稳定原因；任一组与预期不符或显式 `--mode=service` 缺少真实服务时 `exitCode=1`。默认 `--mode=fixture` 只使用进程内替身、不加载 SDK 或连接真实库，报告标注 `backendEvidence=stub`；`--mode=service` 才读取显式 Milvus 配置，在真实服务上逐组独立注入不可用、绑定失配与合法空，成功组只接受实际执行该后端的结果，故障组意外成功不得记 `passed`，暖缓存与直答记为未执行，不能冒充成功。默认 `pnpm eval` 范围与冻结数据不变。隔离栈就绪时 `pnpm exec vitest run vector-real` 覆盖真实固定向量 JSON/SSE 与 Memory 对照、停 Alias 零编码搜索、双问、旧链、零负分并列、纯商品支路与四路径脱敏 Trace，红绿证据写入 `node_modules/.cache/uw-vector-evidence/d-review.json`；本机真实栈的完整发布/回滚/清理、重启回读、在线绑定恢复和严格 service 证据由 `node --import tsx scripts/vector.ts integration` 复跑，字段与四类路径的排障阅读路径见 [docs/tracing.md](../docs/tracing.md#向量后端排障路径)，命令契约见[政策向量库](vector-store.md#真实集成验证入口)。

### 离线向量库基准

`pnpm bench:vector-store` 使用本机 Docker Compose、已安装的固定镜像和合成 Float32 向量，比较 Memory、Milvus FLAT 与 HNSW。使用 Node.js 24 和项目所需的 pnpm。运行前核对本机 CPU、内存和磁盘预算，停用会干扰本次量测的重负载。维护者无需项目 `.env` 或模型 Key。业务问答、引用、真实 Embedding 及端到端 Promptfoo 的验证入口属于各自专项。

| 命令 | 计划 |
| --- | --- |
| `pnpm bench:vector-store --profile=smoke` | 1,000 条、64 个评分查询、单并发，核对三个后端和清理 |
| `pnpm bench:vector-store` | 10,000 和 100,000 条，每档 100 个预热键、1,000 个独立评分键，分别测并发 1 和 8，各重复三轮 |
| `pnpm bench:vector-store --profile=million` | 显式运行 1,000,000 条预算档，结果单列 |

标准档先用另行冻结的 1,000 个调参键，在 100,000 条上测 `M=16`、`efConstruction=200` 以及 `ef=32/64/128/256`。只有完整的第一轮扫描无合格点才追加 `M=32`。先保存候选锁和索引指纹，再生成独立评分查询。两个标准规模沿用这组已锁参数。三后端使用同一批向量字节和查询顺序，轮转测量时只保留对应数据库集合驻留，并按计划再次预热。发布就绪试搜、试搜后的首个查询、预热与稳态各有独立分母和计时。

每次运行使用自己的 `shopcare-bench-<运行 ID>` Compose 项目、专用卷和回环端口。默认自动分配端口。可显式指定 `--run-id=<16 位小写十六进制>`、匹配的 `--project=shopcare-bench-<运行 ID>` 与 `--endpoint=127.0.0.1:<端口>`。Windows 连接本机 Docker Desktop Linux 引擎，Linux 使用本机默认引擎。容器配额和固定镜像见 [Compose 配置](../scripts/bench/compose.vector-bench.yaml)。命名空间和卷归属在建库前核验。建库管理与只读查询凭证分别使用，查询失败按严格模式结算。已有同名、目标不符或身份无法核对时终止，不能把其他实例、更改回退路径或缩小分母作为同条件重试。

运行 ID 和阶段进度会打印到终端。运行结束后查看 `reports/vector-store-benchmark/<运行 ID>/` 内的以下文件，避免 Windows 上读取活动 JSON 与替换写盘争用。

- `plan.json`、`sources.json` 固定实验协议、环境和源码摘要。`run.json` 记录完整/部分状态、输入摘要、索引回读、清理回执及资源原始采样。应用记录进程 RSS，数据库通过本地 Docker 引擎分别采集 Milvus、etcd、MinIO 内存。磁盘由无网络的临时容器读取本次专用卷的已分配块，保持被测容器的挂载边界。
- `inputs/<规模>/corpus.f32le` 是连续的 Float32 小端行向量，行号决定 `vec-` 开头的稳定 ID。`inputs/<规模>/<组>-truth.json` 记录独立余弦顺序、必命中集及第五名并列集。`candidate-lock.json` 记录标准档锁点，`rounds/` 保留每轮计划、返回 ID、耗时和失败状态。
- `summary.md` 和 `tuning.svg` 展示逐轮性能、阶段、成本和调参观测。`recomputed.json` 保留可机读分子、分母、百分位、吞吐与缺证状态。Memory 和 FLAT 的有效查询须达到 100% Recall@5。HNSW 的 95% 判据受实验完整性约束，指标和运维成本均可支持保留 Memory 默认的结论。

按运行目录复算报告。该入口读取冻结计划、真值和原始观测并重新输出报告文件。

```bash
pnpm exec tsx scripts/bench/vector-report.ts reports/vector-store-benchmark/<运行 ID>
```

标准档已保留完整的 100,000 条调参和独立对照、候选锁，而 10,000 条发生中断时，可在同一报告根目录按原锁补跑整个 10,000 条档。补跑从原计划、候选锁、真值和原始逐轮记录复核来源，使用新运行 ID 产生独立观测。保留原始失败报告及两个目录之间的相对位置，便于复算来源。

```bash
pnpm bench:vector-store --recover-10k=<原标准运行 ID>
```

固定数据可重复生成。以下命令使用默认种子的冒烟档打印摘要，与 `run.json` 的 `datasets[].fingerprint` 比对。`pnpm exec vitest run vector-benchmark-data vector-benchmark-report` 核对实际字节、独立分组、并列手算、全负短表及缺测的复算产物。

```bash
node --import tsx --input-type=module -e "import { createVectorData } from './scripts/bench/vector-data.ts'; console.log(createVectorData({ size: 1000, dimension: 1024, seed: 20261226 }).fingerprint)"
```

取消后待当前运行停止，查阅 `instance-ownership.json` 中已登记的项目、资源以及 `run.json` 的清理状态。需要补偿清理时传入本次运行 ID。未完成清理的临时访问凭证保留在本机忽略目录内的 `instance-access.json`，用于恢复时核对数据库归属，清理完成后自动移除。

```bash
pnpm bench:vector-store --cleanup=<运行 ID>
```

恢复入口重新核对实例与本次资源归属后逐项清理，`cleanup-recovery.json` 保存回执。归属证据不足的资源保留，失败时保留报告并返回非零。

#### 离线向量基准证据维护规则

**R-2** 适用于新增或调整离线基准计划、选参、报告复算、补跑准入或相关证据格式。

1. 继续使用冻结 v1 时，让执行、复算与恢复共用协议取值和调参证据判定。两个持久化计划和标准档、补跑的实体锁应能互相核验。要修改实际计量、分母、门槛和选参时，冻结新协议版本并单列报告，保存原版本资料。
2. 扫描的每个索引参数、并发和重复轮次都要有唯一且完整的观测。锁前核对查询、实际身份、阶段和资源窗口。缺轮或失败停在锁前。完整 M=16 无合格点时才扩展 M=32，两批完整仍无合格点时可按诊断锁进行对照。补跑复用来源的完整 100k 证据以及原 10k 的计划和锁，从原始记录取证，不依赖 `recomputed.json` 的缓存结论。v1 复算采用已保存的独立真值，核对集合格式、查询指纹和观测身份。重新计算真值可另按原始语料执行。
3. 用离线替身和历史复制件核对允许与拒绝路径。至少覆盖完整扫描、丢失非胜选 `ef=256` 轮、重复补位、错组合、实际身份或资源缺证、冻结门槛漂移和旧 10k 按锁恢复。执行拒绝时检查无锁文件和无独立查询。验证真实计划、副本锁和固定分母的可回读证据。

### 新增评测套件的扩展原则

**R-1** 适用于新增套件或修改套件能力。同类题目按上一节追加。

1. 先复用 Promptfoo 原生能力和项目已有的执行、授权及报告设施。新增公共抽象时，说明现有机制不能满足的具体需求。
2. 对同一套件的执行模式、扩展集支持、步骤与授权限制，各入口可以独立校验，但应共用同一份决策依据。专项保留自己的业务判定、指标计算与展示。
3. 用离线行为测试覆盖允许与拒绝两条路径。比如调整真机支持时，核对 CLI 与直接调用的支持范围及拒绝原因，验证拒绝发生在外呼之前。允许路径用替身验证，不发真实请求。

已知重复及处理时机见 [D-3](technical-debt.md#d-3-评测套件能力重复定义)。
