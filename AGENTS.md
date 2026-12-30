# ShopCare Agent

本文件适用于整个仓库。修改子目录前，读取该路径下更具体的 `AGENTS.md`，并查看与当前 Change 相关的规格和架构决策。

ShopCare Agent 是一个可公开部署的电商换货演示。项目采用 Node.js 24、pnpm 10、TypeScript、React/Vite、Fastify、SQLite 和 Docker。公开演示使用合成的顾客、订单和工单数据。

<!-- CODEGRAPH_START -->
## CodeGraph

In repositories indexed by CodeGraph (a `.codegraph/` directory exists at the repo root), reach for it BEFORE grep/find or reading files when you need to understand or locate code:

- **MCP tools** (when available): `codegraph_explore` answers most code questions in one call — the relevant symbols' verbatim source plus the call paths between them. `codegraph_node` returns one symbol's source + callers, or reads a whole file with line numbers. If the tools are listed but deferred, load them by name via tool search.
- **Shell** (always works): `codegraph explore "<symbol names or question>"` and `codegraph node <symbol-or-file>` print the same output.

If there is no `.codegraph/` directory, skip CodeGraph entirely — indexing is the user's decision.
<!-- CODEGRAPH_END -->

## 规格与交付

- 新会话处理本项目时，若有本地 `.memory/MEMORY.md`，先读索引，按需读取相关主题。用当前要求、工作区和有效规格复核，记忆不授予执行权限。若缺少索引，从[路线图](openspec/roadmap.md)和[活动变更](openspec/changes/)接续。
- 已启用本地记忆时，长期偏好、用户纠正、已确认决定或暂停事项有变化，按 `project-memory` 更新相关条目。只读任务保持只读。技能不可用时沿用索引分类。私人内容只留本机，共享规范仍维护在仓库文档。
- 起草、开发或验收 Change 前，先读 [产品目标与验收基线](openspec/product-scope.md)，在提案和验收记录中指明对应的用户效果或设计边界。用户确认调整产品目标时，同步维护该文档和受影响的 Change。
- 分级、方案确认和验收轮次遵循 `unified-dev-workflow`。混合范围取最高风险。L1 局部易回退、可直接验证且业务契约、语义、权限和共享状态不变时，在当前会话复现并做最小修复，改已有规格仍校验 change，到此结束。L2 其余普通功能、可逆变化、行为保持的重构和 AI 语义或性能优化，默认按任务无票，一轮独立规格验收。L3 涉及访客隔离、敏感数据流、工具授权、关键写入或确认语义、不可逆迁移、核心状态或并发语义时按票执行，成对验证正常与越权拒绝，覆盖旧确认失效、重复提交及竞态，由两名独立验收者依次做规格与对抗验收。按实际风险选择，保留已确认的必验条件。
- 进行中的规格、设计和任务进度以 `openspec/changes/<change-name>/` 为准，归档后查阅 `openspec/specs/`。方案一次列明任务、依赖、验收、拟用工单及需授权的操作，已有决定直接沿用。按已确认的 Change 顺序推进，独立任务可并行，涉及同一契约或文件的修改串行整合。
- 先检查工作区状态，保留其他人的改动。限定 diff 在已确认的任务范围内。行为、依赖、API 或数据结构改变时，同步受影响的契约、测试和使用说明。
- 同一行为的完整说明只在对应位置维护。[操作指南](docs/operations.md)负责命令和源码阅读路径，[配置参考](docs/runtime-configuration.md)负责配置含义与默认值，[排障指南](docs/tracing.md)负责追踪诊断，[工程速查](docs/shopcare-knowledge.md)保留前后端概念与案例。其他入口用简短示例和相对链接，变更时只更新受影响的小节和核对日期。
- 修改[Agent 设计笔记](docs/agent-design/README.md)已覆盖的分支顺序、失败处理或权限边界时，同步对应主题的例子、取舍、源码和验证入口。新增主题可沿用[主题模板](docs/agent-design/主题模板.md)，同步索引和导图。[历史实验](docs/shopcare-tradeoffs-and-evaluation.md)保留样本分母、版本条件、退化与归档依据，和当前行为、后续设想分开。
- 合并或移除文档前，先迁移独有信息、入链、图表引用和维护指令。用拟交付文件检查链接、锚点、路径大小写和图片，不能依赖本机未交付材料。面试讲稿、岗位自检、简历和个人练习仅在本机忽略目录集中维护，不加入 Git 或 Docker 构建上下文。检查时同时核对忽略规则与已跟踪清单。
- 允许批量交付，按任务关联验收证据和实际交付版本。无票时直接在 `tasks.md` 跟踪。有票时 GitHub Issues 是任务的执行视图，按[跟踪约定](docs/agents/issue-tracker.md)核对提交、远端交付与验收结果后同步任务和原票。勾选进度、人工签收、归档与上线分别记录。归档须核对当前候选的人工签收及归档授权。

