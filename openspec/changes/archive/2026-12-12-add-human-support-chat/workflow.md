# 开发流程记录

## 范围与任务确认

2026-12-12，用户在本 Change 的文档审查会话中回复「1、同意 / 2、同意 / 3、同意」，确认以下口径。

1. 顾客在同一有效会话内刷新后可回读旧工单的人工消息，即使已建立新工单。坐席默认展示当前或最近一张工单。
2. 人工建单后暂停新的 AI 请求。已经开始的回复沿用现有完成与取消机制。
3. 1.1 用生产环境直达、接单、结单及手动刷新独立验收，2.1 交付跨标签页状态同步和双向消息，2.2 与 3.1 依赖 2.1。

确认后的范围见[提案](proposal.md)、[行为规格](specs/support-handoff/spec.md)与[任务](tasks.md)。每票测试观察点列在对应任务下，发布后的分诊放行与测试边界确认在此登记。

## 旧行为基线

2026-12-12，在 `600e572` 的当前工作区以 Node 24.9.0、pnpm 10.28.2 运行 6 个相关测试文件，共 84 项通过（去重）。[基础交接的归档验收](../2026-12-12-add-support-handoff/verification.md)提供原版本的浏览器和独立留出集证据。

| 任务 | 从公开入口保留的旧行为 | 可复跑证据 |
| --- | --- | --- |
| 1.1 | 同源页面访问、工单读取与动作应用访客归属、来源校验及 CSP。坐席界面从顾客页移到独立页面。 | `tests/handoff-intent.api.test.ts`、`tests/app.web.test.tsx`、`tests/csp.api.test.ts`、`tests/deployment-origin.api.test.ts` |
| 2.1 | 旧聊天 HTTP/SSE 在开放工单期间继续返回工单状态，保留请求护栏。人工文字使用已知脱敏能力。 | `tests/handoff-intent.api.test.ts`、`tests/chat-redaction.api.test.ts`、`tests/chat-redaction.web.test.tsx` |
| 2.2 | 旧工单持久化记录在刷新和重启后可读，过期会话无法取回工单。 | `tests/handoff-intent.api.test.ts`。候选阶段补旧卷迁移、实际 SSE 断线及历史回读。 |
| 3.1 | 工单终止竞态只允许一个状态迁移，恢复原步骤经过资格、摘要与独立确认。 | `tests/handoff-intent.api.test.ts`、`tests/app.web.test.tsx` |

## 工单与分诊

