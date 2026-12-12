# 开发流程记录

## 范围与任务确认

2026-12-12，用户在本 Change 的文档审查会话中回复「1、同意 / 2、同意 / 3、同意」，确认以下口径。

1. 顾客在同一有效会话内刷新后可回读旧工单的人工消息，即使已建立新工单。坐席默认展示当前或最近一张工单。
2. 人工建单后暂停新的 AI 请求。已经开始的回复沿用现有完成与取消机制。
3. 1.1 用生产环境直达、接单、结单及手动刷新独立验收，2.1 交付跨标签页状态同步和双向消息，2.2 与 3.1 依赖 2.1。

确认后的范围见[提案](proposal.md)、[行为规格](specs/support-handoff/spec.md)与[任务](tasks.md)。每票测试观察点列在对应任务下，发布后的分诊放行与测试边界确认在此登记。

## 旧行为基线

2026-12-12，在 `600e572` 的当前工作区以 Node 24.9.0、pnpm 10.28.2 运行 6 个相关测试文件，共 84 项通过（去重）。[基础交接的归档验收](../archive/2026-12-12-add-support-handoff/verification.md)提供原版本的浏览器和独立留出集证据。

| 任务 | 从公开入口保留的旧行为 | 可复跑证据 |
| --- | --- | --- |
| 1.1 | 同源页面访问、工单读取与动作应用访客归属、来源校验及 CSP。坐席界面从顾客页移到独立页面。 | `tests/handoff-intent.api.test.ts`、`tests/app.web.test.tsx`、`tests/csp.api.test.ts`、`tests/deployment-origin.api.test.ts` |
| 2.1 | 旧聊天 HTTP/SSE 在开放工单期间继续返回工单状态，保留请求护栏。人工文字使用已知脱敏能力。 | `tests/handoff-intent.api.test.ts`、`tests/chat-redaction.api.test.ts`、`tests/chat-redaction.web.test.tsx` |
| 2.2 | 旧工单持久化记录在刷新和重启后可读，过期会话无法取回工单。 | `tests/handoff-intent.api.test.ts`。候选阶段补旧卷迁移、实际 SSE 断线及历史回读。 |
| 3.1 | 工单终止竞态只允许一个状态迁移，恢复原步骤经过资格、摘要与独立确认。 | `tests/handoff-intent.api.test.ts`、`tests/app.web.test.tsx` |

## 工单与分诊

2026-12-12，四张工单按已确认的切片发布。已回读验收条目和 GitHub 依赖关系。交付进度 3/4。

