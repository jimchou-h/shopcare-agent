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

2026-12-12，四张工单按已确认的切片发布。已回读开放状态、`needs-triage` 标签、验收条目和 GitHub 依赖关系。交付进度 0/4。

| 任务 | 工单 | 前置任务 | 拟分诊 |
| --- | --- | --- | --- |
| 1.1 | [#88 独立坐席页](https://github.com/jimchou-h/shopcare-agent/issues/88) | 基础交接已归档 | 放行后标为 `ready-for-agent` |
| 2.1 | [#89 实时状态和双向收发](https://github.com/jimchou-h/shopcare-agent/issues/89) | #88 | 保持 `needs-triage`，依赖交付后由 Agent 开发 |
| 2.2 | [#90 断线恢复与历史回读](https://github.com/jimchou-h/shopcare-agent/issues/90) | #89 | 保持 `needs-triage`，依赖交付后由 Agent 开发 |
| 3.1 | [#91 回到 AI 与售后接续](https://github.com/jimchou-h/shopcare-agent/issues/91) | #89 | 保持 `needs-triage`，依赖交付后由 Agent 开发 |

2026-12-12，用户在看到上表后回复「放行」，确认分诊和[任务中列出的公开验证边界](tasks.md)。#88 已回读为 `ready-for-agent`，其余工单按依赖顺序推进。开发由 Agent 按票执行，整合后由独立验收方跑两轮验收和统一留出集，最终候选交用户确认。

## 单票验证

### #88 生产环境直达坐席页

- 同一本机构建配置使用无 Key 预置问答、临时 SQLite 和真实回环订单工具服务。加入 `pnpm smoke` 的 `/agent` 检查后，基线响应为 `404`。生产入口注册同一个 CSP 页面处理器后，直达与刷新均返回 `200`，两次 HTML 的 nonce 各自与响应头一致且互不相同。原冒烟用例同时通过。
- `pnpm test tests/handoff-intent.api.test.ts tests/csp.api.test.ts tests/deployment-origin.api.test.ts` 共 36 项通过，覆盖原工单归属、动作、访客暂停和恢复，以及 CSP 与同源约束。
- 在独立工作树的生产构建上，用 Chromium 实测同源 `/` 与 `/agent`。坐席无会话时可回顾客页，领取后刷新显示无单。顾客建单后坐席刷新看到同编号的待接单工单，接单后顾客手动刷新看到处理中。确认结单后刷新，两端均显示已结束，坐席历史只读。再建一单并由顾客撤回，坐席刷新核对撤回原因。
- `tests/agent.web.test.tsx` 和 `tests/app.web.test.tsx` 记录从页面入口到状态反馈的红绿测试。README 的模拟人工交接章节可依此重新演示两页操作。
- 独立工作树通过 `pnpm typecheck`、`pnpm build`、`pnpm smoke` 和 `openspec validate add-human-support-chat --strict`。全量 `pnpm test --reporter=dot` 通过 1,117 项，默认跳过 2 项 Redis 集成测试。

## 独立留出集准备

独立评测方已冻结 `human-support-chat/v001`。24 案涵盖双页状态、人工收发、消息与结单顺序、恢复、会话隔离、脱敏及售后接续。候选须通过全部 24 案，基线 `600e5729d07322bf252d76ce092862f5f9ee8869` 须通过其中 6 项旧行为回归。题集 SHA-256 `8acd65ef336bceb841efc37e9bc3428cbcde043652bac1d6560ca7f1795c4fad`，判分 SHA-256 `f8169f52c99682d6d95f049b25d77044c43a09c1fdf158ef450a4e8978dfa002`。既有统一留出集继续使用原冻结版本。
