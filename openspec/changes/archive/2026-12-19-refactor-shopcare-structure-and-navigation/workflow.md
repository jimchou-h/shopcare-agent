# refactor-shopcare-structure-and-navigation 流程记录

## 2026-12-19 · 人工签收与归档授权

用户确认「签收重构，一并归档推送」。签收依据为 `478b251` 的本地验收记录及其规格，九项任务完成，L2 无票。顾客页、坐席页和导航均已核验。Docker 阶段未验证，签收不包含部署。归档时只调整文档路径，使读者可以从归档定位当前政策入口和同批制品。

## 2026-12-17 · 重构验收通过

- **范围**　按用户要求单独验收本次 L2 等价重构，九项任务完成。基线为 `3c4cf70`，最后一次重构交付为 `fda1e0e`。复验时的 `356542e` 仅更新并行评测 Change 的规格。本次补齐 [README](../../../../README.md#文件职责索引) 内三条共享导航并记录结论。下文各轮待验、失败和未验证记录保留为历史。
- **维护者路径**　从首页能找到两种问答入口、焦点推导、政策取证、生成核验及对应回归。现行规格、进行中提案和历史归档分别有目录链接。新增登记 Promptfoo 的 `COMPARISON.md`、`comparison.ts` 和 `dataset/comparison-variants-v1.json`，未修改检查器或忽略范围。实际 `pnpm check:structure` 通过，215 个文件逐一对应。独立复核确认 12 个导航样例的退出码和诊断均符合预期。首次运行受沙箱限制，导航夹具无法初始化临时 Git 仓库。解除该环境限制后串行复跑 `tests/check-structure.test.ts` 与 `tests/concurrency-baseline.test.ts`，20/20 通过。
- **行为对照**　复用同一业务实现的独立验证。桌面和窄屏 A 路径的流式回复、编辑草稿、滚动、取消与重试均与旧版一致。桌面 B 路径完成查单、换货原因、人工双向消息、结单和恢复。旧卡片不能推进，最新卡片恢复正确订单和原因并生成摘要，未提交申请。向量索引三态、商品联合取证、有效与过期句柄的差异保持原样。公开开发集 preset 两版各 40/40，忽略耗时和 Trace ID 后逐题一致。
- **整合与限制**　类型检查、构建及 OpenSpec 严格校验通过。上轮全测 1468 项通过，2 项 Redis 集成跳过，1 项 Windows 商品目录重命名遇到 `EBUSY`，该文件与导航、并发用例串行复跑 33/33 通过。顾客与坐席实测、定向复验、整合检查的本地证据分别在 `reports/local-verification/` 下的 `refactor-19ebcbd-8bd14`、`refactor-f992c52-c6b12` 和 `dual-fda1e0e-6e274`。Docker 从 npm 下载依赖时连接重置，镜像与容器冒烟未验证。本结论仅覆盖本地等价重构，未部署，不包含评测工具的验收或发布结论。

## 本次执行方式

2026-12-17 用户确认迁移到分级工作流。保留起草记录和九项验收条件。本次只更新规划，未批准开工。

| 决定 | 本次安排 |
| --- | --- |
| 级别与跟踪 | L2 等价重构，保留业务判断、权限和状态时序。直接用 [tasks.md](tasks.md) 跟踪，默认不建 GitHub Issues |
| 一次方案确认 | 一并确认提案范围、九项任务、依赖与[浏览器 A、B 路径](tasks.md#workflow-follow-up)。无额外分诊关卡 |
| 并行边界 | 路由与前端可并行采集基线，独立文件可并行准备。保留任务整合顺序。共用入口、契约和文档由同一处整合，复核向量修复和换货规划的实际落地版本 |
| 验收 | 最终候选集中跑整合检查，一名独立验收者核对原验收条件和相邻回归，再提交人工签收。复验只补缺陷及受影响路径 |
| 评测 | 固定替身、公开开发集与自动化回归覆盖等价性。纯迁移不另跑留出集或付费模型。上线仍按发布基线执行 |

## 2026-12-17 · 范围与任务粒度确认，授权开工

- **依据**　用户原话「按最新版 unified-dev-workflow 开发 refactor-shopcare-structure-and-navigation。确认现有六阶段、九项任务及 A、B 两条浏览器验收路径。按 L2 等价重构执行，不额外拆 GitHub Issues，不新建分支。以最新 main（3c4cf70）为基线，更新已归档的向量预计算引用。严格保持现有业务行为、模型调用、检索策略、记忆和权限边界。保留其他未提交的改动，不混入换货表单 Change。分阶段提交，每项执行定向测试，最终统一全量检查和一次独立验收。不部署，完成后交给我验收。」
- **确认范围**　提案、六阶段九项任务、[A、B 两条浏览器路径](tasks.md#workflow-follow-up)按现稿通过；L2 无票路径，直接用 tasks.md 跟踪，不拆 GitHub Issues、不新建分支，在 main 上分阶段提交。
- **基线**　以 `3c4cf70` 为基线。该提交已归档政策向量预计算并同步检索、追踪与评测规格，工作区的 `AGENTS.md`、`CONTEXT.md`、`README.md`、`openspec/product-scope.md`、`openspec/roadmap.md` 的未提交改动属于此前工作流迁移，保留且不并入本 Change 的提交；`src/server/chat/route.ts` 的未提交差异仅为行尾换行，等价迁移时原样保留语义。换货表单 Change 为独立目录，不触碰。
- **开工前定向基线（3c4cf70 工作树）**　`chat-stream.api`、`chat-stream-tools.api`、`support-tracing.api`、`policy-vector-runtime`、`conversation-memory.api` 五文件 65 项通过。并发与索引专项在 1.1 前用同条件再固定。

## 2026-12-17 · 执行进度

- **1.1 已交付**　父版本 `3c4cf70`（工作树保留既有未提交文档改动）。`app.ts` 并列注册两个入口，`route.ts` 瘦身为仅 JSON 注册并保留原导出契约，新增 `chat/handle-chat-request.ts` 承载 `ChatRouteDeps`、`handleChatRequest` 与全部共用业务处理；`policyVectorIndex` 显式纳入依赖契约，SSE 仅从共用入口导入，两路由无运行时互相导入。迁移前后逐字比对 `runChatRequest` 与 `resolveIntent` 函数体一致。定向测试：chat.api、chat-stream.api、chat-stream-tools.api、support-tracing.api、policy-vector-runtime（新增 2 项两入口索引三态用例）、conversation-memory.api、intent-routing-release 共 7 文件 135 项通过。并发基线（2026-12-17 验收后据实校正，原记「插入空白会让焦点不提交」过于笼统）：先问 L1、在「那 Pro 呢」分类阶段设闸暂停、期间插入一条空白问题、放行后再追问配件——无插入或插入 JSON 空白时 Pro 焦点写入、配件回答 L1 Pro；插入 SSE 空白时 Pro 焦点未写入、配件回答 L1。根因是记忆读取时机：SSE 在写首帧前先解析上下文并推进代次，JSON 在校验请求体后才解析；空白问题经 schema trim 后不合法，两入口都返回 invalid_request。reset 头只取决于句柄能否核验：上述场景用的是**有效句柄**，故两端都不带 reset；只有**过期/未知句柄**时 SSE 才在首帧前写 `x-shopcare-context-state: reset`（JSON 先校验请求体，一律不写）。两版一致，属既有行为，重构原样保留，并以 `tests/concurrency-baseline.test.ts` 固定有效句柄的型号对照与过期句柄的错误帧对照；拒绝请求不写业务另沿用既有记忆测试。
- **1.2 已交付**　父版本 `69fce1e`。`resolve-intent.ts` 承载快路径+分类器+计划校验，只接收 `IntentDeps`；`conversation-focus.ts` 承载提示生成、焦点推导、按代次提交与按访客作废，只接收 `FocusDeps`。两模块不反向导入共用入口；入口保留分流顺序、状态重读、取消/失败时的焦点边界与调用回调。逐字比对 `resolveIntent`、`commitChatFocus` 函数体一致（仅签名改窄与导出）。调用顺序：入参解析→焦点提示→意图判断→状态重读→业务处理器→焦点提交。分类入口 `handoff.ts`、存储 `context-store.ts`、请求缓存 `request-context.ts` 未改。定向测试：intent-routing-release、conversation-memory.api/joint/flow、chat-stream.api、policy-vector-runtime 共 6 文件 127 项通过；相邻 chat.api、chat-stream-tools、support-tracing、chat-guardrail-intent-boundary、chat-redaction 共 5 文件 71 项通过。并发对照沿用 1.1 基线，JSON 取消与待补单号旧差异未改。
- **2.1 已交付**　父版本 `ca8e9ec`。`App.tsx` 瘦身为 CSP nonce、主题与顾客/坐席页面选择；新建 `chat/customer-chat.tsx`（整段 CustomerChat 逐字迁移，含输入区与草稿、滚动、人工订阅），`chat/assistant-message.tsx`（助手消息、modeLabel、换货步骤）、`chat/failure-message.tsx`（失败重试）。逐字比对 CustomerChat 函数体与迁移前完全一致；`useChat`/`useDemoSession`/人工 Hook 未改。样式 `styles.css` 仍在 web/ 且加载顺序不变（1243 行单一全局表，搬迁会改变层叠，等价优先未动，留 5.1 导航登记）。定向：app/chat-layout/chat-context/stream-decoder/agent/csp-style 共 6 文件 56 项通过；相邻换货/退货/地址/人工/多政策/护栏/脱敏 web 共 8 文件 34 项通过。实测 A 留最终候选统一走查。
- **2.2 已交付**　父版本 `d7f172a`。开工前核对换货表单 Change 仍在规划、无代码落地，无冲突。`orders/order-message.tsx` 承载查单命中卡片与未命中引导，`exchange/exchange-flow-message.tsx` 承载换货步骤/摘要/不可换/回执/通知/需领取；摘要与回执仍复用 `exchange-message.tsx`。逐字比对 ExchangeFlowMessage 函数体仅增 export，JSX 一致。定向 web：exchange-chat/exchange/return-chat/address-demo/app/product-policy-joint 共 6 文件 48 项通过。实测 B 与 4.1 后统一走查。
- **3.1 已交付**　父版本 `d8445e1`。新建 `policy/collect-candidates.ts`，承载文档索引三态、召回路线判定、RRF/重排、候选保护名单、语义证据门禁与预置三路检索；`answer-question.ts` 只保留编排层并从新模块导入，`collectGenerationCandidates`/`hasUniqueKeywordFocus`/`AnswerChatDeps` 保持原导出路径。逐字比对候选块除 export 关键字外完全一致；`products/joint-answer.ts`、`chat/multi-policy.ts` 的调用未改。定向：candidate-protection、generation-trace-candidates、product-policy-joint.api、policy-vector-runtime、semantic-gate-synonym、candidate-hardfilter-source 共 6 文件 81 项通过；相邻 direct-answer、generation-strategy/intent-match、fallback-coverage、shadow-evaluation、policy-vector-deploy 共 6 文件 50 项通过。预算、降级原因与向量候选发布状态未变。
- **3.2 已交付**　父版本 `7f1dab5`。`answer-question`、`simplified-answer`、`multi-policy`、`policy-reply-stream`、`validate-generation`、`query-rewrite` 整体迁入 `server/policy/`，逐文件比对除 import 路径外逻辑一致；policy 模块无反向导入 chat 入口。`answer-question` 继续对外导出 `collectGenerationCandidates`/`hasUniqueKeywordFocus`/`AnswerChatDeps`，测试与脚本导入路径同步更新（scripts/eval/shadow.ts 已改）。定向：policy-answer-chain、simplified-chain.api、direct-answer.api、answer-cache-isolation.api、validate-generation、multi-policy.api 共 6 文件 62 项通过；扩展回归 13 文件 142 项通过。
- **4.1 已交付**　父版本 `f18401c`。工单/消息/订阅/历史/暂停接续五模块（handoff-store、handoff-conversation-store、handoff-conversation-route、handoff-route、handoff-pause）整批迁入 `server/handoff/`，逐文件哈希比对字节一致；`handoff.ts`（跨业务规则）与 `handoff-classifier.ts`（模型分类）按设计留在 chat。`demo-session/repository.ts`、`exchange/route.ts`、`address/route.ts`、`app.ts`、共用入口的引用同步更新，无反向导入入口。访客隔离、并发与接续逻辑未改。定向：handoff-chat/intent/return-handoff.api、handoff-chat/exit.web 共 5 文件 56 项通过；扩展 conversation-memory-flow、exchange-chat、address-chat、return-flow、handoff-history/scroll.web、chat.api、support-tracing 共 8 文件 162 项通过。实测 B 留最终候选统一走查。
- **5.1 已交付**　父版本 `922ce14`。README 新增业务阅读路径（提交/展示、政策取证、商品追问、查单与三办理、转人工、追踪评测）与目录用途，文末追加成对 `structure:begin/end` 注释包裹的可折叠逐文件职责索引，覆盖 `src/**`、`scripts/**` 与 14 个根配置共 200 项，逐项中文职责；Git 清单核对无漏登/重复/失效，34 个路径链接与 200 个表内链接全部可达，现有启动/配置/部署/评测步骤保持原位。README 原有用户未提交的知识手册链接改动保留在工作树，未并入本提交。
- **6.1 已交付**　父版本 `29a45a8`。新增 `scripts/check-structure.mjs`：`git ls-files` 加未忽略新文件、按工作树排除已删除、保留真实大小写，核对 README 成对标记内的主条目，报告漏登/移动失效/重复/空职责/大小写错误/仓库外链接，成功返回零；只读、无模型调用、不改写工作区。配对 `package.json` 的 `check:structure` 与 CI 步骤，README 登记检查器自身，AGENTS.md 增加文件导航维护约定。`tests/check-structure.test.ts` 用临时 Git 仓库覆盖正常清单、漏登/移动/空职责、重复/大小写、同名不同目录与重复阅读链接不误报、仓库外链接共 5 项通过；本仓库 `pnpm check:structure` 通过（201 文件一致）。本地出现的未忽略 `.npmrc`（空代理配置）按本地产物加入 `.gitignore`，未登记为项目文件。README 与 AGENTS.md 的既有用户未提交改动均保留在工作树、未并入本提交。
- **9 项任务已全部交付。**
- **整合检查（最终候选 `f78790b`，基线 `3c4cf70`）**　`pnpm typecheck` 通过；`pnpm test` 144 文件 1438 项通过、1 文件 2 项跳过（answer-cache-redis 集成默认跳过）；`pnpm build` 通过；`pnpm check:structure` 通过（206 文件一致）；`pnpm eval --subset=dev --modes=preset --out=reports/eval/ci` 通过（40 题，有答案题正确率 100% 10/10，无失败样本，P95 10.756ms）；`pnpm exec openspec validate refactor-shopcare-structure-and-navigation --strict` 通过。全部检查均在同候选同条件下运行，复用为整合证据。
- **两轮独立验收**　由两名独立于开发的新会话验收者完成。第一轮按规格逐项核对九项 AC：九项 PASS，总体 PASS_WITH_NOTES；提出 P2 两项（README 正文未公开 check:structure 命令、整合与浏览器证据未记录）与 P3 一项（检查器对并行 Change 未跟踪文件报错，属正确行为）。第二轮对抗性验收：挑战 README 阅读路径 235 个链接（0 失效）、历史调用方导入、反向导入、JSON/SSE 拒绝取消、检查器绕过五类反例，均通过；总体 PASS_WITH_NOTES；提出 P2 一项（docs/ai-agent/README.md 残留 17 处迁移前失效链接）。
- **缺陷处置与复验**　两项 P2 已修：`docs/ai-agent/README.md` 17 处链接改指 policy/handoff/resolve-intent/request-context（提交 `37959ee`，113 个本地链接全部可达）；README 检查一节公开 `pnpm check:structure` 用法（`f78790b`）。另一 P2 为记录缺口，以本节整合证据补齐。为让共享索引在并行评测 Change 落地后仍通过，补登其 5 个 promptfoo 文件（`f78790b`），仅改 README 登记，未并入其代码。修复后的复验：typecheck、build、check:structure、validate、全量 test 全部通过（见上）。P3 为检查器正确行为，不修。
- **人工确认与浏览器实测**　按工作流用户指定「最终交给我验收」，两轮均未执行浏览器实测 A、B，记为「未验证，待人工验收」：A 为顾客页桌面 1280×800 与窄屏 390×844，流式回复时编辑新草稿、滚动、取消、重试，核对焦点、遮挡与布局；B 为同一访客打开 `/` 与 `/agent`，查单→换货原因→转人工收发→结单→恢复至有效摘要，核对卡片与滚动，不真实提交。步骤见 [tasks.md](tasks.md#workflow-follow-up)。用户明确「不部署」，故未做部署验证。**等待用户签收当前候选 `f78790b`；签收后再按归档前检查处理，不在本次自动归档。**

## 2026-12-17 · 用户验收：暂不通过，三项修正

- **用户结论**　用户对照基线 `3c4cf70` 与候选 `19ebcbd` 两版验收：类型检查、构建、1438 项测试、公开 dev 40/40 逐题一致、JSON/SSE 与咨询记忆、政策检索与向量、联合问答、桌面与窄屏实测 A/B、人工接单与恢复换货、OpenSpec 严格校验均通过；模块职责拆分、README 导航准确性、导航检查器三项判为未满足，结论「暂不通过，继续在本次 Change 内修复，不推倒重来」。用户已完成 A/B 浏览器补验并附截图，按用户要求「修完只针对受影响模块复验，无需重跑真实模型评测」。完整报告 `reports/local-verification/refactor-19ebcbd-8bd14/acceptance.md`。
- **修正 1｜焦点判断归位（1.2）**　共用入口第 728/768 行原先各自判断商品与联合问答是否保留焦点、如何构造焦点，本次把这两处判断整体移入 `conversation-focus.ts` 的 `productFocusOf` 与 `jointFocusOf`，入口只保留调用时机、状态重读与取消保护。逐字比对两处表达式与迁移前一致；`ProductAnswer`/`JointAnswer` 以 type-only 导入，不引入运行时依赖。定向：conversation-memory.api/joint/flow、product-policy-joint.api、product-catalog 共 5 文件 102 项通过。
- **修正 2｜README 导航（5.1）**　三处职责更正：orders-mcp/store.ts 改为按访客与单号只读查单（非退货申请存储）、handoff-classifier.ts 改为多业务意图分类（非转人工分类器）、政策取证顺序更正为 answerChatQuestion→collectGenerationCandidates→validateGeneration；并补入 JSON/SSE 记忆读取时机、空白插入并发差异与 `tests/concurrency-baseline.test.ts` 回归入口、商品/联合焦点归位、request-context 链接。同步补登并行评测 Change 新增的 6 个 promptfoo 文件以保持共享索引完整（仅登记，未改其代码）。README 247 个本地链接全部可达。
- **修正 3｜检查器漏报（6.1）**　根因两处：正文链接从不校验，只解析索引区；git 默认对中文路径做八进制转义，`.split('\n')` 读出的 `src/订单.ts` 无法匹配。修复：git 命令统一加 `-z` 按 NUL 分割，保留中文与真实大小写；新增正文链接检查，覆盖 `src/`、`scripts/` 文件与全仓库目录引用，核对失效/大小写/目录并允许重复有效链接。`tests/check-structure.test.ts` 扩到 11 项（正文失效文件、文件与目录大小写、目录失效、真实目录不误报、中文未登记等）；用用户隔离样例 `checks.mjs` 复跑 7 例，6 个漏报全部转为按预期拒绝、2 个正例仍通过。
- **并发基线校正（1.1）**　原「插入空白会让焦点不提交」过于笼统，已据实改写：无插入或 JSON 空白后 Pro 焦点写入、配件答 L1 Pro；SSE 空白后焦点未写入、配件答 L1（有效句柄因 SSE 提前推进代次使较早请求无法提交，两端都不带 reset，均 invalid_request）。reset 只与句柄有效性相关：过期/未知句柄时两端都 invalid_request，仅 SSE 在首帧前写 reset 头。`tests/concurrency-baseline.test.ts` 固定这些既有行为，两版一致、原样保留。
- **本轮复验**　typecheck 通过；新增与扩展测试 15 项、焦点相邻回归 10 文件 189 项通过；`pnpm check:structure` 通过（212 文件一致）；README 本地链接 0 失效。按用户要求未重跑真实模型评测、未部署。三项修正均按受影响模块定向复验，未改业务资格、状态迁移、权限与检索策略。用户未跟踪的 `docs/shopcare-knowledge.md` 尚有 3 处迁移前路径（第 213/225/266 行），该文件属用户改动，未擅自修改，另行协调。

## 2026-12-17 · 第二轮复验：暂缓通过，剩余两项导航问题

- **用户结论**　用户锁定 `f992c52` 复验：业务重构、焦点职责、并发行为、中文路径、类型检查、构建、OpenSpec、217 项定向测试、公开 dev 40/40 逐题一致、三版并发对照均通过，结论「业务逻辑重构已通过」，仅剩检查器漏报与 README 目录导航两项，建议最后修一次、之后只复验导航与文档，无需重跑业务全量测试或真实模型评测。完整报告 `reports/local-verification/refactor-f992c52-c6b12/acceptance.md`。
- **修正 4｜检查器剩余漏报（6.1）**　`checkBodyLinks` 原按 `src/`/`scripts/` 前缀跳过文档/测试链接、用小写 key 去重吞掉「先对后错」、无尾斜杠失效目录被当文件跳过。改为统一校验正文所有仓库内相对链接：去掉前缀过滤，按原始链接路径去重（大小写不同视为不同引用），不存在即按是否带尾斜杠给出目录/文件失效诊断，相同诊断合并一条。`tests/check-structure.test.ts` 扩到 16 项；用户隔离样例 `checks.mjs` 12 例全部符合预期（新增 case-after-correct、SRC 顶级大小写、失效 docs/tests 文件、无尾斜杠失效目录均转为按预期拒绝，2 个正例仍通过）。
- **修正 5｜README 目录与并发说明（5.1）**　第 23 行目录用途改为可点击链接，规格分三类并列：现行 `openspec/specs/`、进行中 `openspec/changes/`、历史 `openspec/changes/archive/`，并补 tests/content/docs/.github 链接；第 16 行并发说明区分**有效句柄**（SSE 空白因提前推进代次使旧请求无法提交、配件答 L1，两端 invalid_request 且都不带 reset）与**过期句柄**（两端 invalid_request，仅 SSE 首帧前 reset），回归入口直接链接 `tests/concurrency-baseline.test.ts`。同步校正本文件 1.1 与第二轮记录中的 reset 表述（原笼统写「只有 SSE 带 reset」只在过期句柄成立）。
- **测试句柄场景校正**　`tests/concurrency-baseline.test.ts`：过期句柄用例由未签发固定字符串改为真实签发上下文 + 可控时钟推进越过 30 分钟 TTL，断言 JSON 错误体与 SSE 错误帧、reset 头差异，并以 `source.productId` 验证过期后完整型号回答的来源；配件焦点判定也改用 `source.productId`。4 项仍全过。
- **本轮复验（仅导航与文档）**　typecheck 通过；`tests/check-structure.test.ts` 16 项、`concurrency-baseline.test.ts` 4 项通过；本仓库 `node scripts/check-structure.mjs` 只剩并行评测 Change 的 2 个未登记文件（comparison.ts、comparison-variants-v1.json，用户明确由并行 Change 负责、不计入本 Change），无正文链接误报；README 255 个本地链接 0 失效；OpenSpec strict 校验通过。按用户要求未重跑业务全量测试或真实模型评测、未部署、未归档。

## 2026-12-17 · 起草，等待范围确认

- **依据**　用户确认方向「可以，就按这个方案来，先规划一下 change 吧」，此前明确 README「逐个说明 src、scripts 和根配置，测试、资料和规格按目录导航」。本次授权为规划，尚未批准下面九项任务的具体粒度、实测或发布。
- **本轮交付**　[提案](proposal.md)、[导航规格](specs/project-navigation/spec.md)、[设计和影响面](design.md)、[六阶段九项任务](tasks.md)。维护者有新的导航与检查入口，顾客和坐席规格保持原样。已完成 4/4 规划制品，执行进度 0/9。
- **基线**　起草时 HEAD 为 `efd6d2a`。前次调研在该工作区跑过意图分流、换货聊天页面、应用页面和咨询记忆四个测试文件，115 项通过，1 项临时数据库重命名失败后单项复跑通过。仅作选例依据，各票仍需在实际父版本补齐同条件基线。未运行本 Change 的产品验收、浏览器实测或付费模型评测。
- **相邻工作（起草时状态，已更新见上）**　向量预计算候选 `32beda0` 的真机评测暂缓、签收待定；现已在 `3c4cf70` 归档并同步规格，本 Change 按归档后的引用续接。换货表单仍为单独提案，不触碰。
- **待确认**　提案范围、1.1 至 6.1 九项任务及 [A、B 两条浏览器路径](tasks.md#workflow-follow-up)。未建 GitHub Issues，未放行分诊或开发。后续确认时记录核准的制品版本与原话。
- **校验**　`openspec validate refactor-shopcare-structure-and-navigation --strict` 通过。