| 任务 | 工单 | 前置任务 | 状态 |
| --- | --- | --- | --- |
| 1.1 | [#88 独立坐席页](https://github.com/jimchou-h/shopcare-agent/issues/88) | 基础交接已归档 | 已推送并关闭 |
| 2.1 | [#89 实时状态和双向收发](https://github.com/jimchou-h/shopcare-agent/issues/89) | #88 | 已推送并关闭 |
| 2.2 | [#90 断线恢复与历史回读](https://github.com/jimchou-h/shopcare-agent/issues/90) | #89 | `ready-for-agent`，开发中 |
| 3.1 | [#91 回到 AI 与售后接续](https://github.com/jimchou-h/shopcare-agent/issues/91) | #89 | 已推送并关闭 |

2026-12-12，用户在看到上表后回复「放行」，确认分诊和[任务中列出的公开验证边界](tasks.md)。#88 已回读为 `ready-for-agent`，其余工单按依赖顺序推进。开发由 Agent 按票执行，整合后由独立验收方跑两轮验收和统一留出集，最终候选交用户确认。

## 单票验证

### #88 生产环境直达坐席页

- 同一本机构建配置使用无 Key 预置问答、临时 SQLite 和真实回环订单工具服务。加入 `pnpm smoke` 的 `/agent` 检查后，基线响应为 `404`。生产入口注册同一个 CSP 页面处理器后，直达与刷新均返回 `200`，两次 HTML 的 nonce 各自与响应头一致且互不相同。原冒烟用例同时通过。
- `pnpm test tests/handoff-intent.api.test.ts tests/csp.api.test.ts tests/deployment-origin.api.test.ts` 共 36 项通过，覆盖原工单归属、动作、访客暂停和恢复，以及 CSP 与同源约束。
- 在独立工作树的生产构建上，用 Chromium 实测同源 `/` 与 `/agent`。坐席无会话时可回顾客页，领取后刷新显示无单。顾客建单后坐席刷新看到同编号的待接单工单，接单后顾客手动刷新看到处理中。确认结单后刷新，两端均显示已结束，坐席历史只读。再建一单并由顾客撤回，坐席刷新核对撤回原因。
- `tests/agent.web.test.tsx` 和 `tests/app.web.test.tsx` 记录从页面入口到状态反馈的红绿测试。README 的模拟人工交接章节可依此重新演示两页操作。
- 独立工作树通过 `pnpm typecheck`、`pnpm build`、`pnpm smoke` 和 `openspec validate add-human-support-chat --strict`。全量 `pnpm test --reporter=dot` 通过 1,117 项，默认跳过 2 项 Redis 集成测试。
- 交付提交 `c5aa5c19976fd85a2957d16a10de4739198056b4` 已读回远端功能分支及任务勾选，GitHub #88 已确认以 `COMPLETED` 关闭，随后放行 #89。
- 对该提交的 GitHub 草稿 PR 构建、测试、受限容器冒烟和固定政策回归均成功。 [GitHub CI](https://github.com/jimchou-h/shopcare-agent/actions/runs/48969462010/job/150616706573)

### #89 实时状态与人工消息

- `tests/handoff-chat.api.test.ts` 从真实 HTTP/SSE 入口核对快照、空坐席订阅之后建单、接单前权限、两角色收发、幂等、越界与来源拒绝、过期关流和服务关闭。分流、模型、检索、MCP 计数均为零，原售后数据无需随人工消息写入。页面红绿回归见 `tests/handoff-chat.web.test.tsx`、`tests/agent.web.test.tsx` 和 `tests/app.web.test.tsx`。
- 在独立工作树的生产构建运行真实同源双标签页。空坐席自动收到建单，顾客无需刷新即可见接单与终止。待接单时两端输入禁用，接单后发送的带标签文本以纯文本显示且合成手机号已掩码。顾客和坐席各发一条，双方按同一顺序各看到一次。终止后坐席消息可读，顾客输入自动回到助手。
- 独立工作树的类型检查、生产构建和 OpenSpec 严格校验通过，8 个相关测试文件共 82 项通过。交付候选使用 Node 24.9.0 和 pnpm 10.28.2。本轮真实浏览器使用预置模型，真实模型结果由独立评测流程记录。
- 交付提交 `93d90b68ba0e50baa79c8af799b9464459495cf5` 已读回远端功能分支及任务勾选，GitHub #89 已确认以 `COMPLETED` 关闭，随后放行 #90 和 #91。
- GitHub 已通过该提交的 Linux 测试、容器冒烟和固定政策回归。 [GitHub CI](https://github.com/jimchou-h/shopcare-agent/actions/runs/48970499527/job/150619966300)

### #90 断线恢复、历史回读与旧卷兼容

- `tests/handoff-chat.api.test.ts` 从真实入口覆盖历史读权和分页、快照订阅交界、断线及重启补发、`Last-Event-ID` 优先、无效游标重读、v9 卷迁移及重复启动和过期会话级联清理。服务端类型检查及四份定向 API 回归共 88 项通过。
- `tests/handoff-history.web.test.tsx` 与 `tests/handoff-message-scroll.web.test.tsx` 共 6 项通过。覆盖加载较早页、重试、过期后清空和历史阅读位置。打开旧工单后无需等到滚动事件才停止跟随，读取较早消息的操作也触发同一规则。
- 生产构建的 Chromium 双标签页验证工单 A 结单、B 建立，再刷新顾客页。坐席在 B 收发，顾客可在原对话打开 A 的只读消息和结束原因。查阅 A 时，B 的新回复到达且会话滚动位置保持 `0 px`。点击「跳到最新消息」后抵达底部 `391 px`。同一构建通过完整生产冒烟。
- 独立工作树完成类型检查、OpenSpec 严格校验及交接相关的 56 项定向测试。

### #91 退出人工并接续办理

- `tests/handoff-intent.api.test.ts` 共 34 项通过。新增入口屏障控制两请求的提交次序，分别观察已保存消息排在结束事件前和终止后拒绝新消息。交接开始前已在途的 AI 流正常结束。交接打开后，新 HTTP 与 SSE 请求返回工单状态，模型请求次数保持一轮。原换货、改址、已过期摘要与单独确认继续走原契约。
- `tests/handoff-exit.web.test.tsx` 的红绿覆盖输入切换、已发送与待发送文本、主动带入、较早消息先于结束回执、结单中在途 AI 的取消入口和坐席只读。带入人工草稿时以新段追加到原 AI 草稿。发送结果不确定时以原幂等标识核对，成功回读的原消息不作为草稿提交。
- 独立工作树通过类型检查、生产构建、OpenSpec 校验和 74 项定向回归。在预置模式的真实浏览器用同源双标签创建工单并结单，顾客马上看到「发给 AI」。带入草稿只改变输入框，随后单独发送得到政策答复。换货恢复了质量问题原因和商品状态申报，顾客撤回后也可恢复原改址摘要，页面仍显示独立的「确认提交」操作。过期摘要和资格变化由 HTTP 回归覆盖。
- 交付提交 `63d3eaee9087247ca377006d20b6d53a6fe1b9e1` 已读回远端功能分支及任务勾选，GitHub #91 已确认以 `COMPLETED` 关闭。

## 独立留出集准备

独立评测方已冻结 `human-support-chat/v001`。24 案涵盖双页状态、人工收发、消息与结单顺序、恢复、会话隔离、脱敏及售后接续。候选须通过全部 24 案，基线 `600e5729d07322bf252d76ce092862f5f9ee8869` 须通过其中 6 项旧行为回归。题集 SHA-256 `8acd65ef336bceb841efc37e9bc3428cbcde043652bac1d6560ca7f1795c4fad`，判分 SHA-256 `f8169f52c99682d6d95f049b25d77044c43a09c1fdf158ef450a4e8978dfa002`。既有统一留出集继续使用原冻结版本。

基线隔离源码快照经真实回环 HTTP/SSE 和 Chromium 验证，使用独立 SQLite、受控时钟与模型流替身。保留行为通过 6/6，失败与未验证均为 0。原始观察由独立评测方私下保管，候选待复验。
