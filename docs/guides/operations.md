# ShopCare 部署与运维

[项目首页](../../README.md) · [本地开发与测试](development.md) · [客服评测](../evaluation/evaluation.md)

- [Docker 部署和数据卷升级](#docker-部署)
- [HTTPS 流式代理](#开放-https-入口)
- [本机构建后运行](#本机构建后运行)
- [按 Trace ID 排障](troubleshooting.md#本地按-trace-id-回读)
- [复核未解决反馈](#未解决反馈)

## Docker 部署

服务器先按[部署模板与配置对照](configuration.md)准备受保护的环境文件和工具凭证。真实模式可能计费。本地需要 Docker Desktop 或已运行的 Docker 引擎，已具备引擎使用权限时，无需另以管理员身份启动，也无需安装 Node.js。Compose 只传入编排显式声明的变量，浏览器不能覆盖。用 `docker compose config --quiet` 核验，避免输出完整配置。

服务器准备好镜像和[受限访问](#服务器受限验收)或[公开 HTTPS 入口](#开放-https-入口)后，运行 `docker compose --env-file <受保护文件> up -d`。默认只启动应用与订单工具。内置 Redis 仅供服务端访问，不映射宿主机端口。需要内置 Redis 时，先设置 `REDIS_URL=redis://answer-cache:6379/0`，在 `up` 前加 `--profile cache`。非容器运行的两个进程使用相同数据库和工具凭证，启动顺序见[本机构建后运行](#本机构建后运行)。

本地验证时，可在项目根目录从 `.env.example` 创建缺失的 `.env`，设置服务端 `DEEPSEEK_API_KEY` 和两个不同的工具凭证，按需设置 `APP_PORT=3200`。PowerShell 也可用 `$env:APP_PORT = "3200"` 临时覆盖端口。首次运行会构建镜像。

仅做无 Key 的受限排障时，在启动前设置两把不同且各至少 32 字符的工具凭证，并显式指定 `CHAT_MODE=preset`、`POLICY_ANSWER_CHAIN=legacy`、`RETRIEVAL_STRATEGY=rule` 和 `DEMO_ACCESS_MODE=restricted`。详见[预置模式的安全边界](configuration.md)。

```bash
docker compose up --build -d
```

真实模式未配置 Key 时 `app` 启动即失败并只报告 `DEEPSEEK_API_KEY` 变量名；`docker compose logs app` 可核对原因。Key 配好后访客直接打开页面即可使用 C，不需要在浏览器里选择模式。

预计算索引的[只读挂载与回滚](../architecture/policy-vectors.md#6-回滚)与可选的 [Milvus 在线降级](../architecture/vector-store.md#在线绑定降级与恢复)各有前提。

选择本地 BGE 时，按[本地编码容器流程](local-embedding.md#在容器中使用本地编码)单独构建和预检 app 镜像。恢复时使用原 Compose 参数和环境文件只重建 app，并核对健康、出处和旧检索路线。

服务就绪后：

- 问答页面：<http://localhost:3000>
- 就绪端点：<http://localhost:3000/healthz>，语料有效时返回 `{"status":"ok","faq":{...}}`

Compose 会同时启动 `app`（页面与 HTTP API，映射到宿主机 3000）和 `orders-mcp`（订单及明细售后查询与退货提交工具，仅容器内 3100）。聊天服务经内网 MCP 调用工具，并通过 `depends_on: service_healthy` 等待工具就绪。两个服务共享数据卷 `shopcare-data`。工具进程使用 SQLite 只读连接查询订单，并使用独立写委托与退货仓储提交申请。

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

### 切换正在办理的退换货

1. 在已选定商品的换货或退货卡点击「改办退货」或「改办换货」。要做同类售后但更换商品时，点击「换一件商品」，按单号和商品行选择本人明细。
2. 核对切换卡上的原办理、目标和草稿损失提示。选择「保留当前办理」可继续原进度。选择「取消原办理并切换」后，从新卡重新填写原因及申报，看到新摘要后再提交申请。
3. 刷新后使用当前业务的「继续退货」或「继续换货」。提交结果待核实时，先从原操作继续核对回执。旧卡、重试或回包丢失的排查见 [退换货切换](troubleshooting.md#退换货切换)。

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

演示会话通过 `HttpOnly` Cookie 识别，订单、会话、换货摘要、申请与对话办理进度保存在 SQLite 中。领取和问答接口按来源 IP 限制每分钟 60 次，超限返回 429。

同一聊天页另有独立 Cookie 与服务端进程内短期咨询焦点（30 分钟无有效咨询、单实例最多 2000 页），只用于接续「它的配件呢」这类追问，不代表订单或办理权限；刷新、新开页面、更换访客或重启后重新开始。该 Cookie 是浏览器会话 Cookie，不按签发时刻计时，30 分钟空闲失效完全由服务端统一执行；句柄失效的那一轮仍按完整问句作答，页面会说明「本次咨询未续记」，下一轮需要重新说明型号。

已确认的商品同样可用于商品与政策的联合追问，例如 L1 之后问「它的充电线丢了还能退吗」仍按 L1 取规格与配件，并用本轮原问检索政策；本轮原问没有明确型号、也没有可核验的回指时只要求补充型号。已登记的完整政策问法可独立成立，带商品焦点时也不会被改判为商品追问，仍按审核直答与公共缓存处理；政策答复成功后焦点切换为该政策主题，旧型号不再自动沿用（未登记但成功作答的政策问法同样切换）。

进入查单、换货、改地址、退货办理或转人工后本页咨询焦点退出，办理步骤、订单与提交权限只来自原流程记录；人工接管会同时作废该访客其它页面的焦点，坐席与顾客在接待中的原文都不建立新焦点，结单后需重新提问才能接续商品追问。

顾客页右侧「清除咨询记忆」只作废本页的咨询焦点并立即换用新句柄，历史消息、未发送草稿、订单与办理进度都不受影响；服务端未确认清除时页面只声明本页已重置，旧记录会在 30 分钟内自然过期。

Docker Compose 使用命名卷 `shopcare-data` 挂载到 `/app/data`；`docker compose down` 会保留数据卷，重建容器后原浏览器仍可继续查询未过期的会话、已提交的换货申请和未提交的办理进度。只有确认本次 Compose 项目及数据卷均为可丢弃的演示资源，才执行下方命令。它会删除该项目的数据卷。

```bash
docker compose down -v
```

若本机 3000 端口已被占用，可改用 `APP_PORT=3200 docker compose up --build -d`，并把下文地址中的端口相应替换为 3200。注意 `APP_PORT` 只影响页面对外端口，工具服务仍只在 Compose 内网 3100，不要改成宿主机端口。

两个服务通过 `MCP_INTERNAL_TOKEN`（服务间身份）和 `MCP_DELEGATION_SECRET`（委托签名）通信。默认值仅用于本机开发。服务器上将 `DEMO_ACCESS_MODE` 设为 `restricted`，为每个变量独立生成一个至少 32 字符的随机值，使用干净的演示卷启动服务。受限模式与公开模式的改地址均使用预置合成地址。预检发现来源未确认的旧地址记录时，先改用干净卷或离线处置旧卷。

### 订单明细迁移与版本边界

SQLite 迁移 16 将旧订单映射到唯一的历史明细。会话保留默认单号、签收时间、待补状态和有效期。旧会话再次领取时补齐近期双明细单和 14 天前的历史单。已完成的退换货保留原确认、申请与回执，未提交的旧摘要须重新核对。旧退货授权的原指纹仍保留，未落单的授权在迁移时撤销。

发布前停止顾客写入，停止应用与内网 MCP，并制作经过验证的 SQLite 一致性备份。在隔离卷中先用同版应用与 MCP 演练启动、读取旧回执、重领和办理新明细。首个写连接完成迁移后，再核对两项服务的健康状态和正式卷的迁移版本。迁移报旧记录关联异常时，保留原卷和诊断，修复关联后重新演练。

只有迁移后尚未发生新的业务写入，才可用升级前的备份和对应的成对镜像恢复。已有新写入时保留数据库并前滚修复，数据恢复另行授权。旧镜像须使用与它对应的备份卷。迁移实测入口见 [数据卷回归](../../tests/order-persistence.api.test.ts) 和 [旧版 MCP 迁移](../../tests/return-mcp-migration.api.test.ts)。

### 内网订单明细售后读取

在可信服务中用 [createOrderItemToolClient](../../src/server/orders-mcp/client.ts) 连接原 MCP 端点。传入从服务端会话仓储核验的 `session`、已明确选定的 `orderId` 与 `itemId`。委托最长 60 秒，且不超过会话剩余时间。工具服务在同一次读取中检查会话与明细归属。调用方可传入已有的 Trace 句柄，关联两端的工具名、结果码与耗时。

| 受控调用 | 有效对象的结果 |
| --- | --- |
| `getItemAfterSales({ session, orderId, itemId })` | `ok` 携带订单状态及本明细已提交的办理类型与状态，无申请时 `afterSales: null`。 |
| `checkItemEligibility({ session, orderId, itemId, operation: 'return' })` | `blocked` 携带已知阻塞原因，或 `needs_review` 表示还需顾客申报及业务核验。换货用 `operation: 'exchange'`。 |

`not_found` 统一表示目标不存在或归属无法核实。服务身份拒绝为 `forbidden`，委托或会话失效为 `invalid_delegation`。断连、超时、工具执行错误、缺工具或结果无法核验统一为 `unavailable`。每次明细读取的连接、初始化通知和调用共用一次超时预算，预算耗尽即取消传输并丢弃迟到响应。可重新用当前有效会话查询。待确认摘要、顾客申报及最终提交仍在原办理入口处理。

本次扩展复用现有配置和数据卷。旧版工具服务继续处理原整单查单和退货提交，其新增明细读取返回 `unavailable`。用 [回环 MCP 回归](../../tests/order-item-mcp.api.test.ts) 检查授权、故障恢复、初筛时限及原确认。

```sh
pnpm test tests/order-item-mcp.api.test.ts
```

### 服务器受限验收

Compose 将应用绑定到服务器的 `127.0.0.1`。从已授权的 SSH 客户端转发端口，然后用浏览器访问 `http://127.0.0.1:13000`。MCP 和 Redis 仍在 Compose 内网。

```bash
ssh -N -L 13000:127.0.0.1:3000 user@server
```

受限与公开模式默认最多同时运行 4 个付费问答轮，每 UTC 日最多发起 300 次供应商请求。可通过 `MODEL_CONCURRENT_ROUNDS` 和 `MODEL_DAILY_CALL_LIMIT` 调整。每日计数保存在演示 SQLite 卷，查单、已审核直答和有效缓存可继续使用。

### 开放 HTTPS 入口

如果 HTTPS 已连通，回答却整段出现，先用已获授权的实例发送一条需要生成的政策问题，并在浏览器网络面板检查 SSE 事件是否逐段到达。缓存和审核直答可直接返回完整回复。

HTTPS 就绪后，将 `DEMO_ACCESS_MODE` 设为 `public`，把 `PUBLIC_ORIGIN` 设为实际 HTTPS 源地址（无需路径），把 `TRUSTED_PROXY_ADDRESS` 设为应用容器看到的最后一跳代理 IP。代理转发原始 `Host`，覆盖 `X-Forwarded-Proto` 和 `X-Forwarded-For`，并对问答 SSE 和人工状态与消息 SSE（`GET /api/handoff/events`）关闭响应缓冲。顾客页、坐席页与 API 使用同一 HTTPS 源。公网仅由代理接入，发布前核对浏览器的 `Secure` 会话 Cookie、实际流式正文及双页状态和消息同步。

代理变更后重试一轮，核对 `answer_delta` 先于 `final` 到达。若浏览器仍只收到整段内容，[按 Trace ID 查看生成时序](troubleshooting.md#本地按-trace-id-回读)，判断应用是否已提前发出事件。

用仓库内冒烟脚本核对就绪、页面、示例订单领取、查单和政策出处：

```bash
pnpm smoke
```

（脚本默认访问 `http://127.0.0.1:3000`，可通过 `BASE_URL` 覆盖。）

停止并清理：

```bash
docker compose down
```

无 Key 的容器冒烟沿用[受限预置配置](#docker-部署)。

曾使用浏览器直连版本的访客在打开新版页面时，会自动清除同源存储中的旧 DeepSeek Key；新版页面没有 Key 输入或启用入口。

## 本机构建后运行

真实模型请求可能产生费用。仅在有调用授权时，在项目根目录的 `.env` 提供 Key，服务启动时会自动读取。该文件已被 Git 忽略。开发和部署分别参考[开发模板](../../.env.example)与[生产模板](../../.env.production.example)。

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

`pnpm start` 运行时必须配置三个变量，否则启动即失败（不会静默退化成本地直读）：`ORDER_MCP_URL` 指向工具服务、`MCP_INTERNAL_TOKEN` 与 `MCP_DELEGATION_SECRET` 为两把不同的密钥。在 `.env` 中补齐，两个凭证分别换成至少 32 字符的独立随机值：

```dotenv
ORDER_MCP_URL=http://127.0.0.1:3100/mcp
MCP_INTERNAL_TOKEN=换成随机值A
MCP_DELEGATION_SECRET=换成不同的随机值B
```

在项目根目录运行 `pnpm install` 和 `pnpm build`。从同一目录打开两个终端，确保进程使用同一数据库文件。第一个终端先运行订单工具。

```powershell
$env:CHAT_MODE = "preset"
$env:POLICY_ANSWER_CHAIN = "legacy"
node dist/server/orders-mcp/index.js
```

开发时可用 `pnpm dev:mcp` 代替编译后的工具入口。第二个终端使用应用的真实模式配置，工具就绪后运行 `pnpm start`。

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

汇总分别统计顾客原因、复核状态与工程归因。没有全部回答的曝光分母，不能推算解决率。单条详情可用[脱敏轨迹排障](troubleshooting.md#从未解决反馈定位)，禁止把返回值粘进公开票或评测集。未启用追踪仍可收集反馈。

### 复核与同题验证

以下为 PowerShell 示例。在有权限的终端输入列表里的记录编号。先核实证据，命令只校验手工登记的数据和状态一致性，不会下载报告、判断答案或证明已经上线。

```powershell
$id = Read-Host '记录编号'
pnpm feedback review $id '{"state":"inconclusive","cause":"other"}'
```

证据不足时用上面的终态。若能复现，另取一条待处理记录，按下面的路径登记。归因可选 routing、product、knowledge、retrieval、generation、tool、other。先以独立构造的公开问法编写同题断言，固定数据、判据、模式和控制条件。按[报告查看步骤](../evaluation/evaluation.md#查看本次报告)复核报告兼容性和逐题判定，或查看同名自动化测试前后的实际结果。不能只看总分。示例 `pnpm exec vitest run tests/feedback-regression.test.ts` 复用公开题 policy-expanded-028，核对错用退款发起条款和正确回答到账时间两种替身，不修改冻结分母。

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