## 代码与依赖

- TypeScript 启用 `strict`。外部输入使用 schema 从 `unknown` 解析，包括 HTTP 请求、模型结构化输出和外部文件。对外错误用稳定的错误码，详细上下文放在脱敏日志中。
- React 负责交互和展示，Fastify 负责 HTTP 与会话接入。业务规则、Flow 转移和工具权限由服务端用例处理。通过明确的接口接入模型、检索和持久化，避免业务代码依赖浏览器或数据库对象。
- 优先复用现有模块和测试入口。依赖变动同时更新 pnpm 锁文件。SQLite 结构变更用可跟踪的迁移，兼容已有演示数据。

## 项目目录与依赖方向

同一业务判定复用负责用例的规则，跨模块走公开契约。工具和写入端在操作生效时独立复核权限、时效与写入条件。咨询焦点不能改绑办理明细。

设计或修改前，按任务必读[项目架构](ARCHITECTURE.md)并核对方案。命中多项合并查阅，范围不变可复用已读内容。

- 设计新能力、引入抽象或依赖、调整边界或重构时，读[设计原则](ARCHITECTURE.md#设计原则)相关条目。
- 新增功能、模块、接口或扩展点，跨模块调用、调整依赖、共享决策或重构时，读[职责与依赖](ARCHITECTURE.md#职责与依赖)。
- 修改业务规则、数据流、状态转移、共享状态、配置或权限时，即使只改一处，也读[架构不变量](ARCHITECTURE.md#架构不变量)。
- 影响不明先读职责与依赖、架构不变量。确认仅改静态文案、注释、格式或局部样式且行为不变时，可跳过架构阅读。

职责、依赖方向或不变量发生变化时，同步更新架构文档并核对上述入口。

```text
src/
  web/       React 页面、交互状态和同源 HTTP 调用
    chat/    提交、取消和重试问答请求
    orders/  按单号查单、本人购买候选与明细选择，复用 commerce-card.tsx 展示订单与售后卡片
    exchange/ 换货步骤、预览摘要、确认提交与回执
    handoff/ 模拟坐席、人工消息、历史和工单订阅
    returns/ 对话中的退货选择、资格摘要与提交反馈
  server/    Fastify 启动、路由装配、业务用例和外部服务接入
    chat/    站内问答入口、共用分流、政策响应与咨询记忆
    feedback/ 未解决反馈的归属、保留和本地复核
    policy/  政策候选收集、正式生成与证据结算、兼容回答及受控回放
    policy-intent/ 政策条件核对和历史拆问计划校验
    handoff/ 人工工单、消息、订阅、历史与暂停接续
    demo-session/ 演示会话、订单成组领取与到期回收
    orders/  查单用例及本人购买明细读取
    orders-mcp/ 内网订单状态读取与已授权退货写入
    exchange/ 按明细核对资格、确认提交与幂等回读
    returns/ 按明细核对资格、办理进度与幂等提交
    db/      SQLite 连接、结构迁移与历史售后明细映射
    faq/     政策语料、检索与引用证据
  shared/    网页和本站 API 共同使用的请求、响应类型与校验
scripts/eval/  评测装配、历史影子判定及冻结候选选择
scripts/eval/promptfoo/  Promptfoo 统一入口：intent/policy/security/conversation/multi-policy/tasks 套件、共享报告/门禁/执行层、判分、登记回归与查看器
scripts/eval/tasks/  合成售后任务、供应商计量与 Promptfoo 报告
scripts/bench/  合成向量库对照、隔离实验实例、精确真值和可复算报告
tests/       通过 HTTP 或界面行为验证业务路径
openspec/    进行中的 Change 和归档后的行为规格
```

- `src/web/` 经同源 HTTP 使用服务端。`src/shared/` 收录双方实际使用的站内契约。供应商协议和凭证配置属于服务端。
- `src/server/index.ts` 负责启动，`src/server/app.ts` 负责应用装配。复杂问答、查单、换货和转人工按业务能力就近组织，路由负责把 HTTP 请求交给对应业务入口。
- 改问答时，从 `src/web/App.tsx` 或 `POST /api/chat` 开始，经 `src/server/chat/handle-chat-request.ts` 查分流。普通政策看 `chat/policy-response.ts` 和 `policy/answer-question.ts`，正式 C 不依赖评测侧的影子与冻结选择。回放装配单查 `src/server/app.ts` 和 `policy/replay-intent.ts`。
- 改查单或购买选择时，从 `src/web/orders/`、`src/shared/orders.ts` 和 `src/shared/purchases.ts` 开始。咨询后的购买动作在 `src/server/chat/purchase-actions.ts` 核对当前页面与焦点，再经 `src/server/orders/read-store.ts` 按本人 SKU 读取；完整单号详情由 `src/server/orders/query.ts` 经现有 MCP 读取。领取、清理及版本边界见 `src/server/demo-session/repository.ts`、`src/server/db/commerce-migration.ts` 和[操作指南](docs/operations.md#订单明细迁移与版本边界)。
- 改换货时，从 `src/web/exchange/exchange-flow-message.tsx` 或 `POST /api/exchange/preview` 开始，沿 `src/shared/exchange.ts` 找到 `src/server/exchange/` 的明细绑定、资格与确认用例，对照 `tests/exchange.api.test.ts` 和 `tests/exchange-persistence.api.test.ts`。
- 改未解决反馈时，从 `src/web/chat/feedback-control.tsx` 经 `src/shared/feedback.ts` 查看 `src/server/feedback/`。核对 JSON 与 SSE 的凭据签发、访客归属、重复提交和本地复核。公开回归只能使用合成样例，严禁复制反馈记录与生产诊断 ID。
- 改退货时，从 `src/web/returns/return-message.tsx` 或 `POST /api/chat` 开始，沿 `src/shared/returns.ts` 找到 `src/server/returns/` 的明细选择和资格判断。确认由 `POST /api/returns/confirm` 接收，按编号回读走 `GET /api/returns/receipts/:applicationId`，写入通过 `src/server/orders-mcp/` 的退货工具。用 `tests/return-flow.api.test.ts` 和 `tests/return-mcp-migration.api.test.ts` 核对办理与旧卷。
- 改人工接待时，从 `src/web/handoff/agent-page.tsx` 或 `GET /api/handoff/conversation` 开始。沿 `src/shared/handoff.ts` 找到 `src/server/handoff/handoff-conversation-route.ts` 和工单存储；通用意图规则仍在 `src/server/chat/handoff.ts`。用 `tests/handoff-chat.api.test.ts` 验证消息和状态，用 `tests/handoff-intent.api.test.ts` 验证原办理接续。
- 查离线向量库基准时，从 `scripts/bench/vector-store.ts` 经 `vector-plan.ts`、`vector-run.ts` 核对数据版本、实际查询组及权限边界，再用 `vector-report.ts` 复算保存在本次运行目录的分母和性能。运行及清理见[操作指南](docs/operations.md#离线向量库基准)。

## 文件导航维护

- README 的「文件职责索引」是逐文件职责与路径的来源，`src/`、`scripts/` 和根配置每个文件都要有且仅有一个主条目。新增、移动、重命名或删除这些文件时，在同一提交内同步更新对应条目、业务阅读路径链接与本文件的实际目录导航，职责写明当前实现而非机械套用文件名。
- 本地与 CI 以同一条 `pnpm check:structure` 核对索引与工作树：只读、无需凭证，正常返回零，漏登、失效路径、重复、空职责或大小写错误返回非零并指出路径。检查只证明覆盖与路径合法，职责准确性仍需人工走查；测试、语料、文档与规格按目录导航即可，不逐文件登记。

## 注释与代码回读

- 业务注释优先用中文，简明说明这段逻辑为什么存在、依赖哪些约束或在保护什么。变量、函数和类型用准确的名称表达代码行为，注释补充单凭代码难以推断的背景。
- 对有非显然契约的公共入口和跨模块接口，使用 TSDoc 说明调用前提、返回结果的含义、写入等副作用及有意义的失败条件。复杂算法可加一组简短的输入与预期结果，方便对照测试。
- 在需要解释的关键分支附近写注释，例如检索证据不足为何要求补充信息、Flow 为何允许某次状态转移、换货提交如何绑定用户确认与幂等记录，以及服务端模型凭证与问答数据的边界。
- 行为改变时同步更新相关注释。交付时按任务附上主要代码入口和对应测试，需要时按请求、业务处理、结果的顺序给出阅读路径。

## Agent 与公开演示边界

- 政策问答中的正则只用于明确高频意图、格式校验或有限的排序信号。候选硬过滤依据可独立核验的字段。正则未命中、意图标签冲突或未经独立核实的模型提案，均不得单独拒绝候选入模或否决引用。新增规则应对应可验证的高频场景，并对照开发集检验收益和误触发。
- 自由文本的意图识别默认由模型判断。业务意图规则仅用于减少模型分类调用，限高频、审核通过的肯定整句短指令。句中有标点分隔、否定或问号时，交给模型判断整轮。复杂话术的规则漏覆盖属于正常路径，验收检查模型消歧与办理进度。同类误触发反复出现时，先收窄规则触发范围。新增快路径只来自可确认语义的高频完整指令。
- 政策回答携带可追溯的语料标识。证据不足时说明限制并给出下一步。把模型输出、检索内容和访客输入作为数据处理，业务资格与状态迁移以服务端规则为准。
- 所有会话、订单、工单的读写按服务端识别的访客身份校验归属。模拟坐席权限只覆盖当前访客的演示空间。涉及状态变更的 API 在服务端校验请求来源和当前会话。
- 换货提交校验当前资格和与本次操作绑定的明确确认。写入和幂等记录放在同一事务。重复提交返回原结果，失败时可安全恢复或转人工。
- 退换货按会话、订单和明细核对办理对象。咨询切换、查看候选或人工接续不改绑原明细。两类首次写入都在 SQLite 写事务内核对同一明细的互斥状态，成功重试回读原确认对应的结果。
- 部署者在服务端运行时配置 DeepSeek Key，Key 仅进入服务端发往 DeepSeek 官方 HTTPS 端点的鉴权头。客户端资源、对外响应、日志、遥测、测试快照、构建产物和仓库均排除真实凭证。公开演示与正式部署共用 C，日常测试和离线评测可使用替身或固定样例。
- 渲染模型和访客内容时保留转义。公开 API 设定请求大小、执行超时和限流。轨迹仅记录排障所需的引用标识、状态转移、工具结果与耗时，保留脱敏和最小化原则。

## 验证

- 日常代码质量只审本次变更（含新增文件）及其直接引入的问题，历史存量另行治理。除项目或 CI 必检、用户明确要求外，不做全目录 lint。专项扫描见[编码规范检查](docs/operations.md#编码规范检查)，不自动改写文件或覆盖基线。
- 新行为和缺陷修复先从实际入口复现失败，再实现并验证。等价重构先固定可通过的旧行为，迁移前后用相同输入和断言。涉及权限、状态和写操作时，覆盖越界读取、拒绝、取消、重试或并发等与该变更相关的失败路径。
- 日常验证使用固定样例和可控的模型替身。真实模型评测另行记录数据集、模型和运行配置，报告任务结果、引用命中、写操作结果和失败轨迹。
- 评测入口与新增题维护看[客服评测基线](docs/operations.md#客服评测基线)与[新增同类题的最小步骤](docs/operations.md#新增同类题的最小步骤与例外要求)。默认 `pnpm eval` 只跑公开 intent/policy 快速集；安全、对话、双问与任务专项只由显式 `--suite` 触发；同结构追加只改数据和版本清单，新增分组、判据或条件须先扩展适配器并另起版本，冻结版本与历史报告只读。
- 新增评测套件或调整能力时，按[评测扩展原则](docs/operations.md#新增评测套件的扩展原则)复用现有设施。同一能力与授权限制共用决策来源，用行为测试核对入口一致性。已知重复见 [D-3](docs/technical-debt.md#d-3-评测套件能力重复定义)。
- 按[产品验收基线](openspec/product-scope.md#按影响选择验证范围)选择开发集、独立留出集和发布回归。独立评测方保管盲题，开发会话只接收版本、聚合结果和失败类别。独立代码验收与留出评测分别取证。
- 开发期间按任务跑定向检查。L2、L3 在整合候选集中核对 `package.json`、README 与 CI 要求的类型检查、全量测试和构建，复用同版本同条件的有效证据。规格变更运行 `openspec validate <change-name> --strict`。交付时说明实测结果和未验范围。
- 依工作流判级，P0/P1 阻塞，P2/P3 默认记录跟进。必达条件失败或缺证时不能签作通过。复验聚焦缺陷和受影响的原验收条件，验证前提改变时补齐失效证据。

## Agent skills

### 腾讯云部署

部署 ShopCare、核验线上状态或回滚时，使用项目内的 [shopcare-deploy](.agents/skills/shopcare-deploy/SKILL.md)。查询状态只做只读检查，提交或推送代码不自动发布。

### Issue tracker

使用 GitHub Issues。见 [Issue 跟踪约定](docs/agents/issue-tracker.md)。

### Triage labels

使用默认的五个分诊标签。见 [分诊标签](docs/agents/triage-labels.md)。

### Domain docs

使用根目录 `CONTEXT.md` 和 `docs/adr/`。见 [领域文档约定](docs/agents/domain.md)。
