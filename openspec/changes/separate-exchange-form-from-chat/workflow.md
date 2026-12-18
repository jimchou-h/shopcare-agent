# separate-exchange-form-from-chat 流程记录

## 2026-12-17 · 同步重构后的代码入口

- 用户要求「先同步重构后的代码入口」。核对 `refactor-shopcare-structure-and-navigation`（候选 `f78790b` 已验收）后的实际目录：共用问答处理在 `src/server/chat/handle-chat-request.ts`（`route.ts` 仅注册 JSON 入口，SSE 单独注册），换货步骤卡在 `src/web/exchange/exchange-flow-message.tsx`（由 `src/web/chat/customer-chat.tsx` 渲染）。更新 [design.md](design.md#context) 的导航链接指向现行入口，其余链接逐一校验可达。严格校验 `openspec validate separate-exchange-form-from-chat --strict` 通过。
- 当前基线 HEAD `062069d`（main）。工作区既有的 `AGENTS.md`、`CONTEXT.md`、`README.md`、`openspec/product-scope.md`、`openspec/roadmap.md` 未提交改动及所有 `??` 未跟踪目录属此前工作流迁移与并行评测 Change，保留且不并入本 Change；不新建分支。

## 2026-12-17 · 范围、粒度与开工授权

- **依据**　用户原话「按最新 unified-dev-workflow 开发 separate-exchange-form-from-chat，先同步重构后的代码入口，按 tasks.md 的 L3 执行安排推进。使用当前 main 分支，不新建分支，不混入其他 Change 的改动。严格遵循结构化表单与自然语言聊天分离的设计，不通过追加正则覆盖长尾语义。注意旧卡失效、草稿保留、重复提交和确认撤销。按流程完成测试、浏览器验证及独立验收。」随后「请继续完成未完成的任务。」
- **分级**　L3：换货说明属于本人数据，返回修改会撤销确认并影响交易写入，按票执行。当前 HEAD `062069d` 为基线，main 上推进，不新建分支。
- **范围与粒度**　确认现 proposal、两份 delta spec、design 与 [tasks.md](tasks.md) 的七项任务（1.1、1.2、2.1、2.2、2.3、2.4、3.1）。[tasks.md 的执行安排](tasks.md#workflow-follow-up)已一次列明票面、依赖、分工、浏览器范围与授权动作，用户明确「按 L3 执行安排推进」并「按流程完成测试、浏览器验证及独立验收」，据此沿用该安排，不再重复确认。
- **设计边界**　结构化表单与自然语言聊天分离：卡片说明只作换货字段、零分类零生成；聊天框保留表达新诉求能力，整句一次分类，不追加正则覆盖长尾语义。必验旧卡失效、草稿保留、重复提交与确认撤销。
- **浏览器实测范围**　顾客页桌面：双草稿、插问后接续、旧卡只读、返回修改与重复提交；窄屏：表单键盘操作与最新卡定位；双标签页：迟到动作。其余用接口与组件测试覆盖。两轮和修复复验共用此范围。
- **验收**　1.1–2.4 按票 TDD 交付，3.1 集中核对全量检查与独立留出评测。两名未参与开发者依次做规格验收和对抗性验收，修复后在最终候选复验。3.1 保留零容忍条件。最终签收交用户，本次不自动归档。

## 2026-12-17 · 发布执行票与 triage 放行

- 在 `jimchou-h/shopcare-agent` 发布七张票，均以 `needs-triage` 创建：`1.1` #137、`1.2` #138、`2.1` #139、`2.2` #140、`2.3` #141、`2.4` #142、`3.1` #143。票面复制已确认的目标、AC、依赖与验证命令。
- 按 [tasks.md 执行安排](tasks.md#workflow-follow-up)的依赖与放行记录：`#137`(1.1) 与 `#139`(2.1) 无依赖，标 `ready-for-agent`；`#138`(1.2) 待 #137；`#140`(2.2) 待 #138 与 #139；`#141`(2.3) 待 #139 与 #140；`#142`(2.4) 待 #140；`#143`(3.1) 待 #137/#138/#139/#140/#141/#142。依赖满足后沿用本记录放行，不再重复确认。
- 分工：开发 Agent 处理 1.1–2.4；3.1 由独立评测方保管题集并执行对照。付费模型评测需另行预算授权，暂缓时标明未验项。

## 2026-12-17 · 交付 2.1（#139，提交 `fd963d2`）

- 交付：`reasonNote` 贯通原因→摘要→申请→回执→再次查单；200 Unicode 码点上限（超限提示修改、不截断），空白按未填，写入前用 `containsSensitiveInfo` 拦截手机号/身份证/邮箱/地址/单号且不回显原文。v14 迁移对三表加可空列并逐表幂等，兼容「回滚只删迁移记录却保留列」的旧数据卷。历史 NULL 行不生成说明字段。说明不入分类、检索、缓存、咨询记忆、工单、坐席、日志与追踪。
- 口径收敛：`question` + 换货动作同传一律 `invalid_request`（页面本就只单独提交其中之一）。据此更新 `tests/intent-routing-adversarial.test.ts` 的旧断言，并验证纯动作仍可推进、混传不改进度。design.md 第 2 节与规格一致。
- 证据：`pnpm typecheck` 通过；exchange-chat.api + exchange-persistence 134/134；相邻 exchange/intent-routing-release/flow-switch 227/227；intent-routing-adversarial 25/25。
- `#137`(1.1) 保持 `ready-for-agent`；`#139` 已关。

## 2026-12-17 · 交付 1.1（#137，提交待记）

- 交付：`isStepAnswer` 改为按服务端真实步骤判断（`reason`/`declaration`/`confirmation`），删除「非疑问且非政策词即补答」的兜底；只放行整句控制指令、当前字段明确选项和有限验证过的疑问/冲突变体，未增加退货排除词。入口从 `findFlow().step` 读取步骤传入。政策插问、退货、转人工等新诉求由整句一次分类分流，原步骤进度保留；分类期间跨页取消重开时迟到结果不替换新卡。
- 旧用例口径更正：原依赖被删兜底的陈述句改为 deepseek+分类器判 exchange 后重问（断言分类一次），「齐全 不齐全」冲突变体改到申报步骤按零分类重问覆盖。两条旧测试语义随规格调整，非掩盖回归。
- 证据：`pnpm typecheck` 通过；intent-routing-release/exchange-chat.api/intent-routing-adversarial/flow-switch/exchange-flow 5 文件 238/238 通过；HTTP 与 SSE 三阶段退货/政策/明确选项均已覆盖。
- `#138`(1.2) 依赖满足，按放行记录标 `ready-for-agent`。1.1 实际提交为 `ea75a15`。

## 2026-12-17 · 交付 1.2（#138，提交待记）

- 交付：换货专属 `resumeOwnFlow` 在开始/恢复分支前拦截本人同单进度——已提交回原回执、有效摘要复用原标识与原截止时间（不续期）、原因/申报步骤轮换标识并带服务端权威的 `replacesInteractionId`；肯定续办表达才轮换，否定句保留标识。分类迟到且办理已被另一页重开时只展示当前步骤、不替换新卡。旧预览入口遇同单聊天进度返回 `active_flow_in_progress`，不覆盖摘要；无进度时保留原契约。页面按 `replacesInteractionId` 与同标识重问把旧卡设为只读，最新卡唯一可操作（草稿迁移留 2.2）。退货/改地址未动。
- 旧用例口径：拆分「重新发起换货后旧摘要无法提交」为「重复诉求沿用」（同一确认标识）与「取消重办作废」（旧确认 superseded）；追踪测试的重开前提改为先明确取消再发起。均保留旧摘要不可误交保护。
- 证据：`pnpm typecheck` 通过；8 文件 295 项通过（含 exchange-chat.web、flow-switch、support-tracing）。
- `#140`(2.2) 依赖 1.2 与 2.1 均满足，按放行记录标 `ready-for-agent`。1.2 实际提交为 `425a97a`。

## 2026-12-17 · 交付 2.2（#140，提交待记）

- 交付：原因卡「其他原因」就地展开选填说明框，回车/IME 不误发聊天、展开零请求、留空可继续；质量问题一步提交且不携带说明。说明草稿与聊天框草稿各自独立、插问不清空；按 `replacesInteractionId` 在同页同订单同一步 A→B 只迁移一次，取消/重开不带入。步骤切换后的旧卡按 orderId 最后一步只读。摘要/申报/回执按纯文本显示说明，空值不生成行。慢速 SSE 在途禁二次发送但保留编辑，字段校验失败在原卡提示、不重放被拒原文。
- 范围说明：服务端仅在同一步恢复轮换标识时返回 `replacesInteractionId`，步骤推进不返回；草稿迁移据此只在同一步生效，符合 design.md 第 5 节。窄屏键盘与最新卡定位为 jsdom 组件测试，真实浏览器实测留 3.1 与独立验收按 workflow.md 范围执行。
- 证据：`pnpm typecheck` 通过；exchange-chat.web/exchange.web/exchange-chat.api/flow-switch 4 文件 185 项通过。
- `#141`(2.3)、`#142`(2.4) 依赖满足，按放行记录标 `ready-for-agent`。2.2 实际提交为 `4b6cabe`。

## 2026-12-17/18 · 交付 2.4（#142，提交待记）

- 交付：新增 `exchange_edit_reason` 动作，申报卡带 `interactionId`、有效摘要带 `confirmationId`，严格二选一、不带新原因/说明/申报、零分类零生成。运行器加通用钩子 `allowsActionWhileSuspended`/`matchesAction`（不含换货专属逻辑），使撤销类动作能穿过确认挂起态。仓储 `editReason` 在单一写事务内核对归属/步骤/标识/摘要有效期/人工状态/未提交条件，作废旧摘要、撤销下游申报、清除说明、切回原因步骤并轮换标识；确认先成功或人工接管均不能重开。退回后原原因不自动带入，顾客重选原因再申报并重算运费。
- 交付测试中修正两处测试自身错误（非实现回退）：申报卡修改的展示气泡断言按既有动作标签行为校正；并发测试退回后补回「重新选原因」步骤（设计 §6 要求原原因不自动带入）。
- 证据：`pnpm typecheck` 通过；8 文件 263 项通过（含两种并发先后顺序、旧确认不得写入、运费重算、说明清除）。
- `#141`(2.3) 仍开放。2.4 实际提交为 `1130e41`。

## 2026-12-17/18 · 交付 2.3（#141，提交待记）

- 新实现：失败重试按点击的消息 id 绑定，严格复用发送时保存的原动作/说明/标识，不读最新草稿、不换标识；HTTP/SSE 的 `invalid_request` 标记为已知失效，关闭重试入口（字段错误仍只在原卡修正）。人工接管期间步骤、说明框、摘要确认/修改/重试全部暂停，撤回/结单后恢复。
- 已由既有实现满足，仅补回归断言：旧标识/跨访客/迟到/过期不改写说明；确认中断/并发/重建后只有一笔带说明申请；合成说明不进入模型、工具、缓存、焦点、工单、坐席、日志与追踪；订单过期级联删除说明；接单/撤回/结单与失效摘要不可提交。
- 证据：`pnpm typecheck` 通过；7 文件 235 项通过。
- 六个开发票 1.1–2.4 全部交付。进入 3.1 整合检查与验收。2.3 实际提交为 `46032f2`。

## 2026-12-18 · 交付 3.1（#143，提交待记）

- 交付：`verification.md` 在对照前冻结候选 `46032f2`、六条样本、通过条件与受控 P95 预算 2000ms；同一句「帮我申请退货」两路径对照（卡片零分类零生成仅作字段；聊天三阶段各分类一次、互斥提示、进度保留、申请 0）。受控 P95（40 样本）卡片≈3.9ms、聊天≈1.7ms，非真实模型。跨步骤可操作卡片 reason/declaration/confirmation=1、submitted/paused=0；三项零容忍（替代卡误写、重复提交、撤销确认成功）均 0。真实模型与独立留出集因未授权预算记未验证/暂缓。
- 新增证据：`tests/exchange-form-vs-chat.verification.test.ts`（9 项）、`tests/exchange-form-vs-chat.verification.web.test.tsx`（6 项），15/15 通过。
- 整合检查：`pnpm typecheck` 通过；`pnpm build` 通过；`pnpm exec openspec validate separate-exchange-form-from-chat --strict` 通过；全量 `pnpm test` 1592 通过/2 失败/2 跳过——2 项失败为既有 `better-sqlite3` Node ABI 137↔127（promptfoo），与本 Change 无关。`pnpm check:structure` 仅因并行评测 Change 的未跟踪产物 `scripts/eval/promptfoo/verify-582b994.mjs` 漏登失败，按约定不登记、记已知例外。
- 七个执行票全部交付。进入两轮独立验收与浏览器实测。3.1 实际提交为 `81a3a2e`。

## 2026-12-18 · 两轮独立验收与 P2 修复（待记提交）

- **第一轮（按规格验收，独立非开发 Agent）**　重跑 15/15、9 文件 360/360、typecheck、openspec validate 全过；逐条 AC 有 HTTP/DB 证据，verification.md 数字可复现。判 PASS_WITH_NOTES。提出 P2：摘要过期后重复说「我要换货」仍返回带确认标识的摘要，页面确认可点、点击后才报 expired，与 design.md 第 6 节「禁用旧确认」不符。
- **第二轮（独立对抗验收，另一 Agent）**　独立选 trim/长度边界、草稿 A→B→C、跨访客回执三例，并补 SSE 混传、并发双确认与 edit/confirm 竞态，全部 PASS；确认第一轮 P2 未恶化，并指出 verification.web 测试用过期 expiresAt 断言「确认可操作=1」属平凡成立、掩盖 P2。判 PASS_WITH_NOTES。
- **P2 修复与复验**　服务端 `summaryFromFlow` 在过期时返回失效提示而非可提交摘要；页面 `ExchangeSummaryCard` 传入 `expiresAt` 并对过期卡禁用确认/返回修改、显示提示。把两处测试夹具的过期 expiresAt 改为未来以代表有效卡，新增 API 与页面两条回归断言过期卡不可操作。复验：typecheck 通过；4 文件 199 项、9 文件 208 项全过。verification.md 补记 expired 状态计数 0 与修复说明。
- **未验项（保留）**　真实浏览器桌面双草稿、窄屏键盘、双标签页迟到动作；真实模型语义/P95 与独立留出集（无预算授权）。本轮以接口与 jsdom 组件测试覆盖，记为「未验证，待人工验收」。
- **最终候选 `9764290` 复验**　P2 修复后一次复跑全部缺陷回归与受影响原 AC：typecheck、build、`openspec validate --strict` 通过；13 文件 407 项通过（含双入口对照、过期卡回归、三阶段退货分流、草稿迁移、幂等确认、返回修改两种并发、人工暂停、说明不外泄）。全部通过。
- 等待用户签收当前候选 `9764290`；签收前不自动归档。

## 2026-12-18 · 人工验收暂不通过，重开受影响票修复

- **用户结论**　候选 `9764290` 暂不通过。真实浏览器整页路径发现两项 P1 与两项待修复：历史卡片未随办理状态失效（摘要 2 张、返回修改 3 张、提交后仍 2 张）；聊天回复生成中仍能确认提交并写入申请；摘要过期后重复「我要换货」只得到过期提示，无法恢复到可执行步骤；已撤销/已消费摘要仍保留 `reason_note`。完整证据和复现步骤在 [`reports/local-verification/exchange-9764290-check/acceptance.md`](../../../reports/local-verification/exchange-9764290-check/acceptance.md)，用户明确「在当前 Change 内修复上述四项，不需要新增 Change，也不需要增加正则」，本轮只验收、未改业务代码。
- **根因与边界**　组件测试逐个渲染状态，未覆盖同一页面保留完整消息列表后的聚合卡片状态；摘要卡内部提交状态未回传页面，页面只按 `outcome=step` 与人工状态计算可读卡与锁。`summaryFromFlow` 对过期摘要只返回提示；存储层撤销/消费只写时间戳。修复须由页面统一按当前办理状态决定历史卡片权限，聊天在途与确认在途双向互斥，服务端提供可执行的过期恢复，并在对应写事务清空失效快照说明。仍不增加自然语言正则，不改分流口径。
- **重开与恢复待办**　按工作流重开受影响原票 `#138`(1.2)、`#139`(2.1)、`#140`(2.2)、`#141`(2.3)、`#142`(2.4)、`#143`(3.1)，保留 `ready-for-agent`；tasks.md 把六项恢复待办。1.1 的 20/20 独立分流结果保留有效，不重开 `#137`。四项缺陷按最小必要范围并行修复，共享文件与最终整合由主会话串行核对。
- **修复完成**　前端在 `customer-chat.tsx` 按整页消息推导六态生命周期，确认状态上报页面；卡片根节点带 `data-card-state`，旧卡只读，聊天与确认双向互斥且草稿可编辑。服务端在 `store.ts` 新增 `restartExpiredFlow` 单事务恢复过期办理，并在替换/发起/返回修改/取消/消费/不合资格路径清空失效摘要说明；`flow.ts` 对显式再发起返回原因步骤，过期提示带 `lifecycleReason`；共享 notice schema 只新增可选原因。摘要卡跨过有效期时自动重渲染禁用。
- **最终复验**　`pnpm typecheck`、`pnpm build`、`openspec validate --strict`、`pnpm check:structure` 均通过；14 文件 422/422 项定向回归通过；全量 `pnpm test` 1646 通过、2 失败、2 跳过（两项失败仍为既有 promptfoo `better-sqlite3` ABI 137↔127，与本 Change 无关）。Chrome 158 真实浏览器整页复验 25/25 通过，覆盖整页可操作卡数、返回修改、取消、继续换货、聊天/确认在途互斥、过期自动禁用与显式恢复、旧确认不可提交、说明清理；截图与 `results.json` 在 `reports/local-verification/exchange-fix-9764290/`。
- **票与候选**　六项重开票按交付证据关闭，tasks.md 恢复 7/7 完成。真实模型语义、线上 P95、独立留出集全量回归仍按未授权预算保留为未验证。最终代码候选 SHA 为 `9a0cd2d`（文档补充记录在其后的提交）；签收前不自动归档。

## 2026-12-18 · 复验新发现（历史失败消息重放，已修复待签收）

- **来源**　`reports/local-verification/review-9a0cd2d/acceptance.md` 判定暂缓签收：四项原问题已清除、独立离线三组 60/60，但新发现一处 P1——说明提交断网后换卡或取消，历史失败消息重试仍发旧 `interactionId`/`reasonNote`（旧动作请求 1→2）。服务端拦截，未造成重复申请或覆盖草稿，但违反旧卡失效契约。用户要求在当前 Change 修复后针对性复验，不新增 Change、不增加正则。
- **修复**　`src/web/chat/customer-chat.tsx` 用整页生命周期 `exchangeCardStates` 判定失败消息动作目标是否仍有效；换卡/取消/完成/过期后判失效。`failure-message.tsx` 对失效项显示提示并禁用重试，`use-chat.ts` 的 `retry()` 加可选守卫在点击时再次核对；结果未知且卡仍在时保留幂等重试，确认回包丢失仍走摘要卡原标识重试。
- **复验**　新增 4 项页面测试（两个失效分支 + 两项正对照）。受影响 web/API 定向 220/220；`pnpm typecheck`、`pnpm build`、`pnpm exec openspec validate --strict`、`pnpm check:structure`（226 文件）通过；全量 1666 通过、2 失败、2 跳过（2 项失败为并行评测 Change 的 promptfoo `better-sqlite3` ABI 137↔127）。Chrome 真实浏览器针对性复验 12/12，证据 `reports/local-verification/review-9a0cd2d-fix/`。
- **边界**　修复期间并行评测 Change 在 main 上新增 4 个提交（`457ef3c`..`f466f90`），仅触及评测文件，与本 Change 源码无交集；提交本修复时只暂存换货相关文件，不混入其改动。最终候选 SHA 为 `314cf19`；签收前不自动归档。

## 2026-12-18 · 人工签收与归档

- **人工签收**　用户在展示本 Change 交付效果与最新验收结论后明确选择「签收并归档」。签收对象为代码候选 `314cf19`（`ee5162a` 只回填文档 SHA，代码一致），规格快照为 `specs/support-intent-routing/spec.md`（sha256 `e4ba37d2bb3c606896ef511d3c81f196b4e25c5143c3e3c900b6f68b49b7da2a`）与 `specs/visitor-exchange-request/spec.md`（sha256 `8a57eb8226e890109e053d34b43eef48c46ab9e43d95108c35429534f6a73a9b`）。
- **验收依据**　两轮独立验收与人工复验的最终结论见 `reports/local-verification/review-ea24bcd/acceptance.md`（换货 Change 判「本轮无阻塞，可签收」，7/7 完整、OpenSpec 严格校验通过、整页复验通过）；此前四轮缺陷与复验记录见 verification.md 与 `reports/local-verification/exchange-fix-9764290/`、`review-9a0cd2d-fix/`。
- **接受的已知例外**　真实模型语义准确率、线上 P95/成本、独立留出集全量回归因无预算授权记为未验证；2 项全量测试失败为并行评测 Change 的 `better-sqlite3` Node ABI 137↔127，与本 Change 无关。用户签收时知悉这些例外。
- **归档前核对**　7/7 task 完成、#137–#143 全部关闭、无同名归档、change 状态 Complete、`openspec validate --strict` 通过；按归档步骤同步获批 delta 到主规格并严格校验，再移动 change 目录。归档后回读主规格与目录。