2026-12-12，四张工单按已确认的切片交付，进度 4/4。已回读验收条目和 GitHub 依赖关系。第二轮发现的跨工单反馈已修复并通过独立复验。 [草稿 PR #92](https://github.com/jimchou-h/shopcare-agent/pull/92)

| 任务 | 工单 | 前置任务 | 状态 |
| --- | --- | --- | --- |
| 1.1 | [#88 独立坐席页](https://github.com/jimchou-h/shopcare-agent/issues/88) | 基础交接已归档 | 已推送并关闭 |
| 2.1 | [#89 实时状态和双向收发](https://github.com/jimchou-h/shopcare-agent/issues/89) | #88 | 修复已推送、复验通过，已关闭 |
| 2.2 | [#90 断线恢复与历史回读](https://github.com/jimchou-h/shopcare-agent/issues/90) | #89 | 已推送并关闭 |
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
- 交付提交 `8f160fcee406a13ffc374fcb794e0f2124ec3d43` 已读回远端功能分支及四项任务勾选，GitHub #90 已确认以 `COMPLETED` 关闭。

### #91 退出人工并接续办理

- `tests/handoff-intent.api.test.ts` 共 34 项通过。新增入口屏障控制两请求的提交次序，分别观察已保存消息排在结束事件前和终止后拒绝新消息。交接开始前已在途的 AI 流正常结束。交接打开后，新 HTTP 与 SSE 请求返回工单状态，模型请求次数保持一轮。原换货、改址、已过期摘要与单独确认继续走原契约。
- `tests/handoff-exit.web.test.tsx` 的红绿覆盖输入切换、已发送与待发送文本、主动带入、较早消息先于结束回执、结单中在途 AI 的取消入口和坐席只读。带入人工草稿时以新段追加到原 AI 草稿。发送结果不确定时以原幂等标识核对，成功回读的原消息不作为草稿提交。
- 独立工作树通过类型检查、生产构建、OpenSpec 校验和 74 项定向回归。在预置模式的真实浏览器用同源双标签创建工单并结单，顾客马上看到「发给 AI」。带入草稿只改变输入框，随后单独发送得到政策答复。换货恢复了质量问题原因和商品状态申报，顾客撤回后也可恢复原改址摘要，页面仍显示独立的「确认提交」操作。过期摘要和资格变化由 HTTP 回归覆盖。
- 交付提交 `63d3eaee9087247ca377006d20b6d53a6fe1b9e1` 已读回远端功能分支及任务勾选，GitHub #91 已确认以 `COMPLETED` 关闭。

## 独立留出集准备

独立评测方已冻结 `human-support-chat/v001`。24 案涵盖双页状态、人工收发、消息与结单顺序、恢复、会话隔离、脱敏及售后接续。候选须通过全部 24 案，基线 `600e5729d07322bf252d76ce092862f5f9ee8869` 须通过其中 6 项旧行为回归。题集 SHA-256 `8acd65ef336bceb841efc37e9bc3428cbcde043652bac1d6560ca7f1795c4fad`，判分 SHA-256 `f8169f52c99682d6d95f049b25d77044c43a09c1fdf158ef450a4e8978dfa002`。既有统一留出集继续使用原冻结版本。

基线隔离源码快照经真实回环 HTTP/SSE 和 Chromium 验证，使用独立 SQLite、受控时钟与模型流替身。保留行为通过 6/6，失败与未验证均为 0。原始观察由独立评测方私下保管，候选待复验。

## 整体候选

代码候选为 `8f160fcee406a13ffc374fcb794e0f2124ec3d43`。两轮独立验收以该版本的行为规格、构建和任务为依据。

候选在独立工作树通过 `pnpm typecheck`、`pnpm build`、`pnpm smoke`、`openspec validate add-human-support-chat --strict`。`pnpm test --reporter=dot --maxWorkers=6` 通过 1,145 项，默认跳过 2 项 Redis 集成测试。OpenSpec 回读确认四项任务均已完成，三项需求共十六个场景。

候选的行为规格 Git blob 为 `27a811faf7e990b2e549c398d18af36910796199`，设计为 `cb1103aa99975fe98281657c0cac64d8315f8b88`，任务为 `f214f0617ce9a991f3d7718b84751941f73016e0`。远端 Linux 验证、Docker 构建、受限部署冒烟和固定政策回归通过。 [GitHub CI](https://github.com/jimchou-h/shopcare-agent/actions/runs/48972476249/job/150626220662)

## 第一轮独立规格验收

独立评测者在固定候选上实测 `human-support-chat/v001` 24/24 通过，既有 `support-handoff/v001` 状态回归 6/6 通过。使用真实回环 HTTP/SSE、生产构建的 Chromium、独立 SQLite 和可控模型替身。生产直达和 CSP 场景使用仓库支持的预置运行配置复验通过。独立评测覆盖两角色操作、线程状态与消息顺序、旧卷和新工单、输入去向、脱敏与零模型/售后操作。完整题目与观测留在私有评测目录。

本地新增题组评分摘要 SHA-256 `6a74fea267c3224b48c77897cc9e94c9572a4db2551988a287774329364b629e`，既有状态组摘要 `725742e46510d8c49023c2f6f810300c913a96b6e160bc800998bca882cd243c`。补充实测通过 5/5，包含独立生产进程重启、独立访客界面、窄屏坐席、普通日志边界和零检索观测。

真实模型组启动前的自动审批要求两组私有合成留出集获得明确外发授权。2026-12-12，用户回复「授权本次发送这两组合成题」，授权本次仅向 DeepSeek 与硅基流动官方接口发送 `after-sales-routing/v001` 和 `support-handoff/v001` 的合成输入。原始结果保存在本地私有评测目录。

真实模型的 `support-handoff/v001` 语义组通过 30/30，分类 30 次，生成 3 次，候选端到端 P95 为 1,393 ms。同一冻结口径的等价基线 P95 为 1,656 ms。基线保留既有运行记录，独立评测方核对了基线运行代码、语料、脚本和锁文件。

真实模型的 `after-sales-routing/v001` 使用 DeepSeek Chat、`rrf-rerank` 和语料 `2026-12-02.1`。分类前分流开关关闭与开启各 48 轮成对复测，冻结判分均通过。分类为 38/32 次，生成均为 26 次，误分流均为 0，出处两组均为 31/31。候选 P95 为 2,274/2,265 ms，历史等价基线为 1,783/1,748 ms，本轮分别多 491/517 ms。冻结规则把 P95 作为观测指标。聚合 SHA-256 `6015399defe6e54e38e2a886ab2821b351a20ba5413eaa9f6427c0edb266494a`。

## OpenSpec 实现核查

| 需求 | 行为入口 | 对照证据 |
| --- | --- | --- |
| 已接单工单支持双向人工消息 | 访客快照、消息路由、工单事件和分页历史。[服务端路由](../../../../src/server/chat/handoff-conversation-route.ts) · [事务存储](../../../../src/server/chat/handoff-conversation-store.ts) | `handoff-chat.api.test.ts`、`handoff-chat.web.test.tsx`、`handoff-history.web.test.tsx`、`handoff-message-scroll.web.test.tsx` 和 #89、#90 生产双页实测 |
| 模拟坐席可接单并结束交接 | 生产同源页面、模拟坐席和工单动作。[生产入口](../../../../src/server/index.ts) · [坐席页](../../../../src/web/handoff/agent-page.tsx) · [工单动作](../../../../src/server/chat/handoff-route.ts) | `agent.web.test.tsx`、`handoff-intent.api.test.ts` 和 #88 生产双页实测 |
| 顾客可从交接返回原售后流程 | 顾客收件方、人工草稿、聊天暂停和原流程接续。[顾客页](../../../../src/web/App.tsx) · [人工输入](../../../../src/web/handoff/handoff-composer.tsx) · [聊天暂停](../../../../src/server/chat/handoff-pause.ts) | `handoff-exit.web.test.tsx`、`handoff-intent.api.test.ts` 和 #91 换货、改址生产双页实测 |

实现采用同源 HTTP 提交、独立 SSE 订阅和 SQLite 事务内的消息及事件写入。顾客历史按已结束工单分页读取，坐席工作台默认当前或最近一张工单。确认与写操作沿用原服务端资格校验。

## 第二轮独立对抗验收

在候选 `8f160fc` 的真实浏览器中，坐席接单 A，顾客撤回 A 并立刻建立 B。坐席工作台正确切到待接单的 B，但同一画面仍显示 A 的「模拟坐席已接单」提示。该提示与 B 的权威状态矛盾，已重开 #89 并撤销对应任务勾选，修复后复验两端反馈及晚到动作回执。

初次浏览器对抗路径同时验证了 A 的结单确认随顾客撤回关闭、A 的草稿留在旧单、B 可独立接单和收发、顾客可读 A 并回到 B 的最新消息，以及结单后旧政策问答仍可使用。浏览器设备工具存在缩放干扰，另外用 Chromium `375×667` 视口和 DPR 2 做了几何复核。空单和长消息的页面滚动宽度均为 `375 px`，确认和取消按钮完整，两个按钮均通过真实点击。桌面 `1280×900` 也通过布局核对。

修复候选 `26fed7e1f35f91edf5f7d2db1cc3fbc6ebc05eb5` 将顾客和坐席的动作反馈绑定到发起工单。坐席的接单成功提示还要求该单处于处理中。顾客用例以及坐席切单、迟到 HTTP 200/409/503 四个用例均先失败再通过。修复的生产前端构建和同一后端上的完整冒烟通过，第一轮真实模型评测的运行边界适用于该前端修复。

## 最终复验

第二轮验收者在 `26fed7e` 的生产构建及真实本机订单工具上复测。坐席正常结单后建立新单，或顾客撤回后建立新单，反馈均限定在当前工单。旧弹窗消失，旧草稿留在原工单，新单输入为空。窄窗下长消息和详情自然换行，取消后保持处理中，确认后两端同步结束。顾客随后得到有出处的政策答复。另以合成订单验证原换货步骤恢复、商品申报及单独确认；建立下一单后，顾客页不会继续展示原单反馈。

本轮的类型检查、OpenSpec 严格校验及 52 项受影响 Web 回归通过。相较首轮，运行代码差异为顾客与坐席组件的反馈绑定，两份关联测试补齐回归。服务端行为、模型评测配置和冻结题组的边界沿用首轮证据。供人工验收的代码版本为 `26fed7e1f35f91edf5f7d2db1cc3fbc6ebc05eb5`，行为规格 Git blob 为 `27a811faf7e990b2e549c398d18af36910796199`。

最终全量 `pnpm test --reporter=dot --maxWorkers=6` 通过 1,150 项，默认跳过 2 项 Redis 集成测试。

## 人工签收与归档

2026-12-12，用户在本会话试用本地预置演示后回复「可以，验收通过吧」，确认最终候选 `26fed7e1f35f91edf5f7d2db1cc3fbc6ebc05eb5`。签收对应本文两轮验收及最终复验，对应[行为规格快照](specs/support-handoff/spec.md)的 Git blob 为 `27a811faf7e990b2e549c398d18af36910796199`。本地试用使用端口 5175。

归档前核对 4/4 项任务及 GitHub #88–#91 关闭状态。活动变更与同步后的主规格均通过 OpenSpec 严格校验。[主规格](../../../specs/support-handoff/spec.md)新增 1 项要求、更新 2 项要求，同步后共 4 项要求、20 个场景。
